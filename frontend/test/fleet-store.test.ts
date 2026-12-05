import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { fleetApi } from "@/lib/fleet";
import { useFleetStore } from "@/stores/fleet";
import { useNotifications, __resetNotifications } from "@/composables/useNotifications";
import { acceptLastSocket, openedSockets } from "./setup";

/**
 * The data layer, ported from the 746-line the previous console store. Nothing in that store had a
 * test; these cover the parts a page reads directly, plus the three bootstrap
 * outcomes — because "the backend is down" and "the backend answered with something
 * we cannot read" send whoever is on shift to different places.
 */
const device = (patch: Record<string, unknown> = {}) => ({
  deviceId: "agv-01",
  deviceName: "AGV 01",
  online: true,
  fusion_loc: { x: 1, y: 1 },
  ...patch,
});

const snapshot = (devices: unknown[], extra: Record<string, unknown> = {}) => ({
  fleetName: "北区仓储车队",
  topicPattern: "/fleet/{deviceId}/vehicle_info",
  devices,
  ...extra,
});

const toastMessages = (): string[] => useNotifications().items.map((item) => item.message);

let store: ReturnType<typeof useFleetStore>;

beforeEach(() => {
  setActivePinia(createPinia());
  __resetNotifications();
  vi.spyOn(fleetApi, "getScenes").mockResolvedValue({ items: [] });
  vi.spyOn(fleetApi, "getScene").mockRejectedValue(new Error("no scene"));
  // Bootstrap seeds the ack overlay from this; default it to empty so the
  // fire-and-forget seed resolves without a real network call.
  vi.spyOn(fleetApi, "getAlertDispositions").mockResolvedValue({ items: [] });
  store = useFleetStore();
});

afterEach(() => {
  store.stopRealtime();
  vi.restoreAllMocks();
});

describe("ingest", () => {
  it("replaces the fleet from a full snapshot and takes its name", () => {
    store.ingestPayload(snapshot([device(), device({ deviceId: "agv-02" })]), "api");

    expect(store.sortedDevices.map((item) => item.deviceId)).toEqual(["agv-01", "agv-02"]);
    expect(store.state.fleetName).toBe("北区仓储车队");
    expect(store.state.lastSource).toBe("api");
  });

  it("merges a single-device update instead of replacing the fleet", () => {
    store.ingestPayload(snapshot([device(), device({ deviceId: "agv-02" })]), "api");
    store.ingestPayload(device({ deviceName: "AGV 01 改名" }), "mqtt");

    expect(store.sortedDevices).toHaveLength(2);
    expect(store.selectedDevice?.deviceName).toBe("AGV 01 改名");
  });

  it("accepts a bare array of devices as a whole fleet", () => {
    store.ingestPayload([device(), device({ deviceId: "agv-02" })], "ws");
    expect(store.sortedDevices).toHaveLength(2);
  });

  it("unwraps a {topic, payload} envelope and reads the id from the topic", () => {
    store.ingestPayload(
      {
        topic: "/fleet/agv-77/vehicle_info",
        payload: JSON.stringify({ online: true, fusion_loc: { x: 2, y: 2 } }),
      },
      "mqtt",
    );

    expect(store.sortedDevices.map((item) => item.deviceId)).toEqual(["agv-77"]);
  });

  it("refuses a payload that is not an object", () => {
    expect(() => store.ingestPayload("not json", "ws")).toThrow();
  });

  it("orders devices by id so rows do not jump as telemetry lands", () => {
    store.ingestPayload(
      snapshot([device({ deviceId: "agv-10" }), device({ deviceId: "agv-02" })]),
      "api",
    );
    expect(store.sortedDevices.map((item) => item.deviceId)).toEqual(["agv-02", "agv-10"]);
  });
});

describe("trails", () => {
  it("records a point per move and drops samples that did not move", () => {
    store.ingestPayload(snapshot([device({ fusion_loc: { x: 0, y: 0 } })]), "api");
    store.ingestPayload(device({ fusion_loc: { x: 0, y: 0.01 } }), "mqtt");
    store.ingestPayload(device({ fusion_loc: { x: 0, y: 5 } }), "mqtt");

    // A parked vehicle otherwise accumulates 240 identical points and its trail
    // stops meaning anything.
    expect(store.trailsByDeviceId["agv-01"]).toEqual([
      { x: 0, y: 0 },
      { x: 0, y: 5 },
    ]);
  });

  it("forgets the trail of a device a full snapshot no longer lists", () => {
    store.ingestPayload(snapshot([device(), device({ deviceId: "agv-02" })]), "api");
    store.ingestPayload(snapshot([device()]), "api");

    expect(Object.keys(store.trailsByDeviceId)).toEqual(["agv-01"]);
  });

  it("forgets the trail of a device that goes offline, even on a delta", () => {
    store.ingestPayload(snapshot([device({ fusion_loc: { x: 0, y: 0 } })]), "api");
    store.ingestPayload(device({ fusion_loc: { x: 0, y: 5 } }), "mqtt");
    expect(store.trailsByDeviceId["agv-01"]).toHaveLength(2);

    // A device that stops reporting must not leave a frozen or jumping line behind —
    // a straggler, or a stale duplicate publisher's ghost, is dropped the moment it is
    // marked offline (deltas never remove it from the fleet, so the trail alone would
    // otherwise persist until a full snapshot).
    store.ingestPayload(device({ online: false, fusion_loc: { x: 0, y: 6 } }), "mqtt");
    expect(store.trailsByDeviceId["agv-01"]).toBeUndefined();
  });

  it("starts a new trail when the vehicle moves to another scene", () => {
    // Scene coordinate frames are unrelated; kept, the old points drew a line across.
    store.ingestPayload(
      snapshot([device({ scene_id: "yard", fusion_loc: { x: 0, y: 0 } })]),
      "api",
    );
    store.ingestPayload(device({ scene_id: "yard", fusion_loc: { x: 0, y: 5 } }), "mqtt");
    store.ingestPayload(device({ scene_id: "dock", fusion_loc: { x: 40, y: 40 } }), "mqtt");
    expect(store.trailsByDeviceId["agv-01"]).toEqual([{ x: 40, y: 40 }]);
  });

  it("clears one device's trail on request", () => {
    store.ingestPayload(snapshot([device()]), "api");
    store.clearTrail("agv-01");
    expect(store.trailsByDeviceId["agv-01"]).toBeUndefined();
  });
});

describe("derived views", () => {
  const withFormation = () =>
    store.ingestPayload(
      snapshot(
        [
          device({ deviceId: "agv-01", sceneId: "yard" }),
          device({ deviceId: "agv-02", sceneId: "yard", online: false }),
          device({ deviceId: "agv-09", sceneId: "dock" }),
        ],
        {
          formations: [
            {
              formationId: "f-1",
              formationName: "北区编队",
              deviceIds: ["agv-01", "agv-02"],
            },
          ],
        },
      ),
      "api",
    );

  it("counts the fleet and names what is in focus", () => {
    withFormation();
    expect(store.summary.totalCount).toBe(3);
    expect(store.summary.onlineCount).toBe(2);
  });

  it("filters the device list to a selected formation", () => {
    withFormation();
    store.selectFormation("f-1");

    expect(store.filteredDevices.map((item) => item.deviceId)).toEqual(["agv-01", "agv-02"]);
    expect(store.summary.focusName).toBe("北区编队");
  });

  it("counts a formation's members and how many are online", () => {
    withFormation();
    expect(store.formations[0]).toMatchObject({
      deviceCount: 2,
      onlineCount: 1,
      sceneId: "yard",
    });
  });

  it("draws every vehicle standing in the scene, not only the selected one", () => {
    // the previous console returned nothing at all without a formation selected, so the scene map
    // of a six-vehicle site showed one vehicle and no hint the others existed.
    withFormation();
    store.selectDevice("agv-01");

    expect(store.sceneDevices.map((item) => item.deviceId)).toEqual(["agv-01", "agv-02"]);
  });

  it("groups alerts by severity, newest first", () => {
    store.ingestPayload(
      snapshot([
        device({
          error_code: { code: 5102, info: "路径规划超时", stamp: null },
        }),
      ]),
      "api",
    );

    expect(store.groupedAlerts.critical).toHaveLength(1);
    expect(store.groupedAlerts.critical[0]).toMatchObject({
      deviceId: "agv-01",
      deviceName: "AGV 01",
    });
  });
});

describe("告警的排序基准", () => {
  /**
   * Manual review reported the alert list as "flickering". It was a list sorted on a
   * key that changes every tick: for a code alert `ts` is the last report that carried
   * the code, and a vehicle re-sends its active codes on every telemetry cycle — so
   * every row's stamp jumped to "now" together and the order fell to millisecond
   * noise. These pin the fix, which is to order by **onset**.
   *
   * Not a demo artefact: real vehicles report periodically too.
   */
  const code = (value: number, stamp: string) => ({
    code: value,
    info: `报码 ${value}`,
    stamp,
  });

  /** The same two alerts, re-reported with a fresh stamp — one telemetry cycle. */
  const cycle = (stamp: string) =>
    store.ingestPayload(
      snapshot([
        device({ deviceId: "agv-01", error_code: code(5102, stamp) }),
        device({ deviceId: "agv-02", error_code: code(5701, stamp) }),
      ]),
      "api",
    );

  it("keeps the order across cycles that refresh every stamp", () => {
    cycle("2026-08-30T02:00:00.000Z");
    const first = store.groupedAlerts.critical.map((alert) => alert.id);

    for (const stamp of [
      "2026-08-30T02:00:01.000Z",
      "2026-08-30T02:00:02.000Z",
      "2026-08-30T02:00:03.000Z",
    ]) {
      cycle(stamp);
      expect(store.groupedAlerts.critical.map((alert) => alert.id)).toEqual(first);
    }
  });

  it("records the onset once and does not let a later report move it", () => {
    cycle("2026-08-30T02:00:00.000Z");
    const onset = store.groupedAlerts.critical[0]!.firstSeenAt;

    cycle("2026-08-30T02:05:00.000Z");
    const alert = store.groupedAlerts.critical[0]!;

    expect(alert.firstSeenAt).toBe(onset);
    // `ts` still follows the latest report — the two are different questions.
    expect(Date.parse(alert.ts)).toBeGreaterThan(onset);
  });

  it("puts the newer incident first, whatever the stamps say afterwards", () => {
    store.ingestPayload(
      snapshot([
        device({
          deviceId: "agv-01",
          error_code: code(5102, "2026-08-30T02:00:00.000Z"),
        }),
      ]),
      "api",
    );
    store.ingestPayload(
      snapshot([
        device({
          deviceId: "agv-01",
          error_code: code(5102, "2026-08-30T02:00:00.000Z"),
        }),
        device({
          deviceId: "agv-02",
          error_code: code(5701, "2026-08-30T02:01:00.000Z"),
        }),
      ]),
      "api",
    );

    expect(store.groupedAlerts.critical[0]!.deviceId).toBe("agv-02");
  });

  it("dates an alert to the onset the backend tracked, not to this tab's first sight", () => {
    // Opened at 02:13 on an alert that began at 02:00: the snapshot carries `firstSeenAt`.
    store.ingestPayload(
      snapshot([
        device({
          deviceId: "agv-01",
          alerts: [
            {
              id: "agv-01-low-soc",
              title: "低电量预警",
              detail: "",
              severity: "warning",
              source: "rule-engine",
              ts: "2026-08-30T02:13:00.000Z",
              firstSeenAt: "2026-08-30T02:00:00.000Z",
              active: true,
            },
          ],
          fusionLoc: { x: 0, y: 0, yaw: 0 },
        }),
      ]),
      "api",
    );
    expect(store.groupedAlerts.warning[0]?.firstSeenAt).toBe(
      Date.parse("2026-08-30T02:00:00.000Z"),
    );
  });

  it("gives a recurrence a fresh onset instead of the one from last time", () => {
    // The prune is what makes this true, and it is also what stops the map growing
    // for the life of the tab — the unbounded-device failure mode the backend guards against.
    cycle("2026-08-30T02:00:00.000Z");
    const onset = store.groupedAlerts.critical[0]!.firstSeenAt;

    // Cleared: the codes go away.
    store.ingestPayload(
      snapshot([device({ deviceId: "agv-01" }), device({ deviceId: "agv-02" })]),
      "api",
    );
    expect(store.groupedAlerts.critical).toHaveLength(0);

    cycle("2026-08-30T03:00:00.000Z");
    expect(store.groupedAlerts.critical[0]!.firstSeenAt).toBeGreaterThan(onset);
  });

  it("breaks a tie by id rather than leaving it to chance", () => {
    // Two alerts that started in the same millisecond would otherwise swap on every
    // recompute — the same defect in miniature.
    cycle("2026-08-30T02:00:00.000Z");
    const ids = store.groupedAlerts.critical.map((alert) => alert.id);

    expect(ids).toEqual([...ids].sort((left, right) => left.localeCompare(right)));
  });
});

describe("selection", () => {
  it("selects the first device when a snapshot arrives with none chosen", () => {
    store.ingestPayload(snapshot([device({ deviceId: "agv-05" }), device()]), "api");
    expect(store.state.selectedDeviceId).toBe("agv-01");
  });

  it("ignores a device that is not in the fleet", () => {
    store.ingestPayload(snapshot([device()]), "api");
    store.selectDevice("ghost");
    expect(store.state.selectedDeviceId).toBe("agv-01");
  });

  it("leaves the formation when a device outside it is chosen", () => {
    store.ingestPayload(
      snapshot([device(), device({ deviceId: "agv-02" })], {
        formations: [
          {
            formationId: "f-1",
            formationName: "北区编队",
            deviceIds: ["agv-01"],
          },
        ],
      }),
      "api",
    );
    store.selectFormation("f-1");
    store.selectDevice("agv-02");

    expect(store.state.selectedFormationId).toBe("");
  });

  it("moves the selection into the formation that was just chosen", () => {
    store.ingestPayload(
      snapshot([device(), device({ deviceId: "agv-02" })], {
        formations: [
          {
            formationId: "f-1",
            formationName: "北区编队",
            deviceIds: ["agv-02"],
          },
        ],
      }),
      "api",
    );
    store.selectFormation("f-1");

    expect(store.state.selectedDeviceId).toBe("agv-02");
  });
});

describe("bootstrap", () => {
  it("ingests the snapshot and opens the realtime link", async () => {
    vi.spyOn(fleetApi, "getSnapshot").mockResolvedValue(snapshot([device()]));

    await expect(store.bootstrap()).resolves.toBe(true);
    expect(store.state.realtime.apiReady).toBe(true);
    expect(store.sortedDevices).toHaveLength(1);
    expect(openedSockets.at(-1)?.url).toMatch(/\/ws$/);
  });

  it("falls back to an empty fleet and says so when the backend is unreachable", async () => {
    vi.spyOn(fleetApi, "getSnapshot").mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(store.bootstrap()).resolves.toBe(false);
    expect(store.state.realtime.apiReady).toBe(false);
    expect(store.sortedDevices).toEqual([]);
    expect(toastMessages()).toContain("无法连接后端服务，请检查服务状态后重试");
    // No socket: there is nothing to subscribe to yet.
    expect(openedSockets).toEqual([]);
  });

  it("retries an unreachable backend by itself, so a wall that booted first still comes up", async () => {
    vi.useFakeTimers();
    try {
      const getSnapshot = vi
        .spyOn(fleetApi, "getSnapshot")
        .mockRejectedValueOnce(new Error("ECONNREFUSED"))
        .mockResolvedValue(snapshot([device()]));

      await expect(store.bootstrap()).resolves.toBe(false);
      expect(openedSockets).toEqual([]);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(getSnapshot).toHaveBeenCalledTimes(2);
      expect(store.state.realtime.apiReady).toBe(true);
      expect(openedSockets.at(-1)?.url).toMatch(/\/ws$/);
    } finally {
      store.stopRealtime();
      vi.useRealTimers();
    }
  });

  it("stops retrying once signed out", async () => {
    vi.useFakeTimers();
    try {
      const getSnapshot = vi
        .spyOn(fleetApi, "getSnapshot")
        .mockRejectedValue(new Error("ECONNREFUSED"));
      await store.bootstrap();
      store.stopRealtime();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(getSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says something different when the backend answers with a snapshot it cannot read", async () => {
    // the previous console reported this as "检查服务状态", sending whoever is on shift to look at
    // a service that had answered promptly.
    vi.spyOn(fleetApi, "getSnapshot").mockResolvedValue(
      "nonsense" as unknown as Awaited<ReturnType<typeof fleetApi.getSnapshot>>,
    );

    await expect(store.bootstrap()).resolves.toBe(false);
    expect(toastMessages()).toContain("后端返回的车队快照无法解析");
    expect(toastMessages()).not.toContain("无法连接后端服务，请检查服务状态后重试");
  });

  it("marks the bootstrap as pending only while it is in flight", async () => {
    type Snapshot = Awaited<ReturnType<typeof fleetApi.getSnapshot>>;
    let release: (value: Snapshot) => void = () => undefined;
    vi.spyOn(fleetApi, "getSnapshot").mockReturnValue(
      new Promise<Snapshot>((resolve) => {
        release = resolve;
      }),
    );

    const pending = store.bootstrap();
    await Promise.resolve();
    expect(store.bootstrapPending).toBe(true);

    release(snapshot([device()]));
    await pending;
    expect(store.bootstrapPending).toBe(false);
  });

  it("does not open a socket for a session that ended while the snapshot was loading", async () => {
    type Snapshot = Awaited<ReturnType<typeof fleetApi.getSnapshot>>;
    let release: (value: Snapshot) => void = () => undefined;
    vi.spyOn(fleetApi, "getSnapshot").mockReturnValue(
      new Promise<Snapshot>((resolve) => {
        release = resolve;
      }),
    );

    const pending = store.bootstrap();
    await Promise.resolve();
    // Signed out before the backend answered.
    store.stopRealtime();
    release(snapshot([device()]));

    expect(await pending).toBe(false);
    expect(openedSockets).toHaveLength(0);
  });

  it("seeds the disposition overlay from the active alerts", async () => {
    vi.spyOn(fleetApi, "getAlertDispositions").mockResolvedValue({
      items: [
        {
          deviceId: "agv-01",
          alertId: "err-1",
          firstSeenAt: "2026-01-01T00:00:00.000Z",
          disposition: "ignored",
          version: 0,
          claimedBy: null,
          claimedAt: null,
          ignoreReason: null,
          ignoredBy: "operator-a",
          ignoredAt: "2026-01-01T00:00:00.000Z",
        },
        // An active but unhandled alert contributes nothing to the overlay.
        {
          deviceId: "agv-01",
          alertId: "warn-1",
          firstSeenAt: "2026-01-01T00:00:00.000Z",
          disposition: "unhandled",
          version: 0,
          claimedBy: null,
          claimedAt: null,
          ignoreReason: null,
          ignoredBy: null,
          ignoredAt: null,
        },
      ],
    });

    // Seeded on demand (the alerts view calls this on mount), not from bootstrap.
    await store.seedDispositions();

    expect(isIgnored("agv-01", "err-1")).toBe(true);
    expect(store.getDispositionEntry("agv-01", "err-1")?.ignoredBy).toBe("operator-a");
    expect(isIgnored("agv-01", "warn-1")).toBe(false);
  });

  const isIgnored = (deviceId: string, alertId: string): boolean =>
    store.getDisposition(deviceId, alertId) === "ignored";

  const disposedRow = (alertId: string, ignoredBy: string) => ({
    eventKey: `agv-01:${alertId}`,
    deviceId: "agv-01",
    alertId,
    severity: "critical" as const,
    active: true,
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    disposition: "ignored" as const,
    version: 0,
    claimedBy: null,
    claimedAt: null,
    ignoreReason: null,
    ignoredBy,
    ignoredAt: "2026-01-01T00:00:00.000Z",
  });

  it("does not let a seed overwrite a confirmation that arrived while it was in flight", async () => {
    let answer!: (value: { items: ReturnType<typeof disposedRow>[] }) => void;
    vi.spyOn(fleetApi, "getAlertDispositions").mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const seeding = store.seedDispositions();
    // A live event lands before the read answers, and the read predates it.
    store.applyDisposition("agv-01:err-2", {
      claimedBy: null,
      claimedAt: null,
      ignoredBy: "operator-b",
      ignoredAt: "2026-01-01T00:01:00.000Z",
      version: 1,
    });
    answer({ items: [disposedRow("err-1", "operator-a")] });
    await seeding;

    expect(store.getDispositionEntry("agv-01", "err-2")?.ignoredBy).toBe("operator-b");
    expect(store.getDispositionEntry("agv-01", "err-1")?.ignoredBy).toBe("operator-a");
  });

  it("replaces the full projection without inheriting the historical list cap", async () => {
    store.applyDisposition("agv-01:gone", {
      claimedBy: null,
      claimedAt: null,
      ignoredBy: "other",
      ignoredAt: null,
      version: 1,
    });
    vi.spyOn(fleetApi, "getAlertDispositions").mockResolvedValue({
      items: Array.from({ length: 10501 }, (_, index) => disposedRow(`err-${index}`, "operator-a")),
    });
    await store.seedDispositions();
    expect(isIgnored("agv-01", "gone")).toBe(false);
    expect(isIgnored("agv-01", "err-10500")).toBe(true);
    expect(store.dispositionsReady).toBe(true);
  });
});

describe("what arrives over the socket", () => {
  /** Bootstraps, then hands back the accepted socket to push frames into. */
  const live = async () => {
    vi.spyOn(fleetApi, "getSnapshot").mockResolvedValue(snapshot([device()]));
    await store.bootstrap();
    return acceptLastSocket();
  };

  it("merges a delta frame into the fleet", async () => {
    const socket = await live();
    socket.deliver({
      type: "fleet.delta",
      payload: { device: device({ deviceName: "AGV 01 新名" }) },
    });

    expect(store.selectedDevice?.deviceName).toBe("AGV 01 新名");
    expect(store.state.lastSource).toBe("mqtt");
  });

  it("accepts a delta whose payload is the device itself", async () => {
    const socket = await live();
    socket.deliver({
      type: "fleet.delta",
      payload: device({ deviceId: "agv-42" }),
    });

    expect(store.sortedDevices.map((item) => item.deviceId)).toEqual(["agv-01", "agv-42"]);
  });

  it("replaces the fleet from a snapshot frame", async () => {
    const socket = await live();
    socket.deliver({
      type: "fleet.snapshot",
      payload: snapshot([device({ deviceId: "agv-99" })]),
    });

    expect(store.sortedDevices.map((item) => item.deviceId)).toEqual(["agv-99"]);
    expect(store.state.lastSource).toBe("ws");
  });

  it("survives a frame it cannot normalize", async () => {
    // One unusable frame must not take the link down with it: the next telemetry
    // message is a second later and is usually fine.
    const socket = await live();
    socket.deliver({ type: "fleet.delta", payload: "nonsense" });

    expect(store.sortedDevices).toHaveLength(1);
    expect(store.state.realtime.linkStatus).toBe("open");
  });

  it("ignores a frame with no type at all", async () => {
    const socket = await live();
    socket.deliver({ payload: { device: device({ deviceId: "agv-42" }) } });

    expect(store.sortedDevices).toHaveLength(1);
  });

  it("announces losing the link, then getting it back — once each", async () => {
    const socket = await live();
    // Fake timers only from here: the bootstrap above resolves on promises, but the
    // reconnect that follows the drop is on the backoff timer.
    vi.useFakeTimers();
    try {
      socket.drop();
      expect(toastMessages()).toContain("实时连接中断，正在自动重连…");

      vi.advanceTimersByTime(1_000);
      acceptLastSocket();
      expect(toastMessages()).toContain("实时连接已恢复");
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reads dispositions once the link is back", async () => {
    const socket = await live();
    const getAlerts = vi.spyOn(fleetApi, "getAlertDispositions").mockResolvedValue({ items: [] });
    vi.useFakeTimers();
    try {
      socket.drop();
      vi.advanceTimersByTime(1_000);
      acceptLastSocket();
    } finally {
      vi.useRealTimers();
    }
    // Dispositions made by others while it was down never arrived as events.
    expect(getAlerts).toHaveBeenCalledWith();
  });

  it("says nothing about a link that was never up", async () => {
    // Otherwise a cold start against a down backend opens with "连接中断",
    // reporting the loss of something the operator never had.
    vi.spyOn(fleetApi, "getSnapshot").mockResolvedValue(snapshot([device()]));
    await store.bootstrap();

    openedSockets.at(-1)?.drop();
    expect(toastMessages()).not.toContain("实时连接中断，正在自动重连…");
  });
});

describe("what the top bar says", () => {
  it("reports the snapshot request while it is in flight", () => {
    store.state.realtime.bootstrapPending = true;
    expect(store.connection).toMatchObject({
      tone: "pending",
      label: "连接中",
    });
  });

  it("reports an unreachable backend as the worst state", () => {
    store.state.realtime.apiReady = false;
    expect(store.connection).toMatchObject({
      tone: "critical",
      label: "后端离线",
    });
  });

  it("separates a live link from one that is retrying", () => {
    // The distinction is the point: the API answering while the socket is down
    // means the page is showing stale data, not that nothing works.
    store.state.realtime.apiReady = true;
    store.state.realtime.linkStatus = "open";
    expect(store.connection).toMatchObject({ tone: "ok", label: "实时" });

    store.state.realtime.linkStatus = "reconnecting";
    store.state.realtime.reconnectAttempts = 3;
    expect(store.connection.tone).toBe("warning");
    expect(store.connection.detail).toContain("第 3 次");
  });

  it("does not call a first connection a reconnection", () => {
    // FIXED: every cold start spent the socket's opening moments claiming 重连中,
    // announcing a failure that had not happened. Found by the first test that
    // rendered the indicator against a socket which had not opened yet.
    store.state.realtime.apiReady = true;
    store.state.realtime.linkStatus = "connecting";

    expect(store.connection).toMatchObject({
      tone: "pending",
      label: "连接中",
    });
  });
});

describe("scene definitions", () => {
  it("does not ask again for a scene the backend could not find, frame after frame", async () => {
    // One undefined scene used to cost a request per frame and burn the API rate limit.
    const getScene = vi.spyOn(fleetApi, "getScene").mockRejectedValue(new Error("scene_not_found"));
    store.ingestPayload(snapshot([device({ scene_id: "ghost" })]), "api");
    await flushMicrotasks();
    for (let frame = 0; frame < 20; frame += 1) {
      store.ingestPayload(device({ scene_id: "ghost", fusion_loc: { x: frame, y: 0 } }), "mqtt");
      await flushMicrotasks();
    }
    expect(getScene).toHaveBeenCalledTimes(1);
  });

  it("replaces the definitions on reload instead of merging over them", async () => {
    vi.spyOn(fleetApi, "getScenes")
      .mockResolvedValueOnce({
        items: [
          {
            sceneId: "yard",
            resolution: 0.05,
            width: 10,
            height: 10,
            imageUrl: "/scene-maps/yard/old.svg",
          },
          { sceneId: "gone", resolution: 0.05, width: 10, height: 10 },
        ],
      })
      .mockResolvedValueOnce({
        items: [{ sceneId: "yard", resolution: 0.05, width: 10, height: 10 }],
      });
    await store.loadSceneCatalog();
    expect(store.getSceneDefinition("yard")?.imageUrl).toBe("/scene-maps/yard/old.svg");

    await store.loadSceneCatalog();
    expect(store.getSceneDefinition("yard")?.imageUrl).toBeUndefined();
    expect(store.getSceneDefinition("gone")).toBeNull();
  });
});

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));
