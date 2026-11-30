<script setup lang="ts">
/**
 * 审计 — the audit log (admin), the read side of `audit_log`.
 *
 * Filters are server-side (the backend caps and orders the result); pagination over the
 * returned page is client-side, matching 告警's shape. Filter state lives in the URL so a
 * shift can hand a view to the next one, the same reasoning `AlertsView` documents.
 */
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { fleetApi, formatDateTime, type AuditRecord } from "@/lib/fleet";
import PageHeader from "@/components/PageHeader.vue";
import UiLoading from "@/components/ui/UiLoading.vue";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiBusyRegion from "@/components/ui/UiBusyRegion.vue";
import AppSectionTabs from "@/components/shell/AppSectionTabs.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiSearchInput from "@/components/ui/UiSearchInput.vue";
import UiListPagination from "@/components/ui/UiListPagination.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import UiFilterBar from "@/components/ui/UiFilterBar.vue";
import UiFilterField from "@/components/ui/UiFilterField.vue";
import UiEmptyState from "@/components/ui/UiEmptyState.vue";
import { tableClasses, textClasses } from "@/lib/uiClasses";
import { vOverflowTitle } from "@/directives/overflowTitle";
import { useDebouncedText } from "@/composables/useDebouncedText";
import { loadErrorMessage } from "@/lib/errorMessages";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { useAutoRefresh } from "@/composables/useAutoRefresh";
import { useListPagination } from "@/composables/useListPagination";
import { ACTION_LABELS, actionLabel, auditObject } from "@/lib/auditLog";
import {
  applyDateFilterInput,
  dateFilterInput,
  dateInputDaysAgo,
  dateInputToday,
  localDayBounds,
} from "@/lib/dateRange";

const route = useRoute();
const router = useRouter();

/** The 动作 filter is multi-select, so there is no 全部动作 sentinel — an empty set means "all". */
const ACTION_OPTIONS = Object.entries(ACTION_LABELS).map(([value, label]) => ({
  value,
  label,
}));

const readParam = (key: string): string => {
  const value = route.query[key];
  return typeof value === "string" ? value : "";
};
/** A comma-joined query key (动作 is multi) read back as a list; empty when absent. */
const readParamList = (key: string): string[] => {
  const raw = readParam(key);
  return raw ? raw.split(",").filter(Boolean) : [];
};

const actor = computed(() => readParam("actor"));
const action = computed(() => readParamList("action"));
// An absent bound uses the default window; an explicitly empty bound removes it.
const defaultFrom = dateInputDaysAgo(10);
const defaultTo = dateInputToday();
const from = computed(() => (route.query.from === undefined ? defaultFrom : route.query.from));
const to = computed(() => (route.query.to === undefined ? defaultTo : route.query.to));
const fromInput = computed(() => dateFilterInput(from.value));
const toInput = computed(() => dateFilterInput(to.value));
const dateRange = computed(() => localDayBounds(from.value, to.value));
const dateError = computed(() => dateRange.value.error);

let pendingNavigation:
  { filters: Record<string, string | undefined>; fullPath: string } | undefined;
const setFilters = (patch: Record<string, string | undefined>): void => {
  // Carry fast consecutive edits through a router replacement that has not landed yet.
  const filters = { ...pendingNavigation?.filters, ...patch };
  const location = { query: { ...route.query, ...filters, page: undefined }, hash: route.hash };
  const navigation = { filters, fullPath: router.resolve(location).fullPath };
  pendingNavigation = navigation;
  void router.replace(location).finally(() => {
    if (pendingNavigation === navigation) pendingNavigation = undefined;
  });
};
const {
  draft: actorDraft,
  onInput: onActorInput,
  flush: flushActor,
} = useDebouncedText(
  () => actor.value,
  (value) => {
    if (value !== actor.value) setFilters({ actor: value || undefined });
  },
  300,
);
watch(
  () => route.fullPath,
  (path) => {
    if (pendingNavigation?.fullPath === path) return;
    pendingNavigation = undefined;
    // A history navigation can change other filters without changing the committed text.
    onActorInput(actor.value);
    flushActor();
  },
);

const entries = ref<AuditRecord[]>([]);
/** The server's row cap when it cut the list (older matches exist), else null. */
const cappedAt = ref<number | null>(null);
const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);

// URL-synced pagination over the returned page, shared with 设备 / 消息 / 外发 (see useListPagination).
const { page, pageSize, pageCount, pageItems, setPage, setPageSize } = useListPagination(
  computed(() => entries.value),
);
const pageRows = pageItems;

const latestRequest = useLatestRequest();
const loadError = ref("");
const actionParam = computed(() => action.value.join(","));
let loadedKey: string | undefined;

const load = async (): Promise<void> => {
  const key = JSON.stringify([actor.value, actionParam.value, from.value, to.value]);
  const isCurrent = latestRequest.begin();
  const { bounds } = dateRange.value;
  loadError.value = "";
  if (!bounds) {
    status.value = "error";
    refreshing.value = false;
    return;
  }
  refreshing.value = status.value === "ready" || key === loadedKey;
  status.value = refreshing.value ? "ready" : "loading";
  try {
    const result = await fleetApi.getAuditLog({
      actor: actor.value || undefined,
      action: actionParam.value || undefined,
      ...bounds,
    });
    if (!isCurrent()) return;
    entries.value = result.entries;
    cappedAt.value = result.truncated ? (result.limit ?? result.entries.length) : null;
    loadedKey = key;
    status.value = "ready";
  } catch (error) {
    if (!isCurrent()) return;
    loadError.value = loadErrorMessage(error, "无法加载审计日志");
    if (key !== loadedKey) status.value = "error";
  } finally {
    if (isCurrent()) refreshing.value = false;
  }
};

watch([actor, actionParam, from, to], () => void load(), { immediate: true });
useAutoRefresh(() => void load());

const formatTime = (iso: string): string => formatDateTime(iso);
</script>

<template>
  <PageHeader title="系统">
    <AppSectionTabs />

    <UiFilterBar>
      <UiFilterField label="操作者">
        <UiSearchInput
          :model-value="actorDraft"
          placeholder="用户名"
          aria-label="按用户名搜索"
          @update:model-value="onActorInput"
          @enter="flushActor"
        />
      </UiFilterField>
      <UiFilterField label="动作">
        <UiMultiSelect
          :model-value="action"
          :options="ACTION_OPTIONS"
          placeholder="全部动作"
          aria-label="按动作筛选"
          @update:model-value="(value) => setFilters({ action: value.join(',') || undefined })"
        />
      </UiFilterField>
      <UiFilterField label="起始日期">
        <UiInput
          :model-value="fromInput"
          type="date"
          :max="toInput || undefined"
          :invalid="Boolean(dateError)"
          :aria-describedby="dateError ? 'audit-date-error' : undefined"
          @input="applyDateFilterInput($event, (value) => setFilters({ from: value }))"
        />
      </UiFilterField>
      <UiFilterField label="结束日期">
        <UiInput
          :model-value="toInput"
          type="date"
          :min="fromInput || undefined"
          :invalid="Boolean(dateError)"
          :aria-describedby="dateError ? 'audit-date-error' : undefined"
          @input="applyDateFilterInput($event, (value) => setFilters({ to: value }))"
        />
      </UiFilterField>
    </UiFilterBar>

    <div v-if="dateError" class="flex flex-wrap items-center gap-2">
      <UiErrorState id="audit-date-error">{{ dateError }}</UiErrorState>
      <UiButton
        variant="secondary"
        size="sm"
        @click="setFilters({ from: undefined, to: undefined })"
      >
        重置日期
      </UiButton>
    </div>
    <div v-else-if="loadError" class="flex flex-wrap items-center gap-2">
      <UiErrorState>{{ loadError }}{{ status === "ready" ? "，下方为上次结果" : "" }}</UiErrorState>
      <UiButton variant="secondary" size="sm" @click="load">重试</UiButton>
    </div>
    <UiLoading v-if="status === 'loading'" label="正在加载审计日志" :columns="5" />
    <UiBusyRegion
      v-else-if="status === 'ready'"
      :busy="refreshing"
      content-class="flex flex-col gap-4"
    >
      <UiEmptyState v-if="entries.length === 0"> 没有符合当前筛选条件的审计记录 </UiEmptyState>
      <template v-else>
        <p v-if="cappedAt !== null" class="m-0 text-2xs text-ink-subtle">
          仅显示最近
          {{ cappedAt }} 条（后端单次查询上限），缩小时间范围可查看更早的记录
        </p>
        <div class="flex flex-col gap-2">
          <!-- Column widths follow the shared standard (`tableClasses`): every column sized by its
           field so leftover space spreads proportionally; below `min-w` the table scrolls sideways.
           No buttons inside, so the region itself takes focus for keyboard scrolling. -->
          <div :class="tableClasses.wrapper" tabindex="0" role="region" aria-label="审计记录">
            <table :class="[tableClasses.table, 'table-fixed', 'min-w-[36rem]']">
              <colgroup>
                <col class="w-40" />
                <col class="w-24" />
                <col class="w-24" />
                <col class="w-40" />
                <col class="w-16" />
              </colgroup>
              <caption class="sr-only">
                鉴权与用户管理事件，最新在前
              </caption>
              <thead :class="tableClasses.thead">
                <tr>
                  <th scope="col" class="px-3 py-2">时间</th>
                  <th scope="col" class="px-3 py-2">操作者</th>
                  <th scope="col" class="px-3 py-2">动作</th>
                  <th scope="col" class="px-3 py-2">对象</th>
                  <th scope="col" class="px-3 py-2">结果</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="(entry, index) in pageRows"
                  :key="`${entry.ts}-${index}`"
                  :class="tableClasses.row"
                >
                  <td class="px-3 py-2 whitespace-nowrap text-ink-muted">
                    {{ formatTime(entry.ts) }}
                  </td>
                  <td v-overflow-title class="px-3 py-2 text-ink" :class="textClasses.cell">
                    {{ entry.actor }}
                  </td>
                  <td v-overflow-title class="px-3 py-2 text-ink" :class="textClasses.cell">
                    {{ actionLabel(entry.action) }}
                  </td>
                  <td v-overflow-title class="px-3 py-2 text-ink-muted" :class="textClasses.cell">
                    {{ auditObject(entry) }}
                  </td>
                  <td class="px-3 py-2">
                    <span
                      :class="entry.outcome === 'failure' ? 'text-critical-ink' : 'text-ink-muted'"
                      >{{ entry.outcome === "failure" ? "失败" : "成功" }}</span
                    >
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <UiListPagination
            :page="page"
            :page-count="pageCount"
            :page-size="pageSize"
            :total="entries.length"
            @update:page="setPage"
            @update:page-size="setPageSize"
          />
        </div>
      </template>
    </UiBusyRegion>
  </PageHeader>
</template>
