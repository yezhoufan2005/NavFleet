<script setup lang="ts">
/** One table for both axes, with a sticky header and native column-header associations. */
import { useTemplateRef } from "vue";
import { useScrollbarGutter } from "@/composables/useScrollbarGutter";

const { label, height, maxHeight, minWidth, flush } = defineProps<{
  /** Accessible name — the sr-only `<caption>` and the scroll region's `aria-label`. */
  label?: string;
  /** Fixed card height in px (keeps 图表/数据表 toggle from resizing). Omit for content height. */
  height?: number;
  /** Cap when not fixed-height (e.g. "24rem") — the body grows to content then scrolls. */
  maxHeight?: string;
  /** Floor width (CSS) below which columns would crush; past it the table scrolls horizontally. */
  minWidth?: string;
  /**
   * Drop this shell's own rounded border so it sits flush inside a container that already draws
   * one (e.g. a bordered `<details>`), avoiding a double border and leaving the gray header with
   * square, flat top corners rather than rounded ones.
   */
  flush?: boolean;
}>();

const region = useTemplateRef<HTMLElement>("region");
const gutter = useScrollbarGutter(region);
</script>

<template>
  <div
    ref="region"
    class="overflow-auto bg-surface-raised"
    :class="flush ? '' : 'rounded-md border border-border'"
    :style="{
      height: height ? `${height}px` : undefined,
      maxHeight: !height && maxHeight ? `calc(${maxHeight} + ${gutter}px)` : undefined,
    }"
    tabindex="0"
    role="region"
    :aria-label="label ? `${label} 数据表` : undefined"
  >
    <table class="w-full table-fixed border-collapse text-left text-sm" :style="{ minWidth }">
      <caption v-if="label" class="sr-only">
        {{
          label
        }}
      </caption>
      <slot name="colgroup" />
      <thead
        class="sticky top-0 z-10 bg-surface-sunken text-2xs text-ink-muted uppercase shadow-[0_1px_var(--color-border)]"
      >
        <slot name="head" />
      </thead>
      <tbody>
        <slot />
      </tbody>
    </table>
  </div>
</template>
