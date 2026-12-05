import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { createPinia, setActivePinia } from "pinia";
import { DOMWrapper, enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { __resetAuth, useAuth } from "@/composables/useAuth";
import type { Capability } from "@navfleet/shared";
import { fleetApi, type AlertRecord } from "@/lib/fleet";
import AlertHistoryPanel from "@/components/alerts/AlertHistoryPanel.vue";

/**
 * 消息史面板 — the cleared-alert history + statistics, now the 消息 页 history tab.
 * `fleetApi.getAlerts` is mocked; the charts are stubbed (their option builders are tested in
 * charts.test.ts), so this file owns the panel's own logic: loading/error/empty states, the
 * client-side stats, the URL filters it reads (the shared bar lives in AlertsView), and the
 * server's row-cap notice.
 */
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

// The charts need a canvas; stub them and assert the panel feeds them the right data instead.
const barStub = {
  props: { data: Array, label: String, tableView: Boolean },
  template:
    '<div class="bar-stub" :data-label="label" :data-count="data.length" :data-total="data.reduce((s, d) => s + d.value, 0)"><div v-if="tableView" class="data-table-stub">数据表</div></div>',
};
// 按严重度分布 defaults to the pie; same data shape, so a matching stub lets the data assertions
// read it the same way as the bars.
const pieStub = {
  props: { data: Array, label: String },
  template:
    '<div class="pie-stub" :data-label="label" :data-count="data.length" :data-total="data.reduce((s, d) => s + d.value, 0)" />',
};
// 消息最多的设备 is a severity-stacked Top-N bar (categories + series), a different shape.
const stackStub = {
  props: ["categories", "series", "label"],
  template:
    '<div class="stack-stub" :data-label="label" :data-count="categories.length" :data-series="series.map((s) => s.name).join(\',\')"></div>',
};
// 按时间 is a 星期×小时 heatmap (cells + max), a different shape again.
const heatmapStub = {
  props: ["dates", "cells", "max", "label"],
  template:
    '<div class="heatmap-stub" :data-label="label" :data-count="cells.length" :data-max="max"></div>',
};

const record = (over: Partial<AlertRecord> = {}): AlertRecord => ({
  eventKey: "agv-01:e1",
  deviceId: "agv-01",
  deviceName: "A01 巡检车",
  severity: "warning",
  title: "电量偏低",
  detail: "电量偏低，已提醒",
  firstSeenAt: "2026-03-01T00:00:00.000Z",
  clearedAt: "2026-03-01T01:00:00.000Z",
  ts: "2026-03-01T00:00:00.000Z",
  ignoredBy: null,
  ...over,
});

let router: Router;

const mountPanel = async (query = "", realCharts = false) => {
  setActivePinia(createPinia());
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { template: "<i />" } },
      { path: "/system", component: { template: "<i />" } },
      { path: "/devices/:deviceId", component: { template: "<i />" } },
    ],
  });
  await router.push(`/${query}`);
  await router.isReady();
  const wrapper = mount(AlertHistoryPanel, {
    global: {
      plugins: [router],
      stubs: {
        ...(realCharts
          ? {}
          : {
              CategoryBarChart: barStub,
              PieChart: pieStub,
              StackedBarChart: stackStub,
            }),
        DateHourHeatmap: heatmapStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
};

beforeEach(() => {
  vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [record()] });
});

afterEach(() => {
  __resetAuth();
  vi.restoreAllMocks();
});

describe("the record list pagination (点 5)", () => {
  it("pages the cleared records 10 at a time under its own hpage key", async () => {
    const many = Array.from({ length: 12 }, (_unused, index) =>
      record({ eventKey: `agv-01:e${index}`, title: `记录 ${index}` }),
    );
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: many });
    const wrapper = await mountPanel();

    expect(wrapper.findAll("ul > li")).toHaveLength(10);

    const next = wrapper.findAll("button").find((b) => b.text() === "下一页");
    await next!.trigger("click");
    await flushPromises();

    expect(wrapper.findAll("ul > li")).toHaveLength(2);
    // Its own key so it never fights the live tab's `page` on the same /alerts route tree.
    expect(router.currentRoute.value.query.hpage).toBe("2");
  });
});

describe("the onset window (server-side, )", () => {
  it("passes from/to as day-boundary ISO bounds to the endpoint", async () => {
    const spy = vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
    await mountPanel("?from=2026-03-01&to=2026-03-02");
    // The bar's YYYY-MM-DD is expanded to local day edges (same as ReportsView); asserting with
    // the identical construction keeps this timezone-agnostic.
    expect(spy).toHaveBeenCalledWith({
      status: "cleared",
      from: new Date("2026-03-01T00:00:00").toISOString(),
      to: new Date("2026-03-02T23:59:59.999").toISOString(),
      limit: 10000,
    });
  });

  it("rejects a reversed window and restores the valid selection on back", async () => {
    const alerts = vi.spyOn(fleetApi, "getAlerts");
    const wrapper = await mountPanel("?from=2026-03-01&to=2026-03-02");
    await router.push("/?from=2026-03-03&to=2026-03-02");
    await flushPromises();

    expect(alerts).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[role="alert"]').text()).toBe("起始日期不能晚于结束日期");
    expect(wrapper.find(".pie-stub").exists()).toBe(false);

    router.back();
    await flushPromises();
    expect(alerts).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get(".pie-stub").attributes("data-count")).toBe("3");
  });

  it("keeps the same server window when client-side filters change", async () => {
    const alerts = vi.spyOn(fleetApi, "getAlerts");
    await mountPanel("?from=2026-03-01&to=2026-03-02");
    await router.push("/?from=2026-03-01&to=2026-03-02&severity=warning&q=power");
    await flushPromises();
    expect(alerts).toHaveBeenCalledTimes(1);
  });

  it("re-queries the endpoint when the window changes", async () => {
    const spy = vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
    await mountPanel();
    spy.mockClear();
    await router.push("/?from=2026-03-05");
    await flushPromises();
    // A one-sided bound is honoured; only `from` is sent (plus the standing 10000-row cap).
    expect(spy).toHaveBeenCalledWith({
      status: "cleared",
      from: new Date("2026-03-05T00:00:00").toISOString(),
      limit: 10000,
    });
  });
});

describe("loading and failure", () => {
  it("reads only cleared alerts, over the default 10-day window and 10000-row cap", async () => {
    const spy = vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
    await mountPanel();
    // No 起 set, so the window defaults to the last 10 days; the cap rides every query.
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ status: "cleared", limit: 10000 }));
    const [params] = spy.mock.calls[0]!;
    expect(typeof (params as { from?: string }).from).toBe("string");
  });

  it("shows an error state when the history fails to load", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockRejectedValue(new Error("HTTP 503"));
    const wrapper = await mountPanel();
    expect(wrapper.find("[role='alert']").text()).toContain("消息历史加载失败");
  });

  it.each([
    { capabilities: [], canViewSystemStatus: false },
    { capabilities: ["alerts:ack"], canViewSystemStatus: false },
    { capabilities: ["formations:write"], canViewSystemStatus: true },
  ] satisfies { capabilities: Capability[]; canViewSystemStatus: boolean }[])(
    "explains the MongoDB requirement and shows the system link according to $capabilities",
    async ({ capabilities, canViewSystemStatus }) => {
      useAuth().state.capabilities = capabilities;
      vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({ items: [] });
      const wrapper = await mountPanel();
      expect(wrapper.text()).toContain("已清除的消息需要后端连接 MongoDB 才会留存");
      expect(wrapper.find("a[href='/system']").exists()).toBe(canViewSystemStatus);
    },
  );
});

describe("the statistics", () => {
  it("summarises count, ack rate and duration", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: [
        record({ ignoredBy: "op", clearedAt: "2026-03-01T01:00:00.000Z" }), // 1h, ignored
        record({
          eventKey: "agv-02:e1",
          deviceId: "agv-02",
          ignoredBy: null,
          clearedAt: "2026-03-01T03:00:00.000Z",
        }), // 3h, unhandled
      ],
    });
    const wrapper = await mountPanel();
    const text = wrapper.text();
    expect(text).toContain("已清除");
    expect(text).toContain("50%"); // 1 of 2 ignored
    expect(text).toContain("2小时0分"); // mean of 1h and 3h
  });

  it("feeds the severity chart one slice per severity, summing to the total", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: [
        record({ severity: "critical" }),
        record({ severity: "critical" }),
        record({ severity: "notice" }),
      ],
    });
    const wrapper = await mountPanel();
    // 按严重度分布 defaults to the pie.
    const severity = wrapper
      .findAll(".pie-stub")
      .find((node) => node.attributes("data-label") === "按严重度分布");
    expect(severity?.attributes("data-count")).toBe("3");
    expect(severity?.attributes("data-total")).toBe("3");
  });

  it("toggles 按严重度分布 between pie and bar, pie first", async () => {
    const wrapper = await mountPanel();
    // Pie on arrival; the toggle offers the bar.
    expect(wrapper.find(".pie-stub").exists()).toBe(true);
    const toggle = wrapper.findAll("button").find((button) => button.text() === "柱状图");
    expect(toggle).toBeTruthy();

    expect(wrapper.findAll("button").some((button) => button.text() === "数据表")).toBe(false);

    await toggle!.trigger("click");
    await flushPromises();

    const severityBar = wrapper
      .findAll(".bar-stub")
      .find((node) => node.attributes("data-label") === "按严重度分布");
    expect(severityBar).toBeTruthy();
    expect(wrapper.find(".pie-stub").exists()).toBe(false);
  });

  it("neither severity branch exposes or announces a table, while the device ranking retains one", async () => {
    const wrapper = await mountPanel("", true);
    const pie = wrapper.get('[data-testid="pie-surface"]');
    const card = new DOMWrapper(pie.element.closest("section"));
    expect(pie.attributes("aria-label")).toBe("按严重度分布（饼图）");
    expect(card.findAll("button").map((button) => button.text())).toEqual(["柱状图"]);
    expect(card.find("table").exists()).toBe(false);
    await card.get("button").trigger("click");
    expect(card.get('[data-testid="bar-surface"]').attributes("aria-label")).toBe(
      "按严重度分布（柱状图）",
    );
    expect(card.findAll("button").map((button) => button.text())).toEqual(["饼图"]);
    expect(card.find("table").exists()).toBe(false);
    expect(wrapper.get('[data-testid="stacked-bar-surface"]').attributes("aria-label")).toContain(
      "可切换为数据表",
    );
    const tableButton = wrapper.findAll("button").find((button) => button.text() === "数据表");
    if (!tableButton) throw new Error("Device ranking table toggle not found");
    await tableButton.trigger("click");
    expect(wrapper.get("[data-table-body] caption").text()).toBe("按设备分布");
  });

  it("labels the per-device chart by its dimension (按设备分布), not 告警", async () => {
    const wrapper = await mountPanel();
    expect(wrapper.find(".stack-stub").attributes("data-label")).toBe("按设备分布");
    // Stacked by the three severities.
    expect(wrapper.find(".stack-stub").attributes("data-series")).toBe("告警,预警,提示");
    // The time dimension is a 日×时 heatmap, not a per-day bar.
    expect(wrapper.find(".heatmap-stub").attributes("data-label")).toBe("按时间分布（日 × 时）");
  });

  it("defaults the per-device stacked chart to the top 10", async () => {
    // 12 devices, one cleared message each: the stacked device chart defaults to the top 10 and the
    // card scrolls — not every device, and not the old Top-8. The header selector can widen it.
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: Array.from({ length: 12 }, (_unused, index) =>
        record({
          eventKey: `agv-${index}:e`,
          deviceId: `agv-${index}`,
          deviceName: `车 ${index}`,
        }),
      ),
    });
    const wrapper = await mountPanel();
    expect(wrapper.find(".stack-stub").attributes("data-count")).toBe("10");
  });
});

describe("the cleared-alert list", () => {
  it("renders a row that reaches the vehicle and shows its duration", async () => {
    const wrapper = await mountPanel();
    expect(wrapper.find("a[href='/devices/agv-01/alerts']").exists()).toBe(true);
    expect(wrapper.text()).toContain("1小时0分");
  });

  it("shows the close disposition and who handled a cleared alert", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: [record({ ignoredBy: "supervisor" })],
    });
    const wrapper = await mountPanel();
    expect(wrapper.text()).toContain("已忽略后消除 · supervisor");
  });
});

describe("filters and the cap notice", () => {
  it("narrows the list by severity from the URL, client-side", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: [
        record({
          severity: "critical",
          title: "路径规划超时",
          detail: "已触发急停",
        }),
        record({
          severity: "warning",
          title: "限速降速",
          detail: "前方限速区",
        }),
      ],
    });
    const wrapper = await mountPanel("?severity=critical");
    expect(wrapper.text()).toContain("路径规划超时");
    expect(wrapper.text()).not.toContain("限速降速");
  });

  it("narrows the list by device from the URL", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: [
        record({ deviceId: "agv-01", title: "甲车告警" }),
        record({
          eventKey: "agv-02:e1",
          deviceId: "agv-02",
          title: "乙车告警",
        }),
      ],
    });
    const wrapper = await mountPanel("?device=agv-02");
    expect(wrapper.text()).toContain("乙车告警");
    expect(wrapper.text()).not.toContain("甲车告警");
  });

  it("says so when the server cut the result at its cap", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: Array.from({ length: 500 }, (_unused, index) => record({ eventKey: `agv:${index}` })),
      truncated: true,
      limit: 500,
    });
    const wrapper = await mountPanel();
    expect(wrapper.text()).toContain("最近 500 条");
  });

  it("does not claim a cap when the server did not cut the list", async () => {
    vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: [record()],
      truncated: false,
      limit: 500,
    });
    const wrapper = await mountPanel();
    expect(wrapper.text()).not.toContain("单次查询上限");
  });
});

describe("server-side narrowing and the row cap", () => {
  it("asks the server for one device's history, and names the cap when the result is empty", async () => {
    const getAlerts = vi.spyOn(fleetApi, "getAlerts").mockResolvedValue({
      items: [record({ deviceId: "agv-02" })],
      truncated: true,
      limit: 500,
    });
    const wrapper = await mountPanel("?device=agv-09");
    expect(getAlerts).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: "agv-09" }));
    expect(wrapper.text()).toContain("只查了最近 500 条");
  });
});
