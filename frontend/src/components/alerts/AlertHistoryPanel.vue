<script setup lang="ts">
/**
 * 消息史面板 — cleared alerts with at-a-glance statistics, shown as the 消息 页 history tab.
 *
 * 消息史 was folded from a top-level page into a tab of `AlertsView`. The shared filter
 * bar (severity / device / search) lives in `AlertsView` and writes the URL; this panel reads
 * the same query params, fetches cleared alerts once on mount, and derives severity
 * distribution, per-device counts, per-day frequency, the disposition rates (认领/忽略/自动恢复)
 * and clear-time durations client-side (`lib/alertStats.ts`) — the split and the 500-row cap
 * unchanged from the former `AlertHistoryView`.
 *
 * Read-only. Without MongoDB a `cleared` query returns nothing, so the empty state links to
 * 系统 / 状态, the page that can say whether Mongo is connected.
 */
import UiLoading from "@/components/ui/UiLoading.vue";
import UiBusyRegion from "@/components/ui/UiBusyRegion.vue";
import { computed, ref, watch } from "vue";
import { RouterLink, useRoute } from "vue-router";
import CategoryBarChart from "@/components/charts/CategoryBarChart.vue";
import StackedBarChart from "@/components/charts/StackedBarChart.vue";
import TopNSelect from "@/components/charts/TopNSelect.vue";
import DateHourHeatmap from "@/components/charts/DateHourHeatmap.vue";
import PieChart from "@/components/charts/PieChart.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiListPagination from "@/components/ui/UiListPagination.vue";
import UiEmptyState from "@/components/ui/UiEmptyState.vue";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import { useAuth } from "@/composables/useAuth";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { ADMIN_AREA_CAPABILITIES } from "@/router";
import { useChartTheme } from "@/composables/useChartTheme";
import { useListPagination } from "@/composables/useListPagination";
import { useFleetStore } from "@/stores/fleet";
import { fleetApi, formatDateTime } from "@/lib/fleet";
import type { AlertRecord } from "@/lib/fleet";
import { computeAlertStats, formatDurationMs, severityOf, dateHourHeatmap } from "@/lib/alertStats";
import type { Severity } from "@navfleet/shared";
import {
  alertCloseDisposition,
  alertDisposition,
  ALERT_CLOSE_DISPOSITION_LABELS,
  ALERT_DISPOSITION_LABELS,
} from "@navfleet/shared";
import { SEVERITY_BADGE, SEVERITY_LABELS } from "@/lib/severity";
import { compileSearch } from "@/lib/searchQuery";
import { loadErrorMessage } from "@/lib/errorMessages";
import { localDayBounds, dateInputDaysAgo } from "@/lib/dateRange";

const emit = defineEmits<{ resetDates: [] }>();
const route = useRoute();
const { can } = useAuth();
const canViewSystemStatus = computed(() => ADMIN_AREA_CAPABILITIES.some(can));
const fleet = useFleetStore();
const { palette } = useChartTheme();

const status = ref<"loading" | "ready" | "error">("loading");
/** A re-query of data already on screen (see `UiBusyRegion`); the first load is `status`. */
const refreshing = ref(false);
const errorMessage = ref("");
const records = ref<AlertRecord[]>([]);
/** The server's row cap when it cut the list (older matches exist), else null. */
const cappedAt = ref<number | null>(null);
const latestRequest = useLatestRequest();

/**
 * The window this history covers out of the box, and the row cap asked of the server. Ten days
 * by default (an explicit 起 in the filter bar reaches further back, within the cap); up to 10000
 * rows — the former 500 page cut a busy fleet's ten days to its newest hours and read as
 * 「没有更早的」. Both are query/display settings only; the DB's retention TTL is untouched.
 */
const HISTORY_DAYS = 10;
const HISTORY_LIMIT = 10_000;

/** Clear time in epoch ms, `-Infinity` when absent so undated rows sort last. */
const clearedMs = (record: AlertRecord): number => {
  const parsed = Date.parse(String(record.clearedAt ?? ""));
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

const onsetMs = (record: AlertRecord): number =>
  Date.parse(String(record.firstSeenAt ?? record.ts ?? ""));

const load = async (): Promise<void> => {
  const isCurrent = latestRequest.begin();
  const { bounds } = dateRange.value;
  if (!bounds) {
    status.value = "error";
    refreshing.value = false;
    return;
  }
  if (status.value === "ready") refreshing.value = true;
  else status.value = "loading";
  errorMessage.value = "";
  try {
    const payload = await fleetApi.getAlerts({
      status: "cleared",
      ...bounds,
      limit: HISTORY_LIMIT,
      // One device: asked of the server, so the row cap applies to that vehicle's history rather
      // than to the fleet's latest — a quiet vehicle's older records were otherwise cut off and
      // the filter read 「没有符合」.
      ...(serverDevice.value ? { deviceId: serverDevice.value } : {}),
    });
    if (!isCurrent()) return;
    records.value = [...(payload.items ?? [])].sort(
      (left, right) => clearedMs(right) - clearedMs(left),
    );
    cappedAt.value = payload.truncated ? (payload.limit ?? records.value.length) : null;
    refreshing.value = false;
    status.value = "ready";
  } catch (error) {
    if (!isCurrent()) return;
    records.value = [];
    cappedAt.value = null;
    refreshing.value = false;
    status.value = "error";
    errorMessage.value = loadErrorMessage(error, "消息历史加载失败，请稍后重试");
  }
};

// ── Filters, read from the URL that AlertsView's shared bar writes ────────────────────────
const readParam = (key: string): string => {
  const value = route.query[key];
  return typeof value === "string" ? value : "";
};
// 严重度 is comma-joined in `severity` (multi-select since the filter-polish sweep); empty = 全部.
const severity = computed<Severity[]>(() => {
  const raw = readParam("severity");
  const valid = ["critical", "warning", "notice"];
  return raw ? (raw.split(",").filter((value) => valid.includes(value)) as Severity[]) : [];
});
// 设备 is comma-joined in the one `device` key (multi-select since the filter-polish sweep);
// an empty list means 全部设备, matching AlertsView's shared bar.
const deviceFilter = computed(() => {
  const raw = readParam("device");
  return raw ? raw.split(",").filter(Boolean) : [];
});
const search = computed(() => readParam("q"));
const serverDevice = computed(() => (deviceFilter.value.length === 1 ? deviceFilter.value[0] : ""));

/**
 * Onset window (`from`/`to`, `YYYY-MM-DD`) — the one filter applied **server-side**, unlike
 * severity/device/search which narrow the fetched page in the browser. Without it the query
 * returns the most-recent page of cleared alerts (the server's row cap). An empty start keeps the
 * default lookback; an empty end leaves the upper bound open.
 */
const fromParam = computed(() => route.query.from || "");
const toParam = computed(() => route.query.to || "");
const dateRange = computed(() =>
  localDayBounds(fromParam.value || dateInputDaysAgo(HISTORY_DAYS), toParam.value),
);
watch([dateRange, serverDevice], () => void load(), { immediate: true });

/**
 * The fleet's current device names, keyed by id. Built from a signature string so it changes only
 * when a name does: read straight off `fleet.devices`, every live frame re-ran the rows and the
 * charts for all 500 records (25–33 long tasks in 3 s, ~6 fps on this tab).
 */
const nameSignature = computed(() =>
  fleet.devices.map((device) => `${device.deviceId}\u0001${device.deviceName}`).join("\u0002"),
);
const deviceNames = computed(
  () =>
    new Map(
      nameSignature.value
        .split("\u0002")
        .filter(Boolean)
        .map((entry) => entry.split("\u0001") as [string, string]),
    ),
);

/** Prefer the fleet's current name for a device, then the record's, then the raw id. */
const deviceNameOf = (id: string, fallback?: string): string =>
  deviceNames.value.get(id) || fallback || id;

const searchMatches = computed(() => compileSearch(search.value));
const filtered = computed(() =>
  records.value.filter((record) => {
    if (severity.value.length && !severity.value.includes(severityOf(record))) return false;
    if (deviceFilter.value.length && !deviceFilter.value.includes(String(record.deviceId ?? "")))
      return false;
    // Same boolean search language as the live tab (shared box) — see `compileSearch`.
    return searchMatches.value(
      [record.title, record.detail, record.deviceName, record.deviceId, record.info, record.code]
        .filter(Boolean)
        .join(" "),
    );
  }),
);

// ── Derived statistics + chart inputs ─────────────────────────────────────────────────────
/**
 * 按严重度分布 shows as a pie by default (the 占比 read) with a toggle to the bar, which is the
 * better tool for comparing the three magnitudes. Per-viewer only; not worth a URL param.
 */
const severityView = ref<"pie" | "bar">("pie");
const showSeverityTable = ref(false);
const switchSeverityChart = (): void => {
  severityView.value = severityView.value === "pie" ? "bar" : "pie";
  showSeverityTable.value = false;
};

// `topN: Infinity` — the per-device chart shows *every* device with cleared messages, not a Top-8.
// The chart card has a fixed height and scrolls (see the grid comment), so "all of them" costs a
// scrollbar, never an ever-taller card.
const stats = computed(() => computeAlertStats(filtered.value, { topN: Number.POSITIVE_INFINITY }));

const severityData = computed(() =>
  (["critical", "warning", "notice"] as const).map((key) => ({
    label: SEVERITY_LABELS[key],
    value: stats.value.bySeverity[key],
    color: palette.value.status[key],
  })),
);

/**
 * 消息最多的设备, as a bar stacked by severity: one row per vehicle shows both how many messages it
 * raised and of what kind, worst-first. `topDevices` is already count-desc, so the cut-off is a
 * slice; each severity is a stacked series wearing its status colour. The operator picks how many
 * to show (`deviceTopN`, default 10, 全部 = Infinity) from the chart header; the card scrolls when
 * the bars outgrow it, so 全部 costs a scrollbar, never an ever-taller card.
 */
const deviceTopN = ref(10);
const deviceStacked = computed(() => {
  const top = stats.value.topDevices.slice(0, deviceTopN.value);
  return {
    categories: top.map((device) => deviceNameOf(device.deviceId, device.deviceName)),
    series: (["critical", "warning", "notice"] as const).map((key) => ({
      name: SEVERITY_LABELS[key],
      color: palette.value.status[key],
      data: top.map((device) => device.bySeverity[key]),
    })),
  };
});

/** 按时间：日期 × 小时 的发生热力，显示所查窗口里消息聚在哪天的哪个钟点。 */
const dateHeatmap = computed(() => dateHourHeatmap(filtered.value));

const rateLabel = (value: number | null): string =>
  value === null ? "--" : `${Math.round(value * 100)}%`;
const claimRateLabel = computed(() => rateLabel(stats.value.claimRate));
const ignoreRateLabel = computed(() => rateLabel(stats.value.ignoreRate));
const autoRecoverRateLabel = computed(() => rateLabel(stats.value.autoRecoverRate));

interface Row {
  key: string;
  severity: Severity;
  title: string;
  detail: string;
  code: string;
  deviceId: string;
  deviceName: string;
  onset: number;
  clearedAt: number;
  duration: string;
  /** 结案处置（已清除）或在途处置（仍活跃）的中文标签。 */
  dispositionLabel: string;
  /** 经手人：认领人，否则忽略人；都没有则空。 */
  handledBy: string;
}

const rows = computed<Row[]>(() =>
  filtered.value.map((record, index) => {
    const onset = onsetMs(record);
    const clearedAt = clearedMs(record);
    const durationMs =
      Number.isFinite(onset) && Number.isFinite(clearedAt) && clearedAt >= onset
        ? clearedAt - onset
        : null;
    return {
      // One row per occurrence: the same eventKey recurs once per time the code fired, so the
      // onset makes the key unique (the index is the last resort for a record with neither).
      key: `${String(record.eventKey ?? record.id ?? record.deviceId ?? "?")}@${
        Number.isFinite(onset) ? onset : `#${index}`
      }`,
      severity: severityOf(record),
      title: String(record.title || record.info || "未命名消息"),
      detail: String(record.detail || record.info || ""),
      code: Number.isFinite(record.code) && record.code ? String(record.code) : "",
      deviceId: String(record.deviceId ?? ""),
      deviceName: deviceNameOf(String(record.deviceId ?? ""), String(record.deviceName || "")),
      onset,
      clearedAt,
      duration: formatDurationMs(durationMs),
      // History is cleared occurrences → show the close disposition (结案处置); if a still-active
      // record slips in, fall back to its live disposition so the column is never blank.
      dispositionLabel: record.active
        ? ALERT_DISPOSITION_LABELS[alertDisposition(record)]
        : ALERT_CLOSE_DISPOSITION_LABELS[
            alertCloseDisposition({
              ...record,
              active: record.active ?? false,
            }) ?? "auto_recovered"
          ],
      handledBy: String(record.claimedBy || record.ignoredBy || ""),
    };
  }),
);

/**
 * The record list paginates like every other list (shared `useListPagination` + `UiListPagination`,
 * default 10/页). Its own URL keys (`hpage` / `hsize`) so it does not collide with the live tab's
 * `page` / `pageSize` — both views live under the same `/alerts*` route tree.
 */
const { page, pageCount, pageSize, pageItems, setPage, setPageSize } = useListPagination(rows, {
  pageParam: "hpage",
  pageSizeParam: "hsize",
});

/** Times formatted for the visible page only, not for every row on every recompute. */
const pageRows = computed(() =>
  pageItems.value.map((row) => ({
    ...row,
    started: Number.isFinite(row.onset) ? formatDateTime(row.onset) : "--",
    cleared: Number.isFinite(row.clearedAt) ? formatDateTime(row.clearedAt) : "--",
  })),
);
</script>

<template>
  <div v-if="dateRange.error" class="flex flex-wrap items-center gap-2">
    <UiErrorState>{{ dateRange.error }}</UiErrorState>
    <UiButton variant="secondary" size="sm" @click="emit('resetDates')">重置日期</UiButton>
  </div>

  <!-- First load: the page's shape — the stat band, a chart row, the list. -->
  <div v-else-if="status === 'loading'" class="flex flex-col gap-4">
    <UiLoading kind="cards" :columns="4" :rows="1" label="正在加载消息历史" />
    <UiLoading kind="block" class="h-64" />
    <UiLoading :columns="6" />
  </div>

  <p v-else-if="status === 'error'" class="m-0 text-sm text-critical-ink" role="alert">
    {{ errorMessage }}
  </p>

  <!-- Without MongoDB a cleared query returns nothing; say what is missing and link to the
       page that can say whether Mongo is connected. -->
  <UiBusyRegion v-else :busy="refreshing" content-class="flex flex-col gap-4">
    <p
      v-if="!records.length"
      class="m-0 max-w-prose rounded-md border border-border bg-surface-raised p-4 text-center text-sm text-ink-muted"
      role="status"
    >
      暂无已清除的消息；已清除的消息需要后端连接 MongoDB 才会留存<template
        v-if="canViewSystemStatus"
      >
        可在<RouterLink to="/system" class="text-brand-ink underline underline-offset-2"
          >系统 / 状态</RouterLink
        >
        · 查看连接状态
      </template>
    </p>

    <UiEmptyState v-else-if="!filtered.length">
      没有符合当前筛选条件的历史消息<template v-if="cappedAt !== null"
        >（只查了最近 {{ cappedAt }} 条已清除消息，缩小时间范围可查看更早的记录）</template
      >
    </UiEmptyState>

    <template v-else>
      <!-- 消息史 is the reference page for the 1.8.0 spacing standard: major 分区 (cap notice /
         统计 / 图表 / 列表) and the cards within them share one gap-4 (16px) rhythm; only the
         deliberately tight spots stay smaller — list↔pager at gap-2 (8px), card bodies at
         gap-2/gap-3, inline label/value at gap-1. 16px is the single vertical/horizontal step. -->
      <div class="flex flex-col gap-4">
        <p v-if="cappedAt !== null" class="m-0 text-2xs text-ink-subtle">
          仅统计最近
          {{ cappedAt }}
          条已清除消息（后端单次查询上限），缩小时间范围可查看更早的记录
        </p>

        <!-- Two summary cards: 数量与时长 (left) and 处置率 (right). Each groups three metrics in a
           3-up row, every metric left-aligned within its own divider segment, so one card frame
           carries each read (how much cleared / how it closed) instead of six loose tiles. -->
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-4">
            <p class="m-0 text-sm font-medium text-ink">数量与时长</p>
            <dl class="m-0 grid grid-cols-3 divide-x divide-border">
              <div class="flex flex-col gap-0.5 pr-3 text-left">
                <dt class="text-2xs text-ink-subtle">已清除</dt>
                <dd class="m-0 font-mono text-lg tabular-nums text-ink">
                  {{ stats.total }}
                </dd>
              </div>
              <div class="flex flex-col gap-0.5 px-3 text-left">
                <dt class="text-2xs text-ink-subtle">平均时长</dt>
                <dd class="m-0 font-mono text-lg tabular-nums text-ink">
                  {{ formatDurationMs(stats.duration.meanMs) }}
                </dd>
              </div>
              <div class="flex flex-col gap-0.5 pl-3 text-left">
                <dt class="text-2xs text-ink-subtle">时长中位数</dt>
                <dd class="m-0 font-mono text-lg tabular-nums text-ink">
                  {{ formatDurationMs(stats.duration.medianMs) }}
                </dd>
              </div>
            </dl>
          </div>
          <div class="flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-4">
            <p class="m-0 text-sm font-medium text-ink">处置率</p>
            <dl class="m-0 grid grid-cols-3 divide-x divide-border">
              <div class="flex flex-col gap-0.5 pr-3 text-left">
                <dt class="text-2xs text-ink-subtle">认领率</dt>
                <dd class="m-0 font-mono text-lg tabular-nums text-ink">
                  {{ claimRateLabel }}
                </dd>
              </div>
              <div class="flex flex-col gap-0.5 px-3 text-left">
                <dt class="text-2xs text-ink-subtle">忽略率</dt>
                <dd class="m-0 font-mono text-lg tabular-nums text-ink">
                  {{ ignoreRateLabel }}
                </dd>
              </div>
              <div class="flex flex-col gap-0.5 pl-3 text-left">
                <dt class="text-2xs text-ink-subtle">自动恢复率</dt>
                <dd class="m-0 font-mono text-lg tabular-nums text-ink">
                  {{ autoRecoverRateLabel }}
                </dd>
              </div>
            </dl>
          </div>
        </div>
        <!-- Three charts, one row, equal 240px height: severity pie, a severity-stacked Top-10 device
         bar, and a 日期×小时 onset heatmap. gap-4 (L1) matches the summary grid above, so the three
         chart columns line up with the stat tiles rather than drifting on a wider gap. -->
        <div class="grid gap-4 lg:grid-cols-3">
          <section class="rounded-md border border-border bg-surface-raised p-4">
            <!-- 按严重度分布: pie by default (占比), toggle to the bar (magnitude comparison). The card
             owns the 饼图/柱状图 toggle. Each chart keeps its data-table alternative. -->
            <div class="mb-2 flex items-center justify-between gap-3">
              <span class="text-sm font-medium text-ink">按严重度分布</span>
              <div class="flex flex-wrap justify-end gap-1">
                <UiButton
                  variant="ghost"
                  size="sm"
                  :aria-pressed="severityView === 'bar'"
                  @click="switchSeverityChart"
                >
                  {{ severityView === "pie" ? "柱状图" : "饼图" }}
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="sm"
                  :aria-label="`按严重度分布：${showSeverityTable ? '图表' : '数据表'}`"
                  :aria-pressed="showSeverityTable"
                  @click="showSeverityTable = !showSeverityTable"
                >
                  {{ showSeverityTable ? "图表" : "数据表" }}
                </UiButton>
              </div>
            </div>
            <PieChart
              v-if="severityView === 'pie'"
              :data="severityData"
              label="按严重度分布"
              unit="条"
              :height="240"
              label-hidden
              :table-view="showSeverityTable"
            />
            <CategoryBarChart
              v-else
              :data="severityData"
              label="按严重度分布"
              unit="条"
              :height="240"
              label-hidden
              :table-view="showSeverityTable"
            />
          </section>
          <section class="rounded-md border border-border bg-surface-raised p-4">
            <StackedBarChart
              :categories="deviceStacked.categories"
              :series="deviceStacked.series"
              label="按设备分布"
              unit="条"
              :height="240"
              scroll
            >
              <template #actions>
                <TopNSelect v-model="deviceTopN" aria-label="显示的设备数量" />
              </template>
            </StackedBarChart>
          </section>
          <section class="rounded-md border border-border bg-surface-raised p-4">
            <DateHourHeatmap
              :dates="dateHeatmap.dates"
              :cells="dateHeatmap.cells"
              :max="dateHeatmap.max"
              label="按时间分布（日 × 时）"
              :height="240"
            />
          </section>
        </div>

        <!-- Cleared-message list, newest clear first, paged like the other lists. Each row is two
         lines: the code+title (with the detail inline to its right) over the device/时间/时长 facts.
         The list and its pager are one 分区, grouped at gap-2 so the pager hugs the list. -->
        <div class="flex flex-col gap-2">
          <ul class="m-0 flex list-none flex-col gap-2 p-0">
            <li
              v-for="row in pageRows"
              :key="row.key"
              class="flex flex-col gap-1 rounded-md border border-border bg-surface-raised p-3"
              :data-severity="row.severity"
            >
              <div class="flex flex-wrap items-baseline gap-2">
                <span
                  class="rounded-xs px-1.5 py-0.5 font-mono text-2xs"
                  :class="SEVERITY_BADGE[row.severity]"
                  >{{ SEVERITY_LABELS[row.severity] }}</span
                >
                <span v-if="row.code" class="font-mono text-sm tabular-nums text-ink">{{
                  row.code
                }}</span>
                <strong class="text-sm text-ink">{{ row.title }}</strong>
                <!-- The detail sits inline after the title (was its own line), so a row is two lines. -->
                <span v-if="row.detail" class="text-xs text-ink-muted">{{ row.detail }}</span>
                <span v-if="row.dispositionLabel" class="ml-auto font-mono text-2xs text-brand-ink"
                  >{{ row.dispositionLabel
                  }}<template v-if="row.handledBy"> · {{ row.handledBy }}</template></span
                >
              </div>

              <dl class="m-0 flex flex-wrap gap-x-4 gap-y-0.5">
                <div class="flex items-baseline gap-1.5">
                  <dt class="text-2xs text-ink-subtle">设备</dt>
                  <dd class="m-0">
                    <RouterLink
                      v-if="row.deviceId"
                      :to="`/devices/${row.deviceId}/alerts`"
                      class="text-xs text-brand-ink underline-offset-2 hover:underline"
                      >{{ row.deviceName }}</RouterLink
                    >
                    <span v-else class="text-xs text-ink">{{ row.deviceName }}</span>
                  </dd>
                </div>
                <div class="flex items-baseline gap-1.5">
                  <dt class="text-2xs text-ink-subtle">发生</dt>
                  <dd class="m-0 font-mono text-xs text-ink">
                    {{ row.started }}
                  </dd>
                </div>
                <div class="flex items-baseline gap-1.5">
                  <dt class="text-2xs text-ink-subtle">清除</dt>
                  <dd class="m-0 font-mono text-xs text-ink">
                    {{ row.cleared }}
                  </dd>
                </div>
                <div class="flex items-baseline gap-1.5">
                  <dt class="text-2xs text-ink-subtle">时长</dt>
                  <dd class="m-0 font-mono text-xs text-ink">
                    {{ row.duration }}
                  </dd>
                </div>
              </dl>
            </li>
          </ul>

          <UiListPagination
            :page="page"
            :page-count="pageCount"
            :page-size="pageSize"
            :total="rows.length"
            unit="条"
            @update:page="setPage"
            @update:page-size="setPageSize"
          />
        </div>
      </div>
    </template>
  </UiBusyRegion>
</template>
