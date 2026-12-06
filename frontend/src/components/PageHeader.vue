<script setup lang="ts">
/**
 * Shared page frame: title, optional information lede, actions and content. The title is
 * an h2 below the shell's product h1, keeping heading levels consistent across pages.
 *
 * A lede is content, not an explanation of what the page is. Repeated page descriptions
 * consume space without helping returning operators; device identity and a missing-page
 * explanation can be useful. State-dependent guidance belongs with the affected content.
 *
 * `scrollContent` keeps the title/actions fixed and gives long content its own scrollport.
 * It is opt-in because a page with its own viewport-filling panels must not gain a nested
 * scroller. `fillHeight` supplies the height without adding that scrollport: flex-1 map
 * panels need a sized ancestor to use the available space instead of intrinsic height.
 * `scrollContent` implies `fillHeight`. See docs/design/ux-decisions.md.
 */
defineProps<{
  title: string;
  lede?: string;
  /** Fill the viewport and scroll the content, instead of scrolling the whole page. */
  scrollContent?: boolean;
  /**
   * Fill the viewport **without** adding a scroll container — for a page that lays out
   * its own viewport-filling panels and scrolls inside them. See the note below.
   */
  fillHeight?: boolean;
}>();
</script>

<template>
  <div
    class="flex min-h-0 flex-col gap-4"
    :class="{ 'h-full': scrollContent || fillHeight }"
    :data-page-fill="scrollContent || fillHeight ? '' : undefined"
  >
    <!--
      `min-h-8` fixes the title band to 32px whether or not an action sits beside the heading.
      Without it the row's height came from its tallest child — 32px with a button (设备), but the
      bare `h2`'s line box (~27px) or 总览's right-hand text (~32px) otherwise — so the content
      below started at a different offset on every page. Pinning the minimum makes that offset one
      number. `items-start` keeps a title+lede block top-aligned against the action.
    -->
    <div class="flex min-h-8 flex-wrap items-start justify-between gap-3">
      <div class="flex min-w-0 flex-col gap-1">
        <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h2 class="text-xl font-semibold text-ink">{{ title }}</h2>
          <!-- Inline beside the title: a secondary identifier that reads with the name
               rather than under it (the device id on 设备详情). Absent on every other page. -->
          <slot name="titleSuffix" />
        </div>
        <p v-if="lede" class="max-w-prose text-sm text-ink-muted">{{ lede }}</p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <slot name="actions" />
      </div>
    </div>
    <!--
      The wrapper repeats `flex flex-col gap-4` on purpose: the slot's children are
      otherwise laid out by the root, and moving them into a plain `div` would drop
      the spacing between them.

      `relative` is load-bearing, not decoration. A scroll container only clips
      absolutely-positioned descendants whose containing block it *is* — so without it,
      every `sr-only` element inside (`position: absolute`) escaped the clip and was
      contained by the initial containing block instead. On 系统状态 the table's
      `<caption class="sr-only">` sat at document y=1191 and stretched the **document**
      to 1192px against a 900px viewport: the page-level scrollbar this prop exists to
      remove, reintroduced by a 1px invisible box. Measured, not guessed.
    -->
    <div v-if="scrollContent" class="relative flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
      <slot />
    </div>
    <slot v-else />
  </div>
</template>
