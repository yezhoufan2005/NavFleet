<script setup lang="ts">
/**
 * A donut or rose pie with named slices, values and hover details, but no data-table view.
 * The surrounding distribution cards switch between this plot and a bar, not a table.
 */
import { computed, useTemplateRef } from "vue";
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
  rose = false,
} = defineProps<{
  data: readonly CategoryDatum[];
  /** Accessible name for the figure. */
  label: string;
  unit?: string;
  height?: number;
  /** Keep `label` as the accessible name but drop the visible caption (a parent shows the heading). */
  labelHidden?: boolean;
  /** Nightingale rose instead of the donut (see `pieOption`). */
  rose?: boolean;
}>();

const { palette, animate } = useChartTheme();
const surface = useTemplateRef<HTMLElement>("surface");
const option = computed(() =>
  buildPieOption({ data, palette: palette.value, unit, animate: animate.value, rose }),
);

useEchart({ engine: echarts, surface, visible: computed(() => true), option });
</script>

<template>
  <figure class="m-0 flex min-w-0 flex-col gap-2">
    <figcaption v-if="!labelHidden" class="text-sm font-medium text-ink">
      {{ label }}
    </figcaption>
    <div class="w-full" :style="{ height: `${height}px` }">
      <div
        ref="surface"
        class="size-full"
        role="img"
        :aria-label="`${label}（${rose ? '玫瑰图' : '饼图'}）`"
        data-testid="pie-surface"
      />
    </div>
  </figure>
</template>
