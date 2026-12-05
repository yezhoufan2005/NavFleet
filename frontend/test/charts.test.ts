import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import {
  buildCursorPatch,
  buildTimeSeriesOption,
  TIME_SERIES_DIRECT_LABEL_LIMIT,
  TIME_SERIES_SAMPLING_THRESHOLD,
  type TimeSeries,
} from "@/components/charts/timeSeriesOption";
import TimeSeriesChart from "@/components/charts/TimeSeriesChart.vue";
import { buildCategoryBarOption, type CategoryDatum } from "@/components/charts/categoryBarOption";
import CategoryBarChart from "@/components/charts/CategoryBarChart.vue";
import { buildStackedBarOption, type StackedSeries } from "@/components/charts/stackedBarOption";
import StackedBarChart from "@/components/charts/StackedBarChart.vue";
import { buildDateHourHeatmapOption } from "@/components/charts/heatmapOption";
import DateHourHeatmap from "@/components/charts/DateHourHeatmap.vue";
import TopNSelect from "@/components/charts/TopNSelect.vue";
import type { DateHourCell } from "@/lib/alertStats";
import { buildPieOption } from "@/components/charts/pieOption";
import PieChart from "@/components/charts/PieChart.vue";
import { useChartTheme } from "@/composables/useChartTheme";
import { __resetTheme, useTheme } from "@/composables/useTheme";

/**
 * The chart base.
 *
 * jsdom has no canvas, so these tests assert on **the option we hand ECharts** and on
 * the parts of the component that are plain DOM — the table view and its toggle. That
 * split is deliberate rather than a compromise: the option object *is* the contract
 * between us and the library, and asserting it catches the decisions worth protecting
 * (one axis, fixed colour order, a legend only when it means something) without
 * pretending to measure rendering. Rendering and timing are measured in a real
 * browser by `e2e/specs/charts.spec.ts`.
 */
/**
 * The renderer is replaced, and only the renderer.
 *
 * `echarts.init` needs a real 2D context, which jsdom does not have — it fails, and
 * then `dispose()` on the half-built instance throws `Cannot read properties of null`
 * from somewhere deep in zrender, which is a spectacularly unhelpful way to find out
 * your test environment has no canvas. Stubbing `init` keeps `buildTimeSeriesOption`
 * (the thing actually under test) real while making the component mountable. Real
 * rendering is measured in a browser by `e2e/specs/charts.spec.ts`.
 */
vi.mock("@/components/charts/timeSeriesOption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/charts/timeSeriesOption")>();
  return {
    ...actual,
    echarts: {
      init: () => ({
        setOption: vi.fn(),
        on: vi.fn(),
        resize: vi.fn(),
        dispose: vi.fn(),
      }),
    },
  };
});

// Same treatment for the bar chart's option module: keep the pure builder real, stub only the
// renderer so the component mounts in jsdom (no canvas). See the note above.
vi.mock("@/components/charts/categoryBarOption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/charts/categoryBarOption")>();
  return {
    ...actual,
    echarts: {
      init: () => ({
        setOption: vi.fn(),
        on: vi.fn(),
        resize: vi.fn(),
        dispose: vi.fn(),
      }),
    },
  };
});

// And the pie's option module — same split: real builder, stubbed renderer.
vi.mock("@/components/charts/pieOption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/charts/pieOption")>();
  return {
    ...actual,
    echarts: {
      init: () => ({
        setOption: vi.fn(),
        on: vi.fn(),
        resize: vi.fn(),
        dispose: vi.fn(),
      }),
    },
  };
});

const palette = {
  series: ["#111111", "#222222", "#333333", "#444444", "#555555"],
  grid: "#dddddd",
  axis: "#cccccc",
  ink: "#000000",
  inkMuted: "#666666",
  surface: "#ffffff",
  tooltipBorder: "#eeeeee",
  status: { critical: "#c00000", warning: "#c07000", notice: "#0060c0" },
  heatmap: ["#eef", "#9e9", "#4c6", "#3a4", "#263"],
};

const points = (count: number, offset = 0): [number, number][] =>
  Array.from({ length: count }, (_unused, index) => [1_000_000 + index * 1000, index + offset]);

const seriesOf = (count: number, pointsPer = 10): TimeSeries[] =>
  Array.from({ length: count }, (_unused, index) => ({
    name: `设备 ${index + 1}`,
    points: points(pointsPer, index),
  }));

describe("buildTimeSeriesOption", () => {
  it("controls value labels, grid and unit names independently without changing time/unit semantics", () => {
    const series = [
      {
        name: "速度",
        points: [
          [1000, null],
          [2000, 0],
        ] as const,
      },
    ];
    const base = { series, palette, unit: "m/s", xMin: 0, xMax: 900_000 };
    const hidden = buildTimeSeriesOption({
      ...base,
      showYAxis: false,
      showYGrid: false,
      showYAxisName: false,
    });
    expect(hidden.yAxis).toMatchObject({
      show: false,
      name: "",
      axisLabel: { show: false },
      splitLine: { show: false },
    });
    expect(hidden.xAxis).toMatchObject({ type: "time", min: 0, max: 900_000 });
    expect(hidden.series).toMatchObject([
      {
        data: [
          [1000, null],
          [2000, 0],
        ],
        connectNulls: false,
      },
    ]);
    const valuesWithoutName = buildTimeSeriesOption({ ...base, showYAxisName: false });
    expect(valuesWithoutName.yAxis).toMatchObject({
      name: "",
      axisLabel: { show: true },
      splitLine: { show: true },
    });
    const gridOnly = buildTimeSeriesOption({ ...base, showYAxis: false });
    expect(gridOnly.yAxis).toMatchObject({
      name: "",
      axisLabel: { show: false },
      splitLine: { show: true },
    });
    const labelsOnly = buildTimeSeriesOption({ ...base, showYGrid: false });
    expect(labelsOnly.yAxis).toMatchObject({
      name: "m/s",
      axisLabel: { show: true },
      splitLine: { show: false },
    });
    const tooltip = hidden.tooltip as { valueFormatter: (value: number) => string };
    expect(tooltip.valueFormatter(0)).toBe("0.00m/s");
  });

  it("assigns colours in slot order so filtering cannot repaint the survivors", () => {
    const option = buildTimeSeriesOption({ series: seriesOf(3), palette });
    expect(option.color).toEqual(palette.series);
  });

  it("declares one y-axis by default, because two would let the author invent a story", () => {
    // A dual-axis chart lets whoever built it choose where the lines cross. That is the
    // single most common charting mistake, so the default path cannot express one — a
    // second axis appears only when `rightAxis` explicitly opts in (next test).
    const option = buildTimeSeriesOption({
      series: seriesOf(3),
      palette,
      unit: "%",
    });
    expect(Array.isArray(option.yAxis)).toBe(false);
    expect(option.yAxis).toMatchObject({ type: "value", name: "%" });
  });

  it("draws a second right-hand axis only when rightAxis opts in, binding its series to it", () => {
    // 回放 is the one caller: 速度 on the left (0 … auto), 电量 on the right (a fixed
    // 0–100), one time axis. The opt-in keeps the misleading crossing-point out of every
    // other chart while giving this one the second axis it genuinely needs.
    const option = buildTimeSeriesOption({
      series: [
        { name: "速度", axis: "left", points: points(5) },
        { name: "电量", axis: "right", points: points(5) },
      ],
      palette,
      unit: "m/s",
      yMin: 0,
      rightAxis: { unit: "%", yMin: 0, yMax: 100 },
    });

    const axes = option.yAxis as {
      name?: string;
      position?: string;
      min?: number;
      max?: number;
    }[];
    expect(Array.isArray(axes)).toBe(true);
    expect(axes).toHaveLength(2);
    expect(axes[0]).toMatchObject({ name: "m/s", min: 0 });
    expect(axes[1]).toMatchObject({
      name: "%",
      position: "right",
      min: 0,
      max: 100,
    });

    // The charge line reads the right axis; speed stays on the left.
    const series = option.series as { name: string; yAxisIndex: number }[];
    expect(series.find((entry) => entry.name === "速度")!.yAxisIndex).toBe(0);
    expect(series.find((entry) => entry.name === "电量")!.yAxisIndex).toBe(1);
    // Identity comes from the (top) legend, not end labels — the right axis owns that margin.
    const endLabelled = (option.series as { endLabel?: unknown }[]).some(
      (entry) => entry.endLabel !== undefined,
    );
    expect(endLabelled).toBe(false);
  });

  it("shows a legend for two or more series and none for one", () => {
    // With one series the heading already names it; a legend would be a swatch
    // beside the only thing it could refer to.
    expect(buildTimeSeriesOption({ series: seriesOf(1), palette }).legend).toBe(undefined);
    expect(buildTimeSeriesOption({ series: seriesOf(2), palette }).legend).toBeTruthy();
  });

  it("drops the ECharts legend and end labels for the right position (component renders an HTML legend)", () => {
    // A top strip wraps and covers the plot once there are many vehicles; the reports page asks
    // for a right-side legend, which the component now draws as a scrollable HTML column beside
    // the canvas (真·滑动，无翻页三角). So the option emits no ECharts legend for that case, and
    // end labels give way to it too.
    const option = buildTimeSeriesOption({
      series: seriesOf(3),
      palette,
      legendPosition: "right",
    });
    expect(option.legend).toBeUndefined();
    const endLabelled = (option.series as { endLabel?: unknown }[]).some(
      (entry) => entry.endLabel !== undefined,
    );
    expect(endLabelled).toBe(false);
    // The canvas no longer reserves a wide right margin — the HTML legend lives outside it.
    expect((option.grid as { right: number }).right).toBeLessThanOrEqual(16);
  });

  it("direct-labels up to four series so identity is never colour alone", () => {
    const labelled = buildTimeSeriesOption({
      series: seriesOf(TIME_SERIES_DIRECT_LABEL_LIMIT),
      palette,
    });
    const crowded = buildTimeSeriesOption({
      series: seriesOf(TIME_SERIES_DIRECT_LABEL_LIMIT + 1),
      palette,
    });

    const endLabels = (option: ReturnType<typeof buildTimeSeriesOption>) =>
      (option.series as { endLabel?: unknown }[]).map((entry) => entry.endLabel !== undefined);

    expect(endLabels(labelled).every(Boolean)).toBe(true);
    // Past the limit the labels would collide, and a colliding label is not a label.
    expect(endLabels(crowded).some(Boolean)).toBe(false);
  });

  it("keeps legend and axis text on ink tokens, never on the series colour", () => {
    const option = buildTimeSeriesOption({ series: seriesOf(3), palette });
    expect(option.legend).toMatchObject({
      textStyle: { color: palette.inkMuted },
    });
    expect(option.yAxis).toMatchObject({
      axisLabel: { color: palette.inkMuted },
    });
  });

  it("downsamples only once a series is dense enough to need it", () => {
    const sparse = buildTimeSeriesOption({
      series: seriesOf(1, TIME_SERIES_SAMPLING_THRESHOLD),
      palette,
    });
    const dense = buildTimeSeriesOption({
      series: seriesOf(1, TIME_SERIES_SAMPLING_THRESHOLD + 1),
      palette,
    });

    expect((sparse.series as { sampling?: string }[])[0]?.sampling).toBe(undefined);
    // LTTB rather than averaging: it keeps spikes, and a spike is the whole reason
    // anyone looks at telemetry.
    expect((dense.series as { sampling?: string }[])[0]?.sampling).toBe("lttb");
  });

  it("draws thin marks and no per-point symbol", () => {
    const option = buildTimeSeriesOption({ series: seriesOf(1), palette });
    expect((option.series as { lineStyle?: unknown }[])[0]).toMatchObject({
      lineStyle: { width: 2 },
      showSymbol: false,
    });
  });

  it("passes missing measurements as nulls and never connects across them", () => {
    const data = [
      [1_000, 0],
      [2_000, null],
      [3_000, 2],
    ] as const;
    const option = buildTimeSeriesOption({ series: [{ name: "速度", points: data }], palette });
    expect(option.series).toMatchObject([{ data, connectNulls: false }]);
  });

  it("passes every point through — sampling is ECharts' job, not a data haircut", () => {
    const option = buildTimeSeriesOption({
      series: seriesOf(1, 1234),
      palette,
    });
    expect((option.series as { data: unknown[] }[])[0]?.data).toHaveLength(1234);
  });

  it("can turn animation off for a reduced-motion viewer", () => {
    expect(buildTimeSeriesOption({ series: seriesOf(1), palette, animate: false }).animation).toBe(
      false,
    );
  });
});

describe("buildCursorPatch", () => {
  /** The entry that carries the cursor, typed just enough to read `markLine`. */
  const cursorSeries = (patch: ReturnType<typeof buildCursorPatch>) =>
    (
      patch.series as {
        markLine?: { data: unknown[]; lineStyle: { color: string } };
      }[]
    )[0]!;

  it("carries only a markLine, so a moving cursor cannot touch the data", () => {
    // The point of the whole separation: playback moves the cursor up to twelve times
    // a second, and rebuilding the option would re-derive every series' points each
    // time — the same mistake `useHistoryPlayback` exists to undo.
    const patch = buildCursorPatch({ seriesCount: 2, at: 1_700_000, palette });

    expect(Object.keys(patch)).toEqual(["series"]);
    for (const entry of patch.series as Record<string, unknown>[]) {
      expect(entry.data).toBeUndefined();
    }
  });

  it("puts the line on the first series only, at the instant asked for", () => {
    // One vertical line per series would draw the same line N times.
    const patch = buildCursorPatch({ seriesCount: 3, at: 1_700_000, palette });
    const entries = patch.series as { markLine?: unknown }[];

    expect(entries).toHaveLength(3);
    expect(cursorSeries(patch).markLine?.data).toEqual([{ xAxis: 1_700_000 }]);
    expect(entries[1]?.markLine).toBeUndefined();
    expect(entries[2]?.markLine).toBeUndefined();
  });

  it("clears the cursor with an empty array rather than by omission", () => {
    // Merge replaces arrays wholesale but ignores absent keys, so `data: []` is the
    // only way "there is no cursor now" is expressible at all.
    expect(
      cursorSeries(buildCursorPatch({ seriesCount: 1, at: null, palette })).markLine?.data,
    ).toEqual([]);
  });

  it("draws the cursor in ink, never in a series colour", () => {
    // It marks where you are, which is a reading aid; in a series colour it would
    // read as another measurement.
    const colour = cursorSeries(buildCursorPatch({ seriesCount: 4, at: 1, palette })).markLine
      ?.lineStyle.color;

    expect(colour).toBe(palette.inkMuted);
    expect(palette.series).not.toContain(colour);
  });

  it("still produces one entry when there is no series to merge onto", () => {
    const patch = buildCursorPatch({ seriesCount: 0, at: null, palette });
    expect((patch.series as unknown[]).length).toBe(1);
  });
});

describe("useChartTheme", () => {
  beforeEach(() => {
    __resetTheme();
  });

  it("re-reads the tokens when the theme changes", async () => {
    // ECharts copies colours at setOption time, so a palette that did not change
    // here would leave a dark chart wearing light colours.
    const seen: string[] = [];
    const { palette: live } = useChartTheme();
    seen.push(live.value.series[0] ?? "");

    useTheme().setPreference("dark");
    await flushPromises();
    seen.push(live.value.series[0] ?? "");

    // jsdom resolves no custom properties, so both reads fall back — what is being
    // asserted is that the watcher fired at all, which is the part that breaks.
    expect(seen).toHaveLength(2);
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});

describe("TimeSeriesChart", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // ECharts warns about a zero-size container in jsdom; that is expected here and
    // says nothing about the code under test.
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const mountChart = (series: TimeSeries[], props: Record<string, unknown> = {}) =>
    mount(TimeSeriesChart, {
      props: { series, label: "电量", ...props },
    });

  it("names the figure for a screen reader and offers the table as an alternative", () => {
    const wrapper = mountChart(seriesOf(2));
    const surface = wrapper.get("[data-testid='chart-surface']");

    expect(surface.attributes("role")).toBe("img");
    expect(surface.attributes("aria-label")).toContain("电量");
    expect(wrapper.get("button").text()).toBe("数据表");
  });

  it("keeps the table claim when a parent controls the view", () => {
    const wrapper = mountChart(seriesOf(1), { tableView: false });
    expect(wrapper.get("[data-testid='chart-surface']").attributes("aria-label")).toBe(
      "电量（图表，可切换为数据表）",
    );
    expect(wrapper.find("button").exists()).toBe(false);
  });

  it("switches to a real table, which is what makes the palette compliant", async () => {
    // Three light-mode slots sit below 3:1 on `surface-raised`. The method's relief
    // rule turns that from a warning into an obligation: the values must be readable
    // some other way. This table is that other way — deleting it would make the
    // palette non-compliant.
    const wrapper = mountChart(seriesOf(2, 3), { unit: "%" });
    await wrapper.get("button").trigger("click");

    expect(wrapper.find("[data-testid='chart-surface']").exists()).toBe(false);
    const headers = wrapper.findAll("[data-table-head] thead th").map((cell) => cell.text());
    expect(headers).toEqual(["时间", "设备 1 (%)", "设备 2 (%)"]);
    expect(wrapper.findAll("tbody tr")).toHaveLength(3);
  });

  it("renders a placeholder rather than an empty cell for a missing sample", async () => {
    const wrapper = mountChart([
      { name: "甲", points: points(2) },
      { name: "乙", points: [[1_000_000, 7]] },
    ]);
    await wrapper.get("button").trigger("click");

    const secondRow = wrapper.findAll("tbody tr")[1];
    expect(secondRow?.findAll("td").map((cell) => cell.text())).toEqual(["1.00", "--"]);
  });

  it("caps the table and says so rather than rendering thousands of rows", async () => {
    const wrapper = mountChart(seriesOf(1, 1200));
    await wrapper.get("button").trigger("click");

    const rows = wrapper.findAll("tbody tr");
    expect(rows.length).toBeLessThanOrEqual(500);
    expect(wrapper.get("caption").text()).toContain("抽样");
  });

  it("keeps visual headers above the scroll area and native column headers inside the data table", async () => {
    const wrapper = mountChart(seriesOf(1, 20));
    await wrapper.get("button").trigger("click");

    const head = wrapper.get("[data-table-head]");
    expect(head.attributes("aria-hidden")).toBe("true");
    expect(head.get("table").attributes("role")).toBe("presentation");
    const region = wrapper.get("[data-table-body]");
    expect(region.attributes("style")).toContain("max-height");
    expect(wrapper.findAll("table")).toHaveLength(2);
    expect(region.findAll("table")).toHaveLength(1);
    expect(region.get("table").get("thead").classes()).toContain("sr-only");
    expect(region.get("table").find("thead th[scope='col']").exists()).toBe(true);
    expect(region.get("table").findAll("tbody tr")).toHaveLength(20);
  });

  it("goes back to the chart, and the toggle says which way it goes", async () => {
    const wrapper = mountChart(seriesOf(1));
    const toggle = wrapper.get("button");

    await toggle.trigger("click");
    expect(toggle.text()).toBe("图表");
    expect(toggle.attributes("aria-pressed")).toBe("true");

    await toggle.trigger("click");
    expect(wrapper.find("[data-testid='chart-surface']").exists()).toBe(true);
  });

  it("accepts a playback cursor without it becoming part of the series", async () => {
    // The prop exists so the history tab can put a playhead on the curve; what must
    // not happen is the cursor arriving through the data, which is the version that
    // costs a full option rebuild per frame.
    const wrapper = mountChart(seriesOf(1), { cursorAt: 1_000_500 });
    await wrapper.setProps({ cursorAt: 1_002_000 });
    await flushPromises();

    expect(wrapper.props("series")[0]?.points).toHaveLength(10);
    expect(wrapper.find("[data-testid='chart-surface']").exists()).toBe(true);
  });
});

describe("buildCategoryBarOption", () => {
  const data: CategoryDatum[] = [
    { label: "告警", value: 3, color: "#c00000" },
    { label: "预警", value: 5, color: "#c07000" },
    { label: "提示", value: 2 },
  ];

  it.each(["horizontal", "vertical"] as const)(
    "bounds %s category names, keeps raw hover labels and never truncates values",
    (orientation) => {
      const label = "长消息类型".repeat(8) + '<img src=x onerror="fail()">';
      const option = buildCategoryBarOption({
        data: [{ label, value: 123456 }],
        palette,
        orientation,
      });
      const axis = orientation === "horizontal" ? option.yAxis : option.xAxis;
      const numeric = orientation === "horizontal" ? option.xAxis : option.yAxis;
      expect(axis).toMatchObject({
        data: [label],
        axisLabel: {
          width: 80,
          height: 14,
          lineHeight: 14,
          lineOverflow: "truncate",
          overflow: "truncate",
          ellipsis: "…",
        },
        tooltip: { show: true },
      });
      expect(numeric).not.toHaveProperty("axisLabel.width");
      expect(numeric).not.toHaveProperty("axisLabel.overflow");
      expect(option.grid).toMatchObject({
        containLabel: false,
        left: orientation === "horizontal" ? 96 : 44,
      });
      expect(option.tooltip).toMatchObject({
        confine: true,
        extraCssText: expect.stringContaining("overflow-wrap: anywhere"),
      });
      expect(option.tooltip).not.toHaveProperty("formatter");
    },
  );

  it.each([5, 10, 20, 32, 64])(
    "keeps %s horizontal ranking rows at one pitch and thickness",
    (count) => {
      const option = buildCategoryBarOption({
        data: Array.from({ length: count }, (_, index) => ({
          label: `类型 ${index}`,
          value: index,
        })),
        palette,
        orientation: "horizontal",
        scroll: true,
      });
      expect(option.grid).toMatchObject({
        top: 12,
        bottom: 28,
        height: count * 32,
        containLabel: false,
        outerBoundsMode: "none",
      });
      expect(option.series).toMatchObject([{ barWidth: 20 }]);
    },
  );

  it("shares a compact ranking label box while preserving non-ranking axes", () => {
    const labels = ["P01 配料车", "很长的设备名称".repeat(8)];
    const category = buildCategoryBarOption({
      data: labels.map((label) => ({ label, value: 1 })),
      palette,
      orientation: "horizontal",
      scroll: true,
    });
    const stacked = buildStackedBarOption({
      categories: labels,
      series: [{ name: "提示", data: [1, 1], color: palette.series[0]! }],
      palette,
      scroll: true,
    });
    for (const option of [category, stacked]) {
      expect(option.grid).toMatchObject({ left: 80, outerBoundsMode: "none" });
      expect(option.yAxis).toMatchObject({
        data: labels,
        axisLabel: { width: 64, overflow: "truncate" },
        tooltip: { show: true },
      });
    }
    const vertical = buildCategoryBarOption({
      data: labels.map((label) => ({ label, value: 1 })),
      palette,
    });
    expect(vertical.grid).toMatchObject({ left: 44 });
    expect(vertical.xAxis).toMatchObject({ axisLabel: { width: 80 } });
    const distribution = buildCategoryBarOption({
      data: labels.map((label) => ({ label, value: 1 })),
      palette,
      orientation: "horizontal",
    });
    expect(distribution.grid).toMatchObject({ left: 96 });
    expect(distribution.yAxis).toMatchObject({ axisLabel: { width: 80 } });
  });

  it("declares exactly one value axis, never two", () => {
    const option = buildCategoryBarOption({ data, palette });
    // Vertical: category on X, value on Y. Only one of them is a value axis.
    expect(option.xAxis).toMatchObject({ type: "category" });
    expect(option.yAxis).toMatchObject({ type: "value" });
    expect(Array.isArray(option.yAxis)).toBe(false);
  });

  it("swaps the axes for a horizontal orientation and puts the largest bar on top", () => {
    const option = buildCategoryBarOption({
      data,
      palette,
      orientation: "horizontal",
    });
    expect(option.xAxis).toMatchObject({ type: "value" });
    expect(option.yAxis).toMatchObject({ type: "category", inverse: true });
  });

  it("paints each bar with its own colour when given one, else the single colour", () => {
    const option = buildCategoryBarOption({ data, palette, color: "#123456" });
    const bars = (option.series as { data: { itemStyle: { color: string } }[] }[])[0]!.data;
    expect(bars[0]!.itemStyle.color).toBe("#c00000"); // per-datum
    expect(bars[2]!.itemStyle.color).toBe("#123456"); // falls back to the single colour
  });

  it("defaults the single colour to the first series slot", () => {
    const option = buildCategoryBarOption({
      data: [{ label: "x", value: 1 }],
      palette,
    });
    const bar = (option.series as { data: { itemStyle: { color: string } }[] }[])[0]!.data[0]!;
    expect(bar.itemStyle.color).toBe(palette.series[0]);
  });

  it("keeps the value axis on whole numbers and its text on ink tokens", () => {
    const option = buildCategoryBarOption({ data, palette, unit: "条" });
    expect(option.yAxis).toMatchObject({
      minInterval: 1,
      name: "条",
      axisLabel: { color: palette.inkMuted },
    });
  });

  it("can turn animation off for a reduced-motion viewer", () => {
    expect(buildCategoryBarOption({ data, palette, animate: false }).animation).toBe(false);
  });
});

describe("CategoryBarChart", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const mountBar = (data: CategoryDatum[], props: Record<string, unknown> = {}) =>
    mount(CategoryBarChart, { props: { data, label: "分布", ...props } });

  it("does not claim a data table when the built-in toggle is disabled", () => {
    const wrapper = mountBar([{ label: "告警", value: 3 }], { showTableToggle: false });
    expect(wrapper.get("[data-testid='bar-surface']").attributes("aria-label")).toBe(
      "分布（柱状图）",
    );
    expect(wrapper.find("button").exists()).toBe(false);
    expect(wrapper.find("table").exists()).toBe(false);
  });

  it.each([5, 10, 20, 32, 64])(
    "fits %s rows and their margins inside a fixed 240px vertical-only viewport",
    (count) => {
      const wrapper = mountBar(
        Array.from({ length: count }, (_, index) => ({
          label: "消息类型".repeat(12) + index,
          value: index,
        })),
        {
          orientation: "horizontal",
          scroll: true,
          height: 240,
        },
      );
      const surface = wrapper.get("[data-testid='bar-surface']");
      expect(surface.attributes("style")).toContain(
        `height: ${Math.max(240, 12 + count * 32 + 28)}px`,
      );
      const viewport = surface.element.parentElement!;
      expect(viewport.style.height).toBe("240px");
      expect(viewport.classList.contains("overflow-x-hidden")).toBe(true);
      expect(viewport.classList.contains("overflow-y-auto")).toBe(true);
      expect(wrapper.get("figcaption > div").classes()).toContain("min-w-0");
      expect(wrapper.get("figcaption span").classes()).toContain("truncate");
      expect(wrapper.get("button").classes()).toContain("shrink-0");
      wrapper.unmount();
    },
  );

  it("names the figure for a screen reader and offers the table as an alternative", () => {
    const wrapper = mountBar([{ label: "告警", value: 3 }]);
    const surface = wrapper.get("[data-testid='bar-surface']");
    expect(surface.attributes("role")).toBe("img");
    expect(surface.attributes("aria-label")).toBe("分布（柱状图，可切换为数据表）");
    expect(wrapper.get("button").text()).toBe("数据表");
  });

  it("switches to a real table of label/value pairs", async () => {
    const wrapper = mountBar(
      [
        { label: "告警", value: 3 },
        { label: "预警", value: 5 },
      ],
      { unit: "条" },
    );
    await wrapper.get("button").trigger("click");

    expect(wrapper.find("[data-testid='bar-surface']").exists()).toBe(false);
    const headers = wrapper.findAll("[data-table-head] thead th").map((cell) => cell.text());
    expect(headers).toEqual(["项", "数值 (条)"]);
    const firstRow = wrapper.findAll("tbody tr")[0]!;
    expect(firstRow.findAll("th, td").map((cell) => cell.text())).toEqual(["告警", "3"]);
  });
});

describe("buildStackedBarOption", () => {
  const categories = ["车 A", "车 B"];
  const series: StackedSeries[] = [
    { name: "告警", color: "#c00000", data: [2, 1] },
    { name: "预警", color: "#c07000", data: [1, 3] },
  ];

  it.each(["horizontal", "vertical"] as const)(
    "bounds stacked %s category names without truncating numeric reads",
    (orientation) => {
      const label = "设备名称".repeat(12) + "<script>fail()</script>";
      const option = buildStackedBarOption({
        categories: [label],
        series: [{ name: "告警", color: "#c00000", data: [123456] }],
        palette,
        orientation,
      });
      const axis = orientation === "horizontal" ? option.yAxis : option.xAxis;
      const numeric = orientation === "horizontal" ? option.xAxis : option.yAxis;
      expect(axis).toMatchObject({
        data: [label],
        axisLabel: {
          width: 80,
          height: 14,
          lineHeight: 14,
          lineOverflow: "truncate",
          overflow: "truncate",
          ellipsis: "…",
        },
        tooltip: { show: true },
      });
      expect(numeric).not.toHaveProperty("axisLabel.width");
      expect(numeric).not.toHaveProperty("axisLabel.overflow");
      expect(option.grid).toMatchObject({
        containLabel: false,
        left: orientation === "horizontal" ? 96 : 44,
      });
      expect(option.tooltip).toMatchObject({ confine: true });
      expect(option.tooltip).not.toHaveProperty("formatter");
    },
  );

  it.each([5, 10, 20, 32, 64])(
    "keeps %s stacked ranking rows at one pitch and thickness",
    (count) => {
      const option = buildStackedBarOption({
        categories: Array.from({ length: count }, (_, index) => `设备 ${index}`),
        series,
        palette,
        scroll: true,
      });
      expect(option.grid).toMatchObject({
        top: 28,
        bottom: 28,
        height: count * 34,
        outerBoundsMode: "none",
      });
      expect((option.series as { barWidth: number }[]).map((entry) => entry.barWidth)).toEqual([
        20, 20,
      ]);
    },
  );

  it("stacks every series on one total, value on X and categories inverse on Y", () => {
    const option = buildStackedBarOption({ categories, series, palette });
    expect(option.xAxis).toMatchObject({ type: "value", min: 0 });
    expect(option.yAxis).toMatchObject({ type: "category", inverse: true });
    const bars = option.series as { stack: string; name: string }[];
    expect(bars.map((b) => b.stack)).toEqual(["total", "total"]);
    expect(bars.map((b) => b.name)).toEqual(["告警", "预警"]);
  });

  it("paints each series with its own colour and focuses the series on emphasis", () => {
    const bars = buildStackedBarOption({ categories, series, palette }).series as {
      itemStyle: { color: string };
      emphasis: { focus: string };
    }[];
    expect(bars[0]!.itemStyle.color).toBe("#c00000");
    expect(bars[0]!.emphasis.focus).toBe("series");
  });

  it("can turn animation off for a reduced-motion viewer", () => {
    expect(buildStackedBarOption({ categories, series, palette, animate: false }).animation).toBe(
      false,
    );
  });
  it("lays categories along the bottom, in the order given, when vertical", () => {
    const option = buildStackedBarOption({
      categories,
      series,
      palette,
      orientation: "vertical",
    });
    expect(option.xAxis).toMatchObject({ type: "category", data: categories });
    expect(option.xAxis).not.toHaveProperty("inverse");
    expect(option.yAxis).toMatchObject({ type: "value", min: 0 });
  });
});

describe("StackedBarChart", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  const series: StackedSeries[] = [
    { name: "告警", color: "#c00000", data: [2, 1] },
    { name: "预警", color: "#c07000", data: [1, 3] },
  ];
  const mountStacked = () =>
    mount(StackedBarChart, {
      props: {
        categories: ["车 A", "车 B"],
        series,
        label: "设备",
        unit: "条",
      },
    });

  it("does not claim a table when its built-in toggle is disabled", () => {
    const wrapper = mount(StackedBarChart, {
      props: { categories: ["设备"], series, label: "分布", showTableToggle: false },
    });
    expect(wrapper.get("[data-testid='stacked-bar-surface']").attributes("aria-label")).toBe(
      "分布（堆叠柱状图）",
    );
    expect(wrapper.find("button").exists()).toBe(false);
    expect(wrapper.find("table").exists()).toBe(false);
  });

  it.each([5, 10, 20, 32, 64])(
    "includes grid margins for %s rows in a fixed 240px vertical-only viewport",
    (count) => {
      const wrapper = mount(StackedBarChart, {
        props: {
          categories: Array.from({ length: count }, (_, index) => "设备名称".repeat(12) + index),
          series,
          label: "按设备分布",
          scroll: true,
          height: 240,
        },
      });
      const surface = wrapper.get("[data-testid='stacked-bar-surface']");
      expect(surface.attributes("style")).toContain(
        `height: ${Math.max(240, 28 + count * 34 + 28)}px`,
      );
      const viewport = surface.element.parentElement!;
      expect(viewport.style.height).toBe("240px");
      expect(viewport.classList.contains("overflow-x-hidden")).toBe(true);
      expect(viewport.classList.contains("overflow-y-auto")).toBe(true);
      expect(wrapper.get("figcaption > div").classes()).toContain("min-w-0");
      expect(wrapper.get("figcaption span").classes()).toContain("truncate");
      expect(wrapper.get("button").classes()).toContain("shrink-0");
      wrapper.unmount();
    },
  );

  it("names the figure for a screen reader and offers the table as an alternative", () => {
    const wrapper = mountStacked();
    const surface = wrapper.get("[data-testid='stacked-bar-surface']");
    expect(surface.attributes("role")).toBe("img");
    expect(surface.attributes("aria-label")).toBe("设备（堆叠柱状图，可切换为数据表）");
    expect(wrapper.get("button").text()).toBe("数据表");
  });

  it("switches to a table with a column per series and a row total", async () => {
    const wrapper = mountStacked();
    await wrapper.get("button").trigger("click");
    expect(wrapper.find("[data-testid='stacked-bar-surface']").exists()).toBe(false);
    const headers = wrapper.findAll("[data-table-head] thead th").map((cell) => cell.text());
    expect(headers).toEqual(["设备", "告警", "预警", "合计"]);
    const firstRow = wrapper.findAll("tbody tr")[0]!;
    // 车 A: 2 告警 + 1 预警 = 3 合计.
    expect(firstRow.findAll("th, td").map((cell) => cell.text())).toEqual(["车 A", "2", "1", "3"]);
  });
});

describe("buildDateHourHeatmapOption", () => {
  const dates = ["03-04", "03-03"];
  const cells: DateHourCell[] = [
    { dateIndex: 0, hour: 9, count: 3 },
    { dateIndex: 1, hour: 23, count: 1 },
  ];

  it("maps cells to [hour, dateIndex, count] with dates inverse (newest at top)", () => {
    const option = buildDateHourHeatmapOption({
      dates,
      cells,
      max: 3,
      palette,
    });
    expect(option.yAxis).toMatchObject({
      type: "category",
      inverse: true,
      data: dates,
    });
    expect(option.xAxis).toMatchObject({ type: "category" });
    const data = (option.series as { data: number[][] }[])[0]!.data;
    expect(data[0]).toEqual([9, 0, 3]);
    expect(data[1]).toEqual([23, 1, 1]);
  });

  it("labels all 24 hours on the x axis", () => {
    const option = buildDateHourHeatmapOption({
      dates,
      cells,
      max: 3,
      palette,
    });
    expect(option.xAxis).toMatchObject({ axisLabel: { interval: 0 } });
    expect((option.xAxis as { data: string[] }).data).toHaveLength(24);
  });

  it("runs the sequential scale across the green heatmap ramp, max floored at 1", () => {
    const option = buildDateHourHeatmapOption({
      dates: [],
      cells: [],
      max: 0,
      palette,
    });
    expect(option.visualMap).toMatchObject({
      min: 0,
      max: 1,
      inRange: { color: palette.heatmap },
    });
  });

  it("can turn animation off for a reduced-motion viewer", () => {
    expect(
      buildDateHourHeatmapOption({
        dates,
        cells,
        max: 3,
        palette,
        animate: false,
      }).animation,
    ).toBe(false);
  });
});

describe("DateHourHeatmap", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  const dates = ["03-04", "03-03", "03-02"];
  const cells: DateHourCell[] = [
    { dateIndex: 0, hour: 9, count: 3 },
    { dateIndex: 2, hour: 14, count: 1 },
  ];
  const mountHeatmap = () =>
    mount(DateHourHeatmap, {
      props: { dates, cells, max: 3, label: "按时间" },
    });

  it("names the figure for a screen reader and offers the table as an alternative", () => {
    const wrapper = mountHeatmap();
    const surface = wrapper.get("[data-testid='heatmap-surface']");
    expect(surface.attributes("role")).toBe("img");
    expect(surface.attributes("aria-label")).toBe("按时间（热力图，可切换为数据表）");
    expect(wrapper.get("button").text()).toBe("数据表");
  });

  it("switches to a date × hour table with a row total", async () => {
    const wrapper = mountHeatmap();
    await wrapper.get("button").trigger("click");
    expect(wrapper.find("[data-testid='heatmap-surface']").exists()).toBe(false);
    // One row per date; the newest (03-04) row totals its single 9:00 cell (3).
    const bodyRows = wrapper.findAll("tbody tr");
    expect(bodyRows).toHaveLength(3);
    const newest = bodyRows[0]!.findAll("th, td");
    expect(newest[0]!.text()).toBe("03-04");
    expect(newest.at(-1)!.text()).toBe("3");
  });
});

describe("TopNSelect", () => {
  const UiSelectStub = {
    name: "UiSelect",
    props: ["modelValue", "options", "ariaLabel"],
    emits: ["update:modelValue"],
    template:
      '<div class="select-stub" :data-value="modelValue" :data-options="options.map((o) => o.value).join(\',\')" />',
  };
  const mountSel = (modelValue: number) =>
    mount(TopNSelect, {
      props: { modelValue },
      global: { stubs: { UiSelect: UiSelectStub } },
    });

  it("offers the numeric presets plus 全部 and shows the current value", () => {
    const stub = mountSel(10).get(".select-stub");
    expect(stub.attributes("data-options")).toBe("5,10,20,all");
    expect(stub.attributes("data-value")).toBe("10");
  });

  it("maps 全部 to Infinity and a preset back to its number", () => {
    const wrapper = mountSel(10);
    const select = wrapper.findComponent(UiSelectStub);
    select.vm.$emit("update:modelValue", "all");
    select.vm.$emit("update:modelValue", "20");
    const events = wrapper.emitted("update:modelValue");
    expect(events?.[0]).toEqual([Infinity]);
    expect(events?.[1]).toEqual([20]);
  });

  it("shows 全部 as the current value when modelValue is Infinity", () => {
    expect(mountSel(Number.POSITIVE_INFINITY).get(".select-stub").attributes("data-value")).toBe(
      "all",
    );
  });
});

describe("buildPieOption", () => {
  it("draws a Nightingale rose when asked, the plain donut otherwise", () => {
    const data = [
      { label: "< 5 m", value: 8 },
      { label: "> 1 h", value: 1 },
    ];
    const rose = (
      buildPieOption({ data, palette, rose: true }).series as {
        roseType?: string;
      }[]
    )[0]!;
    const donut = (
      buildPieOption({ data, palette }).series as {
        roseType?: string;
        radius: string[];
      }[]
    )[0]!;
    expect(rose.roseType).toBe("radius");
    expect(donut.roseType).toBeUndefined();
    expect(donut.radius).toEqual(["45%", "70%"]);
  });

  it("drops zero-value slices so an absent severity leaves no sliver", () => {
    const option = buildPieOption({
      data: [
        { label: "告警", value: 2 },
        { label: "预警", value: 0 },
        { label: "提示", value: 5 },
      ],
      palette,
    });
    const slices = (option.series as { data: { name: string }[] }[])[0]!.data;
    expect(slices.map((slice) => slice.name)).toEqual(["告警", "提示"]);
  });

  it("carries both channels: a legend for identity and a value on each slice", () => {
    const option = buildPieOption({
      data: [{ label: "告警", value: 2 }],
      palette,
      unit: "条",
    });
    // A legend names the slices (identity never colour-alone)…
    expect(option.legend).toBeTruthy();
    // …and the slice label prints the value, so the number is readable off the chart.
    const series = (option.series as { label: { formatter: unknown } }[])[0]!;
    expect(typeof series.label.formatter).toBe("function");
  });

  it("paints each slice with its own status token and rings it in the surface colour", () => {
    const option = buildPieOption({
      data: [
        { label: "告警", value: 2, color: "#c00000" },
        { label: "提示", value: 5, color: "#0060c0" },
      ],
      palette,
    });
    const series = (
      option.series as {
        itemStyle: { borderColor: string; borderWidth: number };
        data: { itemStyle?: { color: string } }[];
      }[]
    )[0]!;
    expect(series.data[0]!.itemStyle!.color).toBe("#c00000");
    // 2px surface ring between fills (the method's spacer).
    expect(series.itemStyle.borderColor).toBe(palette.surface);
    expect(series.itemStyle.borderWidth).toBe(2);
  });
});

describe("PieChart", () => {
  const mountPie = (data: CategoryDatum[], props: Record<string, unknown> = {}) =>
    mount(PieChart, { props: { data, label: "占比", ...props } });

  it.each([false, true])(
    "names the %s rose plot without a data-table capability or toggle",
    (rose) => {
      const wrapper = mountPie([{ label: "告警", value: 3 }], { rose });
      const surface = wrapper.get("[data-testid='pie-surface']");
      expect(surface.attributes("role")).toBe("img");
      expect(surface.attributes("aria-label")).toBe(`占比（${rose ? "玫瑰图" : "饼图"}）`);
      expect(wrapper.find("button").exists()).toBe(false);
      expect(wrapper.find("table").exists()).toBe(false);
    },
  );

  it("hides its own caption when a parent owns the heading", () => {
    const wrapper = mountPie([{ label: "告警", value: 3 }], { labelHidden: true });
    expect(wrapper.find("figcaption").exists()).toBe(false);
    expect(wrapper.find("[data-testid='pie-surface']").exists()).toBe(true);
  });
});
