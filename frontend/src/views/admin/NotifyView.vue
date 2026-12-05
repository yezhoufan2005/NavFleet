<script setup lang="ts">
/**
 * Outbound notifications: a `notify:read` send log and a `notify:write` channel editor.
 *
 * Read (everyone with `notify:read`): the channels (cards, from `GET /notify/config` — secrets
 * redacted, a `configured` badge says whether each channel's endpoint env is set) and the send log
 * (a filterable table, from `GET /notify/log`).
 *
 * Write (`notify:write`): create, edit and delete channels over the
 * *raw* config (`GET /notify/config/raw` → `PUT /notify/config`). Both views are one notify.json,
 * so the page shows the channels once rather than as a read list plus an editor table.
 *
 * The compact form edits identity, type, enabled state, endpoint-variable name, severity,
 * email recipients/groups and silence windows. Advanced routing fields (scope / digest / renotify
 * / escalation / email `from`) are **round-tripped**: each save rebuilds the channel from the form
 * and re-carries those fields off the original by id, so editing one channel never drops another's
 * advanced setup. Endpoint secrets never enter this page — only their `urlEnv` variable *names* —
 * so the whole-file PUT is operator-domain config, not a credential write.
 *
 * Only dates filter the server query. Device, channel, status and search filters plus
 * pagination narrow the cached returned window client-side; filter state lives in the URL.
 */
import UiHelpTip from "@/components/ui/UiHelpTip.vue";
import { FIELD_HELP } from "@/lib/fieldHelp";
import { computed, onMounted, ref, watch, nextTick } from "vue";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { useDebouncedText } from "@/composables/useDebouncedText";
import { useDirtySnapshot } from "@/composables/useDirtySnapshot";
import { useRoute, useRouter } from "vue-router";
import {
  applyDateFilterInput,
  dateFilterInput,
  dateInputDaysAgo,
  dateInputToday,
  localDayBounds,
} from "@/lib/dateRange";
import { fleetApi, formatDateTime } from "@/lib/fleet";
import {
  NOTIFY_CHANNEL_TYPES,
  NOTIFY_SEVERITIES,
  type NotifyChannelConfig,
  type NotifyChannelType,
  type NotifyChannelView,
  type NotifyConfig,
  type NotifyRecipient,
  type NotifySendRecord,
  type NotifySilenceWindow,
  type Severity,
} from "@navfleet/shared";
import PageHeader from "@/components/PageHeader.vue";
import UiLoading from "@/components/ui/UiLoading.vue";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import UiBusyRegion from "@/components/ui/UiBusyRegion.vue";
import AppSectionTabs from "@/components/shell/AppSectionTabs.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiConfirmDialog from "@/components/ui/UiConfirmDialog.vue";
import UiModal from "@/components/ui/UiModal.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiFormField from "@/components/ui/UiFormField.vue";
import UiSearchInput from "@/components/ui/UiSearchInput.vue";
import UiListPagination from "@/components/ui/UiListPagination.vue";
import UiSelect from "@/components/ui/UiSelect.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import UiSegmented from "@/components/ui/UiSegmented.vue";
import { compileSearch } from "@/lib/searchQuery";
import { useFleetStore } from "@/stores/fleet";
import UiFilterBar from "@/components/ui/UiFilterBar.vue";
import UiFilterField from "@/components/ui/UiFilterField.vue";
import UiEmptyState from "@/components/ui/UiEmptyState.vue";
import { tableClasses, textClasses } from "@/lib/uiClasses";
import { vOverflowTitle } from "@/directives/overflowTitle";
import { useAuth } from "@/composables/useAuth";
import { loadErrorMessage, makeMessageFor } from "@/lib/errorMessages";
import { severityLabel } from "@/lib/severity";
import { notify as toast } from "@/composables/useNotifications";
import { useAutoRefresh } from "@/composables/useAutoRefresh";
import { useListPagination } from "@/composables/useListPagination";
import { useFieldErrors } from "@/composables/useFieldErrors";

const route = useRoute();
const router = useRouter();
const auth = useAuth();
const canWrite = computed(() => auth.can("notify:write"));

const CHANNEL_TYPE_LABELS: Record<string, string> = {
  webhook: "Webhook",
  wecom: "企业微信",
  dingtalk: "钉钉",
  email: "邮件",
};

/** 状态 as a segmented control (like 消息's 处置): 全部 / 成功 / 失败. */
const STATUS_SEGMENTS = [
  { value: "", label: "全部" },
  { value: "sent", label: "成功" },
  { value: "failed", label: "失败" },
];

const readParam = (key: string): string => {
  const value = route.query[key];
  return typeof value === "string" ? value : "";
};
/** A comma-joined query key (设备 / 渠道 are multi) read back as a list; empty when absent. */
const readParamList = (key: string): string[] => {
  const raw = readParam(key);
  return raw ? raw.split(",").filter(Boolean) : [];
};
const deviceFilter = computed(() => readParamList("deviceId"));
const channelFilter = computed(() => readParamList("channelId"));
const statusFilter = computed(() => readParam("status"));
const search = computed(() => readParam("q"));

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
  draft: searchDraft,
  onInput: onSearchInput,
  flush: flushSearch,
} = useDebouncedText(
  () => search.value,
  (value) => {
    if (value !== search.value) setFilters({ q: value || undefined });
  },
  300,
);
watch(
  () => route.fullPath,
  (path) => {
    if (pendingNavigation?.fullPath === path) return;
    pendingNavigation = undefined;
    // A history navigation can change other filters without changing the committed text.
    onSearchInput(search.value);
    flushSearch();
  },
);

const channels = ref<NotifyChannelView[] | null>(null);
const channelsLoading = ref(false);
const channelsError = ref("");
const channelsRequest = useLatestRequest();
const loadChannels = async (): Promise<void> => {
  const isCurrent = channelsRequest.begin();
  channelsLoading.value = true;
  channelsError.value = "";
  try {
    const result = await fleetApi.getNotifyConfig();
    if (isCurrent()) channels.value = result.channels;
  } catch (error) {
    if (isCurrent()) channelsError.value = loadErrorMessage(error, "无法加载外发渠道");
  } finally {
    if (isCurrent()) channelsLoading.value = false;
  }
};

// A whole-file replacement is safe only after a successful read of the editable config.
const rawConfig = ref<NotifyConfig | null>(null);
const rawLoading = ref(false);
const rawError = ref("");
const rawRequest = useLatestRequest();
const loadRawConfig = async (): Promise<void> => {
  if (!canWrite.value) return;
  const isCurrent = rawRequest.begin();
  rawLoading.value = true;
  rawError.value = "";
  try {
    const result = await fleetApi.getNotifyConfigRaw();
    if (isCurrent()) rawConfig.value = result.config;
  } catch (error) {
    if (!isCurrent()) return;
    rawConfig.value = null;
    rawError.value = loadErrorMessage(error, "无法加载渠道配置");
  } finally {
    if (isCurrent()) rawLoading.value = false;
  }
};
const editable = computed(
  () =>
    canWrite.value &&
    channels.value !== null &&
    !channelsLoading.value &&
    !channelsError.value &&
    rawConfig.value !== null &&
    !rawLoading.value,
);

const records = ref<NotifySendRecord[]>([]);
const cappedAt = ref<number | null>(null);
const status = ref<"loading" | "ready" | "error">("loading");
const refreshing = ref(false);
const logError = ref("");
const logRequest = useLatestRequest();
const windowKey = computed(() => JSON.stringify([from.value, to.value]));
const loadedWindow = ref<string>();
const loadLog = async (): Promise<void> => {
  // Only the date window goes to the server. The other filters can use a cached window.
  const key = windowKey.value;
  const isCurrent = logRequest.begin();
  const { bounds } = dateRange.value;
  logError.value = "";
  if (!bounds) {
    status.value = "error";
    refreshing.value = false;
    return;
  }
  refreshing.value = status.value === "ready" || loadedWindow.value === key;
  status.value = refreshing.value ? "ready" : "loading";
  try {
    const log = await fleetApi.getNotifyLog(bounds);
    if (!isCurrent()) return;
    records.value = log.items;
    cappedAt.value = log.truncated ? (log.limit ?? log.items.length) : null;
    loadedWindow.value = key;
    status.value = "ready";
  } catch (error) {
    if (!isCurrent()) return;
    logError.value = loadErrorMessage(error, "无法加载外发记录");
    if (key !== loadedWindow.value) status.value = "error";
  } finally {
    if (isCurrent()) refreshing.value = false;
  }
};
watch([from, to], () => void loadLog(), { immediate: true });
const loadChannelConfig = (): void => {
  void loadChannels();
  void loadRawConfig();
};
onMounted(loadChannelConfig);

// ── Cascading filters ───────────────────────────────────────────────────────────────
// One predicate per axis, so each dropdown is faceted against the *others*: picking a device trims
// 渠道 to the channels that sent for it, and vice versa. A selected value always stays listed so it
// can be unticked after its last matching row leaves the window (the filter lives in the URL).
const fleet = useFleetStore();
const deviceName = (id: string): string => fleet.state.devicesById[id]?.deviceName || id;
const searchMatches = computed(() => compileSearch(search.value));
const matchDevice = (record: NotifySendRecord): boolean =>
  !deviceFilter.value.length || deviceFilter.value.includes(record.deviceId);
const matchChannel = (record: NotifySendRecord): boolean =>
  !channelFilter.value.length || channelFilter.value.includes(record.channelId);
const matchStatus = (record: NotifySendRecord): boolean =>
  !statusFilter.value || record.status === statusFilter.value;
const matchSearch = (record: NotifySendRecord): boolean =>
  searchMatches.value(
    [record.title, record.deviceId, deviceName(record.deviceId), record.channelId, record.error]
      .filter(Boolean)
      .join(" "),
  );

const visibleRecords = computed(() =>
  records.value.filter(
    (record) =>
      matchDevice(record) && matchChannel(record) && matchStatus(record) && matchSearch(record),
  ),
);

// URL-synced pagination over the send-log page, shared with 设备 / 消息 / 审计 (see useListPagination).
const { page, pageSize, pageCount, pageItems, setPage, setPageSize } = useListPagination(
  computed(() => visibleRecords.value),
);
const pageRows = pageItems;

const byLabel = (options: { value: string; label: string }[]) =>
  options.sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));
const facetRecords = computed(() => (loadedWindow.value === windowKey.value ? records.value : []));
const deviceOptions = computed(() => {
  const ids = new Set(deviceFilter.value);
  for (const record of facetRecords.value) {
    if (matchChannel(record) && matchStatus(record) && matchSearch(record)) {
      ids.add(record.deviceId);
    }
  }
  return byLabel([...ids].map((id) => ({ value: id, label: deviceName(id) })));
});
const channelOptions = computed(() => {
  const ids = new Set(channelFilter.value);
  for (const record of facetRecords.value) {
    if (matchDevice(record) && matchStatus(record) && matchSearch(record)) {
      ids.add(record.channelId);
    }
  }
  return byLabel([...ids].map((id) => ({ value: id, label: id })));
});

const formatTime = (iso: string): string => formatDateTime(iso);

const severitiesLabel = (severities: string[]): string =>
  severities.map((s) => severityLabel(s)).join(" / ") || "无";

// ── Channel editor (notify:write) ────────────────────────────────────────────────
/** The advanced routing fields the 精简 form does not surface but must not drop on save. */
type AdvancedKeys =
  "scope" | "from" | "digestSeconds" | "digestSeverities" | "renotifySeconds" | "escalation";
const ADVANCED_KEYS: readonly AdvancedKeys[] = [
  "scope",
  "from",
  "digestSeconds",
  "digestSeverities",
  "renotifySeconds",
  "escalation",
];

const CHANNEL_TYPE_OPTIONS = NOTIFY_CHANNEL_TYPES.map((type) => ({
  value: type,
  label: CHANNEL_TYPE_LABELS[type] ?? type,
}));
/** 0=周日..6=周六, in display order; empty selection means 每天. */
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const ERROR_MESSAGES: Record<string, string> = {
  invalid_notify: "配置校验未通过，请检查各字段后重试",
};
const messageFor = makeMessageFor(ERROR_MESSAGES);

/**
 * The raw (editable) channel behind each card, by id. The cards render the redacted view every
 * reader gets; a writer's 编辑 / 删除 act on the raw entry of the same id, both read from one
 * notify.json. A card with no raw entry (raw config failed to load) offers no actions.
 */
const rawById = computed(() => {
  const map = new Map<string, NotifyChannelConfig>();
  for (const channel of rawConfig.value?.channels ?? []) {
    map.set(channel.id, channel);
  }
  return map;
});

interface SilenceRow {
  days: number[];
  from: string;
  to: string;
}

const chMode = ref<"create" | "edit" | null>(null);
const chEditingId = ref<string | null>(null);
const chAdvanced = ref<Partial<NotifyChannelConfig>>({});
const cId = ref("");
const cType = ref<NotifyChannelType>("webhook");
const cEnabled = ref(true);
const cUrlEnv = ref("");
const cSeverities = ref<Severity[]>([]);
const cRecipientsText = ref("");
const cGroupsText = ref("");
const cSilence = ref<SilenceRow[]>([]);
const chSaving = ref(false);
const chError = ref("");
const { errors, clearOn, setErrors, report } = useFieldErrors();
clearOn(cId, "id");

const isEmail = computed(() => cType.value === "email");

/** A recipient renders as `@username` (a user reference) or the bare email. */
const recipientToLine = (recipient: NotifyRecipient): string =>
  recipient.user ? `@${recipient.user}` : (recipient.email ?? "");
const linesToRecipients = (text: string): NotifyRecipient[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line.startsWith("@") ? { user: line.slice(1) } : { email: line }));

const openCreateChannel = (): void => {
  chEditingId.value = null;
  chAdvanced.value = {};
  cId.value = "";
  cType.value = "webhook";
  cEnabled.value = true;
  cUrlEnv.value = "";
  cSeverities.value = [...NOTIFY_SEVERITIES];
  cRecipientsText.value = "";
  cGroupsText.value = "";
  cSilence.value = [];
  chError.value = "";
  setErrors({});
  chMode.value = "create";
};

const openEditChannel = (channel: NotifyChannelConfig): void => {
  chEditingId.value = channel.id;
  // Carry every advanced field the form does not surface, verbatim, back onto the save.
  const advanced: Partial<NotifyChannelConfig> = {};
  for (const key of ADVANCED_KEYS) {
    if (channel[key] !== undefined) {
      (advanced as Record<string, unknown>)[key] = channel[key];
    }
  }
  chAdvanced.value = advanced;
  cId.value = channel.id;
  cType.value = channel.type;
  cEnabled.value = channel.enabled;
  cUrlEnv.value = channel.urlEnv;
  cSeverities.value = [...channel.severities];
  cRecipientsText.value = (channel.recipients ?? []).map(recipientToLine).join("\n");
  cGroupsText.value = (channel.groups ?? []).join(", ");
  cSilence.value = (channel.silenceWindows ?? []).map((window) => ({
    days: [...(window.days ?? [])],
    from: window.from,
    to: window.to,
  }));
  chError.value = "";
  setErrors({});
  chMode.value = "edit";
};

const closeChannelDialog = (): void => {
  chMode.value = null;
};

const toggleSeverity = (severity: Severity): void => {
  cSeverities.value = cSeverities.value.includes(severity)
    ? cSeverities.value.filter((value) => value !== severity)
    : [...cSeverities.value, severity];
};
const addSilenceRow = (): void => {
  cSilence.value = [...cSilence.value, { days: [], from: "22:00", to: "06:00" }];
};
const removeSilenceRow = (index: number): void => {
  cSilence.value = cSilence.value.filter((_, i) => i !== index);
};
const toggleSilenceDay = (row: SilenceRow, day: number): void => {
  row.days = row.days.includes(day)
    ? row.days.filter((value) => value !== day)
    : [...row.days, day].sort((a, b) => a - b);
};

/** Build the channel to persist: form fields ⊕ round-tripped advanced fields. */
const buildChannel = (): NotifyChannelConfig => {
  const channel: NotifyChannelConfig = {
    ...chAdvanced.value,
    id: cId.value.trim(),
    type: cType.value,
    enabled: cEnabled.value,
    urlEnv: cUrlEnv.value.trim(),
    severities: NOTIFY_SEVERITIES.filter((s) => cSeverities.value.includes(s)),
  };
  const windows: NotifySilenceWindow[] = cSilence.value.map((row) => ({
    ...(row.days.length ? { days: [...row.days] } : {}),
    from: row.from.trim(),
    to: row.to.trim(),
  }));
  if (windows.length) channel.silenceWindows = windows;
  if (isEmail.value) {
    const recipients = linesToRecipients(cRecipientsText.value);
    const groups = cGroupsText.value
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    if (recipients.length) channel.recipients = recipients;
    if (groups.length) channel.groups = groups;
  }
  return channel;
};

const localValidationError = (channel: NotifyChannelConfig): string => {
  for (const window of channel.silenceWindows ?? []) {
    if (!TIME_RE.test(window.from) || !TIME_RE.test(window.to)) {
      return "静默窗口时间需为 HH:MM（24 小时制）";
    }
  }
  return "";
};

/** Persist a whole-file write, preserving the top-level recipient `groups` map untouched. */
const persist = async (nextChannels: NotifyChannelConfig[]): Promise<void> => {
  if (!editable.value) throw new Error("渠道配置未加载，无法保存");
  const config: NotifyConfig = {
    channels: nextChannels,
    ...(rawConfig.value?.groups ? { groups: rawConfig.value.groups } : {}),
  };
  const result = await fleetApi.putNotifyConfig(config);
  rawConfig.value = result.config;
};

const submitChannel = async (): Promise<void> => {
  if (!chMode.value || chSaving.value || !editable.value) return;
  const channel = buildChannel();
  const fieldErrors: Record<string, string> = {};
  if (!channel.id) {
    fieldErrors.id = "渠道 ID 不能为空";
  } else if (
    (rawConfig.value?.channels ?? []).some(
      (existing) => existing.id === channel.id && existing.id !== chEditingId.value,
    )
  ) {
    fieldErrors.id = "渠道 ID 已存在";
  }
  if (report(fieldErrors)) return;
  const problem = localValidationError(channel);
  if (problem) {
    chError.value = problem;
    return;
  }
  const current = rawConfig.value?.channels ?? [];
  const next =
    chMode.value === "edit" && chEditingId.value
      ? current.map((existing) => (existing.id === chEditingId.value ? channel : existing))
      : [...current, channel];
  chSaving.value = true;
  chError.value = "";
  try {
    await persist(next);
    toast("渠道已保存", { type: "success" });
    closeChannelDialog();
    await loadChannels();
  } catch (error) {
    chError.value = messageFor(error);
  } finally {
    chSaving.value = false;
  }
};

const confirmDelete = ref<NotifyChannelConfig | null>(null);
/** Guards the delete confirmation against a double click while the request is in flight. */
const deletePending = ref(false);
const deleteChannel = async (): Promise<void> => {
  if (deletePending.value || !editable.value) return;
  deletePending.value = true;
  try {
    const target = confirmDelete.value;
    if (!target) return;
    const next = (rawConfig.value?.channels ?? []).filter((channel) => channel.id !== target.id);
    try {
      await persist(next);
      toast("渠道已删除", { type: "success" });
      await loadChannels();
    } catch (error) {
      toast(messageFor(error), { type: "error" });
    } finally {
      confirmDelete.value = null;
    }
  } finally {
    deletePending.value = false;
  }
};

const channelDialogTitle = computed(() => (chMode.value === "edit" ? "编辑渠道" : "新建渠道"));

// Focus can refresh the independent log even while the channel configuration is being edited.
useAutoRefresh(() => {
  void loadLog();
  if (
    chMode.value === null &&
    confirmDelete.value === null &&
    !chSaving.value &&
    !deletePending.value
  ) {
    loadChannelConfig();
  }
});

// Unsaved-changes guard for the dialog: snapshot the form once it is filled, so Esc / a backdrop
// click asks before discarding edits (see UiModal `dirty`).
const formSnapshot = useDirtySnapshot(() => [
  cId.value,
  cEnabled.value,
  cUrlEnv.value,
  cRecipientsText.value,
  cGroupsText.value,
  cType.value,
  cSeverities.value,
  cSilence.value,
]);
watch(
  () => chMode.value !== null,
  (isOpen) => {
    if (isOpen) void nextTick(formSnapshot.mark);
  },
);
const formDirty = formSnapshot.dirty;
</script>

<template>
  <PageHeader title="系统">
    <template v-if="canWrite" #actions>
      <UiButton size="sm" :disabled="!editable" @click="openCreateChannel">新建渠道</UiButton>
    </template>

    <AppSectionTabs />

    <!-- 外发渠道: one card per channel in notify.json, a row in thirds. Every reader sees the same
         cards (the redacted view: type, 启用, 严重度, env readiness); a writer also gets 编辑 / 删除
         on each card, acting on the raw entry of the same id. -->
    <section aria-label="外发渠道" class="flex flex-col gap-2">
      <h2 class="m-0 text-2xs text-ink-muted uppercase">外发渠道</h2>
      <div v-if="channelsError" class="flex flex-wrap items-center gap-2">
        <UiErrorState
          >{{ channelsError }}{{ channels !== null ? "，下方为上次结果" : "" }}</UiErrorState
        >
        <UiButton variant="secondary" size="sm" @click="loadChannelConfig">重试渠道</UiButton>
      </div>
      <div v-if="canWrite && rawError" class="flex flex-wrap items-center gap-2">
        <UiErrorState>{{ rawError }}，暂不能编辑渠道</UiErrorState>
        <UiButton variant="secondary" size="sm" @click="loadRawConfig">重试渠道配置</UiButton>
      </div>
      <UiLoading
        v-if="channels === null && channelsLoading"
        kind="cards"
        :rows="1"
        :columns="3"
        label="正在加载外发渠道"
      />
      <UiBusyRegion
        v-if="channels !== null"
        :busy="channelsLoading || rawLoading"
        content-class="flex flex-col gap-2"
      >
        <p v-if="channels.length === 0" class="m-0 text-sm text-ink-muted" role="status">
          未配置任何渠道，当前不会外发
        </p>
        <ul v-else class="m-0 grid list-none grid-cols-1 gap-4 p-0 md:grid-cols-3">
          <li
            v-for="channel in channels"
            :key="channel.id"
            class="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-surface-raised p-3"
          >
            <span class="flex min-w-0 items-baseline gap-2">
              <span
                v-overflow-title
                class="text-sm font-semibold text-ink"
                :class="textClasses.field"
                >{{ channel.id }}</span
              >
              <span class="font-mono text-2xs text-ink-subtle" :class="textClasses.fixed">{{
                CHANNEL_TYPE_LABELS[channel.type] ?? channel.type
              }}</span>
              <span
                class="ml-auto font-mono text-2xs"
                :class="[
                  textClasses.fixed,
                  channel.configured ? 'text-brand-ink' : 'text-ink-subtle',
                ]"
                >{{ channel.configured ? "● 已就绪" : "○ 未配 env" }}</span
              >
            </span>
            <span class="flex min-w-0 items-center gap-2">
              <span class="min-w-0 text-2xs text-ink-muted" :class="textClasses.body">
                {{ channel.enabled ? "启用" : "停用" }} ·
                {{ severitiesLabel(channel.severities) }}
              </span>
              <span
                v-if="canWrite && rawById.get(channel.id)"
                class="-my-1 ml-auto flex shrink-0 gap-1"
              >
                <UiButton
                  variant="ghost"
                  size="sm"
                  :aria-label="`编辑渠道 ${channel.id}`"
                  :disabled="!editable"
                  @click="openEditChannel(rawById.get(channel.id)!)"
                  >编辑</UiButton
                >
                <UiButton
                  variant="ghost"
                  size="sm"
                  :aria-label="`删除渠道 ${channel.id}`"
                  :disabled="!editable"
                  @click="confirmDelete = rawById.get(channel.id)!"
                  >删除</UiButton
                >
              </span>
            </span>
          </li>
        </ul>
      </UiBusyRegion>
    </section>

    <!-- Left to right: 设备 / 渠道 / 搜索 / 起止时间 / 状态. 设备 and 渠道 cascade against each
         other and the rest (see the predicates in the script). -->
    <UiFilterBar>
      <UiFilterField label="设备">
        <UiMultiSelect
          :model-value="deviceFilter"
          :options="deviceOptions"
          placeholder="全部设备"
          aria-label="设备筛选"
          @update:model-value="(value) => setFilters({ deviceId: value.join(',') || undefined })"
        />
      </UiFilterField>
      <UiFilterField label="渠道">
        <UiMultiSelect
          :model-value="channelFilter"
          :options="channelOptions"
          placeholder="全部渠道"
          aria-label="渠道筛选"
          @update:model-value="(value) => setFilters({ channelId: value.join(',') || undefined })"
        />
      </UiFilterField>
      <UiFilterField label="搜索">
        <UiSearchInput
          placeholder="标题/设备/渠道/错误"
          :model-value="searchDraft"
          @update:model-value="onSearchInput"
          @enter="flushSearch"
        />
      </UiFilterField>
      <UiFilterField label="起始日期">
        <UiInput
          :model-value="fromInput"
          type="date"
          :max="toInput || undefined"
          :invalid="Boolean(dateError)"
          :aria-describedby="dateError ? 'notify-date-error' : undefined"
          aria-label="起始日期"
          @input="applyDateFilterInput($event, (value) => setFilters({ from: value }))"
        />
      </UiFilterField>
      <UiFilterField label="结束日期">
        <UiInput
          :model-value="toInput"
          type="date"
          :min="fromInput || undefined"
          :invalid="Boolean(dateError)"
          :aria-describedby="dateError ? 'notify-date-error' : undefined"
          aria-label="结束日期"
          @input="applyDateFilterInput($event, (value) => setFilters({ to: value }))"
        />
      </UiFilterField>
      <UiFilterField label="状态">
        <UiSegmented
          :model-value="statusFilter"
          :options="STATUS_SEGMENTS"
          aria-label="按状态筛选"
          @update:model-value="(value) => setFilters({ status: value || undefined })"
        />
      </UiFilterField>
    </UiFilterBar>
    <div v-if="dateError" class="flex flex-wrap items-center gap-2">
      <UiErrorState id="notify-date-error">{{ dateError }}</UiErrorState>
      <UiButton
        variant="secondary"
        size="sm"
        @click="setFilters({ from: undefined, to: undefined })"
      >
        重置日期
      </UiButton>
    </div>
    <div v-else-if="logError" class="flex flex-wrap items-center gap-2">
      <UiErrorState>{{ logError }}{{ status === "ready" ? "，下方为上次结果" : "" }}</UiErrorState>
      <UiButton variant="secondary" size="sm" @click="loadLog">重试发送记录</UiButton>
    </div>
    <UiLoading v-if="status === 'loading'" label="正在加载发送记录" :columns="9" />
    <UiBusyRegion
      v-else-if="status === 'ready'"
      :busy="refreshing"
      content-class="flex flex-col gap-4"
    >
      <UiEmptyState v-if="visibleRecords.length === 0">
        没有符合当前筛选条件的发送记录
      </UiEmptyState>
      <template v-else>
        <p v-if="cappedAt !== null" class="m-0 text-2xs text-ink-subtle">
          仅显示最近
          {{ cappedAt }} 条（后端单次查询上限），缩短日期范围可查看更早的记录
        </p>
        <!-- List and pager form one tight 8px group, matching the other paginated lists. -->
        <div class="flex flex-col gap-2">
          <div :class="tableClasses.wrapper" tabindex="0" role="region" aria-label="发送记录">
            <table :class="[tableClasses.table, 'table-fixed', 'min-w-[59rem]']">
              <!-- Shared column-width standard (`tableClasses`): fixed so the geometry does not shift
               as the log reloads under a filter; bases are measured content widths, text cells
               truncate. -->
              <colgroup>
                <col class="w-40" />
                <col class="w-24" />
                <col class="w-40" />
                <col class="w-40" />
                <col class="w-16" />
                <col class="w-16" />
                <col class="w-12" />
                <col class="w-16" />
                <col class="w-32" />
              </colgroup>
              <caption class="sr-only">
                消息外发的发送记录，最新在前
              </caption>
              <thead :class="tableClasses.thead">
                <tr>
                  <th scope="col" class="px-3 py-2">时间</th>
                  <th scope="col" class="px-3 py-2">设备</th>
                  <th scope="col" class="px-3 py-2">标题</th>
                  <th scope="col" class="px-3 py-2">渠道</th>
                  <th scope="col" class="px-3 py-2">严重度</th>
                  <th scope="col" class="px-3 py-2">状态</th>
                  <th scope="col" class="px-3 py-2">尝试</th>
                  <th scope="col" class="px-3 py-2">延时</th>
                  <th scope="col" class="px-3 py-2">错误</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="(record, index) in pageRows"
                  :key="`${record.ts}-${record.channelId}-${index}`"
                  :class="tableClasses.row"
                >
                  <td class="px-3 py-2 whitespace-nowrap text-ink-muted">
                    {{ formatTime(record.ts) }}
                  </td>
                  <td v-overflow-title class="px-3 py-2 text-ink" :class="textClasses.cell">
                    {{ record.deviceId }}
                  </td>
                  <td v-overflow-title class="px-3 py-2 text-ink" :class="textClasses.cell">
                    {{ record.title }}
                  </td>
                  <td v-overflow-title class="px-3 py-2 text-ink" :class="textClasses.cell">
                    {{ record.channelId }}
                    <span class="text-2xs text-ink-subtle">{{
                      CHANNEL_TYPE_LABELS[record.channelType] ?? record.channelType
                    }}</span>
                  </td>
                  <td class="px-3 py-2 text-ink-muted">
                    {{ severityLabel(record.severity) }}
                  </td>
                  <td class="px-3 py-2">
                    <span
                      :class="record.status === 'failed' ? 'text-critical-ink' : 'text-ink-muted'"
                      >{{ record.status === "failed" ? "失败" : "成功" }}</span
                    >
                  </td>
                  <td class="px-3 py-2 text-ink-muted">
                    {{ record.attempts }}
                  </td>
                  <td class="px-3 py-2 text-ink-muted">
                    {{ record.latencyMs === null ? "—" : `${record.latencyMs}ms` }}
                  </td>
                  <td v-overflow-title class="px-3 py-2 text-ink-muted" :class="textClasses.cell">
                    {{ record.error ?? "—" }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <UiListPagination
            :page="page"
            :page-count="pageCount"
            :page-size="pageSize"
            :total="visibleRecords.length"
            @update:page="setPage"
            @update:page-size="setPageSize"
          />
        </div>
      </template>
    </UiBusyRegion>

    <!-- Channel editor (notify:write). -->
    <UiModal
      :pending="chSaving"
      :open="chMode !== null"
      :dirty="formDirty"
      :autofocus="chMode === 'create'"
      :title="channelDialogTitle"
      description="填写渠道的类型、订阅严重度与静默窗口后提交"
      max-width="xl"
      @update:open="
        (open) => {
          if (!open) closeChannelDialog();
        }
      "
    >
      <form
        novalidate
        class="flex flex-col gap-3"
        :aria-busy="chSaving"
        @submit.prevent="submitChannel"
      >
        <div class="grid grid-cols-2 gap-3">
          <UiFormField id="notify-channel-id" label="渠道 ID" required :error="errors.id">
            <template #default="{ controlAttrs }">
              <UiInput
                v-model="cId"
                v-bind="controlAttrs"
                type="text"
                :disabled="chSaving"
                :invalid="!!errors.id"
                size="sm"
              />
            </template>
          </UiFormField>
          <label class="flex flex-col gap-1">
            <span class="text-sm font-medium text-ink">类型</span>
            <UiSelect
              :model-value="cType"
              :disabled="chSaving"
              :options="CHANNEL_TYPE_OPTIONS"
              aria-label="渠道类型"
              @update:model-value="(value) => (cType = value as NotifyChannelType)"
            />
          </label>
        </div>
        <label class="flex flex-col gap-1">
          <span class="flex items-center gap-1"
            ><span class="text-sm font-medium text-ink">端点环境变量名</span
            ><UiHelpTip :text="FIELD_HELP.notify.urlEnv"
          /></span>
          <UiInput
            v-model="cUrlEnv"
            type="text"
            placeholder="如 NOTIFY_OPS_WEBHOOK_URL"
            :disabled="chSaving"
            size="sm"
            class="font-mono"
          />
          <span class="text-2xs text-ink-subtle">留空表示未就绪：不发送不记失败</span>
        </label>
        <label class="flex items-center gap-2 text-sm text-ink">
          <input v-model="cEnabled" type="checkbox" class="size-4" :disabled="chSaving" />
          启用该渠道
        </label>
        <fieldset class="flex flex-col gap-1 border-0 p-0">
          <legend class="flex items-center gap-1 mb-1 text-sm font-medium text-ink">
            订阅严重度<UiHelpTip :text="FIELD_HELP.notify.severities" />
          </legend>
          <div class="flex flex-wrap gap-3">
            <label
              v-for="severity in NOTIFY_SEVERITIES"
              :key="severity"
              class="flex items-center gap-2 text-xs text-ink-muted"
            >
              <input
                type="checkbox"
                class="size-4"
                :checked="cSeverities.includes(severity)"
                :disabled="chSaving"
                @change="toggleSeverity(severity)"
              />
              {{ severityLabel(severity) }}
            </label>
          </div>
        </fieldset>
        <template v-if="isEmail">
          <label class="flex flex-col gap-1">
            <span class="flex items-center gap-1"
              ><span class="text-sm font-medium text-ink">收件人</span
              ><UiHelpTip :text="FIELD_HELP.notify.recipients"
            /></span>
            <textarea
              v-model="cRecipientsText"
              rows="3"
              placeholder="每行一个：邮箱地址，或 @用户名（发送时取该用户邮箱）"
              :disabled="chSaving"
              class="w-full rounded-sm border border-border-strong bg-surface px-2 py-2 text-sm leading-5 text-ink placeholder:text-ink-subtle"
            ></textarea>
          </label>
          <label class="flex flex-col gap-1">
            <span class="flex items-center gap-1"
              ><span class="text-sm font-medium text-ink">收件人组</span
              ><UiHelpTip :text="FIELD_HELP.notify.groups"
            /></span>
            <UiInput
              v-model="cGroupsText"
              type="text"
              placeholder="逗号分隔的组名，引用配置里的命名收件人组"
              :disabled="chSaving"
              size="sm"
            />
          </label>
        </template>
        <fieldset class="flex flex-col gap-2 border-0 p-0">
          <legend class="mb-1 flex w-full items-center justify-between">
            <span class="flex items-center gap-1"
              ><span class="text-sm font-medium text-ink">静默窗口</span
              ><UiHelpTip :text="FIELD_HELP.notify.silence"
            /></span>
            <UiButton
              variant="secondary"
              size="sm"
              type="button"
              :disabled="chSaving"
              @click="addSilenceRow"
              >添加窗口</UiButton
            >
          </legend>
          <p v-if="!cSilence.length" class="m-0 text-2xs text-ink-subtle">
            留空表示任意时段；落在窗口内的消息对本渠道静默
          </p>
          <div
            v-for="(row, index) in cSilence"
            :key="index"
            class="flex flex-col gap-2 rounded-sm border border-border p-2"
          >
            <div class="flex flex-wrap items-center gap-2">
              <UiInput
                v-model="row.from"
                type="text"
                placeholder="22:00"
                :disabled="chSaving"
                size="sm"
                class="w-20 font-mono"
              />
              <span class="text-ink-muted">至</span>
              <UiInput
                v-model="row.to"
                type="text"
                placeholder="06:00"
                :disabled="chSaving"
                size="sm"
                class="w-20 font-mono"
              />
              <UiButton
                variant="ghost"
                size="sm"
                type="button"
                class="ml-auto"
                :disabled="chSaving"
                @click="removeSilenceRow(index)"
                >移除</UiButton
              >
            </div>
            <div class="flex flex-wrap gap-2">
              <label
                v-for="(label, day) in WEEKDAYS"
                :key="day"
                class="flex items-center gap-1 text-2xs text-ink-muted"
              >
                <input
                  type="checkbox"
                  class="size-3.5"
                  :checked="row.days.includes(day)"
                  :disabled="chSaving"
                  @change="toggleSilenceDay(row, day)"
                />
                周{{ label }}
              </label>
              <span class="text-2xs text-ink-subtle">（不选=每天）</span>
            </div>
          </div>
        </fieldset>
        <p v-if="chError" class="m-0 text-sm text-critical-ink" role="alert">
          {{ chError }}
        </p>
        <div class="flex justify-end gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            type="button"
            :disabled="chSaving"
            @click="closeChannelDialog"
            >取消</UiButton
          >
          <UiButton size="sm" type="submit" :disabled="chSaving || !cId.trim()">{{
            chSaving ? "保存中…" : "保存"
          }}</UiButton>
        </div>
      </form>
    </UiModal>

    <UiConfirmDialog
      :open="confirmDelete !== null"
      :pending="deletePending"
      :title="`删除渠道「${confirmDelete?.id ?? ''}」？`"
      description="删除后该渠道立即停止外发；此操作会重写 notify.json"
      confirm-label="删除"
      @update:open="
        (open) => {
          if (!open) confirmDelete = null;
        }
      "
      @confirm="deleteChannel"
    />
  </PageHeader>
</template>
