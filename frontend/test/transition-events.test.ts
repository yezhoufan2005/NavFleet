import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { fleetApi } from "@/lib/fleet";

/**
 * The four transition events the backend has always broadcast and nothing consumed:
 * `device.online` / `device.offline` / `alert.created` / `alert.cleared`.
 *
 * The link is mocked so the envelopes can be handed straight to the store's own
 * handler — the transport is tested separately in `realtime.test.ts`, and what needs
 * pinning here is the decision layer: which transitions become a toast, which are
 * deliberately silent, and what happens when a whole fleet transitions at once.
 */

let capturedOnMessage: ((message: unknown) => void) | null = null;

vi.mock("@/lib/realtimeLink", () => ({
  createRealtimeLink: (options: { onMessage: (message: unknown) => void }) => {
    capturedOnMessage = options.onMessage;
    return { connect: () => {}, disconnect: () => {} };
  },
}));

const notified: { message: string; type?: string }[] = [];

vi.mock("@/composables/useNotifications", () => ({
  notify: (message: string, options?: { type?: string }) => {
    notified.push({ message, type: options?.type });
    return notified.length;
  },
  dismissNotification: () => {},
}));

const { useFleetStore } = await import("@/stores/fleet");

const deviceFrame = (
  deviceId: string,
  deviceName: string,
  online = true,
): Record<string, unknown> => ({
  deviceId,
  deviceName,
  online,
  stamp: new Date().toISOString(),
  vehicleInfo: { soc: 80 },
  alerts: [],
});

const send = (type: string, payload: unknown): void => {
  if (!capturedOnMessage) throw new Error("the store never opened a link");
  capturedOnMessage({ type, payload });
};

const messages = (): string[] => notified.map((entry) => entry.message);

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  setActivePinia(createPinia());
  notified.length = 0;
  capturedOnMessage = null;
  const store = useFleetStore();
  vi.spyOn(fleetApi, "getScenes").mockResolvedValue({ items: [] });
  vi.spyOn(fleetApi, "getSnapshot").mockResolvedValue({
    devices: [deviceFrame("agv-a01", "A01 巡检车"), deviceFrame("agv-b07", "B07 巡检车")],
  });
  await store.bootstrap();
  // A fleet to name in the toasts. Sent as a snapshot, which is what a real
  // connection receives first.
  send("fleet.snapshot", {
    devices: [deviceFrame("agv-a01", "A01 巡检车"), deviceFrame("agv-b07", "B07 巡检车")],
  });
  notified.length = 0;
});

describe("transition events", () => {
  it("names the device rather than printing its id", () => {
    send("device.offline", { deviceId: "agv-a01", at: "2026-09-09T00:00:00Z" });
    expect(messages()).toEqual(["A01 巡检车 已离线"]);
  });

  it("says a vehicle went offline once, in the tone of the offline alert", () => {
    // The offline monitor emits both for the same moment: the transition and a critical
    // 设备离线 alert. Two toasts in two tones would be one fact told twice.
    send("device.offline", { deviceId: "agv-a01" });
    send("alert.created", {
      source: "offline-monitor",
      deviceId: "agv-a01",
      alert: { id: "agv-a01-offline", severity: "critical", title: "设备离线" },
    });
    expect(messages()).toEqual(["A01 巡检车 已离线"]);
    expect(notified[0]?.type).toBe("error");

    send("alert.cleared", {
      source: "mqtt",
      deviceId: "agv-a01",
      alertId: "agv-a01-offline",
    });
    send("device.online", { deviceId: "agv-a01" });
    expect(messages()).toEqual(["A01 巡检车 已离线", "A01 巡检车 已恢复在线"]);
  });

  it("falls back to the id for a device it has never seen", () => {
    send("device.offline", { deviceId: "agv-unknown" });
    expect(messages()).toEqual(["agv-unknown 已离线"]);
  });

  it("announces a recovery only for a departure it announced", () => {
    // The backend emits `device.online` for a device's *first* ingest too, so an
    // unpaired recovery is the normal case after a backend restart — not news.
    send("device.online", { deviceId: "agv-a01" });
    expect(messages()).toEqual([]);

    send("device.offline", { deviceId: "agv-a01" });
    send("device.online", { deviceId: "agv-a01" });
    expect(messages()).toEqual(["A01 巡检车 已离线", "A01 巡检车 已恢复在线"]);
  });

  it("raises告警 and 预警 but stays silent for 提示", () => {
    send("alert.created", {
      deviceId: "agv-a01",
      alert: { id: "a-1", severity: "critical", title: "告警报码" },
    });
    send("alert.created", {
      deviceId: "agv-b07",
      alert: { id: "a-2", severity: "warning", title: "低电量预警" },
    });
    // 报码里的提示位在正常运行中就会亮；每条都弹会让提示流变成背景噪声。
    send("alert.created", {
      deviceId: "agv-a01",
      alert: { id: "a-3", severity: "notice", title: "提示报码" },
    });

    expect(messages()).toEqual(["A01 巡检车：告警报码", "B07 巡检车：低电量预警"]);
    expect(notified[0]?.type).toBe("error");
    expect(notified[1]?.type).toBe("warning");
  });

  it("reports a clear only when it reported the onset", () => {
    // The backend's own shape: a clear names the alert by id only (store.emitChangeEvents).
    send("alert.cleared", {
      source: "mqtt",
      deviceId: "agv-a01",
      alertId: "never-seen",
    });
    expect(messages()).toEqual([]);

    send("alert.created", {
      source: "mqtt",
      deviceId: "agv-a01",
      alert: { id: "a-1", severity: "critical", title: "告警报码" },
    });
    send("alert.cleared", {
      source: "mqtt",
      deviceId: "agv-a01",
      alertId: "a-1",
    });
    expect(messages()).toEqual(["A01 巡检车：告警报码", "A01 巡检车：告警报码已解除"]);
  });

  it("collapses a burst into one line instead of a wall of toasts", () => {
    // What a backend restart looks like from here: every device's first frame is a
    // transition, so the events arrive together.
    for (let index = 0; index < 12; index += 1) {
      send("device.offline", { deviceId: `agv-burst-${index}` });
    }

    const summaries = messages().filter((message) => message.includes("车队状态密集变化"));
    expect(summaries).toHaveLength(1);
    // Four individual toasts plus the single summary; the rest are suppressed.
    expect(messages()).toHaveLength(5);
  });

  it("ignores a frame with no device id, and does not mutate state", () => {
    send("device.offline", {});
    send("alert.created", { deviceId: "agv-a01", alert: null });
    expect(messages()).toEqual([]);

    const store = useFleetStore();
    // `fleet.delta` carries the device and arrives first; these events must not be a
    // second path to the same fields.
    expect(store.devices.find((d) => d.deviceId === "agv-a01")?.online).toBe(true);
  });
});

describe("disposition events", () => {
  // These carry no `alert` object and never toast — they only reconcile the overlay so every open
  // console reflects the handling state, the moment any operator does it.
  it("records who handled it, silently", () => {
    const store = useFleetStore();
    send("alert.disposition", {
      deviceId: "agv-a01",
      alertId: "err-1",
      disposition: "ignored",
      ignoredBy: "operator-b",
      ignoredAt: "2026-01-01T00:00:00.000Z",
    });

    expect(store.getDisposition("agv-a01", "err-1")).toBe("ignored");
    expect(store.getDispositionEntry("agv-a01", "err-1")?.ignoredBy).toBe("operator-b");
    // Reconciliation is not a transition, so it says nothing.
    expect(messages()).toEqual([]);
  });

  it("retains the release version when another console returns it to unhandled", () => {
    const store = useFleetStore();
    send("alert.disposition", {
      deviceId: "agv-a01",
      alertId: "err-1",
      disposition: "ignored",
      version: 1,
      ignoredBy: "operator-b",
      ignoredAt: "2026-01-01T00:00:00.000Z",
    });
    expect(store.getDisposition("agv-a01", "err-1")).toBe("ignored");

    send("alert.disposition", {
      deviceId: "agv-a01",
      alertId: "err-1",
      disposition: "unhandled",
      version: 2,
      ignoredBy: null,
      ignoredAt: null,
    });
    expect(store.getDisposition("agv-a01", "err-1")).toBe("unhandled");
    expect(store.getDispositionEntry("agv-a01", "err-1")?.version).toBe(2);
  });

  it("drops the overlay entry when its occurrence clears (a re-fire starts unhandled)", () => {
    const store = useFleetStore();
    send("alert.disposition", {
      deviceId: "agv-a01",
      alertId: "info-1",
      disposition: "ignored",
      ignoredBy: "operator-b",
      ignoredAt: "2026-01-01T00:00:00.000Z",
    });
    expect(store.getDisposition("agv-a01", "info-1")).toBe("ignored");

    // Any severity — 提示 never toasts, but its clear must still close the occurrence.
    send("alert.cleared", {
      source: "mqtt",
      deviceId: "agv-a01",
      alertId: "info-1",
    });
    expect(store.getDisposition("agv-a01", "info-1")).toBe("unhandled");
  });

  it("ignores a disposition frame with no alert id", () => {
    const store = useFleetStore();
    send("alert.disposition", {
      deviceId: "agv-a01",
      ignoredBy: "x",
      ignoredAt: "y",
    });
    expect(store.getDisposition("agv-a01", "err-1")).toBe("unhandled");
  });
});
