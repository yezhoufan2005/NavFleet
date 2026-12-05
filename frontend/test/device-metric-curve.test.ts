import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { fleetApi } from "@/lib/fleet";
import type { HistorySample } from "@/lib/fleet";
import DeviceMetricCurve from "@/components/device/DeviceMetricCurve.vue";
import TimeSeriesChart from "@/components/charts/TimeSeriesChart.vue";
import { useFleetStore } from "@/stores/fleet";

/**
 * One metric card: a live 15-minute window and a three-day history overlay behind a 实时/历史
 * toggle. As elsewhere, only `echarts.init` is stubbed (jsdom has no canvas); the option
 * building and the component's own state stay real, and the 1 Hz clock is driven by fake timers.
 */
enableAutoUnmount(afterEach);

const { setOption } = vi.hoisted(() => ({ setOption: vi.fn() }));

vi.mock("@/components/charts/timeSeriesOption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/charts/timeSeriesOption")>();
  return {
    ...actual,
    echarts: {
      init: () => ({
        setOption,
        on: vi.fn(),
        resize: vi.fn(),
        dispose: vi.fn(),
      }),
    },
  };
});

const NOW = new Date("2026-11-03T12:00:00+08:00");

/** A persisted sample carrying only the two vehicleInfo fields these charts read. */
const sample = (ts: string, speed: number | null, soc: number | null): HistorySample =>
  ({
    ts,
    meta: { deviceId: "agv-01" },
    measurements: { vehicleInfo: { speed, soc } },
  }) as unknown as HistorySample;

let store: ReturnType<typeof useFleetStore>;
let pinia: ReturnType<typeof createPinia>;
let metricTelemetryByDeviceId: Record<
  string,
  { receivedAt: number; speed: number | null; soc: number | null }
>;

const report = (speed: number | null, deviceId = "agv-01") => {
  metricTelemetryByDeviceId[deviceId] = { receivedAt: Date.now(), speed, soc: 82 };
};

const seed = (patch: Record<string, unknown> = {}) =>
  store.ingestPayload(
    {
      fleetName: "示范车队",
      topicPattern: "/fleet/{deviceId}/vehicle_info",
      devices: [
        {
          deviceId: "agv-01",
          deviceName: "A01 巡检车",
          online: true,
          sceneId: "yard",
          vehicle_info: { speed: 1.25, soc: 82, controlMode: 2, gear: 1 },
          ...patch,
        },
      ],
    },
    "api",
  );

const mountCurve = (props: Record<string, unknown> = {}) =>
  mount(DeviceMetricCurve, {
    props: {
      deviceId: "agv-01",
      metric: "speed",
      unit: "m/s",
      realtimeLabel: "实时速度",
      historyLabel: "历史速度",
      ...props,
    },
    global: { plugins: [pinia] },
  });

/** The visible chart, or undefined when a status/table stands in its place. */
const chartOf = (wrapper: ReturnType<typeof mountCurve>) => wrapper.findComponent(TimeSeriesChart);

const clickButton = async (wrapper: ReturnType<typeof mountCurve>, text: string) => {
  const button = wrapper.findAll("button").find((b) => b.text() === text);
  expect(button, `button「${text}」`).toBeTruthy();
  await button!.trigger("click");
  await flushPromises();
};

beforeEach(() => {
  setOption.mockClear();
  pinia = createPinia();
  setActivePinia(pinia);
  store = useFleetStore();
  metricTelemetryByDeviceId = reactive({});
  Object.assign(store.state, { metricTelemetryByDeviceId });
  store.state.realtime.linkStatus = "open";
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(fleetApi, "getHistory").mockResolvedValue({
    deviceId: "agv-01",
    items: [],
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DeviceMetricCurve 实时", () => {
  it.each(["speed", "soc"] as const)(
    "%s hides the value axis for empty/null/invalid windows, accepts zero, and hides it again when that point expires",
    async (metric) => {
      seed();
      const unit = metric === "soc" ? "%" : "m/s";
      const wrapper = mountCurve({ metric, unit });
      await flushPromises();
      const plot = () =>
        setOption.mock.calls
          .map(([option]) => option)
          .reverse()
          .find((option) => option.yAxis);
      const assertWaiting = (waiting: boolean) => {
        expect(chartOf(wrapper).props("showYAxis")).toBe(!waiting);
        expect(chartOf(wrapper).props("showYGrid")).toBe(!waiting);
        expect(chartOf(wrapper).props("showYAxisName")).toBe(false);
        expect(plot().yAxis).toMatchObject({
          name: "",
          axisLabel: { show: !waiting },
          splitLine: { show: !waiting },
        });
        expect(wrapper.text().includes("正在等待实时数据")).toBe(waiting);
        expect(plot().xAxis.max - plot().xAxis.min).toBe(15 * 60_000);
        expect(plot().animation).toBe(false);
        expect(plot().tooltip.valueFormatter(0)).toBe(`0.00${unit}`);
      };
      assertWaiting(true);
      for (const value of [null, NaN, Infinity]) {
        metricTelemetryByDeviceId["agv-01"] = { receivedAt: Date.now(), speed: value, soc: value };
        await flushPromises();
        assertWaiting(true);
      }
      metricTelemetryByDeviceId["agv-01"] = { receivedAt: Date.now(), speed: 0, soc: 0 };
      await flushPromises();
      assertWaiting(false);
      expect(chartOf(wrapper).props("series")[0]?.points.at(-1)).toEqual([NOW.getTime(), 0]);
      expect(plot().yAxis.min).toBe(metric === "soc" ? 0 : undefined);
      expect(plot().yAxis.max).toBe(metric === "soc" ? 100 : undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      assertWaiting(false);
      expect(chartOf(wrapper).props("series")[0]?.points.at(-1)?.[1]).toBeNull();
      await clickButton(wrapper, "数据表");
      expect(wrapper.get("[data-table-body] thead").text()).toContain(`(${unit})`);
      expect(wrapper.get("[data-table-body] tbody").text()).toContain("0.00");
      await clickButton(wrapper, "图表");
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      assertWaiting(true);
    },
  );

  it.each(["speed", "soc"] as const)(
    "%s treats a finite history-seed zero as the first point",
    async (metric) => {
      vi.spyOn(fleetApi, "getHistory").mockResolvedValue({
        deviceId: "agv-01",
        items: [sample(NOW.toISOString(), 0, 0)],
      });
      seed();
      const wrapper = mountCurve({ metric, unit: metric === "soc" ? "%" : "m/s" });
      await flushPromises();
      expect(chartOf(wrapper).props("showYAxis")).toBe(true);
      expect(chartOf(wrapper).props("showYGrid")).toBe(true);
      expect(chartOf(wrapper).props("showYAxisName")).toBe(false);
      expect(wrapper.text()).not.toContain("正在等待实时数据");
    },
  );

  it.each(["speed", "soc"] as const)(
    "%s ignores invalid history-seed values while keeping null gaps",
    async (metric) => {
      vi.spyOn(fleetApi, "getHistory").mockResolvedValue({
        deviceId: "agv-01",
        items: [null, NaN, Infinity].map((value, index) =>
          sample(new Date(NOW.getTime() - index * 1_000).toISOString(), value, value),
        ),
      });
      seed();
      const wrapper = mountCurve({ metric, unit: metric === "soc" ? "%" : "m/s" });
      await flushPromises();
      expect(chartOf(wrapper).props("showYAxis")).toBe(false);
      expect(chartOf(wrapper).props("showYGrid")).toBe(false);
      expect(chartOf(wrapper).props("series")[0]?.points).toEqual([[NOW.getTime() - 2_000, null]]);
      expect(wrapper.text()).toContain("正在等待实时数据");
    },
  );

  it("opens on 实时 and seeds the window from the last 15 minutes of history", async () => {
    const getHistory = vi.spyOn(fleetApi, "getHistory").mockResolvedValue({
      deviceId: "agv-01",
      items: [sample("2026-11-03T11:50:00+08:00", 1.1, 80)],
    });
    seed();
    const wrapper = mountCurve();
    await flushPromises();

    // Sampling covers the full live window even when it contains more frames than the API cap.
    const [, params] = getHistory.mock.calls[0]!;
    expect(params).toMatchObject({
      from: expect.any(String),
      to: expect.any(String),
    });
    expect(params).toHaveProperty("sampling", "even");
    expect(chartOf(wrapper).props("series")[0]?.points).toEqual([
      [NOW.getTime() - 600_000, 1.1],
      [NOW.getTime() - 595_000, null],
    ]);
    expect(wrapper.text()).toContain("实时速度最近有效读数：1.10 m/s");
  });

  it.each(["speed", "soc"] as const)(
    "covers the full 15-minute %s window after mounting and refreshing with a 500-frame API cap",
    async (metric) => {
      const samples = Array.from({ length: 900 }, (_, index) =>
        sample(new Date(NOW.getTime() - (900 - index) * 1000).toISOString(), index / 1000, 80),
      );
      vi.spyOn(fleetApi, "getHistory").mockImplementation((_id, params) =>
        Promise.resolve({
          deviceId: "agv-01",
          items:
            params?.sampling === "even"
              ? samples.filter((_, index) => index % 2 === 0 || index === 899).reverse()
              : samples.slice(-500).reverse(),
        }),
      );
      seed();
      for (let visit = 0; visit < 2; visit += 1) {
        const wrapper = mountCurve({ metric });
        await flushPromises();
        const points = chartOf(wrapper).props("series")[0]!.points;
        expect(points[0]![0]).toBe(NOW.getTime() - 900_000);
        expect(points.at(-1)![0]).toBe(NOW.getTime() - 1000);
        expect(points.length).toBeLessThanOrEqual(500);
        wrapper.unmount();
      }
    },
  );

  it.each(["resolve", "reject"] as const)(
    "preserves telemetry received while the initial history request is pending and then %s",
    async (outcome) => {
      let resolve!: (value: { deviceId: string; items: HistorySample[] }) => void;
      let reject!: (error: Error) => void;
      vi.spyOn(fleetApi, "getHistory").mockReturnValue(
        new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        }),
      );
      seed();
      const wrapper = mountCurve();
      await vi.advanceTimersByTimeAsync(1000);
      report(1.25);
      await vi.advanceTimersByTimeAsync(1000);
      report(1.25);
      if (outcome === "resolve") {
        resolve({ deviceId: "agv-01", items: [sample(NOW.toISOString(), 1.1, 80)] });
      } else {
        reject(new Error("network unavailable"));
      }
      await flushPromises();
      expect(chartOf(wrapper).props("series")[0]!.points).toEqual([
        ...(outcome === "resolve" ? [[NOW.getTime(), 1.1]] : []),
        [NOW.getTime() + 1000, 1.25],
        [NOW.getTime() + 2000, 1.25],
      ]);
    },
  );

  it("drops an old seed response after switching devices", async () => {
    let resolveFirst!: (response: { deviceId: string; items: HistorySample[] }) => void;
    vi.spyOn(fleetApi, "getHistory")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({ deviceId: "agv-02", items: [sample(NOW.toISOString(), 2, 60)] });
    seed();
    const wrapper = mountCurve();
    seed({ deviceId: "agv-02" });
    await wrapper.setProps({ deviceId: "agv-02" });
    await vi.advanceTimersByTimeAsync(1_000);
    report(3, "agv-02");
    resolveFirst({ deviceId: "agv-01", items: [sample(NOW.toISOString(), 1, 80)] });
    await flushPromises();

    expect(chartOf(wrapper).props("series")[0]!.points).toEqual([
      [NOW.getTime(), 2],
      [NOW.getTime() + 1_000, 3],
    ]);
  });

  it("pins the axis to a trailing 15-minute window; speed anchors at 0 with an auto max", async () => {
    seed();
    const wrapper = mountCurve();
    await flushPromises();

    const chart = chartOf(wrapper);
    // Speed: lower bound fixed at 0 (the default), upper bound follows the data — so no fixed
    // yMax and no data-range yScale that would also float the floor.
    expect(chart.props("yMin")).toBeUndefined();
    expect(chart.props("yMax")).toBeUndefined();
    expect(chart.props("yScale")).toBeFalsy();
    expect(chart.props("labelHidden")).toBe(true);
    expect((chart.props("xMax") as number) - (chart.props("xMin") as number)).toBe(15 * 60_000);
  });

  it("gives 电量 a fixed 0–100 axis rather than a dynamic one", async () => {
    seed();
    const wrapper = mountCurve({
      metric: "soc",
      unit: "%",
      realtimeLabel: "实时电量",
      historyLabel: "历史电量",
    });
    await flushPromises();

    const chart = chartOf(wrapper);
    expect(chart.props("yMin")).toBe(0);
    expect(chart.props("yMax")).toBe(100);
  });

  it("samples fresh receipts even at the same speed and ignores cached fleet state", async () => {
    seed();
    const wrapper = mountCurve();
    const points = () => chartOf(wrapper).props("series")[0]!.points;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(points()).toEqual([]);

    report(1.25);
    await vi.advanceTimersByTimeAsync(1_000);
    report(1.25);
    await nextTick();
    expect(points()).toEqual([
      [NOW.getTime() + 1_000, 1.25],
      [NOW.getTime() + 2_000, 1.25],
    ]);

    await vi.advanceTimersByTimeAsync(1_000);
    // A full snapshot, a status update with a new device stamp, and other devices are not samples.
    seed({ stamp: new Date().toISOString() });
    await nextTick();
    store.ingestPayload({ deviceId: "agv-01", stamp: new Date().toISOString() }, "mqtt-status");
    report(9, "agv-02");
    await nextTick();
    expect(points()).toHaveLength(2);
  });

  it.each(["link", "device", "staleness", "missing metric"] as const)(
    "retains one gap across %s and resumes only on a new numeric report",
    async (cause) => {
      seed();
      const wrapper = mountCurve();
      const points = () => chartOf(wrapper).props("series")[0]!.points;
      await vi.advanceTimersByTimeAsync(1000);
      report(1.25);
      await nextTick();
      await vi.advanceTimersByTimeAsync(cause === "staleness" ? 5_000 : 1000);
      const gapAt = Date.now();
      if (cause === "link") store.state.realtime.linkStatus = "reconnecting";
      if (cause === "device") seed({ online: false });
      if (cause === "missing metric") report(null);
      await nextTick();
      expect(points()).toEqual([
        [NOW.getTime() + 1_000, 1.25],
        [gapAt, null],
      ]);
      expect(wrapper.text()).toContain("实时速度最近有效读数：1.25 m/s");

      await vi.advanceTimersByTimeAsync(1_000);
      if (cause === "link") store.state.realtime.linkStatus = "open";
      if (cause === "device") seed();
      await nextTick();
      expect(points()).toHaveLength(2);

      report(0);
      await nextTick();
      expect(points()).toEqual([
        [NOW.getTime() + 1_000, 1.25],
        [gapAt, null],
        [Date.now(), 0],
      ]);
      expect(wrapper.text()).toContain("实时速度最近有效读数：0.00 m/s");
    },
  );

  it("keeps an empty window empty when the reported metric is missing", async () => {
    seed();
    const wrapper = mountCurve();
    report(null);
    await flushPromises();

    expect(chartOf(wrapper).props("series")[0]?.points).toEqual([[NOW.getTime(), null]]);
    expect(wrapper.text()).toContain("实时速度最近有效读数：--");
    expect(wrapper.text()).toContain("正在等待实时数据");
  });

  it("offers a data table toggle for the realtime chart", async () => {
    seed();
    const wrapper = mountCurve();
    await flushPromises();

    expect(wrapper.findAll("button").map((b) => b.text())).toContain("数据表");
    await clickButton(wrapper, "数据表");
    expect(wrapper.find("[data-testid='chart-surface']").exists()).toBe(false);
    expect(wrapper.find("[role='region'] table").exists()).toBe(true);
  });
});

describe("DeviceMetricCurve 历史", () => {
  const threeDays = [
    sample("2026-11-01T08:00:00+08:00", 1, 70),
    sample("2026-11-02T08:00:00+08:00", 2, 60),
    sample("2026-11-03T09:00:00+08:00", 3, 50),
  ];

  it("fetches the three-day span only once 历史 is selected", async () => {
    const getHistory = vi
      .spyOn(fleetApi, "getHistory")
      .mockResolvedValue({ deviceId: "agv-01", items: threeDays });
    seed();
    const wrapper = mountCurve();
    await flushPromises();

    const initialQuery = getHistory.mock.calls[0]![1]!;
    expect(Date.parse(initialQuery.to!) - Date.parse(initialQuery.from!)).toBe(15 * 60_000);
    expect(getHistory).toHaveBeenCalledTimes(1);

    await clickButton(wrapper, "历史速度");

    expect(getHistory).toHaveBeenCalledTimes(2);
    const historyQuery = getHistory.mock.calls[1]![1]!;
    expect(historyQuery.sampling).toBe("even");
    expect(Date.parse(historyQuery.to!) - Date.parse(historyQuery.from!)).toBeGreaterThan(
      2 * 86_400_000,
    );
    expect(chartOf(wrapper).props("series")).toHaveLength(3);
    expect(chartOf(wrapper).props("showYAxisName")).toBe(false);
    expect(chartOf(wrapper).props("unit")).toBe("m/s");
    expect(chartOf(wrapper).props("dayAxis")).toBe(true);
  });

  it("shows a per-day data table, one column per day, rows by time-of-day", async () => {
    vi.spyOn(fleetApi, "getHistory").mockResolvedValue({
      deviceId: "agv-01",
      items: threeDays,
    });
    seed();
    const wrapper = mountCurve();
    await flushPromises();
    await clickButton(wrapper, "历史速度");
    await clickButton(wrapper, "数据表");

    const headers = wrapper.findAll("[data-table-head] thead th").map((c) => c.text());
    expect(headers).toEqual(["时间", "11-01 (m/s)", "11-02 (m/s)", "11-03 (m/s)"]);
    const firstRow = wrapper
      .findAll("tbody tr")[0]!
      .findAll("th, td")
      .map((c) => c.text());
    expect(firstRow).toEqual(["08:00", "1.00", "2.00", "--"]);
  });

  it("says there is no history rather than drawing an empty overlay", async () => {
    seed();
    const wrapper = mountCurve();
    await flushPromises();
    await clickButton(wrapper, "历史速度");

    expect(wrapper.text()).toContain("最近三天还没有落库的历史遥测");
    expect(chartOf(wrapper).exists()).toBe(false);
  });

  it("reports a failed history request without leaking the backend code", async () => {
    vi.spyOn(fleetApi, "getHistory")
      .mockResolvedValueOnce({ deviceId: "agv-01", items: [] }) // 实时 seed
      .mockRejectedValue(new Error("HTTP 503")); // 历史 load
    seed();
    const wrapper = mountCurve();
    await flushPromises();
    await clickButton(wrapper, "历史速度");

    expect(wrapper.text()).toContain("历史数据加载失败");
    expect(wrapper.text()).not.toContain("HTTP 503");
  });
});
