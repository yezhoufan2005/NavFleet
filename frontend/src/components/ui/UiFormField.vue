<script setup lang="ts">
/**
 * A form field wrapper that owns the accessible relationship between a label, its control,
 * supporting text and its validation message.
 *
 * The default slot receives `controlAttrs`; a control forwards them to its focusable element.
 * The `label-action` slot keeps an interactive help button outside the control's label.
 * Keeping the relationship here prevents admin dialogs from each inventing a different
 * `aria-describedby` chain or forgetting the required marker when an error is present.
 */
import { computed } from "vue";

const {
  id,
  label,
  required = false,
  help,
  error,
} = defineProps<{
  /** Stable id of the focusable control. */
  id: string;
  label: string;
  required?: boolean;
  help?: string;
  error?: string;
}>();

const helpId = computed(() => `${id}-help`);
const errorId = computed(() => `${id}-error`);
const describedBy = computed(() => {
  const ids: string[] = [];
  if (help) ids.push(helpId.value);
  if (error) ids.push(errorId.value);
  return ids.length ? ids.join(" ") : undefined;
});

const controlAttrs = computed(() => ({
  id,
  required: required || undefined,
  "aria-required": required || undefined,
  "aria-invalid": error ? ("true" as const) : undefined,
  "aria-describedby": describedBy.value,
}));
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <div class="flex items-baseline gap-1">
      <label :for="id" class="flex items-baseline gap-1 text-sm text-ink">
        {{ label }}
        <span v-if="required" aria-hidden="true" class="text-critical-ink">*</span>
        <span v-if="required" class="sr-only">（必填）</span>
      </label>
      <slot name="label-action" />
    </div>
    <slot :control-attrs="controlAttrs" />
    <p v-if="help" :id="helpId" class="m-0 text-xs text-ink-muted">
      <slot name="help">{{ help }}</slot>
    </p>
    <p v-if="error" :id="errorId" class="m-0 text-xs text-critical-ink" role="alert">
      {{ error }}
    </p>
  </div>
</template>
