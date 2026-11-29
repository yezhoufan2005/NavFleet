import { onBeforeUnmount, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import type { ECharts } from "echarts/core";
import type { EChartsOption } from "echarts";

interface ChartEngine {
  init: (
    element: HTMLElement,
    theme?: string | object,
    options?: { renderer?: "canvas" | "svg" },
  ) => ECharts;
}

export interface UseEchartOptions {
  engine: ChartEngine;
  surface: Readonly<ShallowRef<HTMLElement | null>>;
  visible: Readonly<Ref<boolean>>;
  option: Readonly<Ref<EChartsOption>>;
}

/**
 * Own the lifecycle shared by the simple chart components.
 *
 * A chart is mounted only while its canvas is visible. Switching to the data table disposes the
 * instance and its ResizeObserver, so hidden canvases do not keep animating or holding a DOM node.
 * The option watcher handles data and theme changes; the caller remains responsible for any
 * chart-specific patch such as a playback cursor or replaceMerge policy.
 */
export const useEchart = ({ engine, surface, visible, option }: UseEchartOptions) => {
  const chart = shallowRef<ECharts | null>(null);
  let observer: ResizeObserver | null = null;

  const disposeChart = (): void => {
    observer?.disconnect();
    observer = null;
    try {
      chart.value?.dispose();
    } catch {
      // ECharts may return a half-initialized instance when canvas is unavailable.
    }
    chart.value = null;
  };

  const mountChart = (): void => {
    const element = surface.value;
    if (!element || chart.value) return;
    try {
      chart.value = engine.init(element, undefined, { renderer: "canvas" });
      chart.value.setOption(option.value);
      observer = new ResizeObserver(() => chart.value?.resize());
      observer.observe(element);
    } catch {
      // A canvas-less environment keeps the data-table fallback usable.
      disposeChart();
    }
  };

  watch(
    [visible, surface],
    ([isVisible]) => {
      if (isVisible) mountChart();
      else disposeChart();
    },
    { flush: "post", immediate: true },
  );
  watch(option, (next) => chart.value?.setOption(next), { flush: "post" });
  onBeforeUnmount(disposeChart);
};
