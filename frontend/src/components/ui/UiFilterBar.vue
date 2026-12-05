<script setup lang="ts">
/**
 * The filter toolbar: a wrapping flex row that holds the page's `UiFilterField`s.
 *
 * A labelled region makes filters reachable as a landmark on every page. The default
 * accessible name is 「筛选」; callers with multiple bars can name them distinctly.
 *
 * Layout only (`flex flex-wrap items-end gap-3`): fields keep their own widths, wrap to the next
 * line when the row runs out, and sit bottom-aligned so captions of different heights still line
 * their controls up.
 */
const { ariaLabel = "筛选" } = defineProps<{ ariaLabel?: string }>();
</script>

<template>
  <section class="flex flex-wrap items-end gap-3" :aria-label="ariaLabel">
    <slot />
  </section>
</template>
