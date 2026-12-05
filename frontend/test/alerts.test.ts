import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";
import type { Router } from "vue-router";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi, ApiError } from "@/lib/fleet";
import { capabilitiesForRole, type UserRole, type AlertDispositionPayload } from "@navfleet/shared";
import AlertsView from "@/views/AlertsView.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import NotificationHost from "@/components/NotificationHost.vue";
import { useFleetStore } from "@/stores/fleet";
import { useAuth, __resetAuth } from "@/composables/useAuth";
import { useNotifications, __resetNotifications } from "@/composables/useNotifications";

/**
 * The alert centre. Most of these cover the task-flow audit's list — the things that were
 * missing rather than wrong: filter state in the URL, a toggle that says it is one,
 * an empty state that is announced, and a row that reaches the vehicle.
 *
 * Disposition is server-backed: the disposition writes are mocked, the handling controls are
 * operator+ only, and the overlay the view reads lives in the fleet store (seeded from the
 * backend, kept live through WebSocket events). These tests sign in as `operator` by default so
 * the control is present; the viewer case has its own test.
 */
enableAutoUnmount(afterEach);

const code = (value: number, info: string) => ({
  code: value,
  info,
  stamp: null,
});

const device = (patch: Record<string, unknown> = {}) => ({
  deviceId: "agv-01",
  deviceName: "A01 巡检车",
  online: true,
  ...patch,
});

let store: ReturnType<typeof useFleetStore>;
let router: Router;
/** Captured so an assertion reads the spy variable, not `fleetApi.ignoreAlert` unbound. */
let ackSpy: ReturnType<typeof vi.spyOn>;
let claimSpy: ReturnType<typeof vi.spyOn>;

/** A disposition payload for the action mocks; override per state. */
const payload = (over: Partial<AlertDispositionPayload> = {}): AlertDispositionPayload => ({
  deviceId: "agv-01",
  alertId: "err-1",
  version: 1,
  disposition: "ignored",
  claimedBy: null,
  claimedAt: null,
  ignoredBy: "op",
  ignoredAt: "2026-01-01T00:00:00.000Z",
  ignoreReason: null,
  ...over,
});
const dispoPayload = (): AlertDispositionPayload => payload();
const investigatingPayload = (): AlertDispositionPayload =>
  payload({
    disposition: "investigating",
    claimedBy: "op",
    claimedAt: "2026-01-01T00:00:00.000Z",
    ignoredBy: null,
    ignoredAt: null,
  });
const unhandledPayload = (): AlertDispositionPayload =>
  payload({
    disposition: "unhandled",
    version: 2,
    claimedBy: null,
    claimedAt: null,
    ignoredBy: null,
    ignoredAt: null,
  });

/** Click a segment of the 处置 filter by its visible label. The control is a `UiSegmented`
 *  (role="group", buttons carry aria-pressed), shared with 报表's 范围. */
const segment = (wrapper: AlertsWrapper, label: string) =>
  wrapper
    .get("[role='group'][aria-label='处置态筛选']")
    .findAll("button")
    .find((b) => b.text() === label)!;

/** Sign in so `canAck` is true (operator+) unless a test asks for another role. */
const signIn = (role: UserRole = "operator"): void => {
  const auth = useAuth();
  auth.state.status = "authenticated";
  auth.state.user = { username: "op", role };
  // Ack visibility is capability-based : seed the role's preset so operator/admin can ack.
  auth.state.capabilities = [...capabilitiesForRole(role)];
};

const mountAlerts = async (query = "") => {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/alerts", component: AlertsView },
      // 消息史 is a sibling route now (information architecture): AlertsView reads live-vs-history off the path.
      { path: "/alerts/history", component: AlertsView },
      { path: "/devices/:deviceId", component: { template: "<i />" } },
    ],
  });
  await router.push(`/alerts${query}`);
  await router.isReady();

  const wrapper = mount(AlertsView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
};

/** The bar now has two `UiMultiSelect`s (严重度 + 设备); pick one by its aria-label. */
type AlertsWrapper = Awaited<ReturnType<typeof mountAlerts>>;
const multiByLabel = (wrapper: AlertsWrapper, label: string) =>
  wrapper
    .findAllComponents(UiMultiSelect)
    .find((component) => component.props("ariaLabel") === label)!;
const deviceSelect = (wrapper: AlertsWrapper) => multiByLabel(wrapper, "设备筛选");
const severitySelect = (wrapper: AlertsWrapper) => multiByLabel(wrapper, "严重度筛选");

/** A fleet whose alerts span all three severities and two vehicles. */
const seedMixed = () =>
  store.ingestPayload(
    {
      fleetName: "示范车队",
      topicPattern: "/fleet/{deviceId}/vehicle_info",
      devices: [
        device({ error_code: code(5102, "路径规划超时") }),
        device({
          deviceId: "agv-02",
          deviceName: "B07 巡检车",
          warning_code: code(2301, "电量偏低"),
        }),
        device({
          deviceId: "agv-03",
          deviceName: "C12 巡检车",
          info_code: code(1101, "定位稳定"),
        }),
      ],
    },
    "api",
  );

/** The critical alert's (deviceId, id) — the row the ack tests act on. */
const criticalRef = (): { deviceId: string; id: string } => {
  const alert = store.groupedAlerts.critical[0]!;
  return { deviceId: alert.deviceId, id: alert.id };
};

beforeEach(() => {
  setActivePinia(createPinia());
  __resetAuth();
  __resetNotifications();
  vi.spyOn(fleetApi, "getScenes").mockResolvedValue({ items: [] });
  vi.spyOn(fleetApi, "getScene").mockRejectedValue(new Error("no scene"));
  // AlertsView seeds the ack overlay from this on mount; default it empty. Tests that care
  // about a pre-existing ack drive the store overlay directly instead.
  vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
  vi.spyOn(fleetApi, "getAlertDispositions").mockImplementation(() =>
    Promise.resolve({
      items: Object.values(store.groupedAlerts)
        .flat()
        .map((alert) => ({
          ...payload({ disposition: "unhandled", ignoredBy: null, ignoredAt: null, version: 0 }),
          deviceId: alert.deviceId,
          alertId: alert.id,
          firstSeenAt: new Date(alert.firstSeenAt).toISOString(),
        })),
    }),
  );
  // Disposition writes succeed by default; tests that need a failure/conflict re-mock.
  ackSpy = vi.spyOn(fleetApi, "ignoreAlert").mockResolvedValue(dispoPayload());
  vi.spyOn(fleetApi, "unignoreAlert").mockResolvedValue(unhandledPayload());
  claimSpy = vi.spyOn(fleetApi, "claimAlert").mockResolvedValue(investigatingPayload());
  vi.spyOn(fleetApi, "releaseAlert").mockResolvedValue(unhandledPayload());
  store = useFleetStore();
  signIn();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the list", () => {
  it("orders worst severity first", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const badges = wrapper.findAll("li").map((row) => row.find("span").text());

    expect(badges).toEqual(["告警", "预警", "提示"]);
  });

  it("says the fleet is quiet, distinctly from an over-filtered list", async () => {
    // Two different situations, and telling them apart is the whole value of the
    // sentence: one means nothing is wrong, the other means look at your filters.
    const empty = await mountAlerts();
    expect(empty.text()).not.toContain("没有活跃消息");
    store.ingestPayload({ devices: [] }, "api");
    await flushPromises();
    expect(empty.find("[role='status']").text()).toContain("没有活跃消息");
    empty.unmount();

    seedMixed();
    const filtered = await mountAlerts("?q=不存在的关键词");
    expect(filtered.find("[role='status']").text()).toContain("没有符合当前筛选条件");
  });

  it("links each row to the vehicle it came from", async () => {
    // Diagnosing an alert used to mean reading the device id and going to find it.
    seedMixed();
    const wrapper = await mountAlerts();

    expect(wrapper.find("a[href='/devices/agv-01']").exists()).toBe(true);
  });

  it("does not claim that disposition is browser-only", async () => {
    // The handling state is server-backed, so the page must not describe it as browser-local.
    seedMixed();
    const wrapper = await mountAlerts();
    expect(wrapper.text()).not.toContain("只保存在本浏览器");
  });
});

describe("filters live in the URL", () => {
  it("reads severity, device, search and page from the query", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?severity=warning");

    expect(wrapper.findAll("li")).toHaveLength(1);
    expect(wrapper.text()).toContain("电量偏低");
  });

  it("writes a filter back so the view can be sent to someone", async () => {
    seedMixed();
    const wrapper = await mountAlerts();

    severitySelect(wrapper).vm.$emit("update:modelValue", ["critical"]);
    await flushPromises();

    expect(router.currentRoute.value.query.severity).toBe("critical");
    expect(wrapper.findAll("li")).toHaveLength(1);
  });

  it("puts both lists back on their first page when a filter changes", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?page=3&hpage=4");
    severitySelect(wrapper).vm.$emit("update:modelValue", ["critical"]);
    await flushPromises();
    expect(router.currentRoute.value.query.page).toBeUndefined();
    expect(router.currentRoute.value.query.hpage).toBeUndefined();
  });

  it("keeps a clean URL for the default view", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?severity=critical");

    severitySelect(wrapper).vm.$emit("update:modelValue", []);
    await flushPromises();

    expect(router.currentRoute.value.query.severity).toBeUndefined();
  });

  it("reflects the active severities in the 严重度 control and narrows to them", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?severity=critical,warning");

    expect(severitySelect(wrapper).props("modelValue")).toEqual(["critical", "warning"]);
    // critical + warning rows survive; the notice one does not.
    expect(wrapper.findAll("li")).toHaveLength(2);
  });

  it("narrows to one vehicle", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?device=agv-02");

    expect(wrapper.findAll("li")).toHaveLength(1);
    expect(wrapper.text()).toContain("B07");
  });

  it("searches title, detail and device together", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?q=C12");

    expect(wrapper.findAll("li")).toHaveLength(1);
  });
});

describe("the controls the template wires up", () => {
  it("filters by the device multi-select", async () => {
    seedMixed();
    const wrapper = await mountAlerts();

    // Driven through the component's own contract rather than a DOM control: the filter is
    // a `UiMultiSelect` now (multi-device), and its panel lives in a portal jsdom cannot open
    // meaningfully. What this case owns is the *wiring* — that the view turns the chosen set
    // into the comma-joined `device` query param — and the component's own toggle/summary
    // behaviour is covered in ui-multi-select.
    deviceSelect(wrapper).vm.$emit("update:modelValue", ["agv-02"]);
    await flushPromises();

    expect(router.currentRoute.value.query.device).toBe("agv-02");
    expect(wrapper.findAll("li")).toHaveLength(1);
  });

  it("joins several picked devices into one query key", async () => {
    seedMixed();
    const wrapper = await mountAlerts();

    deviceSelect(wrapper).vm.$emit("update:modelValue", ["agv-01", "agv-02"]);
    await flushPromises();

    expect(router.currentRoute.value.query.device).toBe("agv-01,agv-02");
    // Both vehicles' alerts survive the filter (critical + warning), nothing else.
    expect(wrapper.findAll("li")).toHaveLength(2);
  });

  it("keeps the filtered vehicle selectable after its alert clears", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?device=agv-02");
    expect(wrapper.findAll("li")).toHaveLength(1);

    // Same device, no warning any more — so it contributes no alert to the option list.
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: [
          device({ error_code: code(5102, "路径规划超时") }),
          device({ deviceId: "agv-02", deviceName: "B07 巡检车" }),
        ],
      },
      "api",
    );
    await flushPromises();

    const select = deviceSelect(wrapper);
    const options = select.props("options");
    expect(options.map((option) => option.value)).toContain("agv-02");
    // The trigger summarises the still-selected device, so it does not look unset.
    expect(select.text()).toContain("B07 巡检车");
  });

  it("narrows the device options to match the other filters (faceted)", async () => {
    // agv-01 critical, agv-02 warning, agv-03 notice. Under 严重度=预警 only the warning
    // vehicle has a matching alert, so the device dropdown offers just that one.
    seedMixed();
    const wrapper = await mountAlerts("?severity=warning");

    const options = deviceSelect(wrapper).props("options");
    expect(options.map((option) => option.value)).toEqual(["agv-02"]);
  });

  it("filters by the search box, committing on Enter", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const box = wrapper.find("input[type='search']");

    await box.setValue("电量");
    await box.trigger("keydown.enter");
    await flushPromises();

    expect(wrapper.findAll("li")).toHaveLength(1);
  });

  it("does not navigate on every keystroke", async () => {
    vi.useFakeTimers();
    try {
      seedMixed();
      const wrapper = await mountAlerts();
      const box = wrapper.find("input[type='search']");

      await box.setValue("电");
      await box.setValue("电量");
      expect((box.element as HTMLInputElement).value).toBe("电量");
      expect(router.currentRoute.value.query.q).toBeUndefined();

      await vi.advanceTimersByTimeAsync(300);
      await flushPromises();

      expect(router.currentRoute.value.query.q).toBe("电量");
      expect(wrapper.findAll("li")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters by the 处置 segment, writing it to the URL", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    // Ignore the first row; under 全部 all three stay visible.
    await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
    await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(3);

    await segment(wrapper, "待处理").trigger("click");
    await flushPromises();

    expect(router.currentRoute.value.query.handling).toBe("unhandled");
    expect(wrapper.findAll("li")).toHaveLength(2);
  });

  it("pages a long list and clamps when a filter shrinks it", async () => {
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: Array.from({ length: 25 }, (_unused, index) =>
          device({
            deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
            deviceName: `车 ${index + 1}`,
            error_code: code(5102, "路径规划超时"),
          }),
        ),
      },
      "api",
    );
    const wrapper = await mountAlerts();
    expect(wrapper.findAll("li")).toHaveLength(10);

    const next = wrapper.findAll("button").find((b) => b.text() === "下一页");
    await next?.trigger("click");
    await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(10);
    expect(wrapper.text()).toContain("第 2 / 3 页");

    const previous = wrapper.findAll("button").find((b) => b.text() === "上一页");
    await previous?.trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query.page).toBeUndefined();
  });

  it("pulls the page number back when a filter leaves it past the end", async () => {
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: Array.from({ length: 25 }, (_unused, index) =>
          device({
            deviceId: `agv-${String(index + 1).padStart(2, "0")}`,
            error_code: code(5102, "路径规划超时"),
          }),
        ),
      },
      "api",
    );
    const wrapper = await mountAlerts("?page=2");
    expect(wrapper.findAll("li")).toHaveLength(10);

    deviceSelect(wrapper).vm.$emit("update:modelValue", ["agv-01"]);
    await flushPromises();

    expect(router.currentRoute.value.query.page).toBeUndefined();
    expect(wrapper.findAll("li")).toHaveLength(1);
  });

  it("ignores a page number that is not one", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?page=abc");
    expect(wrapper.findAll("li")).toHaveLength(3);
  });
});

describe("handling (server-backed)", () => {
  it("ignores a row through its 忽略 button and writes through to the backend", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const row = wrapper.findAll("li")[0]!;
    // An unhandled row offers 我来处理 + 忽略; the ignore button is last.
    const ignore = row.findAll("button").at(-1)!;
    expect(ignore.text()).toContain("忽略");

    const ref = criticalRef();
    await ignore.trigger("click");
    await flushPromises();

    expect(ackSpy).toHaveBeenCalledWith(ref.deviceId, ref.id, undefined, 0, expect.any(String));
    // The row now reads 已忽略 and offers 取消忽略.
    const after = wrapper.findAll("li")[0]!;
    expect(after.text()).toContain("已忽略");
    expect(after.findAll("button").at(-1)!.text()).toContain("取消忽略");
  });

  it("claims a row through its 我来处理 button and shows 处理中", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const claim = wrapper.findAll("li")[0]!.findAll("button")[0]!;
    expect(claim.text()).toContain("我来处理");

    const ref = criticalRef();
    await claim.trigger("click");
    await flushPromises();

    expect(claimSpy).toHaveBeenCalledWith(ref.deviceId, ref.id, 0, expect.any(String));
    const row = wrapper.findAll("li")[0]!;
    expect(row.text()).toContain("处理中");
    expect(row.attributes("data-disposition")).toBe("investigating");
  });

  it("toasts with an undo when a single row is ignored", async () => {
    seedMixed();
    const wrapper = await mountAlerts();

    await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
    await flushPromises();

    const toast = useNotifications().items.at(-1);
    expect(toast?.message).toContain("已忽略 1 条消息");
    expect(toast?.action?.label).toBe("撤销");
  });

  it("the 待处理 segment hides an ignored row; 已忽略 shows only it", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    expect(wrapper.findAll("li")).toHaveLength(3);

    // Ignore the first row — it stays visible (faded) under 全部.
    await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
    await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(3);

    await segment(wrapper, "待处理").trigger("click");
    await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(2);

    await segment(wrapper, "已忽略").trigger("click");
    await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(1);
  });

  it("shows who handled a row", async () => {
    // The whole point of moving off localStorage: the name is the same on every console.
    seedMixed();
    const wrapper = await mountAlerts();
    await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
    await flushPromises();

    expect(wrapper.findAll("li")[0]!.text()).toContain("已忽略 · op");
  });

  it("rolls the row back and warns when the write fails", async () => {
    vi.spyOn(fleetApi, "ignoreAlert").mockRejectedValue(new Error("forbidden"));
    seedMixed();
    const wrapper = await mountAlerts();
    const row = wrapper.findAll("li")[0]!;

    await row.findAll("button").at(-1)!.trigger("click");
    await flushPromises();

    // Back to 待处理 (the optimistic ignore was rolled back) and a permission toast.
    expect(wrapper.findAll("li")[0]!.attributes("data-disposition")).toBe("unhandled");
    expect(useNotifications().items.at(-1)?.message).toContain("权限");
  });

  it("reflects a disposition made on another console", async () => {
    // A cross-console `alert.disposition` lands in the store overlay; the open view follows.
    seedMixed();
    const wrapper = await mountAlerts();
    const ref = criticalRef();

    store.applyDisposition(`${ref.deviceId}:${ref.id}`, {
      claimedBy: null,
      claimedAt: null,
      ignoredBy: "someone-else",
      ignoredAt: "2026-01-01T00:00:00.000Z",
      version: 1,
    });
    await flushPromises();

    const row = wrapper.findAll("li").find((li) => li.attributes("data-disposition") === "ignored");
    expect(row?.text()).toContain("已忽略 · someone-else");
  });

  it.each(["rest", "rollback"] as const)(
    "keeps a newer live release after a stale %s",
    async (completion) => {
      let resolve!: (value: AlertDispositionPayload) => void;
      let reject!: (error: Error) => void;
      vi.spyOn(fleetApi, "ignoreAlert").mockReturnValue(
        new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        }),
      );
      seedMixed();
      const wrapper = await mountAlerts();
      const { deviceId, id } = criticalRef();
      await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
      store.applyDisposition(`${deviceId}:${id}`, unhandledPayload());
      if (completion === "rest") resolve(dispoPayload());
      else reject(new Error("HTTP 503"));
      await flushPromises();

      expect(store.getDisposition(deviceId, id)).toBe("unhandled");
      expect(store.getConfirmedDisposition(deviceId, id)?.version).toBe(2);
    },
  );

  it("skips an undo after another operator changes the same occurrence", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const { deviceId, id } = criticalRef();
    const unignore = vi.spyOn(fleetApi, "unignoreAlert");
    await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
    await flushPromises();
    const undo = useNotifications().items.at(-1)?.action;
    expect(undo?.label).toBe("撤销");
    store.applyDisposition(`${deviceId}:${id}`, {
      ...dispoPayload(),
      version: 3,
      ignoredBy: "other",
    });
    undo!.handler();
    await flushPromises();
    expect(unignore).not.toHaveBeenCalled();
    expect(store.getConfirmedDisposition(deviceId, id)?.ignoredBy).toBe("other");
  });

  it("surfaces a claim conflict as a toast naming who holds it", async () => {
    seedMixed();
    const conflict = Object.assign(new ApiError("already_claimed", 409), {
      data: {
        current: {
          deviceId: criticalRef().deviceId,
          alertId: criticalRef().id,
          version: 2,
          disposition: "investigating",
          claimedBy: "zhaoyun",
          claimedAt: "2026-01-01T00:00:00.000Z",
          ignoredBy: null,
          ignoredAt: null,
          ignoreReason: null,
        },
      },
    });
    vi.spyOn(fleetApi, "claimAlert").mockRejectedValue(conflict);
    const wrapper = await mountAlerts();

    await wrapper.findAll("li")[0]!.findAll("button")[0]!.trigger("click");
    await flushPromises();

    const toast = useNotifications().items.at(-1);
    expect(toast?.type).toBe("warning");
    expect(toast?.message).toContain("zhaoyun");
    // The overlay reconciles to the backend's holder.
    expect(wrapper.findAll("li")[0]!.text()).toContain("处理中 · zhaoyun");
  });

  it("offers an undo after a bulk ignore, and the undo works", async () => {
    seedMixed();
    const wrapper = await mountAlerts();

    const bulk = wrapper.findAll("button").find((button) => button.text().includes("忽略筛选"));
    await bulk?.trigger("click");
    await flushPromises();

    // All three are now ignored (faded), still shown under 全部.
    expect(
      wrapper.findAll("li").every((li) => li.attributes("data-disposition") === "ignored"),
    ).toBe(true);
    const toast = useNotifications().items.at(-1);
    expect(toast?.message).toContain("已忽略 3 条");
    expect(toast?.action?.label).toBe("撤销");

    toast!.action!.handler();
    await flushPromises();
    expect(
      wrapper.findAll("li").every((li) => li.attributes("data-disposition") === "unhandled"),
    ).toBe(true);
  });

  it("sends each alert's disposition version when ignoring the filtered set", async () => {
    seedMixed();
    const [critical, warning, notice] = store.groupedAlerts.critical.concat(
      store.groupedAlerts.warning,
      store.groupedAlerts.notice,
    );
    const wrapper = await mountAlerts();
    store.applyDisposition(`${critical!.deviceId}:${critical!.id}`, {
      claimedBy: "op",
      claimedAt: "2026-01-01T00:00:00.000Z",
      ignoredBy: null,
      ignoredAt: null,
      version: 4,
    });
    store.applyDisposition(`${warning!.deviceId}:${warning!.id}`, {
      claimedBy: "op",
      claimedAt: "2026-01-01T00:00:00.000Z",
      ignoredBy: null,
      ignoredAt: null,
      version: 9,
    });

    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("忽略筛选"))!
      .trigger("click");
    await flushPromises();

    expect(ackSpy).toHaveBeenCalledWith(
      critical!.deviceId,
      critical!.id,
      undefined,
      4,
      expect.any(String),
    );
    expect(ackSpy).toHaveBeenCalledWith(
      warning!.deviceId,
      warning!.id,
      undefined,
      9,
      expect.any(String),
    );
    expect(ackSpy).toHaveBeenCalledWith(
      notice!.deviceId,
      notice!.id,
      undefined,
      0,
      expect.any(String),
    );
  });
  it("collapses a whole-batch ignore failure into a single error toast", async () => {
    // A bulk ignore fans out with `Promise.all`; if the backend is down, every ref fails.
    seedMixed();
    const ignoreAlert = vi.spyOn(fleetApi, "ignoreAlert").mockRejectedValue(new Error("HTTP 503"));
    const wrapper = await mountAlerts();

    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("忽略筛选"))
      ?.trigger("click");
    await flushPromises();

    expect(ignoreAlert.mock.calls.length).toBeGreaterThan(1);
    const errors = useNotifications().items.filter((item) => item.type === "error");
    expect(errors).toHaveLength(1);
  });

  it("hides every handling control from a viewer", async () => {
    __resetAuth();
    signIn("viewer");
    seedMixed();
    const wrapper = await mountAlerts();

    const rowButtons = wrapper.findAll("li")[0]!.findAll("button");
    expect(rowButtons).toHaveLength(0);
    expect(wrapper.findAll("button").some((b) => b.text().includes("忽略筛选"))).toBe(false);
  });
});

describe("the toast's undo button", () => {
  it("runs the action and dismisses itself", async () => {
    const undone = vi.fn();
    const host = mount(NotificationHost);
    useNotifications().notify("已处理 3 条消息", {
      action: { label: "撤销", handler: undone },
    });
    await flushPromises();

    const button = host.findAll("button").find((b) => b.text() === "撤销");
    expect(button).toBeDefined();

    await button!.trigger("click");
    expect(undone).toHaveBeenCalledTimes(1);
    expect(useNotifications().items).toEqual([]);
  });

  it("is absent when the message offers no action", async () => {
    const host = mount(NotificationHost);
    useNotifications().notify("普通提示");
    await flushPromises();

    expect(host.findAll("button").map((b) => b.text())).toEqual(["×"]);
  });
});

describe("what a row says without being read", () => {
  it("carries its severity on the whole row, not only in a badge", async () => {
    seedMixed();
    const wrapper = await mountAlerts();

    expect(wrapper.findAll("li").map((row) => row.attributes("data-severity"))).toEqual([
      "critical",
      "warning",
      "notice",
    ]);
    for (const row of wrapper.findAll("li")) {
      expect(row.classes()).toContain("alert-row");
    }
  });

  it("does not ring the rows of whatever vehicle the store happens to have selected", async () => {
    seedMixed();
    store.selectDevice("agv-02");
    const wrapper = await mountAlerts();

    expect(wrapper.text()).toContain("B07 巡检车");
    expect(wrapper.findAll("li").filter((row) => row.attributes("data-focused"))).toHaveLength(0);
  });

  it("fades an ignored row instead of making it identical", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
    await flushPromises();

    const ignored = wrapper
      .findAll("li")
      .filter((row) => row.attributes("data-disposition") === "ignored");
    expect(ignored).toHaveLength(1);
  });

  it("names where the row came from", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const rows = wrapper.findAll("li");

    // The title names the channel; the source says the vehicle reported it, once, not the
    // channel a second time.
    for (const row of rows.slice(0, 3)) {
      expect(row.text()).toContain("设备报码");
    }
    expect(rows[0]!.text().match(/告警报码/g)).toHaveLength(1);
  });

  it("finds a row by its source, in either form", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?q=" + encodeURIComponent("预警报码"));
    expect(wrapper.findAll("li")).toHaveLength(1);

    const raw = await mountAlerts("?q=warning_code");
    expect(raw.findAll("li")).toHaveLength(1);
  });

  it("shows an unmapped source verbatim rather than hiding it", async () => {
    store.ingestPayload(
      {
        fleetName: "示范车队",
        topicPattern: "/fleet/{deviceId}/vehicle_info",
        devices: [
          {
            deviceId: "agv-01",
            deviceName: "A01",
            online: true,
            alerts: [
              {
                id: "custom-1",
                severity: "warning",
                title: "自定义告警",
                source: "external-scada",
                ts: new Date().toISOString(),
              },
            ],
          },
        ],
      },
      "api",
    );
    const wrapper = await mountAlerts();

    expect(wrapper.text()).toContain("external-scada");
  });
});

describe("acting on more than one row", () => {
  it("ignores the whole filtered set, not just the visible page", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const bulk = wrapper.findAll("button").find((button) => button.text().includes("忽略筛选"));

    expect(bulk?.text()).toContain("3");
  });

  it("respects the filter it says it respects", async () => {
    seedMixed();
    const wrapper = await mountAlerts("?severity=critical");
    const bulk = wrapper.findAll("button").find((button) => button.text().includes("忽略筛选"));

    expect(bulk?.text()).toContain("1");
  });

  it("offers 取消忽略 with a count, and an undo", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("忽略筛选"))!
      .trigger("click");
    await flushPromises();
    __resetNotifications();

    const clear = wrapper.findAll("button").find((button) => button.text().includes("取消忽略"));
    expect(clear?.text()).toContain("3");

    await clear!.trigger("click");
    await flushPromises();

    expect(
      wrapper.findAll("li").every((li) => li.attributes("data-disposition") === "unhandled"),
    ).toBe(true);
    const toast = useNotifications().items.at(-1);
    expect(toast?.message).toContain("已取消忽略 3 条");
    expect(toast?.action?.label).toBe("撤销");
  });

  it("counts the ignored alerts present, not a stale overlay", async () => {
    seedMixed();
    const wrapper = await mountAlerts();

    // Nothing present is ignored yet, so the 取消忽略 control does not appear.
    expect(wrapper.findAll("button").some((b) => b.text().includes("取消忽略"))).toBe(false);
  });

  it("shows the 取消忽略 count once rows are ignored", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    await wrapper.findAll("li")[0]!.findAll("button").at(-1)!.trigger("click");
    await flushPromises();

    const clear = wrapper.findAll("button").find((button) => button.text().includes("取消忽略"));
    expect(clear?.text()).toContain("1");
  });
});

describe("selecting rows to ignore (忽略选中)", () => {
  const selectBoxes = (wrapper: AlertsWrapper) =>
    wrapper
      .findAll("input[type='checkbox']")
      .filter((box) => box.attributes("aria-label")?.startsWith("选择消息"));

  it("ignores only the rows ticked via their checkbox, then clears the selection", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    const ref = criticalRef(); // worst-first, so the first row is the critical one

    await selectBoxes(wrapper)[0]!.setValue(true);
    await flushPromises();

    const confirm = wrapper.findAll("button").find((button) => button.text().includes("忽略选中"));
    expect(confirm?.text()).toContain("1");

    await confirm!.trigger("click");
    await flushPromises();

    // Exactly the ticked occurrence was written, and the button is gone (selection cleared).
    expect(ackSpy).toHaveBeenCalledWith(ref.deviceId, ref.id, undefined, 0, expect.any(String));
    expect(wrapper.findAll("button").some((b) => b.text().includes("忽略选中"))).toBe(false);
  });

  it("shows no select checkbox to a viewer", async () => {
    __resetAuth();
    signIn("viewer");
    seedMixed();
    const wrapper = await mountAlerts();
    expect(selectBoxes(wrapper)).toHaveLength(0);
  });
});

describe("the 消息史 tab", () => {
  it("shows the history panel on the /alerts/history route and hides the live-only controls", async () => {
    const spy = vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
    const wrapper = await mountAlerts();

    // Live tab: the live-only 处置 segmented filter is present.
    expect(wrapper.text()).toContain("处置");

    // The tab is the route now (no toggle button): navigating to /alerts/history folds in the
    // cleared-alert history and drops the live-only control.
    await router.push("/alerts/history");
    await flushPromises();

    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ status: "cleared", limit: 10000 }));
    expect(wrapper.text()).toContain("暂无已清除");
    expect(wrapper.text()).not.toContain("处置");

    await router.push("/alerts");
    await flushPromises();
    expect(wrapper.text()).toContain("处置");
  });

  it("does not cascade the history filters, so the distribution stays whole", async () => {
    // Live cascades (the faceted test above); history must not, or picking one filter would hide
    // severities/devices from the others and skew the distribution charts.
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
    seedMixed();
    const wrapper = await mountAlerts("/history?severity=warning");
    await flushPromises();

    // All three vehicles stay offered despite 严重度=预警 (live would narrow to just agv-02).
    const devices = deviceSelect(wrapper).props("options");
    expect(devices.map((option) => option.value).sort()).toEqual(["agv-01", "agv-02", "agv-03"]);
    // All three severities stay offered too.
    const severities = severitySelect(wrapper).props("options");
    expect(severities.map((option) => option.value)).toEqual(["critical", "warning", "notice"]);
  });

  it("keeps a duplicate date invalid through other filter edits until dates are reset", async () => {
    const alerts = vi.spyOn(fleetApi, "getAlerts");
    const clearedCalls = () => alerts.mock.calls.filter(([query]) => query?.status === "cleared");
    const wrapper = await mountAlerts("/history?from=2026-03-01&from=2026-03-02#logs");
    expect(wrapper.get('[role="alert"]').text()).toBe("请选择有效的起始日期");
    expect(clearedCalls()).toHaveLength(0);

    severitySelect(wrapper).vm.$emit("update:modelValue", ["warning"]);
    await flushPromises();
    expect(router.currentRoute.value.query.from).toEqual(["2026-03-01", "2026-03-02"]);
    expect(clearedCalls()).toHaveLength(0);

    await wrapper
      .findAll("button")
      .find((button) => button.text() === "重置日期")!
      .trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe("/alerts/history?severity=warning#logs");
    expect(clearedCalls()).toEqual([
      [{ status: "cleared", limit: 10000, from: expect.any(String) }],
    ]);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it("在消息史默认把最近 10 天窗口回填到起止输入，而不是留空", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
    const wrapper = await mountAlerts();
    await router.push("/alerts/history");
    await flushPromises();

    const dates = wrapper.findAll('input[type="date"]');
    expect(dates).toHaveLength(2);
    const from = (dates[0]!.element as HTMLInputElement).value;
    const to = (dates[1]!.element as HTMLInputElement).value;
    expect(from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The default window the panel actually queries: the last ~10 days.
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    expect(days).toBeGreaterThanOrEqual(9);
    expect(days).toBeLessThanOrEqual(11);
  });
});

describe("shared ownership guards and trustworthy synchronization", () => {
  const confirmed = (state: "unhandled" | "investigating" | "ignored", version = 4) =>
    payload({
      disposition: state,
      version,
      claimedBy: state === "unhandled" ? null : "owner",
      claimedAt: state === "unhandled" ? null : "2026-01-01T00:00:00.000Z",
      ignoredBy: state === "ignored" ? "ignorer" : null,
      ignoredAt: state === "ignored" ? "2026-01-01T00:01:00.000Z" : null,
    });
  it.each([
    ["owner", "operator", true, false],
    ["other", "operator", true, false],
    ["admin", "admin", true, false],
    ["owner", "viewer", false, false],
    ["owner", "viewer", true, false],
    ["other", "viewer", true, false],
    ["owner", "viewer", true, true],
    ["ignorer", "operator", true, false],
  ] as const)(
    "guards every row action for %s / %s / capability %s / kiosk %s",
    async (username, role, cap, kiosk) => {
      seedMixed();
      const auth = useAuth();
      auth.state.user = { username, role, kiosk };
      auth.state.capabilities = cap ? ["alerts:ack"] : [];
      const wrapper = await mountAlerts();
      const ref = criticalRef();
      const row = () => wrapper.findAll("li")[0]!;
      const allowed = cap && !kiosk;
      expect(
        row()
          .findAll("button")
          .map((button) => button.text()),
      ).toEqual(allowed ? ["我来处理", "忽略"] : []);
      store.applyDisposition(`${ref.deviceId}:${ref.id}`, confirmed("investigating"));
      await flushPromises();
      const claimant = allowed && (username === "owner" || role === "admin");
      expect(
        row()
          .findAll("button")
          .map((button) => button.text()),
      ).toEqual(claimant ? ["释放认领", "忽略"] : []);
      if (allowed)
        expect(row().get('input[type="checkbox"]').attributes("disabled") !== undefined).toBe(
          !claimant,
        );
      store.applyDisposition(`${ref.deviceId}:${ref.id}`, confirmed("ignored", 5));
      await flushPromises();
      const ignorer = allowed && (username === "ignorer" || role === "admin");
      expect(
        row()
          .findAll("button")
          .map((button) => button.text()),
      ).toEqual(ignorer ? ["取消忽略"] : []);
      if (allowed) expect(row().get('input[type="checkbox"]').attributes("disabled")).toBeDefined();
      expect(row().text()).toContain("已忽略 · ignorer");
    },
  );

  it("ignoring an investigation and canceling restores its original claimant and claim time", async () => {
    seedMixed();
    signIn("admin");
    const wrapper = await mountAlerts();
    const { deviceId, id } = criticalRef();
    store.applyDisposition(`${deviceId}:${id}`, confirmed("investigating"));
    vi.spyOn(fleetApi, "ignoreAlert").mockResolvedValue(
      payload({ ...confirmed("ignored", 5), ignoredBy: "op" }),
    );
    const unignore = vi
      .spyOn(fleetApi, "unignoreAlert")
      .mockResolvedValue(confirmed("investigating", 6));
    await flushPromises();
    await wrapper.findAll("li")[0]!.get('button[aria-label^="忽略消息"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll("li")[0]!.text()).toContain("已忽略 · op");
    await wrapper.findAll("li")[0]!.get('button[aria-label^="取消忽略"]').trigger("click");
    await flushPromises();
    expect(unignore).toHaveBeenCalledWith(deviceId, id, 5, expect.any(String));
    expect(store.getConfirmedDisposition(deviceId, id)).toMatchObject({
      claimedBy: "owner",
      claimedAt: "2026-01-01T00:00:00.000Z",
      ignoredBy: null,
      version: 6,
    });
  });

  it("blocks unknown disposition writes while loading or failed, then retries the complete seed", async () => {
    seedMixed();
    let fail!: (reason: Error) => void;
    const seed = vi.spyOn(fleetApi, "getAlertDispositions").mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const fallback = () =>
      Promise.resolve({
        items: Object.values(store.groupedAlerts)
          .flat()
          .map((alert) => ({
            ...payload({ disposition: "unhandled", ignoredBy: null, ignoredAt: null, version: 0 }),
            deviceId: alert.deviceId,
            alertId: alert.id,
            firstSeenAt: new Date(alert.firstSeenAt).toISOString(),
          })),
      });
    const wrapper = await mountAlerts();
    const first = wrapper.findAll("li")[0]!;
    expect(first.text()).not.toContain("待处理");
    expect(first.get('button[aria-label^="我来处理"]').attributes("disabled")).toBeDefined();
    expect(wrapper.find('[aria-label="批量处理消息"]').exists()).toBe(false);
    fail(new Error("offline"));
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("处置同步失败");
    expect(store.dispositionsReady).toBe(false);
    expect(first.get('input[type="checkbox"]').attributes("disabled")).toBeDefined();
    seed.mockImplementation(fallback);
    await wrapper.get('[role="alert"]').get("button").trigger("click");
    await flushPromises();
    expect(store.dispositionsReady).toBe(true);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(
      wrapper.findAll("li")[0]!.get('button[aria-label^="我来处理"]').attributes("disabled"),
    ).toBeUndefined();
    expect(claimSpy).not.toHaveBeenCalled();
  });

  it("names the ignorer, not the retained claimant, in conflict feedback", async () => {
    seedMixed();
    vi.spyOn(fleetApi, "claimAlert").mockRejectedValue(
      new ApiError("conflict", 409, null, [], { current: confirmed("ignored") }),
    );
    const wrapper = await mountAlerts();
    await wrapper.findAll("li")[0]!.get('button[aria-label^="我来处理"]').trigger("click");
    await flushPromises();
    expect(useNotifications().items.at(-1)?.message).toContain("ignorer 忽略");
    expect(useNotifications().items.at(-1)?.message).not.toContain("owner");
  });

  it("cannot undo after losing capability, even when the version remains current", async () => {
    seedMixed();
    const unignore = vi.spyOn(fleetApi, "unignoreAlert");
    const wrapper = await mountAlerts();
    await wrapper.findAll("li")[0]!.get('button[aria-label^="忽略消息"]').trigger("click");
    await flushPromises();
    const undo = useNotifications().items.at(-1)!.action!;
    useAuth().state.capabilities = [];
    undo.handler();
    await flushPromises();
    expect(unignore).not.toHaveBeenCalled();
    expect(useNotifications().items.at(-1)?.message).toContain("无法撤销");
  });
});

describe("filtered cancellation and durable cross-page selection", () => {
  const headerButtons = (wrapper: AlertsWrapper) =>
    wrapper.get('[aria-label="批量处理消息"]').findAll("button");
  const byText = (wrapper: AlertsWrapper, label: string) =>
    wrapper.findAll("button").find((button) => button.text() === label)!;

  it("keeps all three header actions visible and cancels only filtered editable ignored rows across pages", async () => {
    const firstSeenAt = "2026-03-01T08:00:00.000Z";
    store.ingestPayload(
      {
        devices: [
          device({
            alerts: Array.from({ length: 25 }, (_, index) => ({
              id: `row-${String(index).padStart(2, "0")}`,
              title: index < 16 || index === 24 ? `Keep ${index}` : `Outside ${index}`,
              severity: "warning",
              source: "rule-engine",
              ts: firstSeenAt,
              firstSeenAt,
            })),
          }),
        ],
      },
      "api",
    );
    vi.spyOn(fleetApi, "getAlertDispositions").mockResolvedValue({
      items: Array.from({ length: 25 }, (_, index) => ({
        ...payload({
          version: 1,
          ignoredBy: index < 21 ? "op" : index < 24 ? "other" : null,
          ignoredAt: index < 24 ? firstSeenAt : null,
          disposition: index < 24 ? "ignored" : "unhandled",
        }),
        deviceId: "agv-01",
        alertId: `row-${String(index).padStart(2, "0")}`,
        firstSeenAt,
      })),
    });
    const unignore = vi.spyOn(fleetApi, "unignoreAlert").mockImplementation((deviceId, alertId) =>
      Promise.resolve(
        payload({
          deviceId,
          alertId,
          firstSeenAt,
          version: 2,
          disposition: "unhandled",
          ignoredBy: null,
          ignoredAt: null,
        }),
      ),
    );
    const wrapper = await mountAlerts("?q=Keep&page=2");
    const editable = wrapper.findAll("li").find((row) => row.text().includes("Keep 24"))!;
    await editable.get('input[type="checkbox"]').setValue(true);
    await flushPromises();
    expect(headerButtons(wrapper).map((button) => button.text())).toEqual([
      "忽略筛选 1 条",
      "取消忽略 16 条",
      "忽略选中 1 条",
    ]);
    expect(headerButtons(wrapper)[0]!.classes()).toContain("bg-brand");
    expect(wrapper.get('section[aria-label="筛选"]').text()).toContain("已选 1 条");
    expect(wrapper.text()).not.toContain("含其他页");
    await byText(wrapper, "取消忽略 16 条").trigger("click");
    await flushPromises();
    expect(unignore).toHaveBeenCalledTimes(16);
    expect(unignore.mock.calls.every(([, id]) => Number(id.split("-")[1]) < 16)).toBe(true);
    expect(wrapper.get('section[aria-label="筛选"]').text()).toContain("已选 1 条");
    await byText(wrapper, "清理选中").trigger("click");
    await flushPromises();
    expect(wrapper.text()).not.toContain("已选 1 条");
  });

  it("retains eligible failed batch refs without pruning its own optimistic ignores or repeating pending writes", async () => {
    seedMixed();
    const wrapper = await mountAlerts();
    for (const row of wrapper.findAll("li")) await row.get('input[type="checkbox"]').setValue(true);
    let finish!: () => void;
    const ignore = vi.spyOn(fleetApi, "ignoreAlert").mockImplementation(
      (deviceId, alertId) =>
        new Promise((resolve, reject) => {
          if (deviceId === "agv-01") finish = () => resolve(payload({ deviceId, alertId }));
          else if (deviceId === "agv-02") queueMicrotask(() => reject(new Error("unavailable")));
          else queueMicrotask(() => resolve(payload({ deviceId, alertId })));
        }),
    );
    await byText(wrapper, "忽略选中 3 条").trigger("click");
    await flushPromises();
    expect(wrapper.get('section[aria-label="筛选"]').text()).toContain("已选 2 条");
    const pending = wrapper.findAll("li")[0]!.get('input[type="checkbox"]');
    expect(pending.attributes("disabled")).toBeDefined();
    await pending.trigger("change");
    expect(wrapper.get('section[aria-label="筛选"]').text()).toContain("已选 2 条");
    expect(byText(wrapper, "清理选中").attributes("disabled")).toBeDefined();
    finish();
    await flushPromises();
    expect(ignore).toHaveBeenCalledTimes(3);
    expect(wrapper.get('section[aria-label="筛选"]').text()).toContain("已选 1 条");
    expect(byText(wrapper, "忽略选中 1 条")).toBeDefined();
    ignore.mockResolvedValue(payload({ deviceId: "agv-02" }));
    await byText(wrapper, "忽略选中 1 条").trigger("click");
    await flushPromises();
    expect(ignore).toHaveBeenCalledTimes(4);
    expect(wrapper.text()).not.toContain("已选 1 条");
  });

  it.each(["ignored", "claimed", "cleared", "new occurrence", "capability"] as const)(
    "prunes selected refs after confirmed %s changes",
    async (change) => {
      seedMixed();
      const wrapper = await mountAlerts();
      const { deviceId, id } = criticalRef();
      await wrapper.findAll("li")[0]!.get('input[type="checkbox"]').setValue(true);
      if (change === "ignored")
        store.applyDisposition(`${deviceId}:${id}`, payload({ version: 2, ignoredBy: "other" }));
      if (change === "claimed")
        store.applyDisposition(
          `${deviceId}:${id}`,
          payload({
            version: 2,
            disposition: "investigating",
            claimedBy: "other",
            ignoredBy: null,
            ignoredAt: null,
          }),
        );
      if (change === "cleared")
        store.ingestPayload({ ...store.state.devicesById[deviceId], alerts: [] }, "mqtt");
      if (change === "new occurrence") {
        store.ingestPayload(
          {
            ...store.state.devicesById[deviceId],
            alerts: [
              {
                id,
                title: "New occurrence",
                severity: "critical",
                source: "rule-engine",
                ts: "2030-01-01T00:00:00.000Z",
                firstSeenAt: "2030-01-01T00:00:00.000Z",
              },
            ],
          },
          "mqtt",
        );
      }
      if (change === "capability") useAuth().state.capabilities = [];
      await flushPromises();
      expect(wrapper.text()).not.toContain("已选 1 条");
      expect(ackSpy).not.toHaveBeenCalled();
    },
  );
});

describe("occurrence and paging races", () => {
  it("selects across pages and filters, then clears the whole selection", async () => {
    store.ingestPayload(
      {
        devices: Array.from({ length: 12 }, (_, index) =>
          device({
            deviceId: `agv-${String(index).padStart(2, "0")}`,
            error_code: code(5102, "test"),
          }),
        ),
      },
      "api",
    );
    const wrapper = await mountAlerts();
    await wrapper.findAll("li")[0]!.get('input[type="checkbox"]').setValue(true);
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "下一页")!
      .trigger("click");
    await flushPromises();
    await wrapper.findAll("li")[0]!.get('input[type="checkbox"]').setValue(true);
    await flushPromises();
    expect(wrapper.get('section[aria-label="筛选"]').text()).toContain("已选 2 条");
    await router.replace("/alerts?q=not-found");
    await flushPromises();
    expect(wrapper.findAll("li")).toHaveLength(0);
    expect(wrapper.get('[aria-label="批量处理消息"]').text()).toContain("忽略选中 2 条");
    await wrapper
      .findAll("button")
      .find((button) => button.text() === "清理选中")!
      .trigger("click");
    await flushPromises();
    expect(wrapper.text()).not.toContain("已选 2 条");
  });

  it("ignores an old write completion after the signal re-fires under the same key", async () => {
    seedMixed();
    let finish!: (payload: AlertDispositionPayload) => void;
    vi.spyOn(fleetApi, "ignoreAlert").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const wrapper = await mountAlerts();
    const { deviceId, id } = criticalRef();
    await wrapper.findAll("li")[0]!.get('button[aria-label^="忽略消息"]').trigger("click");
    const deviceSnapshot = store.state.devicesById[deviceId]!;
    const newOnset = "2030-01-01T00:00:00.000Z";
    store.ingestPayload(
      { ...deviceSnapshot, alerts: [{ ...deviceSnapshot.alerts[0], firstSeenAt: newOnset }] },
      "mqtt",
    );
    await flushPromises();
    finish(payload({ version: 1, firstSeenAt: "2026-01-01T00:00:00.000Z" }));
    await flushPromises();
    expect(store.getDisposition(deviceId, id)).toBe("unhandled");
    expect(store.getConfirmedDisposition(deviceId, id)?.firstSeenAt).toBe(newOnset);
    expect(store.getConfirmedDisposition(deviceId, id)?.version).toBe(0);
    expect(useNotifications().items.some((item) => item.message === "已忽略 1 条消息")).toBe(false);
  });

  it("never infers a writable unhandled state from an empty seed for a nonempty fleet", async () => {
    seedMixed();
    vi.spyOn(fleetApi, "getAlertDispositions").mockResolvedValue({ items: [] });
    const wrapper = await mountAlerts();
    expect(store.dispositionsReady).toBe(false);
    expect(wrapper.get('[role="alert"]').text()).toContain("尚未同步");
    expect(wrapper.find('[aria-label="批量处理消息"]').exists()).toBe(false);
    expect(
      wrapper.findAll("li")[0]!.get('input[type="checkbox"]').attributes("disabled"),
    ).toBeDefined();
  });
});

describe("conflict feedback follows the latest confirmation", () => {
  it("does not name an old ignorer when a newer live release already won", async () => {
    seedMixed();
    let fail!: (error: ApiError) => void;
    vi.spyOn(fleetApi, "ignoreAlert").mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    const wrapper = await mountAlerts();
    const { deviceId, id } = criticalRef();
    await wrapper.findAll("li")[0]!.get('button[aria-label^="忽略消息"]').trigger("click");
    store.applyDisposition(`${deviceId}:${id}`, unhandledPayload());
    fail(
      new ApiError("conflict", 409, null, [], { current: payload({ ignoredBy: "old-ignorer" }) }),
    );
    await flushPromises();
    expect(store.getDisposition(deviceId, id)).toBe("unhandled");
    expect(useNotifications().items.at(-1)?.message).toBe("消息状态已变化，请确认后重试");
  });
});
