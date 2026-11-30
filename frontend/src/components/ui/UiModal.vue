<script setup lang="ts">
/**
 * The modal shell for a create/edit form, factored out of the admin editors (设备 / 编队 / 角色 /
 * 用户组 / 用户 / 场景 / 报码字典 / 定时报表 / 外发) that each hand-rolled the same reka `Dialog`
 * scaffold — `DialogRoot/Portal/Overlay/Content/Title/Description` with a byte-identical content
 * class string. One component ends that drift; it mirrors `UiConfirmDialog` but on `Dialog`
 * (not `AlertDialog`), because these are forms, not "are you sure" confirmations.
 *
 * **Controlled**: the parent owns `open` and closes the dialog itself (so it can keep it up while a
 * save is in flight), via the forwarded `update:open`. The form is the default slot. `title` names
 * the dialog (wired to `DialogTitle` for a11y); `description` is the accessible description, kept
 * visually hidden (`sr-only`) — the forms carry their own visible labels. `maxWidth` picks the
 * content width (md/lg/xl). The content caps at 85vh and scrolls, so a tall form never overflows.
 *
 * `dirty` (the form has unsaved changes) guards the *accidental* exits — Esc and a click on the
 * backdrop — with an in-dialog "放弃修改？" confirmation instead of silently throwing the edit away.
 * The explicit 取消 button inside the form is the user's own choice and closes directly.
 *
 * `pending` (a save is in flight) keeps the dialog up: Esc, a backdrop click and the close request
 * are all ignored until the request resolves, so its result — success toast or error — lands in a
 * dialog the user can still see. Call sites also disable their 取消 button with the same flag.
 */
import { nextTick, ref, watch } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import {
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from "reka-ui";

const {
  open,
  title,
  description = "",
  maxWidth = "md",
  autofocus = true,
  dirty = false,
  pending = false,
} = defineProps<{
  open: boolean;
  title: string;
  description?: string;
  maxWidth?: "md" | "lg" | "xl";
  /**
   * Whether to let the dialog move focus to its first field on open. A 新增 dialog wants that
   * (start typing straight away); an 编辑 dialog does not — it opens pre-filled, and landing the
   * caret in 名称 looks like that field was singled out. When false, focus rests on the panel
   * itself so the focus trap holds but no field is highlighted. Call sites pass `mode === 'create'`.
   */
  autofocus?: boolean;
  /** Unsaved changes: Esc / backdrop click ask before discarding them. */
  dirty?: boolean;
  /** A save is in flight: the dialog cannot be dismissed until it resolves. */
  pending?: boolean;
}>();

const emit = defineEmits<{ "update:open": [boolean] }>();

const confirmingDiscard = ref(false);
const discardPrompt = ref<HTMLElement | null>(null);
let focusBeforePrompt: HTMLElement | null = null;

const continueEditing = (): void => {
  confirmingDiscard.value = false;
  const target = focusBeforePrompt;
  focusBeforePrompt = null;
  target?.focus();
};
watch(
  () => open,
  () => {
    confirmingDiscard.value = false;
  },
);

/** Esc or a backdrop click: with unsaved changes, ask first instead of closing. */
const guardDismiss = (event: Event): void => {
  if (pending) {
    event.preventDefault();
    return;
  }
  if (!dirty) return;
  event.preventDefault();
  if (confirmingDiscard.value) {
    continueEditing();
    return;
  }
  focusBeforePrompt = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  confirmingDiscard.value = true;
  void nextTick(() => discardPrompt.value?.focus());
};

const discard = (): void => {
  confirmingDiscard.value = false;
  emit("update:open", false);
};

const onOpenAutoFocus = (event: Event): void => {
  if (autofocus) return;
  // Keep focus on the panel (tabindex -1) instead of the first field.
  event.preventDefault();
  if (event.target instanceof HTMLElement) event.target.focus();
};

const MAX_WIDTH: Record<"md" | "lg" | "xl", string> = {
  md: "max-w-100",
  lg: "max-w-120",
  xl: "max-w-140",
};
</script>

<template>
  <DialogRoot :open="open" @update:open="(next) => (next || !pending) && emit('update:open', next)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-scrim/55" />
      <DialogContent
        tabindex="-1"
        :class="[
          'ui-dialog-surface fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-full -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-auto rounded-md border border-border bg-surface-raised p-5 shadow-overlay',
          MAX_WIDTH[maxWidth],
        ]"
        @open-auto-focus="onOpenAutoFocus"
        @escape-key-down="guardDismiss"
        @pointer-down-outside="guardDismiss"
        @interact-outside="guardDismiss"
      >
        <DialogTitle class="text-md font-semibold text-ink">{{ title }}</DialogTitle>
        <DialogDescription class="sr-only">{{ description || title }}</DialogDescription>
        <div
          v-if="confirmingDiscard"
          ref="discardPrompt"
          tabindex="-1"
          role="alert"
          class="flex flex-wrap items-center gap-2 rounded-sm border border-warning bg-warning-wash px-3 py-2 text-sm text-ink"
        >
          <span class="mr-auto">有未保存的修改，确定放弃吗？</span>
          <UiButton variant="secondary" size="sm" type="button" @click="continueEditing"
            >继续编辑</UiButton
          >
          <UiButton variant="danger" size="sm" type="button" @click="discard">放弃修改</UiButton>
        </div>
        <slot />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
