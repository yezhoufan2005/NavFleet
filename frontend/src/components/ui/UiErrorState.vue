<script setup lang="ts">
/**
 * The shared first-load error state for pages that cannot render their data region.
 *
 * It keeps a failed read as an announced error instead of a visually inconsistent bare paragraph.
 * The message remains a slot so each page can keep its domain wording without duplicating the
 * accessibility contract.
 */
defineProps<{ message?: string }>();
</script>

<template>
  <p class="text-sm text-critical-ink" role="alert">
    <slot>{{ message }}</slot>
  </p>
</template>
