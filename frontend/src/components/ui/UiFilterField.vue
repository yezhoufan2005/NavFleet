<script setup lang="ts">
/**
 * The label-over-control wrapper every filter bar repeats: a 2xs muted caption stacked above
 * the control with a 4px gap. The control itself goes in the default slot.
 *
 * Pure layout keeps caption scale and gap consistent across filter bars; controls retain
 * their own state and behaviour. A native input gains label association, while custom
 * controls supply their own accessible names.
 *
 * A `<label>` rather than a bare `<div>` keeps parity with what the bars already shipped: for the
 * native `UiInput` (search / date) it associates the caption with the field; for the custom
 * controls (`UiSelect` / `UiMultiSelect` / `UiSegmented`), which carry their own `aria-label`, it
 * is harmless. The caption stays a `<span>` — not a second accessible name — for that reason.
 */
defineProps<{ label: string }>();
</script>

<template>
  <label class="flex flex-col gap-1">
    <span class="text-2xs text-ink-muted">{{ label }}</span>
    <slot />
  </label>
</template>
