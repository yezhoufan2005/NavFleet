<script setup lang="ts">
/** Keep the visual header above the scrollbars, with column headings in the data table. */
import { computed, onMounted, onUpdated, ref, useTemplateRef } from "vue";
import { useScrollbarGutter } from "@/composables/useScrollbarGutter";

const { label, height, maxHeight, minWidth, flush } = defineProps<{
  label?: string;
  /** Fixed total height, shared with the chart view. */
  height?: number;
  /** Maximum height of the content rows, excluding the visual header. */
  maxHeight?: string;
  minWidth?: string;
  flush?: boolean;
}>();

const head = useTemplateRef<HTMLElement>("head");
const body = useTemplateRef<HTMLElement>("body");
const gutter = useScrollbarGutter(body);
const horizontalGutter = useScrollbarGutter(body, "horizontal");
const columnLabels = ref<string[]>([]);
const hasHeadControls = ref(false);

// Render the header slot only once. Its plain labels supply native column headings in
// the body table, without duplicating the help buttons or their generated IDs.
const syncColumnLabels = (): void => {
  const cells = head.value?.querySelectorAll<HTMLTableCellElement>("thead th");
  if (!cells) return;
  const labels = Array.from(cells, (cell) => {
    const copy = cell.cloneNode(true) as HTMLElement;
    copy
      .querySelectorAll("svg, .sr-only, [aria-hidden='true'], [role='tooltip']")
      .forEach((node) => node.remove());
    return copy.textContent?.replace(/\s+/g, " ").trim() ?? "";
  });
  if (
    labels.length !== columnLabels.value.length ||
    labels.some((text, i) => text !== columnLabels.value[i])
  ) {
    columnLabels.value = labels;
  }
  hasHeadControls.value = Boolean(
    head.value?.querySelector("button, a[href], input, select, textarea, [tabindex='0']"),
  );
};
onMounted(syncColumnLabels);
onUpdated(syncColumnLabels);

const headTrackStyle = computed(() => ({
  paddingRight: `${gutter.value}px`,
  ...(minWidth ? { minWidth: `calc(${minWidth} + ${gutter.value}px)` } : {}),
}));
const syncHead = (): void => {
  if (head.value && body.value) head.value.scrollLeft = body.value.scrollLeft;
};
const forwardWheel = (event: WheelEvent): void => {
  if (body.value && event.deltaX) body.value.scrollLeft += event.deltaX;
};
</script>

<template>
  <div
    class="flex flex-col overflow-hidden bg-surface-raised"
    :class="flush ? '' : 'rounded-md border border-border'"
    :style="height ? { height: `${height}px` } : undefined"
  >
    <div
      ref="head"
      class="shrink-0 overflow-hidden bg-surface-sunken"
      :aria-hidden="!hasHeadControls || undefined"
      data-table-head
      @wheel="forwardWheel"
    >
      <div :style="headTrackStyle">
        <table role="presentation" class="w-full table-fixed border-collapse text-left text-sm">
          <slot name="colgroup" />
          <thead class="text-2xs text-ink-muted uppercase">
            <slot name="head" />
          </thead>
        </table>
      </div>
    </div>
    <div
      ref="body"
      class="min-h-0 flex-1 overflow-auto border-t border-border"
      :style="
        maxHeight && !height
          ? { maxHeight: `calc(${maxHeight} + ${horizontalGutter}px)` }
          : undefined
      "
      tabindex="0"
      role="region"
      :aria-label="label ? `${label} 数据表` : undefined"
      data-table-body
      @scroll="syncHead"
    >
      <table class="w-full table-fixed border-collapse text-left text-sm" :style="{ minWidth }">
        <caption v-if="label" class="sr-only">
          {{
            label
          }}
        </caption>
        <slot name="colgroup" />
        <thead class="sr-only">
          <tr>
            <th v-for="(text, index) in columnLabels" :key="index" scope="col">{{ text }}</th>
          </tr>
        </thead>
        <tbody>
          <slot />
        </tbody>
      </table>
    </div>
  </div>
</template>
