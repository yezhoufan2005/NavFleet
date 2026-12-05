<script setup lang="ts">
/**
 * Shimmer placeholder for content that has not arrived yet.
 *
 * ## Why this exists at all
 *
 * A pending request must not look like an empty result. This is the low-level visual
 * primitive; pages use `UiLoading` for content-shaped placeholders and loading semantics.
 *
 * ## `aria-hidden`, and where the announcement actually lives
 *
 * Bars are hidden from assistive tech because empty boxes say nothing about loading.
 * `UiLoading` supplies `aria-busy` and an optional live label. Bespoke stat-value slots
 * must supply the same region semantics themselves; this visual primitive alone does not
 * announce progress.
 *
 * ## Why sizing is a preset rather than a prop
 *
 * A placeholder whose height differs from the content it stands in for does not remove
 * the layout jump, it moves the jump to the moment the data lands. So each variant is
 * pinned to a real line box — see `value` below, which is the one that has to be kept
 * in step with the type scale.
 */

/** `block` fills the height its caller gives the component (a chart canvas, a map). */
type Variant = "line" | "value" | "card" | "block";

const { rows = 1, variant = "line" } = defineProps<{
  /** How many placeholder bars to render. */
  rows?: number;
  variant?: Variant;
}>();
</script>

<template>
  <div class="skeleton-stack" aria-hidden="true">
    <div v-for="row in rows" :key="row" class="skeleton" :class="`skeleton-${variant}`" />
  </div>
</template>

<style scoped>
/*
 * Scoped CSS rather than utilities: the sweep is a keyframed `background-position` on a
 * gradient, which has no utility equivalent, and the variant heights are measurements
 * that want the comment next to them rather than a number inline in a template.
 */
.skeleton-stack {
  display: grid;
  gap: 0.625rem;
}

.skeleton {
  position: relative;
  overflow: hidden;
  border-radius: var(--radius-sm);
  /* Two stops of the same surface ramp: reads as a block on both themes without
     inventing a colour token that only this file would use. */
  background: linear-gradient(
    90deg,
    var(--color-surface-sunken) 0%,
    var(--color-border) 50%,
    var(--color-surface-sunken) 100%
  );
  background-size: 200% 100%;
  animation: skeleton-sweep 1.4s ease-in-out infinite;
}

.skeleton-line {
  height: 14px;
}

/*
 * The value preset reserves the `--text-3xl` line box (30px × 1.2 = 36px).
 * Keep it aligned with the type scale to avoid a layout jump when the value arrives.
 */
.skeleton-value {
  height: 36px;
}

.skeleton-line:last-child:not(:only-child) {
  /* A ragged last line reads as text rather than as a solid block. */
  width: 62%;
}

.skeleton-card {
  height: 74px;
  border-radius: var(--radius-md);
}

.skeleton-stack:has(.skeleton-block) {
  grid-template-rows: 1fr;
}

.skeleton-block {
  height: 100%;
  min-height: 4rem;
  border-radius: var(--radius-md);
}

@keyframes skeleton-sweep {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}

/*
 * A sweeping gradient is exactly the kind of repetitive motion that triggers discomfort
 * for motion-sensitive users, and it repeats indefinitely. Hold a static block instead —
 * the placeholder still communicates "not yet here", which is the whole message.
 */
@media (prefers-reduced-motion: reduce) {
  .skeleton {
    animation: none;
    background: var(--color-border);
  }
}
</style>
