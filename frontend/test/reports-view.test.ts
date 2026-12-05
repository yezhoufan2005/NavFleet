import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import {
  DOMWrapper,
  enableAutoUnmount,
  flushPromises,
  mount,
  type VueWrapper,
} from "@vue/test-utils";
import { fleetApi } from "@/lib/fleet";
import {
  emptyAlertStatsReport,
  emptyDurationBuckets,
  type AlertStatsReport,
  type AvailabilityReport,
} from "@navfleet/shared";
import ReportsView from "@/views/ReportsView.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import TopNSelect from "@/components/charts/TopNSelect.vue";
import CategoryBarChart from "@/components/charts/CategoryBarChart.vue";
import { __resetAuth, useAuth } from "@/composables/useAuth";
import { useFleetStore } from "@/stores/fleet";

enableAutoUnmount(afterEach);

vi.mock("@/components/charts/categoryBarOption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/charts/categoryBarOption")>();
  return {
    ...actual,
    echarts: {
      init: () => ({ setOption: vi.fn(), on: vi.fn(), resize: vi.fn(), dispose: vi.fn() }),
    },
  };
});
vi.mock("@/components/charts/pieOption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/charts/pieOption")>();
  return {
    ...actual,
    echarts: {
      init: () => ({ setOption: vi.fn(), on: vi.fn(), resize: vi.fn(), dispose: vi.fn() }),
    },
  };
});

// Charts need a canvas jsdom lacks; stub them and assert the view feeds them the right data.
const lineStub = {
  props: ["series", "label"],
  template: '<div class="line-stub" :data-label="label" :data-series="series.length" />',
};
const barStub = {
  props: ["data", "label"],
  template: '<div class="bar-stub" :data-label="label" :data-count="data.length" />',
};

const pieStub = {
  props: { data: Array, label: String, rose: Boolean },
  template:
    '<div class="pie-stub" :data-label="label" :data-rose="String(rose)" :data-count="data.length" />',
};
const stackStub = {
  props: { categories: Array, series: Array, label: String, tableView: Boolean },
  template:
    '<div class="stack-stub" :data-label="label" :data-categories="categories.join(\'|\')" :data-series="series.map((s) => s.name + \':\' + s.data.join(\',\')).join(\';\')"><div v-if="tableView" class="data-table-stub">数据表</div></div>',
};
/** The three 消息分析 charts, by accessible label. */
const alertChartLabels = (wrapper: {
  findAll: (s: string) => { attributes: (n: string) => string | undefined }[];
}) =>
  [
    ...wrapper.findAll(".bar-stub"),
    ...wrapper.findAll(".stack-stub"),
    ...wrapper.findAll(".pie-stub"),
  ]
    .map((node) => node.attributes("data-label"))
    .filter((label) => label !== undefined);

const availabilityReport = (patch: Partial<AvailabilityReport> = {}): AvailabilityReport => ({
  bucket: "day",
  available: true,
  devices: [
    {
      deviceId: "agv-01",
      buckets: [
        {
          bucketStart: "2026-09-01T00:00:00.000Z",
          onlineSamples: 9,
          totalSamples: 10,
          onlineSeconds: 9,
          spanSeconds: 10,
          onlineRatio: 0.9,
          socMean: 80,
          socMin: 60,
        },
        {
          bucketStart: "2026-09-02T00:00:00.000Z",
          onlineSamples: 10,
          totalSamples: 10,
          onlineSeconds: 10,
          spanSeconds: 10,
          onlineRatio: 1.0,
          socMean: 78,
          socMin: 70,
        },
      ],
    },
  ],
  ...patch,
});

const alertStatsReport = (patch: Partial<AlertStatsReport> = {}): AlertStatsReport => ({
  total: 4,
  bySeverity: { critical: 1, warning: 2, notice: 1 },
  topDevices: [{ deviceId: "agv-01", count: 4 }],
  daily: [{ day: "2026-09-01", count: 4, claimed: 2, ignored: 1, autoRecovered: 1 }],
  topTypes: [
    {
      title: "提示报码",
      code: 1301,
      detail: "正在充电",
      severity: "notice",
      count: 3,
    },
    {
      title: "低电量预警",
      code: null,
      detail: "",
      severity: "warning",
      count: 1,
    },
  ],
  durationBuckets: emptyDurationBuckets(),
  claimRate: 0.5,
  ignoreRate: 0.25,
  autoRecoverRate: 0.25,
  duration: { count: 2, meanMs: 90000, p50Ms: 90000 },
  available: true,
  ...patch,
});

let router: Router;

const mountView = async (query = "", realCharts = false) => {
  setActivePinia(createPinia());
  // Seed one device so nameOf/deviceOptions resolve a real name rather than the bare id.
  useFleetStore().ingestPayload(
    {
      fleetName: "示范车队",
      topicPattern: "/fleet/{deviceId}/vehicle_info",
      devices: [{ deviceId: "agv-01", deviceName: "A01 巡检车" }],
    },
    "api",
  );
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/reports", component: ReportsView },
      { path: "/system", component: { template: "<i />" } },
    ],
  });
  await router.push(`/reports${query}`);
  await router.isReady();
  const wrapper = mount(ReportsView, {
    attachTo: document.body,
    global: {
      plugins: [router],
      stubs: {
        TimeSeriesChart: lineStub,
        ...(realCharts
          ? {}
          : {
              CategoryBarChart: barStub,
              StackedBarChart: stackStub,
              PieChart: pieStub,
            }),
      },
    },
  });
  await flushPromises();
  return wrapper;
};

const mockAvailability = () => vi.spyOn(fleetApi, "getAvailabilityReport");
const mockAlerts = () => vi.spyOn(fleetApi, "getAlertStatsReport");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-02T12:00:00"));
  vi.spyOn(fleetApi, "getAvailabilityReport").mockResolvedValue(availabilityReport());
  vi.spyOn(fleetApi, "getAlertStatsReport").mockResolvedValue(alertStatsReport());
});

afterEach(() => {
  __resetAuth();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const button = (wrapper: VueWrapper, label: string) => {
  const match = wrapper.findAll("button").find((candidate) => candidate.text() === label);
  if (!match) throw new Error(`Button not found: ${label}`);
  return match;
};
const openExports = async (wrapper: VueWrapper) => {
  const trigger = wrapper.get('button[aria-haspopup="menu"]');
  if (trigger.attributes("aria-expanded") !== "true") {
    await trigger.trigger("keydown", { key: "Enter" });
    await flushPromises();
  }
  const menu = document.getElementById(trigger.attributes("aria-controls") ?? "");
  if (!menu) throw new Error("Export menu did not open");
  return new DOMWrapper(menu);
};
const exportItem = (menu: Awaited<ReturnType<typeof openExports>>, label: string) => {
  const match = menu.findAll('[role="menuitem"]').find((item) => item.text() === label);
  if (!match) throw new Error(`Export item not found: ${label}`);
  return match;
};
const messageTotal = (wrapper: VueWrapper) => {
  const tile = wrapper
    .findAll("dl > div")
    .find((entry) => entry.get("dt").text().includes("消息总数"));
  if (!tile) throw new Error("Message total not found");
  return tile.get("dd").text();
};
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("报表 状态与内容", () => {
  it("一个报表失败不拖垮另一个：在线率报错，消息照常出图", async () => {
    // Availability 504s while alerts succeed. Decoupled fetches mean the alert charts still
    // render and the error is scoped to the availability section — the page is not blanked.
    vi.spyOn(fleetApi, "getAvailabilityReport").mockRejectedValue(new Error("HTTP 503"));
    const wrapper = await mountView();
    expect(wrapper.text()).toContain("在线率报表加载失败");
    // The backend's code is not shown to the operator.
    expect(wrapper.text()).not.toContain("HTTP 503");
    // The three message charts still rendered from the alert report that did come back.
    expect(alertChartLabels(wrapper)).toHaveLength(3);
  });

  it.each([
    { capability: "alerts:ack", canSeeSystem: false },
    { capability: "reports:write", canSeeSystem: true },
  ] as const)(
    "没有历史时仍按路由能力 $capability 控制系统状态链接",
    async ({ capability, canSeeSystem }) => {
      useAuth().state.capabilities = [capability];
      mockAvailability().mockResolvedValue(availabilityReport({ devices: [], available: false }));
      mockAlerts().mockResolvedValue(emptyAlertStatsReport(false));
      const wrapper = await mountView();

      expect(wrapper.text()).toContain("暂无历史可聚合");
      expect(wrapper.find('a[href="/system"]').exists()).toBe(canSeeSystem);
    },
  );

  it("消息等待、失败和不可用都显示占位符，成功确认空结果才显示零", async () => {
    const pending = deferred<AlertStatsReport>();
    const alerts = mockAlerts().mockReturnValueOnce(pending.promise);
    const wrapper = await mountView();
    const messages = wrapper.get('[role="region"][aria-labelledby="alerts-heading"]');
    expect(messages.find("[data-loading]").exists()).toBe(true);
    expect(messages.text()).not.toContain("该时间段没有消息");
    expect(messageTotal(wrapper)).toBe("--");
    expect(wrapper.findAll(".line-stub")).toHaveLength(2);
    const menu = await openExports(wrapper);
    expect(exportItem(menu, "导出在线率").attributes("aria-disabled")).toBeUndefined();
    expect(exportItem(menu, "导出消息").attributes("aria-disabled")).toBe("true");

    pending.resolve(emptyAlertStatsReport(false));
    await flushPromises();
    expect(messages.text()).toContain("暂无历史消息可聚合");
    expect(messageTotal(wrapper)).toBe("--");

    alerts.mockRejectedValueOnce(new Error("HTTP 503"));
    await button(wrapper, "刷新").trigger("click");
    await flushPromises();
    expect(messages.get('[role="alert"]').text()).toContain("消息报表加载失败");
    expect(messageTotal(wrapper)).toBe("--");

    alerts.mockResolvedValueOnce(emptyAlertStatsReport(true));
    await button(wrapper, "重试消息报表").trigger("click");
    await flushPromises();
    expect(messages.text()).toContain("该时间段没有消息");
    expect(messageTotal(wrapper)).toBe("0");
    expect(exportItem(menu, "导出消息").attributes("aria-disabled")).toBe("true");
  });

  it("消息完成时在线率仍独立加载，确认无样本后才显示空态", async () => {
    const pending = deferred<AvailabilityReport>();
    mockAvailability().mockReturnValueOnce(pending.promise);
    const wrapper = await mountView();
    const telemetry = wrapper.get('[role="region"][aria-labelledby="avail-heading"]');
    expect(telemetry.find("[data-loading]").exists()).toBe(true);
    expect(telemetry.text()).not.toContain("该时间段没有遥测样本");
    expect(messageTotal(wrapper)).toBe("4");
    const menu = await openExports(wrapper);
    expect(exportItem(menu, "导出在线率").attributes("aria-disabled")).toBe("true");
    expect(exportItem(menu, "导出消息").attributes("aria-disabled")).toBeUndefined();

    pending.resolve(availabilityReport({ devices: [] }));
    await flushPromises();
    expect(telemetry.text()).toContain("该时间段没有遥测样本");
    expect(exportItem(menu, "导出在线率").attributes("aria-disabled")).toBe("true");
  });

  it("同一查询刷新期间保留结果，失败后标明旧结果并分别重试", async () => {
    const availability = mockAvailability();
    const alerts = mockAlerts();
    const wrapper = await mountView();
    const pending = deferred<AlertStatsReport>();
    alerts.mockReturnValueOnce(pending.promise);
    availability.mockRejectedValueOnce(new Error("HTTP 503"));
    vi.setSystemTime(new Date("2026-09-03T12:00:00"));
    await button(wrapper, "刷新").trigger("click");
    await flushPromises();
    expect(availability.mock.calls[1]).toEqual(availability.mock.calls[0]);
    expect(alerts.mock.calls[1]).toEqual(alerts.mock.calls[0]);
    expect(wrapper.text()).toContain("95.0%");
    expect(wrapper.text()).toContain("当前显示上次查询结果");
    expect(wrapper.findAll(".line-stub")).toHaveLength(2);
    expect(wrapper.find("details").exists()).toBe(true);
    expect(messageTotal(wrapper)).toBe("4");
    expect(
      wrapper.get('[role="region"][aria-labelledby="alerts-heading"]').attributes("aria-busy"),
    ).toBe("true");
    const menu = await openExports(wrapper);
    expect(exportItem(menu, "导出在线率").attributes("aria-disabled")).toBe("true");
    expect(exportItem(menu, "导出消息").attributes("aria-disabled")).toBe("true");

    await button(wrapper, "重试在线率报表").trigger("click");
    await flushPromises();
    expect(alerts).toHaveBeenCalledTimes(2);
    expect(
      wrapper.find('[role="region"][aria-labelledby="avail-heading"] [role="alert"]').exists(),
    ).toBe(false);
    expect(exportItem(menu, "导出在线率").attributes("aria-disabled")).toBeUndefined();

    pending.resolve(alertStatsReport({ total: 8 }));
    await flushPromises();
    expect(messageTotal(wrapper)).toBe("8");
    expect(exportItem(menu, "导出消息").attributes("aria-disabled")).toBeUndefined();
  });

  it.each([
    { filter: "设备", query: { device: "agv-01" } },
    { filter: "时间与粒度", query: { range: "7d" } },
  ])("切换$filter 后立即隐藏两份旧结果，并忽略后来返回的旧请求", async ({ query }) => {
    const availability = mockAvailability();
    const alerts = mockAlerts();
    const wrapper = await mountView();
    const oldAvailability = deferred<AvailabilityReport>();
    const oldAlerts = deferred<AlertStatsReport>();
    const nextAvailability = deferred<AvailabilityReport>();
    availability
      .mockReturnValueOnce(oldAvailability.promise)
      .mockReturnValueOnce(nextAvailability.promise);
    alerts.mockReturnValueOnce(oldAlerts.promise).mockRejectedValueOnce(new Error("HTTP 503"));
    await button(wrapper, "刷新").trigger("click");
    await router.replace({ query });
    await flushPromises();

    expect(wrapper.text()).not.toContain("95.0%");
    expect(wrapper.text()).not.toContain("当前显示上次查询结果");
    expect(wrapper.findAll(".line-stub")).toHaveLength(0);
    expect(alertChartLabels(wrapper)).toEqual([]);
    expect(messageTotal(wrapper)).toBe("--");
    const menu = await openExports(wrapper);
    expect(exportItem(menu, "导出电量").attributes("aria-disabled")).toBe("true");
    expect(exportItem(menu, "导出消息").attributes("aria-disabled")).toBe("true");

    nextAvailability.resolve(availabilityReport({ devices: [] }));
    await flushPromises();
    oldAvailability.resolve(availabilityReport());
    oldAlerts.resolve(alertStatsReport());
    await flushPromises();
    expect(wrapper.text()).toContain("该时间段没有遥测样本");
    expect(wrapper.text()).toContain("消息报表加载失败");
    expect(wrapper.findAll(".line-stub")).toHaveLength(0);
    expect(messageTotal(wrapper)).toBe("--");
  });

  it("渲染 KPI 带、时序图与告警柱图", async () => {
    const wrapper = await mountView();

    // KPI band: fleet online = 19/20 = 95.0%, weighted soc = (80*10+78*10)/20 = 79.0%.
    expect(wrapper.text()).toContain("平均在线率");
    expect(wrapper.text()).toContain("95.0%");
    expect(wrapper.text()).toContain("79.0%");
    // 认领率 0.5 → 50%，忽略率/自动恢复率 0.25 → 25%；消息总数 4。
    expect(wrapper.text()).toContain("认领率");
    expect(wrapper.text()).toContain("50%");
    expect(wrapper.text()).toContain("忽略率");
    expect(wrapper.text()).toContain("自动恢复率");
    expect(wrapper.text()).toContain("25%");

    // Two time-series (online + battery) and the three 消息分析 charts.
    expect(wrapper.findAll(".line-stub")).toHaveLength(2);
    expect(alertChartLabels(wrapper).sort()).toEqual(
      ["处置趋势", "处置时长分布", "高频消息类型"].sort(),
    );
  });

  it("导出 CSV 时生成一个带 BOM 的 Blob 并触发下载", async () => {
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stub");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    const wrapper = await mountView();
    await exportItem(await openExports(wrapper), "导出在线率").trigger("click");

    expect(createUrl).toHaveBeenCalledOnce();
    expect(createUrl.mock.calls[0]![0]).toBeInstanceOf(Blob);
    expect(click).toHaveBeenCalledOnce();
    expect((click.mock.contexts[0] as HTMLAnchorElement | undefined)?.download).toBe(
      "navfleet-在线率-12h.csv",
    );
  });

  it("导出详情·导出电量 生成一份电量 CSV 下载", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stub");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    const wrapper = await mountView();
    await exportItem(await openExports(wrapper), "导出电量").trigger("click");

    expect((click.mock.contexts[0] as HTMLAnchorElement | undefined)?.download).toBe(
      "navfleet-电量-12h.csv",
    );
  });

  it("names a custom-range export after its dates, not the preset it fell back to", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stub");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    const wrapper = await mountView("?from=2026-10-01&to=2026-10-15");
    await exportItem(await openExports(wrapper), "导出在线率").trigger("click");
    expect((click.mock.contexts[0] as HTMLAnchorElement | undefined)?.download).toBe(
      "navfleet-在线率-2026-10-01_2026-10-15.csv",
    );
  });

  it("splits each day into its disposition mix, with 未处置 as the remainder", async () => {
    const wrapper = await mountView();
    const trend = wrapper.get('.stack-stub[data-label="处置趋势"]');
    // Fixture day: 4 messages = 2 claimed + 1 ignored + 1 auto-recovered + 0 pending.
    expect(trend.attributes("data-categories")).toBe("09-01");
    expect(trend.attributes("data-series")).toBe("已认领:2;已忽略:1;自动恢复:1;未处置:0");
  });

  it("opens 处置时长分布 on the rose pie and toggles only between pie and bar", async () => {
    const wrapper = await mountView();
    const pie = wrapper.get('.pie-stub[data-label="处置时长分布"]');
    expect(pie.attributes("data-rose")).toBe("true");
    expect(pie.attributes("data-count")).toBe("4");
    expect(wrapper.findAll("button").some((button) => button.text() === "数据表")).toBe(false);
    await button(wrapper, "柱状图").trigger("click");
    expect(wrapper.find('.pie-stub[data-label="处置时长分布"]').exists()).toBe(false);
    expect(wrapper.find('.stack-stub[data-label="处置时长分布"]').exists()).toBe(true);
    await button(wrapper, "饼图").trigger("click");
    expect(wrapper.find('.pie-stub[data-label="处置时长分布"]').exists()).toBe(true);
  });

  it("neither duration branch exposes or announces a table, while standalone bars retain theirs", async () => {
    const wrapper = await mountView("", true);
    const pie = wrapper.get('[data-testid="pie-surface"]');
    const card = pie.element.closest(".p-4")!;
    const region = new DOMWrapper(card);
    expect(pie.attributes("aria-label")).toBe("处置时长分布（玫瑰图）");
    expect(region.findAll("button").map((button) => button.text())).toEqual(["柱状图"]);
    expect(region.find("table").exists()).toBe(false);
    await region.get("button").trigger("click");
    expect(region.get('[data-testid="stacked-bar-surface"]').attributes("aria-label")).toBe(
      "处置时长分布（堆叠柱状图）",
    );
    expect(region.findAll("button").map((button) => button.text())).toEqual(["饼图"]);
    expect(region.find("table").exists()).toBe(false);
    expect(wrapper.get('[data-testid="bar-surface"]').attributes("aria-label")).toContain(
      "可切换为数据表",
    );
    await button(wrapper, "数据表").trigger("click");
    expect(wrapper.get('[aria-labelledby="alerts-heading"] [data-table-body] caption').text()).toBe(
      "处置趋势",
    );
  });

  it("uses compact refresh/export labels, a right decorative SVG and the existing keyboard export menu", async () => {
    const wrapper = await mountView();
    const refresh = button(wrapper, "刷新");
    expect(refresh.get("svg").attributes("aria-hidden")).toBe("true");
    expect(refresh.element.lastElementChild?.tagName.toLowerCase()).toBe("svg");
    expect(wrapper.get('button[aria-haspopup="menu"]').text()).toBe("导出 ↗");
    expect(
      exportItem(await openExports(wrapper), "导出在线率").attributes("aria-disabled"),
    ).toBeUndefined();
  });

  it("keeps long message-type Top 5/10/20/all changes within the same ranking viewport", async () => {
    mockAlerts().mockResolvedValue(
      alertStatsReport({
        topTypes: Array.from({ length: 32 }, (_, index) => ({
          title: "消息类型".repeat(12) + index,
          code: null,
          detail: "",
          severity: "warning",
          count: 32 - index,
        })),
      }),
    );
    const wrapper = await mountView("", true);
    const ranking = wrapper.findComponent(CategoryBarChart);
    const selector = ranking.findComponent(TopNSelect);
    for (const n of [5, 10, 20, Infinity]) {
      selector.vm.$emit("update:modelValue", n);
      await flushPromises();
      const count = Math.min(n, 32);
      expect(ranking.props("data")).toHaveLength(count);
      const surface = ranking.get('[data-testid="bar-surface"]');
      expect(surface.attributes("style")).toContain(
        `height: ${Math.max(240, 12 + count * 32 + 28)}px`,
      );
      expect(surface.element.parentElement?.style.height).toBe("240px");
      expect(ranking.get("figcaption > div").classes()).toContain("min-w-0");
      const actions = ranking.get("figcaption > div > div");
      expect(actions.classes()).toContain("shrink-0");
      expect(actions.get('[role="combobox"]').text()).toBe(
        Number.isFinite(n) ? `Top ${n}` : "全部",
      );
    }
  });

  it("lists the message types it was given", async () => {
    const wrapper = await mountView();
    const types = wrapper.get('.bar-stub[data-label="高频消息类型"]');
    expect(types.attributes("data-count")).toBe("2");
  });

  it("切换时间范围会带新窗口重新取数", async () => {
    const avail = vi
      .spyOn(fleetApi, "getAvailabilityReport")
      .mockResolvedValue(availabilityReport());
    const wrapper = await mountView();
    const firstFrom = avail.mock.calls[0]![0]!.from;

    const button = wrapper.findAll("button").find((candidate) => candidate.text() === "近 7 天");
    await button!.trigger("click");
    await flushPromises();

    // A refetch happened, and the 7-day window starts earlier than the default 12-hour one.
    expect(avail.mock.calls.length).toBeGreaterThan(1);
    const lastFrom = avail.mock.calls.at(-1)![0]!.from;
    expect(Date.parse(lastFrom!)).toBeLessThan(Date.parse(firstFrom!));
  });

  it("自定义起止日期接管预设并带该窗口取数", async () => {
    const avail = vi
      .spyOn(fleetApi, "getAvailabilityReport")
      .mockResolvedValue(availabilityReport());
    // A custom window in the URL: the fetch must use those dates, not a preset window.
    const wrapper = await mountView("?from=2026-03-01&to=2026-03-03");

    const call = avail.mock.calls.at(-1)![0]!;
    expect(call.from).toBe(new Date("2026-03-01T00:00:00").toISOString());
    expect(call.to).toBe(new Date("2026-03-03T23:59:59.999").toISOString());

    // No preset is highlighted while a custom window is in force.
    const pressed = wrapper
      .findAll("button")
      .filter((button) => button.attributes("aria-pressed") === "true")
      .map((button) => button.text());
    expect(pressed).not.toContain("近 12 小时");
  });

  it.each([
    ["?from=2026-03-01", "请选择起始日期和结束日期"],
    ["?from=2026-02-30&to=2026-03-03", "请选择有效的起始日期"],
    ["?from=invalid&to=2026-03-03", "请选择有效的起始日期"],
    ["?from=2026-03-01&to=2026-03-02&to=2026-03-03", "请选择有效的结束日期"],
    ["?from=2026-03-04&to=2026-03-03", "起始日期不能晚于结束日期"],
  ])("无效自定义日期 %s 不查询，选择预设后恢复", async (query, message) => {
    const wrapper = await mountView(query);
    expect(wrapper.get('[role="alert"]').text()).toBe(message);
    expect(wrapper.get('input[type="date"]').attributes("aria-invalid")).toBe("true");
    expect(mockAvailability()).not.toHaveBeenCalled();
    expect(mockAlerts()).not.toHaveBeenCalled();
    expect(exportItem(await openExports(wrapper), "导出在线率").attributes("aria-disabled")).toBe(
      "true",
    );

    await button(wrapper, "近 7 天").trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(mockAvailability()).toHaveBeenCalledOnce();
    expect(mockAlerts()).toHaveBeenCalledOnce();
  });

  it("清空后仍显示输入的日期草稿，补全才重新查询", async () => {
    const wrapper = await mountView("?from=2026-03-01&to=2026-03-03");
    const from = wrapper.get('input[aria-label="自定义起始日期"]');
    await from.setValue("");
    await flushPromises();
    expect(wrapper.text()).toContain("请选择起始日期和结束日期");
    expect(wrapper.findAll(".line-stub")).toHaveLength(0);
    expect(mockAvailability()).toHaveBeenCalledOnce();
    await from.setValue("2026-03-02");
    await flushPromises();
    expect(mockAvailability().mock.lastCall?.[0]?.from).toBe(
      new Date("2026-03-02T00:00:00").toISOString(),
    );
  });

  it("预设也把生效窗口回填到起止输入，而不是留空", async () => {
    // The default window was invisible before — the date inputs sat empty until you typed. On a
    // preset they now show the preset's resolved edges, and the 7-day window spans two dates.
    const wrapper = await mountView("?range=7d");
    const dates = wrapper.findAll('input[type="date"]');
    expect(dates).toHaveLength(2);
    const from = (dates[0]!.element as HTMLInputElement).value;
    const to = (dates[1]!.element as HTMLInputElement).value;
    expect(from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Date.parse(from)).toBeLessThan(Date.parse(to));
  });

  it("粒度随窗口自适应：长自定义区间自动用 month 聚合", async () => {
    const avail = vi
      .spyOn(fleetApi, "getAvailabilityReport")
      .mockResolvedValue(availabilityReport());
    // 粒度 is no longer a user control; a >3-month custom window derives the 「按月」 bucket.
    await mountView("?from=2026-01-01&to=2026-04-30");
    expect(avail.mock.calls.at(-1)![0]!.bucket).toBe("month");
  });

  it("设备多选把选中的若干台拼成一个逗号 deviceId 去取数", async () => {
    const avail = vi
      .spyOn(fleetApi, "getAvailabilityReport")
      .mockResolvedValue(availabilityReport());
    const alerts = vi.spyOn(fleetApi, "getAlertStatsReport").mockResolvedValue(alertStatsReport());
    const wrapper = await mountView();

    // 设备 is a multi-select now; emitting its set should refetch with the ids comma-joined
    // (the single key the backend parses back into a set).
    wrapper.findComponent(UiMultiSelect).vm.$emit("update:modelValue", ["agv-01", "agv-02"]);
    await flushPromises();

    expect(avail.mock.calls.at(-1)![0]!.deviceId).toBe("agv-01,agv-02");
    // The message stats narrow with the same filter — not just the online-rate charts.
    expect(alerts.mock.calls.at(-1)![0]!.deviceId).toBe("agv-01,agv-02");
  });
});
