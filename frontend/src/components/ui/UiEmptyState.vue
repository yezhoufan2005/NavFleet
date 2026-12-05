<script setup lang="ts">
/**
 * The "filters matched nothing" placeholder — a bordered, raised, centred panel that stands in the
 * body's place so a bare column header never reads as "there is no data at all".
 *
 * One shared shape keeps empty lists distinct from loading and unavailable states.
 * The slot supplies the message; role=status announces the result to assistive tech.
 */
</script>

<template>
  <p
    class="m-0 rounded-md border border-border bg-surface-raised p-4 text-center text-sm text-ink-muted"
    role="status"
  >
    <slot />
  </p>
</template>
