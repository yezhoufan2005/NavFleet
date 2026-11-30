<script setup lang="ts">
/**
 * A donut pie, plus the data table that stands in for it.
 *
 * Sibling to `CategoryBarChart.vue` / `TimeSeriesChart.vue` on the same contract: a pure option
 * builder (`pieOption.ts`) tested without a canvas, colours rebuilt on a theme switch
 * (`useChartTheme`), and a table alternative so identity/value are readable without colour.
 *
 * A parent can own the heading and view controls while using this component's plot and table.
 */
import { computed, ref, useTemplateRef } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiScrollTable from "@/components/ui/UiScrollTable.vue";
import { useChartTheme } from "@/composables/useChartTheme";
import { useEchart } from "@/composables/useEchart";
import type { CategoryDatum } from "./categoryBarOption";
import { buildPieOption, echarts } from "./pieOption";

const {
  data,
  label,
  unit,
  height = 260,
  labelHidden = false,
  showTableToggle = true,
  tableView = undefined,
  rose = false,
} = defineProps<{
  data: readonly CategoryDatum[];
  /** Accessible name for the figure, and the table's caption. */
  label: string;
  unit?: string;
  height?: number;
  /** Keep `label` as the accessible name but drop the visible caption (a parent shows the heading). */
  labelHidden?: boolean;
  /** Show the built-in 图表/数据表 toggle when the parent does not control the view. */
  showTableToggle?: boolean;
  /** Parent-controlled view. When set, the parent supplies the data-table control. */
  tableView?: boolean;
  /** Nightingale rose instead of the donut (see `pieOption`). */
  rose?: boolean;
}>();

const { palette, animate } = useChartTheme();

const surface = useTemplateRef<HTMLElement>("surface");
const localTableView = ref(false);
const showTable = computed(() => tableView ?? (showTableToggle && localTableView.value));
const showLocalToggle = computed(() => tableView === undefined && showTableToggle);
const hasTableAlternative = computed(() => tableView !== undefined || showLocalToggle.value);

const option = computed(() =>
  buildPieOption({
    data,
    palette: palette.value,
    unit,
    animate: animate.value,
    rose,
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
  <figure class="m-0 flex flex-col gap-2">
    <figcaption
      v-if="!labelHidden || showLocalToggle"
      class="flex items-center justify-between gap-3"
    >
      <span v-if="!labelHidden" class="text-sm font-medium text-ink">{{ label }}</span>
      <span v-else aria-hidden="true" />
      <UiButton
        v-if="showLocalToggle"
        variant="ghost"
        size="sm"
        :aria-pressed="showTable"
        @click="localTableView = !localTableView"
      >
        {{ showTable ? "图表" : "数据表" }}
      </UiButton>
    </figcaption>

    <div v-if="!showTable" class="w-full" :style="{ height: `${height}px` }">
      <div
        ref="surface"
        class="size-full"
        role="img"
        :aria-label="`${label}（${rose ? '玫瑰图' : '饼图'}${hasTableAlternative ? '，可切换为数据表' : ''}）`"
        data-testid="pie-surface"
      />
    </div>

    <!-- Data-table view — the shared scroll-table shell, pinned to the chart's height so toggling
         never resizes the card. Both columns sized per the shared width standard. -->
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
