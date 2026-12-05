import * as echarts from "echarts/core";
import { BarChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsOption } from "echarts";
import type { ChartPalette } from "@/composables/useChartTheme";

/**
 * ECharts bar chart, registered once and only the parts we use.
 *
 * The sibling `timeSeriesOption.ts` registers Line; this adds Bar for severity distributions
 * and message-type rankings, and supplies shared category axes/layout to stacked bars.
 * Both files call `echarts.use()`, and registration is additive and idempotent, so importing
 * either (or both) leaves every needed piece registered. Keeping the list explicit is the
 * same intended friction the time-series file documents: a new chart type is a deliberate line
 * here, not an accidental bundle.
 *
 * jsdom has no canvas, so the unit tests assert on the option object this builds rather than
 * on rendered output — the option is the contract with ECharts.
 */
echarts.use([BarChart, GridComponent, TooltipComponent, CanvasRenderer]);

export { echarts };

/** One bar: a label and its magnitude, with an optional explicit colour. */
export interface CategoryDatum {
  label: string;
  value: number;
  /** Overrides the chart's single colour — used to paint severity bars with status tokens. */
  color?: string;
}

export type BarOrientation = "horizontal" | "vertical";

export interface CategoryBarOptionInput {
  data: readonly CategoryDatum[];
  palette: ChartPalette;
  /** Axis unit / value suffix in the tooltip (e.g. "条"). */
  unit?: string;
  /** Bar direction. Horizontal reads long category labels (device names) without rotation. */
  orientation?: BarOrientation;
  /** Single bar colour when a datum carries none. Defaults to the first series slot. */
  color?: string;
  animate?: boolean;
  /** Fixed row geometry for a horizontal, internally scrolling ranking. */
  scroll?: boolean;
}

export const CATEGORY_BAR_HORIZONTAL_LAYOUT = {
  left: 80,
  labelWidth: 64,
  top: 12,
  bottom: 28,
  rowHeight: 32,
  barWidth: 20,
};

/** Names share a bounded, single-line box; numeric axes keep their unrestricted labels. */
export const buildCategoryAxis = (
  labels: readonly string[],
  palette: ChartPalette,
  labelWidth = 80,
) => ({
  type: "category" as const,
  data: [...labels],
  axisLine: { lineStyle: { color: palette.axis } },
  axisTick: { show: false },
  axisLabel: {
    color: palette.inkMuted,
    fontSize: 11,
    hideOverlap: true,
    width: labelWidth,
    height: 14,
    lineHeight: 14,
    lineOverflow: "truncate" as const,
    overflow: "truncate" as const,
    ellipsis: "…",
  },
  // ECharts retains the raw label and HTML-encodes its built-in component tooltip.
  tooltip: { show: true },
  splitLine: { show: false },
});

/**
 * Builds the ECharts option for a categorical bar chart.
 *
 * Pulled out of the component so the design decisions are testable without a canvas:
 * one value axis (never two), recessive frame, tooltip on ink tokens, and a per-datum colour
 * that lets severity wear its status token while a plain magnitude chart stays single-hued.
 */
export const buildCategoryBarOption = ({
  data,
  palette,
  unit,
  orientation = "vertical",
  color,
  animate = true,
  scroll = false,
}: CategoryBarOptionInput): EChartsOption => {
  const horizontal = orientation === "horizontal";
  const fixedRows = horizontal && scroll;
  const single = color ?? palette.series[0] ?? "#2a78d6";
  const categoryAxis = buildCategoryAxis(
    data.map((datum) => datum.label),
    palette,
    fixedRows ? CATEGORY_BAR_HORIZONTAL_LAYOUT.labelWidth : 80,
  );
  const valueAxis = {
    type: "value" as const,
    name: unit,
    nameTextStyle: {
      color: palette.inkMuted,
      fontSize: 11,
      align: "left" as const,
    },
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: palette.inkMuted, fontSize: 11 },
    splitLine: { lineStyle: { color: palette.grid, width: 1 } },
    // Counts are whole numbers; fractional ticks on a "3 alerts" axis read as noise.
    minInterval: 1,
  };

  return {
    animation: animate,
    backgroundColor: "transparent",
    grid: {
      top: CATEGORY_BAR_HORIZONTAL_LAYOUT.top,
      right: horizontal ? 36 : 16,
      // Fixed rankings reserve their own axis-label space instead of letting ECharts
      // shrink each row by a different amount at every Top-N.
      outerBoundsMode: fixedRows ? "none" : "auto",
      bottom: horizontal ? CATEGORY_BAR_HORIZONTAL_LAYOUT.bottom : 28,
      left: fixedRows ? CATEGORY_BAR_HORIZONTAL_LAYOUT.left : horizontal ? 96 : 44,
      ...(fixedRows ? { height: data.length * CATEGORY_BAR_HORIZONTAL_LAYOUT.rowHeight } : {}),
      containLabel: false,
    },
    tooltip: {
      trigger: "axis",
      confine: true,
      extraCssText: "max-width: min(20rem, 100%); white-space: normal; overflow-wrap: anywhere;",
      axisPointer: { type: "shadow" },
      backgroundColor: palette.surface,
      borderColor: palette.tooltipBorder,
      textStyle: { color: palette.ink, fontSize: 12 },
      valueFormatter: (value) =>
        typeof value === "number" ? `${value}${unit ?? ""}` : String(value),
    },
    // Horizontal: category on Y, value on X. Vertical: the reverse. `inverse` on the Y
    // category axis puts the largest bar at the top for the Top-N reading.
    xAxis: horizontal ? valueAxis : categoryAxis,
    yAxis: horizontal ? { ...categoryAxis, inverse: true } : valueAxis,
    series: [
      {
        type: "bar",
        data: data.map((datum) => ({
          value: datum.value,
          itemStyle: { color: datum.color ?? single, borderRadius: 4 },
        })),
        ...(fixedRows ? { barWidth: CATEGORY_BAR_HORIZONTAL_LAYOUT.barWidth } : {}),
        barMaxWidth: 28,
        emphasis: { focus: "self" },
      },
    ],
  };
};
