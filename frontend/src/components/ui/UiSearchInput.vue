<script setup lang="ts">
/**
 * The search input — `UiInput type="search"` fixed at one shared width.
 *
 * Shared 9–18rem width bounds keep search fields readable without letting neighbouring
 * controls determine arbitrary widths. Native type=search supplies the searchbox role
 * and browser clear button; forwarding Enter lets debounced callers commit immediately.
 */
import UiInput from "@/components/ui/UiInput.vue";

const { modelValue, placeholder, ariaLabel } = defineProps<{
  modelValue: string;
  placeholder?: string;
  ariaLabel?: string;
}>();

defineEmits<{ "update:modelValue": [string]; enter: [] }>();
</script>

<template>
  <UiInput
    type="search"
    class="w-full min-w-36 max-w-72"
    :model-value="modelValue"
    :placeholder="placeholder"
    :aria-label="ariaLabel"
    @update:model-value="(value) => $emit('update:modelValue', value)"
    @keydown.enter.prevent="$emit('enter')"
  />
</template>
