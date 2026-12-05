<script setup lang="ts">
/**
 * 告警 — the live message list.
 *
 * What this page owes the current console: severity buckets, a device filter, a search box,
 * message disposition, and pagination. It also keeps filter state in the URL, announces empty
 * results, and links each row to its device.
 *
 * Disposition is server-backed: it records who handled each occurrence, syncs across open consoles
 * over WebSocket, and is gated by the operator capability. A re-fired message starts unhandled,
 * because a disposition belongs to one occurrence, not to the code itself.
 */
import { computed, onMounted, ref, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import PageHeader from "@/components/PageHeader.vue";
import FleetUnavailable from "@/components/FleetUnavailable.vue";
import AppSectionTabs from "@/components/shell/AppSectionTabs.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiSearchInput from "@/components/ui/UiSearchInput.vue";
import UiSegmented from "@/components/ui/UiSegmented.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import UiFilterBar from "@/components/ui/UiFilterBar.vue";
import UiFilterField from "@/components/ui/UiFilterField.vue";
import UiEmptyState from "@/components/ui/UiEmptyState.vue";
import UiLoading from "@/components/ui/UiLoading.vue";
import { SEVERITY_BADGE, SEVERITY_LABELS } from "@/lib/severity";
import { flattenActiveAlerts } from "@/lib/wallView";
import { compileSearch } from "@/lib/searchQuery";
import UiListPagination from "@/components/ui/UiListPagination.vue";
import AlertHistoryPanel from "@/components/alerts/AlertHistoryPanel.vue";
import { useFleetStore } from "@/stores/fleet";
import { useAlertDisposition } from "@/composables/useAlertDisposition";
import { useListPagination } from "@/composables/useListPagination";
import { useDebouncedText } from "@/composables/useDebouncedText";
import { useNotifications } from "@/composables/useNotifications";
import { formatDateTime } from "@/lib/fleet";
import {
  applyDateFilterInput,
  dateFilterInput,
  dateInputDaysAgo,
  dateInputToday,
} from "@/lib/dateRange";
import { ALERT_DISPOSITION_LABELS, type AlertDisposition, type Severity } from "@navfleet/shared";

/**
 * The four `source` values the normalizer produces, in words.
 *
 * `source` has been computed and carried on every alert and read by nothing in
 * this front end — the previous console rendered it in the row footer
 * (`frontend/src/views/AlertsView.vue:16-21,226`). It answers a question the title cannot:
 * whether a row came off a vehicle's own report code or was derived by the rule engine,
 * which decides whether the vehicle or the platform is the thing to look at.
 *
 * A snapshot-sourced alert can carry any string (`lib/fleet/fleetNormalize.ts` defaults it to
 * `"snapshot"`), so unknown values fall through to the raw value rather than being hidden.
 */
// The three report-code sources read 设备报码: the title already says which channel (告警报码 / 预警报码 /
// 提示报码), so naming the channel again here printed the same word twice on every row. What this
// column adds is the other half: the vehicle reported it, or the platform's rule engine derived it.
const SOURCE_LABELS: Record<string, string> = {
  error_code: "设备报码",
  warning_code: "设备报码",
  info_code: "设备报码",
  "rule-engine": "规则引擎",
  snapshot: "快照",
};

const route = useRoute();
const router = useRouter();
const fleet = useFleetStore();
const disp = useAlertDisposition();
const { notify } = useNotifications();

/**
 * `alerts:ack` is the 处理消息 capability. Operator/admin presets hold it by default, and custom
 * roles can grant it. Viewers still read the list and see who handled a message; they do not see
 * mutation controls, and the backend enforces the same capability.
 */
const canAck = computed(() => disp.canWrite());

/**
 * Filters read from the URL and written back to it.
 *
 * The query string is the single source of truth rather than a mirror of local refs:
 * a link someone pastes has to produce the same view, and keeping a second copy in
 * `ref`s is how the two drift.
 */
const readParam = (key: string): string => {
  const value = route.query[key];
  return typeof value === "string" ? value : "";
};

/** 严重度 is multi-select too: comma-joined in `severity`, empty = 全部. */
const SEVERITY_VALUES = ["critical", "warning", "notice"] as const;
const severity = computed<Severity[]>(() => {
  const raw = readParam("severity");
  return raw
    ? (raw
        .split(",")
        .filter((value): value is Severity =>
          (SEVERITY_VALUES as readonly string[]).includes(value),
        ) as Severity[])
    : [];
});
/**
 * 设备 is a **multi-select** now (消息 页 was single until the filter-polish sweep). The URL
 * keeps one `device` key, comma-joined, so a shareable link still carries the whole set:
 * `?device=agv-02,agv-07`. An empty list means 全部设备. `AlertHistoryPanel` parses the same
 * key the same way, so the history tab honours a multi-device link too.
 */
const deviceFilter = computed(() => {
  const raw = readParam("device");
  return raw ? raw.split(",").filter(Boolean) : [];
});
const search = computed(() => readParam("q"));
/**
 * Onset window for 消息史 (history tab only). Server-side (see `AlertHistoryPanel`), so it reaches
 * cleared alerts older than the endpoint's most-recent page — the live tab reads the store and has
 * no history to window, hence these inputs show only when `!isLive`.
 */
const fromDate = computed(() => route.query.from);
const toDate = computed(() => route.query.to);

/**
 * What the 起止 inputs display on the 消息史 tab: the typed bounds, or — when a bound is left
 * empty — the default window. The end date is display-only unless it is in the URL.
 */
const HISTORY_DEFAULT_DAYS = 10;
const effectiveDates = computed<{ from: string; to: string }>(() => ({
  from: dateFilterInput(fromDate.value || dateInputDaysAgo(HISTORY_DEFAULT_DAYS)),
  to: dateFilterInput(toDate.value || dateInputToday()),
}));
/**
 * Handling-state filter (处置态): one of the four segments 全部 / 待处理 / 处理中 / 已忽略. Empty =
 * 全部. Lives in the URL like the other filters so a pasted link reproduces the view. Replaces the
 * old 处置状态 checkbox, which could only hide/show one state.
 */
const HANDLING_VALUES = ["unhandled", "investigating", "ignored"] as const;
const handling = computed<AlertDisposition | "">(() => {
  const raw = readParam("handling");
  return (HANDLING_VALUES as readonly string[]).includes(raw) ? (raw as AlertDisposition) : "";
});
const HANDLING_SEGMENTS: { value: AlertDisposition | ""; label: string }[] = [
  { value: "", label: "全部" },
  { value: "unhandled", label: ALERT_DISPOSITION_LABELS.unhandled },
  { value: "investigating", label: ALERT_DISPOSITION_LABELS.investigating },
  { value: "ignored", label: ALERT_DISPOSITION_LABELS.ignored },
];
/** Chip border + text colour per handling state (待处理 neutral / 处理中 brand / 已忽略 recessive). */
const DISPOSITION_CHIP: Record<AlertDisposition, string> = {
  unhandled: "border-border text-ink-muted",
  investigating: "border-brand text-brand-ink",
  ignored: "border-border text-ink-subtle",
};

/**
 * 消息 is a section with three tabs (information architecture): live alerts off the store (消息, this view at
 * `/alerts`), 消息史 — cleared alerts — (this same view at `/alerts/history`), and 消息规则 (a
 * separate view). Live and history share one filter bar; only 处置状态 and the bulk-ack actions
 * are live-only, and the 起止时间 inputs are history-only. The tab is the route now — the former
 * `?view=history` toggle button is gone — so `/alert-history` redirects to `/alerts/history`.
 */
const view = computed<"live" | "history">(() =>
  route.path.endsWith("/history") ? "history" : "live",
);
const isLive = computed(() => view.value === "live");

/** Writes only what differs from the default, so a clean view has a clean URL. */
const setQuery = (patch: Record<string, string | null>): void => {
  const next = { ...route.query };
  // An unrelated filter must not silently drop a malformed date parameter.
  for (const [key, value] of Object.entries(patch)) {
    if (value) next[key] = value;
    else delete next[key];
  }
  void router.replace({ query: next, hash: route.hash });
};

const setFilter = (patch: Record<string, string | null>): void => {
  // Any filter change goes back to the first page: staying on page 4 of a list that
  // now has one page shows nothing and looks broken.
  // Both lists: the live tab's `page` and the history tab's `hpage`.
  setQuery({ ...patch, page: null, hpage: null });
};

/**
 * Every alert in the fleet, worst severity first and newest **onset** first within it.
 *
 * Not by `ts`. For a code alert `ts` is the last report that carried the code, and a
 * vehicle re-sends its active codes every telemetry cycle — so sorting on it made all
 * the rows in a bucket jump to "now" together once a second, and their order fell to
 * millisecond noise. Manual review saw that as flicker; it was a list sorted on a key
 * that changes every tick. `firstSeenAt` is maintained by the store and does not move
 * while an alert stays up. The `id` tiebreak makes the order fully determined.
 */
const allAlerts = computed(() => flattenActiveAlerts(fleet.groupedAlerts));

/**
 * The filter predicates, each over one axis, so 设备 can be faceted against the *others*.
 * `matchHandling` folds the 处置态 segment in as a filter: 全部 matches everything, otherwise only
 * rows whose derived disposition equals the chosen state.
 */
const matchSeverity = (alert: { severity: Severity }): boolean =>
  severity.value.length === 0 || severity.value.includes(alert.severity);
const matchDevice = (alert: { deviceId: string }): boolean =>
  deviceFilter.value.length === 0 || deviceFilter.value.includes(alert.deviceId);
const matchHandling = (alert: { deviceId: string; id: string }): boolean =>
  handling.value === "" || disp.dispositionOf(alert.deviceId, alert.id) === handling.value;
/**
 * Search is a boolean query (与/或/非 + 括号, see `compileSearch`), compiled once per committed
 * keystroke and run over the row's title / detail / device / 来源 joined. Both forms of 来源 are
 * included (the operator sees 规则引擎 on the row, a deployment reading logs knows it as
 * `rule-engine`), so the placeholder's promise of 来源 is honest.
 */
const searchMatches = computed(() => compileSearch(search.value));
const matchSearch = (alert: {
  title: string;
  detail?: string;
  deviceName?: string;
  deviceId: string;
  info?: string;
  source: string;
}): boolean =>
  searchMatches.value(
    [
      alert.title,
      alert.detail,
      alert.deviceName,
      alert.deviceId,
      alert.info,
      SOURCE_LABELS[alert.source],
      alert.source,
    ]
      .filter(Boolean)
      .join(" "),
  );

/**
 * 严重度 options.
 *
 * 消息 (live) tab: faceted against the *other* filters (设备 / 搜索 / 处置) exactly as 设备 is — the
 * multi-select only offers a severity that still has a matching alert, so narrowing by device or
 * searching a code trims the severity list to what is actually present. Worst-first order is kept
 * (not by appearance), and a currently-selected severity is always listed so it can be unticked even
 * after its last matching alert clears (the filter lives in the URL).
 *
 * 消息史 (history) tab: **never faceted** — all three severities are always offered. Faceting would
 * skew the history distribution charts, where the point is to compare how messages split across
 * severities/devices: if picking 设备=X hid 预警 because that device had none, the reader could no
 * longer reach the full split. The live tab cascades (shows only what is currently firing); history
 * does not.
 */
const severityOptions = computed(() => {
  if (view.value === "history") {
    return SEVERITY_VALUES.map((value) => ({
      value,
      label: SEVERITY_LABELS[value],
    }));
  }
  const present = new Set<Severity>();
  for (const alert of allAlerts.value) {
    if (matchDevice(alert) && matchSearch(alert) && matchHandling(alert)) {
      present.add(alert.severity);
    }
  }
  for (const value of severity.value) present.add(value);
  return SEVERITY_VALUES.filter((value) => present.has(value)).map((value) => ({
    value,
    label: SEVERITY_LABELS[value],
  }));
});

/**
 * 设备 options.
 *
 * 消息 (live) tab: faceted against the *other* filters (严重度 / 搜索 / 处置状态) — the dropdown only
 * offers vehicles that still have a matching alert, so narrowing 严重度=预警 (or searching a code)
 * trims the device list to the vehicles that actually have such an alert — the same cascading 设备 页
 * does. A currently-selected device is always kept listed so it can be unticked even after its own
 * alert clears (the filter lives in the URL and outlives the alert).
 *
 * 消息史 (history) tab: **never faceted** — the whole fleet is offered (sorted by name), so any
 * device's history is reachable and the per-device distribution stays complete whatever the other
 * filters are. See `severityOptions` for why history must not cascade.
 */
const deviceOptions = computed(() => {
  if (view.value === "history") {
    const seen = new Map<string, string>();
    for (const device of fleet.devices) {
      seen.set(device.deviceId, device.deviceName || device.deviceId);
    }
    for (const id of deviceFilter.value) {
      if (!seen.has(id)) seen.set(id, id);
    }
    return [...seen]
      .map(([value, label]) => ({ value, label }))
      .sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));
  }
  const seen = new Map<string, string>();
  for (const alert of allAlerts.value) {
    if (matchSeverity(alert) && matchSearch(alert) && matchHandling(alert)) {
      if (!seen.has(alert.deviceId)) {
        seen.set(alert.deviceId, alert.deviceName || alert.deviceId);
      }
    }
  }
  // The name is resolved from the fleet when the device is still known, so a kept option
  // reads 「B07 巡检车」 rather than `agv-b07`; one that has left the fleet falls back to its
  // id, which is still the truth about what the URL is asking for.
  for (const id of deviceFilter.value) {
    if (!seen.has(id)) {
      const known = fleet.devices.find((device) => device.deviceId === id);
      seen.set(id, known?.deviceName || id);
    }
  }
  // By name, not by first appearance — the set is built by walking the alert list, so without
  // this the menu's order is "whichever vehicle happened to fault first", an order that moves
  // under the reader and cannot be scanned for a known name.
  return [...seen]
    .map(([value, label]) => ({ value, label }))
    .sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));
});

const filtered = computed(() =>
  allAlerts.value.filter(
    (alert) =>
      matchSeverity(alert) && matchDevice(alert) && matchHandling(alert) && matchSearch(alert),
  ),
);

// Shared pagination (default 10/页, URL-backed), the same control 设备/审计/外发 use. A
// filter change still resets the page via `setFilter({ …, page: null })` below; the
// clamp when a filter shrinks the list lives inside the composable.
const { page, pageSize, pageCount, pageItems, setPage, setPageSize } = useListPagination(filtered);
const pageRows = pageItems;

/**
 * Every unhandled message in the **whole filtered set**, not just the visible page.
 *
 * The operator action covers the full filtered result and offers feedback plus undo. Keeping the
 * scope wider than the current page avoids forcing a large fleet through page-by-page clicks.
 */
const ignorableFiltered = computed(() =>
  filtered.value
    .filter((alert) => disp.canIgnore(alert.deviceId, alert.id))
    .map((alert) => ({ deviceId: alert.deviceId, id: alert.id })),
);

/**
 * Ignoring in bulk offers an undo, because it is the one action here that is both easy to trigger
 * by accident and tedious to reverse by hand. The button reaches past the page — the undo is what
 * makes the wider scope safe. Each call is a backend write; `ignoreMany` returns only the refs
 * that actually landed, so the undo restores exactly those.
 */
const ignoreFiltered = async (): Promise<void> => {
  const changed = await disp.ignoreMany(ignorableFiltered.value);
  if (!changed.length) return;
  notify(`已忽略 ${changed.length} 条消息`, {
    type: "success",
    action: {
      label: "撤销",
      handler: () => void disp.undoDisposition(changed, "unignore"),
    },
  });
};

/**
 * Per-row selection for 忽略选中: tick several rows, ignore them in one user action. This is the
 * explicit counterpart to 忽略当前筛选, which acts on the whole filtered set; the operator picks
 * exactly which occurrences to change, including rows across pages.
 */
const selected = ref(new Map<string, { deviceId: string; id: string; firstSeenAt: number }>());
const selectionKey = (alert: { deviceId: string; id: string }): string =>
  `${alert.deviceId}:${alert.id}`;
const isSelected = (alert: { deviceId: string; id: string }): boolean =>
  selected.value.has(selectionKey(alert));
const toggleSelected = (alert: { deviceId: string; id: string; firstSeenAt: number }): void => {
  if (fleet.isDispositionPending(alert.deviceId, alert.id)) return;
  const next = new Map(selected.value);
  const key = selectionKey(alert);
  if (next.has(key)) next.delete(key);
  else if (disp.canIgnore(alert.deviceId, alert.id))
    next.set(key, {
      deviceId: alert.deviceId,
      id: alert.id,
      firstSeenAt: alert.firstSeenAt,
    });
  selected.value = next;
};
const selectedCount = computed(() => selected.value.size);
const ignorableSelected = computed(() =>
  [...selected.value.values()].filter((entry) => disp.canIgnore(entry.deviceId, entry.id)),
);
const selectionPending = computed(() =>
  [...selected.value.values()].some((entry) =>
    fleet.isDispositionPending(entry.deviceId, entry.id),
  ),
);

watch(
  () => {
    const present = new Map(allAlerts.value.map((alert) => [selectionKey(alert), alert]));
    return [...selected.value]
      .filter(([key, entry]) => {
        const current = present.get(key);
        if (!current || current.firstSeenAt !== entry.firstSeenAt || !canAck.value) return true;
        // Optimistic state is not a remote confirmation. Retain eligible failures for retry.
        return Boolean(
          fleet.getConfirmedDisposition(entry.deviceId, entry.id) &&
          !disp.canIgnoreConfirmed(entry.deviceId, entry.id),
        );
      })
      .map(([key]) => key);
  },
  (keys) => {
    if (!keys.length) return;
    const next = new Map(selected.value);
    for (const key of keys) next.delete(key);
    selected.value = next;
  },
);

/**
 * Ignore the ticked rows and keep failed rows selected for retry.
 */
const ignoreSelected = async (): Promise<void> => {
  const refs = ignorableSelected.value;
  const changed = await disp.ignoreMany(refs);
  const remaining = new Map(selected.value);
  for (const ref of changed) remaining.delete(selectionKey(ref));
  selected.value = remaining;
  if (!changed.length) return;
  const failed = refs.length - changed.length;
  notify(
    failed ? `已忽略 ${changed.length} 条，${failed} 条可重试` : `已忽略 ${changed.length} 条消息`,
    {
      type: "success",
      action: {
        label: "撤销",
        handler: () => void disp.undoDisposition(changed, "unignore"),
      },
    },
  );
};

/** Claim one message for investigation (认领 / 我来处理). */
const claimOne = (alert: { deviceId: string; id: string }): void => {
  void disp.claim(alert.deviceId, alert.id);
};
/** Release one's own claim back to unhandled. */
const releaseOne = (alert: { deviceId: string; id: string }): void => {
  void disp.release(alert.deviceId, alert.id);
};
/** Cancel an ignore, restoring its retained investigation when present. */
const unignoreOne = (alert: { deviceId: string; id: string }): void => {
  void disp.unignore(alert.deviceId, alert.id);
};
/**
 * Ignore one message, with the same undo-toast the bulk action gives — a single ignore is just as
 * easy to misfire. Claim / release / unignore stay quiet (the row's state chip is the feedback,
 * and a failed or conflicting write already toasts from `useAlertDisposition`).
 */
const ignoreOne = async (alert: { deviceId: string; id: string }): Promise<void> => {
  const receipt = await disp.ignore(alert.deviceId, alert.id);
  if (!receipt) return;
  notify("已忽略 1 条消息", {
    type: "success",
    action: {
      label: "撤销",
      handler: () => void disp.undoDisposition([receipt], "unignore"),
    },
  });
};

/** Editable ignores in the full current filter, excluding cleared occurrences. */
const unignorableFiltered = computed(() =>
  filtered.value
    .filter((alert) => disp.canUnignore(alert.deviceId, alert.id))
    .map((alert) => ({ deviceId: alert.deviceId, id: alert.id })),
);

/** Cancels only editable ignores in the current filter, including other pages. */
const clearIgnored = async (): Promise<void> => {
  const cleared = await disp.unignoreMany(unignorableFiltered.value);
  if (!cleared.length) return;
  notify(`已取消忽略 ${cleared.length} 条消息`, {
    type: "info",
    action: { label: "撤销", handler: () => void disp.undoDisposition(cleared, "ignore") },
  });
};

/**
 * The search box commits on a timer rather than on every keystroke.
 *
 * `q` lives in the URL like the other filters so a pasted link reproduces the view — but
 * that made eight characters into eight `router.replace` calls. See `useDebouncedText`
 * for why a local draft is needed as well as a delay.
 */
const {
  draft: searchDraft,
  onInput: onSearchInput,
  flush: flushSearch,
} = useDebouncedText(
  () => search.value,
  (value) => setFilter({ q: value || null }),
);

// Seed the disposition overlay when the page that displays it opens. Any role may read it; only
// the actions are operator+. Between reads the WS stream keeps it live.
onMounted(() => {
  void fleet.seedDispositions();
});
</script>

<template>
  <PageHeader title="消息">
    <template #actions>
      <div
        v-if="isLive && canAck && fleet.dataState === 'ready' && fleet.dispositionsReady"
        class="flex flex-wrap items-center gap-2"
        role="group"
        aria-label="批量处理消息"
      >
        <UiButton
          v-if="ignorableFiltered.length"
          variant="primary"
          size="sm"
          @click="ignoreFiltered"
        >
          忽略筛选 {{ ignorableFiltered.length }} 条
        </UiButton>
        <UiButton
          v-if="unignorableFiltered.length"
          variant="secondary"
          size="sm"
          @click="clearIgnored"
        >
          取消忽略 {{ unignorableFiltered.length }} 条
        </UiButton>
        <UiButton
          v-if="ignorableSelected.length"
          variant="secondary"
          size="sm"
          @click="ignoreSelected"
        >
          忽略选中 {{ ignorableSelected.length }} 条
        </UiButton>
      </div>
    </template>
    <AppSectionTabs />

    <UiFilterBar>
      <UiFilterField label="严重度">
        <UiMultiSelect
          :model-value="severity"
          :options="severityOptions"
          placeholder="全部严重度"
          aria-label="严重度筛选"
          @update:model-value="
            (value) => setFilter({ severity: value.length ? value.join(',') : null })
          "
        />
      </UiFilterField>

      <UiFilterField label="设备">
        <UiMultiSelect
          :model-value="deviceFilter"
          :options="deviceOptions"
          placeholder="全部设备"
          aria-label="设备筛选"
          @update:model-value="
            (value) => setFilter({ device: value.length ? value.join(',') : null })
          "
        />
      </UiFilterField>

      <UiFilterField label="搜索">
        <!--
          Bound to the local draft, committed on a timer. Bound to `search` it would read
          from the URL it is about to rewrite, and every keystroke was a navigation.
          `keydown.enter` skips the wait, because pressing Enter in a search box means
          "now" — and `search` inputs get a native clear button, whose `input` event goes
          through the same debounce.
        -->
        <UiSearchInput
          placeholder="标题/详情/设备/来源"
          :model-value="searchDraft"
          @update:model-value="onSearchInput"
          @enter="flushSearch"
        />
      </UiFilterField>

      <UiFilterField v-if="!isLive" label="起始日期">
        <UiInput
          type="date"
          :model-value="effectiveDates.from"
          :max="effectiveDates.to || undefined"
          :invalid="Boolean(fromDate && !effectiveDates.from)"
          aria-label="起始日期"
          @input="applyDateFilterInput($event, (value) => setFilter({ from: value || null }))"
        />
      </UiFilterField>
      <UiFilterField v-if="!isLive" label="结束日期">
        <UiInput
          type="date"
          :model-value="effectiveDates.to"
          :min="effectiveDates.from || undefined"
          :invalid="Boolean(toDate && !effectiveDates.to)"
          aria-label="结束日期"
          @input="applyDateFilterInput($event, (value) => setFilter({ to: value || null }))"
        />
      </UiFilterField>

      <!-- Handling-state segmented filter (replaces the old 处置状态 checkbox). One segment
           active at a time, 全部 clears the URL param. Shares `UiSegmented` with 报表 的「范围」so
           the two controls line up. -->
      <UiFilterField v-if="isLive" label="处置">
        <UiSegmented
          :model-value="handling"
          :options="HANDLING_SEGMENTS"
          aria-label="处置态筛选"
          @update:model-value="(value) => setFilter({ handling: value || null })"
        />
      </UiFilterField>
      <div v-if="isLive && selectedCount" class="ml-auto flex items-center gap-2">
        <span class="text-sm text-ink-muted">已选 {{ selectedCount }} 条</span>
        <UiButton
          variant="ghost"
          size="sm"
          :disabled="selectionPending"
          @click="selected = new Map()"
        >
          清理选中
        </UiButton>
      </div>
    </UiFilterBar>

    <AlertHistoryPanel v-if="!isLive" @reset-dates="setFilter({ from: null, to: null })" />

    <template v-else>
      <!-- The live list and its pager are one 分区: grouped at gap-2 (8px) so the pager hugs the
           list, matching 消息史 (AlertHistoryPanel). The rest of the page keeps the 16px rhythm. -->
      <div class="flex flex-col gap-2">
        <div
          v-if="
            fleet.dataState === 'ready' &&
            (fleet.dispositionSyncStatus === 'error' ||
              (fleet.dispositionSyncStatus === 'ready' && !fleet.dispositionsReady))
          "
          class="flex flex-wrap items-center gap-2 text-sm text-ink-muted"
          role="alert"
        >
          {{
            fleet.dispositionSyncStatus === "error"
              ? "处置同步失败，暂不能处理消息"
              : "部分消息处置尚未同步，暂不能处理消息"
          }}
          <UiButton variant="secondary" size="sm" @click="fleet.seedDispositions()">重试</UiButton>
        </div>
        <UiLoading
          v-else-if="fleet.dataState === 'ready' && fleet.dispositionSyncStatus === 'loading'"
          kind="lines"
          :rows="1"
          label="正在同步消息处置"
        />
        <!-- A live region: filtering down to nothing has to be announced, not leave a
           blank panel behind. -->
        <FleetUnavailable v-if="fleet.dataState === 'unavailable'" />
        <UiLoading
          v-else-if="fleet.dataState === 'loading'"
          kind="cards"
          :rows="3"
          label="正在加载活跃消息"
        />
        <UiEmptyState v-else-if="!pageRows.length">
          {{ allAlerts.length ? "没有符合当前筛选条件的消息" : "当前车队没有活跃消息" }}
        </UiEmptyState>

        <ul v-else class="m-0 flex list-none flex-col gap-2 p-0">
          <!--
        The row carries the severity treatment and ignored state so the badge is not the only cue.
        A badge answers how serious the message is; the row treatment remains visible before the
        operator reads the details. Ignored rows fade because bulk handling needs a clear result for
        every affected occurrence. The page does not add a selected-device highlight: it has no
        selection control, so an off-screen device selection would make unrelated rows appear active.
      -->
          <li
            v-for="alert in pageRows"
            :key="alert.id"
            class="alert-row flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3 sm:flex-row sm:items-start"
            :data-severity="alert.severity"
            :data-disposition="disp.dispositionOf(alert.deviceId, alert.id)"
          >
            <!-- Select to ignore in bulk: ticking rows feeds 忽略选中 above. Operator+ only;
               viewers never see it. -->
            <input
              v-if="canAck"
              type="checkbox"
              class="mt-0.5 size-4 shrink-0"
              :checked="isSelected(alert)"
              :disabled="
                fleet.isDispositionPending(alert.deviceId, alert.id) ||
                !disp.canIgnore(alert.deviceId, alert.id)
              "
              :aria-label="`选择消息：${alert.title}`"
              @change="toggleSelected(alert)"
            />

            <span
              class="shrink-0 rounded-xs px-2 py-0.5 font-mono text-2xs"
              :class="SEVERITY_BADGE[alert.severity]"
              >{{ SEVERITY_LABELS[alert.severity] }}</span
            >

            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
              <strong class="text-sm text-ink">{{ alert.title }}</strong>
              <span v-if="alert.detail" class="text-xs text-ink-muted">{{ alert.detail }}</span>
              <span class="flex flex-wrap items-center gap-2 text-2xs text-ink-subtle">
                <!-- The row reaches the vehicle: diagnosing an alert used to mean reading
                 the device id and going to find it. -->
                <RouterLink
                  :to="`/devices/${alert.deviceId}`"
                  class="text-brand-ink underline-offset-2 hover:underline"
                  >{{ alert.deviceName || alert.deviceId }}</RouterLink
                >
                <!-- The onset, not the last report. `ts` is refreshed on every telemetry
                 cycle, so rendering it made this line rewrite itself once a second. -->
                <span class="font-mono">{{ formatDateTime(alert.firstSeenAt) }}</span>
                <span v-if="alert.code" class="font-mono">#{{ alert.code }}</span>
                <!-- Where the row came from. Computed on every alert and read by
                 nothing until now; it decides whether the vehicle or the platform is the
                 thing to go look at. -->
                <span>{{ SOURCE_LABELS[alert.source] || alert.source }}</span>
                <!-- Handling state: a chip showing 待处理 / 处理中 / 已忽略, with who holds it when
                   claimed or ignored. Server-backed, so it is the same on every console. -->
                <span
                  class="rounded-xs border px-1.5 py-0.5"
                  :class="DISPOSITION_CHIP[disp.dispositionOf(alert.deviceId, alert.id)]"
                >
                  <template
                    v-if="
                      fleet.dispositionsReady &&
                      fleet.getConfirmedDisposition(alert.deviceId, alert.id)
                    "
                  >
                    {{ disp.dispositionLabel(disp.dispositionOf(alert.deviceId, alert.id))
                    }}<template v-if="disp.handledBy(alert.deviceId, alert.id)">
                      · {{ disp.handledBy(alert.deviceId, alert.id) }}</template
                    >
                  </template>
                  <template v-else>{{
                    fleet.dispositionSyncStatus === "error" ? "处置同步失败" : "处置同步中…"
                  }}</template>
                </span>
              </span>
            </div>

            <!-- Per-row handling controls (operator+). The set shown depends on the state: 待处理
               offers 我来处理 + 忽略; 处理中 offers 释放认领 to the claimant or an admin; 已忽略
               offers 取消忽略. The backend enforces the same rules. -->
            <div
              v-if="canAck"
              class="flex shrink-0 gap-1"
              :aria-busy="fleet.isDispositionPending(alert.deviceId, alert.id)"
            >
              <template v-if="disp.dispositionOf(alert.deviceId, alert.id) === 'unhandled'">
                <UiButton
                  size="sm"
                  variant="primary"
                  :disabled="!disp.canClaim(alert.deviceId, alert.id)"
                  :aria-label="`我来处理：${alert.title}`"
                  @click="claimOne(alert)"
                >
                  我来处理
                </UiButton>
                <UiButton
                  size="sm"
                  variant="secondary"
                  :disabled="!disp.canIgnore(alert.deviceId, alert.id)"
                  :aria-label="`忽略消息：${alert.title}`"
                  @click="ignoreOne(alert)"
                >
                  忽略
                </UiButton>
              </template>
              <template
                v-else-if="disp.dispositionOf(alert.deviceId, alert.id) === 'investigating'"
              >
                <UiButton
                  v-if="disp.canRelease(alert.deviceId, alert.id)"
                  size="sm"
                  variant="secondary"
                  :aria-label="`释放认领：${alert.title}`"
                  @click="releaseOne(alert)"
                >
                  释放认领
                </UiButton>
                <UiButton
                  v-if="disp.canIgnore(alert.deviceId, alert.id)"
                  size="sm"
                  variant="secondary"
                  :aria-label="`忽略消息：${alert.title}`"
                  @click="ignoreOne(alert)"
                >
                  忽略
                </UiButton>
              </template>
              <UiButton
                v-else-if="disp.canUnignore(alert.deviceId, alert.id)"
                size="sm"
                variant="secondary"
                :aria-label="`取消忽略：${alert.title}`"
                @click="unignoreOne(alert)"
              >
                取消忽略
              </UiButton>
            </div>
          </li>
        </ul>

        <UiListPagination
          :page="page"
          :page-count="pageCount"
          :page-size="pageSize"
          :total="filtered.length"
          @update:page="setPage"
          @update:page-size="setPageSize"
        />
      </div>
    </template>
  </PageHeader>
</template>

<style scoped>
/*
 * Scoped CSS for the same reason `DevicesView` and `SceneMap` use it: these variants key
 * on a runtime severity, and Tailwind only sees literal strings. Every value is a token,
 * so this follows the theme — no `dark:` here and there should not be.
 *
 * the previous console tinted only the border (`alert-drawer.css:126-136`). Kept as a border tint here
 * too rather than promoted to a background: the row already sits on `surface-raised`
 * inside a list of siblings, and a filled row at three severities turns the page into a
 * colour chart. The border is enough to group them at a glance.
 */
.alert-row[data-severity="critical"] {
  border-color: color-mix(in oklab, var(--color-critical) 45%, transparent);
}

.alert-row[data-severity="warning"] {
  border-color: color-mix(in oklab, var(--color-warning) 45%, transparent);
}

.alert-row[data-severity="notice"] {
  border-color: color-mix(in oklab, var(--color-notice) 40%, transparent);
}

/*
 * There is deliberately no `[data-focused]` rule here. See the template comment above
 * the row: the selection this page could key on is one the page never let the operator
 * make, so the ring reported something nothing on screen explained.
 */

/*
 * Ignored rows use a quieter surface while their text and actions retain full contrast.
 */
.alert-row[data-disposition="ignored"] {
  background-color: var(--color-surface-sunken);
  border-color: var(--color-border);
}
</style>
