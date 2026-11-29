<script setup lang="ts">
/**
 * What a fleet page shows in place of its body when no snapshot has ever arrived
 * (`fleet.dataState === "unavailable"`).
 *
 * Every fleet page used to fall through to its empty branch here, so an outage read as
 * 「全部正常」 or 「暂无设备」: a confident claim about data the console never received.
 * This says what actually happened and offers the same retry as the top bar.
 *
 * `bare` drops the frame, the type sizes and the button, for a panel that already has its own (the wall
 * is watched, not operated, and cannot be clicked).
 */
import { computed } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import { useFleetStore } from "@/stores/fleet";

const { bare = false } = defineProps<{ bare?: boolean }>();

const fleet = useFleetStore();

const copy = computed(() =>
  fleet.state.realtime.bootstrapFailure === "unreadable"
    ? { title: "车队快照无法解析", detail: "后端已响应，但返回的数据无法读取，请检查后端版本" }
    : { title: "无法连接后端", detail: "暂时取不到车队数据，恢复连接后此处会自动更新" },
);
</script>

<template>
  <div
    role="alert"
    :class="
      bare
        ? 'grid gap-1'
        : 'grid place-content-center justify-items-center gap-2 rounded-md border border-border bg-surface-raised p-4 text-center'
    "
  >
    <strong class="text-critical-ink" :class="{ 'text-md': !bare }">{{ copy.title }}</strong>
    <span class="text-ink-muted" :class="{ 'text-sm': !bare }">{{ copy.detail }}</span>
    <UiButton
      v-if="!bare"
      variant="secondary"
      size="sm"
      class="mt-1"
      :disabled="fleet.bootstrapPending"
      @click="fleet.retryConnection()"
      >重试</UiButton
    >
  </div>
</template>
