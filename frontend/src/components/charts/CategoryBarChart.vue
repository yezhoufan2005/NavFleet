<script setup lang="ts">
/**
 * A categorical bar chart, plus the data table that stands in for it.
 *
 * Sibling to `TimeSeriesChart.vue` and built on the same contract: the option is produced by a
 * pure builder (`categoryBarOption.ts`) so it is testable without a canvas, ECharts copies
 * colours at `setOption` time so a theme switch rebuilds the option (`useChartTheme` watches),
 * and a data table ships alongside because identity/magnitude must be readable without colour.
 *
 * Used for history's severity distribution and reports' message-type ranking. History's
 * device ranking uses `StackedBarChart`; its date/hour distribution uses `DateHourHeatmap`.
 */
import { computed, ref, useTemplateRef } from "vue";
import type { CSSProperties } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiScrollTable from "@/components/ui/UiScrollTable.vue";
import { useChartTheme } from "@/composables/useChartTheme";
import { useEchart } from "@/composables/useEchart";
import { vOverflowTitle } from "@/directives/overflowTitle";
import { textClasses } from "@/lib/uiClasses";
import {
  buildCategoryBarOption,
  CATEGORY_BAR_HORIZONTAL_LAYOUT,
  echarts,
  type BarOrientation,
  type CategoryDatum,
} from "./categoryBarOption";

const {
  data,
  label,
  unit,
  height = 260,
  orientation = "vertical",
  color,
  scroll = false,
  labelHidden = false,
  showTableToggle = true,
  tableView = undefined,
} = defineProps<{
  data: readonly CategoryDatum[];
  /** Accessible name for the figure, and the table's caption. */
  label: string;
  unit?: string;
  height?: number;
  orientation?: BarOrientation;
  color?: string;
  /**
   * Keep the card at `height` and let the plot grow downward past it with one vertical scrollbar,
   * instead of compressing every bar to fit. Applies to horizontal bars only — charts never scroll
   * sideways (that is reserved for data tables), so a vertical-bar chart ignores this and fills the
   * width. Off by default — a fixed 3-bar chart needs none.
   */
  scroll?: boolean;
  /** Keep `label` as the accessible name but drop the visible caption (a parent shows the heading). */
  labelHidden?: boolean;
  /** Show the built-in 图表/数据表 toggle when the parent does not control the view. */
  showTableToggle?: boolean;
  /** Parent-controlled view. When set, the parent supplies the data-table control. */
  tableView?: boolean;
}>();

const { palette, animate } = useChartTheme();

/** Row pitch and grid margins must agree with the option to keep Top-N spacing stable. */
const layout = CATEGORY_BAR_HORIZONTAL_LAYOUT;

/**
 * The plotting surface size. Without `scroll` it fills the fixed-height card. With it, the card
 * stays `height` and the surface grows **downward** while the card scrolls vertically, so a long
 * Top-N stays readable. Charts never scroll horizontally (that is reserved for data tables), so a
 * vertical-orientation chart ignores `scroll` and fills the width, letting the bars compress.
 */
const surfaceStyle = computed<CSSProperties>(() => {
  if (!scroll || orientation !== "horizontal") {
    return { width: "100%", height: "100%" };
  }
  return {
    width: "100%",
    height: `${Math.max(height, layout.top + data.length * layout.rowHeight + layout.bottom)}px`,
  };
});

const surface = useTemplateRef<HTMLElement>("surface");
const localTableView = ref(false);
const showTable = computed(() => tableView ?? (showTableToggle && localTableView.value));
const showLocalToggle = computed(() => tableView === undefined && showTableToggle);
const hasTableAlternative = computed(() => tableView !== undefined || showLocalToggle.value);

const option = computed(() =>
  buildCategoryBarOption({
    data,
    palette: palette.value,
    unit,
    orientation,
    color,
    animate: animate.value,
    scroll,
  }),
);

useEchart({
  engine: echarts,
  surface,
  visible: computed(() => !showTable.value),
  option,
});
</script>

<template>
  <figure class="m-0 flex min-w-0 flex-col gap-2">
    <figcaption
      v-if="!labelHidden || showLocalToggle"
      class="flex min-w-0 items-center justify-between gap-3"
    >
      <div v-if="!labelHidden" class="flex min-w-0 flex-1 items-center gap-2">
        <span v-overflow-title class="text-sm font-medium text-ink" :class="textClasses.field">{{
          label
        }}</span>
        <!-- Header controls keep their width; only the title gives way. -->
        <div v-if="$slots.actions" class="shrink-0"><slot name="actions" /></div>
      </div>
      <span v-else aria-hidden="true" />
      <UiButton
        v-if="showLocalToggle"
        class="shrink-0"
        variant="ghost"
        size="sm"
        :aria-pressed="showTable"
        @click="localTableView = !localTableView"
      >
        {{ showTable ? "图表" : "数据表" }}
      </UiButton>
    </figcaption>

    <div
      v-if="!showTable"
      class="w-full overflow-x-hidden overflow-y-auto"
      :style="{ height: `${height}px` }"
    >
      <div
        ref="surface"
        :style="surfaceStyle"
        role="img"
        :aria-label="`${label}（柱状图${hasTableAlternative ? '，可切换为数据表' : ''}）`"
        data-testid="bar-surface"
      />
    </div>

    <!-- Data-table view — the shared scroll-table shell (gray header covers the scrollbar, columns
         aligned, pinned to the chart's height so toggling never resizes the card). Both columns
         sized per the shared width standard; 项 (device / severity name) has the larger base. -->
    <UiScrollTable v-else :label="label" :height="height" min-width="12rem">
      <template #colgroup>
        <col class="w-28" />
        <col class="w-20" />
      </template>
      <template #head>
        <tr>
          <th scope="col" class="px-3 py-2 font-medium">项</th>
          <th scope="col" class="px-3 py-2 font-medium">
            数值<template v-if="unit"> ({{ unit }})</template>
          </th>
        </tr>
      </template>
      <tr v-for="datum in data" :key="datum.label" class="border-b border-border last:border-b-0">
        <th scope="row" class="px-3 py-1.5 text-xs font-normal whitespace-nowrap text-ink-muted">
          {{ datum.label }}
        </th>
        <td class="px-3 py-1.5 font-mono text-xs tabular-nums text-ink">
          {{ datum.value }}
        </td>
      </tr>
    </UiScrollTable>
  </figure>
</template>
