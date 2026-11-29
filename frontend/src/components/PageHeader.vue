<script setup lang="ts">
/**
 * The frame every page sits in: title, optional lede, actions slot, content.
 *
 * Exists so the page heading is one decision made once rather than twelve. the previous console
 * had no such thing, and the result is visible in `the earlier parity audit`: heading
 * levels, spacing and whether a page even has a title vary page by page.
 *
 * The title is an `h2`. The product name in the top bar is the document's `h1`, so
 * a page heading is one level below it — that also matches the previous console, which keeps the
 * existing Playwright `getByRole("heading", …)` queries working (they match on
 * name, not level, but the reading order they imply should still be right).
 *
 * ## `lede` is for information, not for describing the page
 *
 * Seven of the nine pages used to carry a sentence explaining what the page was
 * («列表与地图是同一批设备的两种投影»), and manual review asked for all of them gone.
 * Rightly: an operator who opens 设备 twice a shift reads that line zero times, and
 * it costs a permanent band of vertical space on every page above the content they
 * came for. The pages that keep a lede are the two where the line *is* content —
 * 404's explanation, and the device id on 设备详情.
 *
 * If a page genuinely has something to state (场景's read-only red line), it goes in
 * the body, where it sits with the rest of the page's content and can react to state.
 *
 * ## `scrollContent`
 *
 * Two page shapes exist in this console, and originally one of them was accidental.
 * 总览 / 设备 / 报表 / 管理 fill the viewport and scroll *inside* a panel; 系统状态
 * (measured at 1650px against an 852px content area) instead scrolled as a document,
 * so the page title left the screen and, on a page that also has a scrollable table,
 * there were two scrollbars whose targets depended on where the pointer was. Manual
 * review reported that as a bug, and it is: the shell is fixed to `h-dvh`, so a page
 * that outgrows it hands the operator a second, unexpected scroller.
 *
 * Opting in keeps the heading and the actions in place and gives the content its own
 * scroller. It is a prop rather than the default because a page whose content fits has
 * nothing to gain from an extra scroll container, and one that lays out its own
 * viewport-filling panels (设备) must not get a second one wrapped around them.
 *
 * ## `fillHeight`, and the third of a screen 设备 was throwing away
 *
 * That last clause was doing double duty and hiding a defect. 设备 laid out its map with
 * `flex min-h-0 flex-1`, which claims the free space of a parent that **has** a height —
 * and this root had none, because `h-full` was tied to `scrollContent` and 设备 must not
 * have the scroller. So the map resolved to its own intrinsic height: measured at **279px
 * inside an 852px `main`**, with 570px of empty page under it. The devices page exists to
 * make the map the body of the page rather than one cell of a dashboard — the ROADMAP
 * criticises the previous console for showing a site map at «roughly 40% of the viewport», and this was
 * 33%. Found while investigating why the GPS surface rendered nothing at all (a missing
 * `frontend/.env`); the height was the defect underneath that one.
 *
 * `fillHeight` is the height half without the scroller half. `scrollContent` implies it.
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
