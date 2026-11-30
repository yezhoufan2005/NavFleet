<script setup lang="ts">
import UiLoading from "@/components/ui/UiLoading.vue";
import UiBusyRegion from "@/components/ui/UiBusyRegion.vue";
import UiHelpTip from "@/components/ui/UiHelpTip.vue";
import { FIELD_HELP } from "@/lib/fieldHelp";
import { computed, ref, shallowRef, watch } from "vue";
import { RouterLink, useRoute, useRouter } from "vue-router";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from "reka-ui";
import PageHeader from "@/components/PageHeader.vue";
import AppSectionTabs from "@/components/shell/AppSectionTabs.vue";
import UiScrollTable from "@/components/ui/UiScrollTable.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiSegmented from "@/components/ui/UiSegmented.vue";
import UiMultiSelect from "@/components/ui/UiMultiSelect.vue";
import UiFilterBar from "@/components/ui/UiFilterBar.vue";
import UiFilterField from "@/components/ui/UiFilterField.vue";
import { SEVERITY_LABELS } from "@/lib/severity";
import TimeSeriesChart from "@/components/charts/TimeSeriesChart.vue";
import CategoryBarChart from "@/components/charts/CategoryBarChart.vue";
import StackedBarChart from "@/components/charts/StackedBarChart.vue";
import PieChart from "@/components/charts/PieChart.vue";
import UiButton from "@/components/ui/UiButton.vue";
import TopNSelect from "@/components/charts/TopNSelect.vue";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { useAuth } from "@/composables/useAuth";
import { ADMIN_AREA_CAPABILITIES } from "@/router";
import { useChartTheme } from "@/composables/useChartTheme";
import { useFleetStore } from "@/stores/fleet";
import { fleetApi } from "@/lib/fleet";
import { REPORT_RANGE_LABELS, type ReportBucketUnit } from "@navfleet/shared";
import {
  buildAlertStatsCsv,
  availabilityCsv,
  batteryCsv,
  defaultBucketForPreset,
  defaultBucketForSpanMs,
  deviceAvailabilityRows,
  dispositionTrend,
  durationHistogram,
  durationSlices,
  onlineRatioSeries,
  topMessageTypes,
  socSeries,
  sparklinePoints,
  windowForPreset,
  type RangePreset,
} from "@/lib/reportsView";
import { loadErrorMessage } from "@/lib/errorMessages";
import {
  applyDateFilterInput,
  dateFilterInput,
  dateInputFromIso,
  localDayBounds,
} from "@/lib/dateRange";
import { summarizeAvailability } from "@navfleet/shared";
import { vOverflowTitle } from "@/directives/overflowTitle";
import { textClasses } from "@/lib/uiClasses";

// The three windows a scheduled report can cover take the schedule editor's and the email's names
// (it read 近 1 天 here and 近 24 小时 there); 近 12 小时 is this page's own.
const RANGES: readonly { value: RangePreset; label: string }[] = [
  { value: "12h", label: "近 12 小时" },
  { value: "24h", label: REPORT_RANGE_LABELS["24h"] },
  { value: "7d", label: REPORT_RANGE_LABELS["7d"] },
  { value: "30d", label: REPORT_RANGE_LABELS["30d"] },
];
const RANGE_VALUES: readonly RangePreset[] = ["12h", "24h", "7d", "30d"];
const route = useRoute();
const router = useRouter();
const { palette } = useChartTheme();
const fleet = useFleetStore();

const { can } = useAuth();
const canSeeSystemStatus = computed(() => ADMIN_AREA_CAPABILITIES.some(can));

// ── URL-backed filters (shareable) ──────────────────────────────────────────────────────
const readParam = (key: string): string => {
  const value = route.query[key];
  return typeof value === "string" ? value : "";
};
const range = computed<RangePreset>(() => {
  const value = readParam("range");
  return RANGE_VALUES.includes(value as RangePreset) ? (value as RangePreset) : "12h";
});
const deviceFilter = computed(() => readParam("device").split(",").filter(Boolean));
const deviceKey = computed(() => [...new Set(deviceFilter.value)].sort().join(","));

const customFrom = computed(() => route.query.from);
const customTo = computed(() => route.query.to);
const isCustom = computed(() => customFrom.value !== undefined || customTo.value !== undefined);
const customDates = computed(() => localDayBounds(customFrom.value, customTo.value));
const dateError = computed(() => {
  if (!isCustom.value) return "";
  const { bounds, error } = customDates.value;
  if (error) return error;
  return bounds?.from && bounds.to ? "" : "请选择起始日期和结束日期";
});

// Resolve each preset once per selection. Refresh and retry use the same bounds as the result
// they can retain; the date inputs and chart axis also use those bounds.
const reportWindow = computed(() => {
  if (isCustom.value) {
    const { bounds } = customDates.value;
    if (!bounds?.from || !bounds.to) return null;
    return {
      from: bounds.from,
      to: bounds.to,
      bucket: defaultBucketForSpanMs(Date.parse(bounds.to) - Date.parse(bounds.from)),
      tag: `${dateFilterInput(customFrom.value)}_${dateFilterInput(customTo.value)}`,
    };
  }
  return {
    ...windowForPreset(range.value, Date.now()),
    bucket: defaultBucketForPreset(range.value),
    tag: range.value,
  };
});

type ReportQuery = { from: string; to: string; bucket: ReportBucketUnit; deviceId?: string };
const query = computed<ReportQuery | null>(() => {
  const window = reportWindow.value;
  if (!window) return null;
  return {
    from: window.from,
    to: window.to,
    bucket: window.bucket,
    deviceId: deviceKey.value || undefined,
  };
});

const effectiveDates = computed(() => {
  if (isCustom.value) {
    return { from: dateFilterInput(customFrom.value), to: dateFilterInput(customTo.value) };
  }
  const window = reportWindow.value!;
  return { from: dateInputFromIso(window.from), to: dateInputFromIso(window.to) };
});

const setFilter = (patch: Record<string, string | undefined>): void => {
  void router.replace({ query: { ...route.query, ...patch }, hash: route.hash });
};

const setCustom = (patch: { from?: string; to?: string }): void => {
  // Editing one bound of a preset starts with the other bound already shown in the form.
  setFilter({ ...(isCustom.value ? {} : effectiveDates.value), ...patch, range: undefined });
};

const nameOf = (deviceId: string): string =>
  fleet.devices.find((device) => device.deviceId === deviceId)?.deviceName || deviceId;

const useReportResult = <T,>(
  fetchReport: (request: ReportQuery) => Promise<T>,
  fallback: string,
) => {
  const latest = useLatestRequest();
  const attempt = shallowRef<{
    query: ReportQuery;
    result: T | null;
    status: "loading" | "ready" | "error";
    error?: string;
  }>();
  // Filter changes hide every part of the old result before the next request can settle.
  const current = computed(() =>
    attempt.value?.query === query.value ? attempt.value : undefined,
  );
  const result = computed(() => current.value?.result ?? null);
  const pending = computed(() =>
    Boolean(query.value && (!current.value || current.value.status === "loading")),
  );
  const error = computed(() => current.value?.error);

  const load = async (): Promise<void> => {
    const request = query.value;
    if (!request || current.value?.status === "loading") return;
    const isLatest = latest.begin();
    const previous = result.value;
    attempt.value = { query: request, result: previous, status: "loading" };
    try {
      const response = await fetchReport(request);
      if (!isLatest() || request !== query.value) return;
      attempt.value = { query: request, result: response, status: "ready" };
    } catch (cause) {
      if (!isLatest() || request !== query.value) return;
      attempt.value = {
        query: request,
        result: previous,
        status: "error",
        error: loadErrorMessage(cause, fallback),
      };
    }
  };

  return { result, pending, error, load };
};

const {
  result: availabilityResult,
  pending: availPending,
  error: availError,
  load: loadAvailability,
} = useReportResult(async (request) => {
  const report = await fleetApi.getAvailabilityReport(request);
  const options = { perDevice: Boolean(request.deviceId) };
  // Snapshot chart inputs once per response so live device updates don't restart chart animations.
  return {
    report,
    onlineSeries: report.available ? onlineRatioSeries(report, nameOf, options) : [],
    batterySeries: report.available ? socSeries(report, nameOf, options) : [],
    window: { from: Date.parse(request.from), to: Date.parse(request.to) },
  };
}, "在线率报表加载失败，请稍后重试");
const {
  result: alertResult,
  pending: alertPending,
  error: alertError,
  load: loadAlerts,
} = useReportResult(
  ({ from, to, deviceId }) => fleetApi.getAlertStatsReport({ from, to, deviceId }),
  "消息报表加载失败，请稍后重试",
);

const refreshReports = (): void => {
  void loadAvailability();
  void loadAlerts();
};
watch(query, refreshReports, { immediate: true });

const initialLoading = computed(
  () => availPending.value && alertPending.value && !availabilityResult.value && !alertResult.value,
);
const noHistory = computed(
  () =>
    availabilityResult.value?.report.available === false &&
    alertResult.value?.available === false &&
    !availPending.value &&
    !alertPending.value &&
    !availError.value &&
    !alertError.value,
);
const availability = computed(() => {
  const report = availabilityResult.value?.report;
  return report?.available ? report : null;
});
const alertStats = computed(() => (alertResult.value?.available ? alertResult.value : null));

// ── Derived: availability / KPI band ────────────────────────────────────────────────────
/** Selecting devices turns the two charts into a per-vehicle comparison (one line each); with
 * none selected they fold to a single fleet-average line so the default is not N tangled lines. */
const comparingDevices = computed(() => deviceFilter.value.length > 0);
const summary = computed(() =>
  availability.value ? summarizeAvailability(availability.value) : null,
);
const onlineSeries = computed(() => availabilityResult.value?.onlineSeries ?? []);
const batterySeries = computed(() => availabilityResult.value?.batterySeries ?? []);
const chartWindow = computed(() => availabilityResult.value?.window);
const hasAvailabilityData = computed(() => onlineSeries.value.length > 0);
const hasBatteryData = computed(() => batterySeries.value.length > 0);

const onlineRatioLabel = computed(() =>
  summary.value?.onlineRatio == null ? "--" : `${(summary.value.onlineRatio * 100).toFixed(1)}%`,
);
const socLabel = computed(() =>
  summary.value?.socMean == null ? "--" : `${summary.value.socMean.toFixed(1)}%`,
);
const alertTotal = computed(() => alertStats.value?.total ?? null);
/** Percent label for a disposition rate, at most 3 decimals (trailing zeros trimmed), or `--`
 *  when null (no records). */
const rateLabel = (value: number | null | undefined): string =>
  value == null ? "--" : `${Number((value * 100).toFixed(3))}%`;
const claimRateLabel = computed(() => rateLabel(alertStats.value?.claimRate));
const ignoreRateLabel = computed(() => rateLabel(alertStats.value?.ignoreRate));
const autoRecoverRateLabel = computed(() => rateLabel(alertStats.value?.autoRecoverRate));

// ── Derived: KPI sparklines + per-device detail ───────────────────
/** Mini trend under 平均在线率/平均电量 — always the fleet-average line (perDevice off) so the
 * sparkline matches the fleet KPI above it even while the big charts are split per device. Empty
 * string when there are fewer than two points, so the template drops the <svg>. */
const SPARK_W = 72;
const SPARK_H = 22;
const onlineSpark = computed(() =>
  availability.value
    ? sparklinePoints(onlineRatioSeries(availability.value, nameOf), SPARK_W, SPARK_H)
    : "",
);
const batterySpark = computed(() =>
  availability.value
    ? sparklinePoints(socSeries(availability.value, nameOf), SPARK_W, SPARK_H)
    : "",
);

/** Per-rate context count (N 条), derived from rate × total (the report carries no raw counts). */
const rateCount = (value: number | null | undefined): number | null =>
  value == null || alertTotal.value == null ? null : Math.round(value * alertTotal.value);
const claimedCount = computed(() => rateCount(alertStats.value?.claimRate));
const ignoredCount = computed(() => rateCount(alertStats.value?.ignoreRate));
const autoRecoveredCount = computed(() => rateCount(alertStats.value?.autoRecoverRate));

/** 严重度占比条（顶部「消息总数」卡）：已取到的分布，按 critical→warning→notice 堆叠。 */
const severityBar = computed(() => {
  const stats = alertStats.value;
  if (!stats || stats.total === 0) return [];
  return (["critical", "warning", "notice"] as const)
    .map((key) => ({
      key,
      label: SEVERITY_LABELS[key],
      count: stats.bySeverity[key],
      pct: (stats.bySeverity[key] / stats.total) * 100,
    }))
    .filter((segment) => segment.count > 0);
});
const SEVERITY_SEGMENT_CLASS: Record<string, string> = {
  critical: "bg-critical",
  warning: "bg-warning",
  notice: "bg-notice",
};

/** 按设备明细行（「在线率与电量」分区可展开表）：每台真实设备一行，无聚合折叠。 */
const availabilityRows = computed(() =>
  availability.value ? deviceAvailabilityRows(availability.value, nameOf) : [],
);
const fmtPct = (value: number | null, digits = 1): string =>
  value == null ? "--" : `${(value * 100).toFixed(digits)}%`;
const fmtSoc = (value: number | null): string => (value == null ? "--" : `${value.toFixed(1)}%`);

// ── Derived: alert charts ───────────────────────────────────────────────────────────────
// The 报表 answers how messages were *handled* over the period; the per-severity / per-device /
// date×hour cuts belong to 消息史, which is where an operator digs into individual records.
const EMPTY_STACK = { categories: [], series: [] };
const dispositionData = computed(() =>
  alertStats.value ? dispositionTrend(alertStats.value, palette.value) : EMPTY_STACK,
);
const typeTopN = ref(10);
const typeData = computed(() =>
  alertStats.value ? topMessageTypes(alertStats.value, typeTopN.value, palette.value) : [],
);
const durationData = computed(() =>
  alertStats.value ? durationHistogram(alertStats.value, palette.value) : EMPTY_STACK,
);
const durationPie = computed(() =>
  alertStats.value ? durationSlices(alertStats.value, palette.value) : [],
);
/** 处置时长分布 opens on the rose pie (占比 at a glance); the bar is a toggle away (by severity). */
const durationView = ref<"pie" | "bar">("pie");
const showDurationTable = ref(false);
const switchDurationChart = (): void => {
  durationView.value = durationView.value === "pie" ? "bar" : "pie";
  showDurationTable.value = false;
};
const hasDurationData = computed(() => (alertStats.value?.duration.count ?? 0) > 0);
const hasAlertData = computed(() => (alertTotal.value ?? 0) > 0);

// ── Device filter options (union of live fleet + whatever the report carries) ────────────
const deviceOptions = computed(() => {
  const seen = new Map<string, string>();
  for (const device of fleet.devices) {
    if (device.deviceId) seen.set(device.deviceId, device.deviceName || device.deviceId);
  }
  for (const device of availability.value?.devices ?? []) {
    if (!seen.has(device.deviceId)) seen.set(device.deviceId, nameOf(device.deviceId));
  }
  return [...seen]
    .map(([value, label]) => ({ value, label }))
    .sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));
});

// ── CSV export (client-side, no dependency; BOM so Excel reads the Chinese header) ───────
const canExportAvailability = computed(
  () => hasAvailabilityData.value && !availPending.value && !availError.value,
);
const canExportBattery = computed(
  () => hasBatteryData.value && !availPending.value && !availError.value,
);
const canExportAlerts = computed(
  () => hasAlertData.value && !alertPending.value && !alertError.value,
);

const downloadCsv = (csv: string, name: string): void => {
  const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `navfleet-${name}-${reportWindow.value?.tag}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
};

const exportCsv = (): void => {
  if (canExportAvailability.value && availability.value) {
    downloadCsv(availabilityCsv(availability.value, nameOf), "在线率");
  }
};
const exportBatteryCsv = (): void => {
  if (canExportBattery.value && availability.value) {
    downloadCsv(batteryCsv(availability.value, nameOf), "电量");
  }
};
const exportAlertsCsv = (): void => {
  if (canExportAlerts.value && alertStats.value) {
    downloadCsv(buildAlertStatsCsv(alertStats.value, nameOf), "消息统计");
  }
};

const EXPORT_ITEM_CLASS =
  "cursor-default rounded-sm px-3 py-1.5 text-sm text-ink select-none data-[highlighted]:bg-surface-sunken data-[disabled]:opacity-50";
</script>

<template>
  <PageHeader title="报表">
    <template #actions>
      <UiButton
        variant="secondary"
        size="sm"
        :disabled="!query || (availPending && alertPending)"
        @click="refreshReports"
      >
        刷新报表
      </UiButton>
      <DropdownMenuRoot :modal="false">
        <DropdownMenuTrigger as-child>
          <UiButton variant="secondary" size="sm">
            导出详情 <span aria-hidden="true">↗</span>
          </UiButton>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            align="end"
            :side-offset="4"
            class="z-50 min-w-36 rounded-md border border-border bg-surface-raised p-1 shadow-overlay"
          >
            <DropdownMenuItem
              :class="EXPORT_ITEM_CLASS"
              :disabled="!canExportAvailability"
              @select="exportCsv"
            >
              导出在线率
            </DropdownMenuItem>
            <DropdownMenuItem
              :class="EXPORT_ITEM_CLASS"
              :disabled="!canExportBattery"
              @select="exportBatteryCsv"
            >
              导出电量
            </DropdownMenuItem>
            <DropdownMenuItem
              :class="EXPORT_ITEM_CLASS"
              :disabled="!canExportAlerts"
              @select="exportAlertsCsv"
            >
              导出消息
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </template>

    <AppSectionTabs />

    <!-- Filters in one row above the charts (data-viz convention), export at the end. -->
    <UiFilterBar>
      <UiFilterField label="范围">
        <UiSegmented
          :model-value="isCustom ? '' : range"
          :options="RANGES"
          aria-label="时间范围"
          @update:model-value="
            (value) => setFilter({ range: value, from: undefined, to: undefined })
          "
        />
      </UiFilterField>

      <UiFilterField label="起始日期">
        <UiInput
          type="date"
          :model-value="effectiveDates.from"
          :max="effectiveDates.to || undefined"
          :invalid="Boolean(dateError)"
          :aria-describedby="dateError ? 'report-date-error' : undefined"
          aria-label="自定义起始日期"
          @input="applyDateFilterInput($event, (value) => setCustom({ from: value }))"
        />
      </UiFilterField>
      <UiFilterField label="结束日期">
        <UiInput
          type="date"
          :model-value="effectiveDates.to"
          :min="effectiveDates.from || undefined"
          :invalid="Boolean(dateError)"
          :aria-describedby="dateError ? 'report-date-error' : undefined"
          aria-label="自定义结束日期"
          @input="applyDateFilterInput($event, (value) => setCustom({ to: value }))"
        />
      </UiFilterField>

      <UiFilterField label="设备">
        <UiMultiSelect
          :model-value="deviceFilter"
          :options="deviceOptions"
          placeholder="全部设备"
          aria-label="设备筛选"
          @update:model-value="
            (value) => setFilter({ device: value.length ? value.join(',') : undefined })
          "
        />
      </UiFilterField>
    </UiFilterBar>

    <p v-if="dateError" id="report-date-error" class="m-0 text-sm text-critical-ink" role="alert">
      {{ dateError }}
    </p>

    <!-- Loading: a skeleton in the shape of the result (KPI band + two chart columns) rather
         than a bare line, so the wait reads as "this is filling in" — the aggregation can be
         slow. Blocks are decorative; a screen reader hears the sr-only status instead. -->
    <div v-else-if="initialLoading" class="flex flex-col gap-4">
      <UiLoading kind="cards" :columns="3" :rows="1" label="正在加载报表" />
      <div class="grid gap-4 lg:grid-cols-2">
        <UiLoading kind="block" class="h-64" />
        <UiLoading kind="block" class="h-64" />
      </div>
    </div>

    <!-- No Mongo ⇒ both reports honest-empty; say what is missing and link to 系统状态. -->
    <p
      v-else-if="noHistory"
      class="m-0 max-w-prose rounded-md border border-border bg-surface-raised p-4 text-center text-sm text-ink-muted"
      role="status"
    >
      暂无历史可聚合：报表依赖后端连接 MongoDB
      <RouterLink
        v-if="canSeeSystemStatus"
        to="/system"
        class="text-brand-ink underline underline-offset-2"
      >
        系统 / 状态
      </RouterLink>
    </p>

    <div v-else class="flex flex-col gap-4">
      <!-- KPI band: fleet-wide headline numbers, each carrying a scrap of the data behind it
           (a sparkline / a distribution bar / a count) so the strip reads as analysis, not four
           lone digits. All from the data already fetched — no extra request. -->
      <dl class="m-0 grid grid-cols-2 gap-4 sm:grid-cols-3">
        <div class="flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3">
          <dt class="flex items-center gap-1 text-2xs text-ink-subtle">
            平均在线率<UiHelpTip :text="FIELD_HELP.report.onlineRatio" />
          </dt>
          <dd class="m-0 font-mono text-lg tabular-nums text-ink">
            {{ onlineRatioLabel }}
          </dd>
          <svg
            v-if="onlineSpark"
            class="mt-auto h-6 w-full text-success"
            :viewBox="`0 0 ${SPARK_W} ${SPARK_H}`"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <polyline
              :points="onlineSpark"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linejoin="round"
              stroke-linecap="round"
              vector-effect="non-scaling-stroke"
            />
          </svg>
        </div>
        <div class="flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3">
          <dt class="flex items-center gap-1 text-2xs text-ink-subtle">
            平均电量<UiHelpTip :text="FIELD_HELP.report.socMean" />
          </dt>
          <dd class="m-0 font-mono text-lg tabular-nums text-ink">
            {{ socLabel }}
          </dd>
          <svg
            v-if="batterySpark"
            class="mt-auto h-6 w-full text-notice"
            :viewBox="`0 0 ${SPARK_W} ${SPARK_H}`"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <polyline
              :points="batterySpark"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linejoin="round"
              stroke-linecap="round"
              vector-effect="non-scaling-stroke"
            />
          </svg>
        </div>
        <div class="flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3">
          <dt class="flex items-center gap-1 text-2xs text-ink-subtle">
            消息总数<UiHelpTip :text="FIELD_HELP.report.alertTotal" />
          </dt>
          <dd class="m-0 font-mono text-lg tabular-nums text-ink">
            {{ alertTotal ?? "--" }}
          </dd>
          <div
            v-if="severityBar.length"
            class="mt-auto flex h-2 overflow-hidden rounded-xs"
            role="presentation"
          >
            <span
              v-for="segment in severityBar"
              :key="segment.key"
              class="h-full"
              :class="SEVERITY_SEGMENT_CLASS[segment.key]"
              :style="{ width: `${segment.pct}%` }"
              :title="`${segment.label} ${segment.count}`"
            />
          </div>
        </div>
        <div class="flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3">
          <dt class="flex items-center gap-1 text-2xs text-ink-subtle">
            认领率<UiHelpTip :text="FIELD_HELP.report.claimRate" />
          </dt>
          <div class="flex items-baseline justify-between gap-2">
            <dd class="m-0 font-mono text-lg tabular-nums text-ink">
              {{ claimRateLabel }}
            </dd>
            <span v-if="claimedCount !== null" class="font-mono text-lg tabular-nums text-ink">
              {{ claimedCount }} / {{ alertTotal }}
            </span>
          </div>
        </div>
        <div class="flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3">
          <dt class="flex items-center gap-1 text-2xs text-ink-subtle">
            忽略率<UiHelpTip :text="FIELD_HELP.report.ignoreRate" />
          </dt>
          <div class="flex items-baseline justify-between gap-2">
            <dd class="m-0 font-mono text-lg tabular-nums text-ink">
              {{ ignoreRateLabel }}
            </dd>
            <span v-if="ignoredCount !== null" class="font-mono text-lg tabular-nums text-ink">
              {{ ignoredCount }} / {{ alertTotal }}
            </span>
          </div>
        </div>
        <div class="flex flex-col gap-2 rounded-md border border-border bg-surface-raised p-3">
          <dt class="flex items-center gap-1 text-2xs text-ink-subtle">
            自动恢复率<UiHelpTip :text="FIELD_HELP.report.autoRecoverRate" />
          </dt>
          <div class="flex items-baseline justify-between gap-2">
            <dd class="m-0 font-mono text-lg tabular-nums text-ink">
              {{ autoRecoverRateLabel }}
            </dd>
            <span
              v-if="autoRecoveredCount !== null"
              class="font-mono text-lg tabular-nums text-ink"
            >
              {{ autoRecoveredCount }} / {{ alertTotal }}
            </span>
          </div>
        </div>
      </dl>

      <!-- Section 在线率与电量: the fleet-average trends, plus a per-device breakdown that opens
           on demand — the comparison surface that turns the page into an analysis workstation
           without crowding the charts with N lines. -->
      <UiBusyRegion
        role="region"
        aria-labelledby="avail-heading"
        :busy="availPending && Boolean(availabilityResult)"
        content-class="flex flex-col gap-3"
      >
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 id="avail-heading" class="m-0 text-sm font-semibold text-ink">在线率与电量</h2>
          <span class="text-2xs text-ink-subtle">
            {{
              comparingDevices
                ? `正在对比 ${deviceFilter.length} 台设备`
                : "选择设备对比数据；默认全部设备均值"
            }}
          </span>
        </div>

        <div
          v-if="availError"
          class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-raised p-4"
        >
          <p class="m-0 text-sm text-critical-ink" role="alert">
            {{ availError }}<template v-if="availabilityResult">（当前显示上次查询结果）</template>
          </p>
          <UiButton variant="secondary" size="sm" @click="loadAvailability"
            >重试在线率报表</UiButton
          >
        </div>
        <div v-if="availPending && !availabilityResult" class="grid gap-4 lg:grid-cols-2">
          <UiLoading kind="block" class="h-[272px]" label="正在加载在线率报表" />
          <UiLoading kind="block" class="h-[272px]" />
        </div>
        <p
          v-else-if="availabilityResult?.report.available === false"
          class="m-0 rounded-md border border-border bg-surface-raised p-4 text-sm text-ink-muted"
          role="status"
        >
          暂无历史遥测可聚合：报表依赖后端连接 MongoDB
          <RouterLink
            v-if="canSeeSystemStatus"
            to="/system"
            class="text-brand-ink underline underline-offset-2"
          >
            系统 / 状态
          </RouterLink>
        </p>
        <div v-else-if="availability" class="grid gap-4 lg:grid-cols-2">
          <div class="rounded-md border border-border bg-surface-raised p-4">
            <TimeSeriesChart
              v-if="hasAvailabilityData"
              :series="onlineSeries"
              label="在线率趋势"
              unit="%"
              :height="240"
              legend-position="right"
              table-match-height
              y-scale
              :x-min="chartWindow?.from"
              :x-max="chartWindow?.to"
            />
            <p v-else class="m-0 py-8 text-center text-sm text-ink-muted">该时间段没有遥测样本</p>
          </div>
          <div class="rounded-md border border-border bg-surface-raised p-4">
            <TimeSeriesChart
              v-if="hasBatteryData"
              :series="batterySeries"
              label="平均电量趋势"
              unit="%"
              :height="240"
              legend-position="right"
              table-match-height
              y-scale
              :x-min="chartWindow?.from"
              :x-max="chartWindow?.to"
            />
            <p v-else class="m-0 py-8 text-center text-sm text-ink-muted">该时间段没有电量样本</p>
          </div>
        </div>

        <!-- Per-device detail: collapsed by default so the section stays scannable; open it to
           compare vehicles one row each. -->
        <details
          v-if="availabilityRows.length"
          class="group overflow-hidden rounded-md border border-border bg-surface-raised"
        >
          <summary
            class="cursor-pointer select-none list-none px-4 py-2 text-xs text-ink-muted marker:content-none hover:text-ink"
          >
            <span class="inline-block transition-transform group-open:rotate-90">▸</span>
            按设备明细（{{ availabilityRows.length }} 行）
          </summary>
          <!-- Shared scroll-table shell: gray header covers the scrollbar, columns aligned. Columns
             follow the shared width standard (`tableClasses`): 设备 has the largest base, each
             metric (header + help icon) its own, slack spread proportionally. -->
          <UiScrollTable label="按设备明细" max-height="20rem" min-width="38rem" flush>
            <template #colgroup>
              <col class="w-32" />
              <col class="w-24" />
              <col class="w-24" />
              <col class="w-24" />
              <col class="w-24" />
              <col class="w-24" />
            </template>
            <template #head>
              <tr class="text-left">
                <th class="px-4 py-2 font-medium">设备</th>
                <th class="px-4 py-2 text-right font-medium">
                  <span class="inline-flex items-center justify-end gap-1"
                    >在线率<UiHelpTip :text="FIELD_HELP.report.onlineRatio"
                  /></span>
                </th>
                <th class="px-4 py-2 text-right font-medium">
                  <span class="inline-flex items-center justify-end gap-1"
                    >电量均值<UiHelpTip :text="FIELD_HELP.report.socMean"
                  /></span>
                </th>
                <th class="px-4 py-2 text-right font-medium">
                  <span class="inline-flex items-center justify-end gap-1"
                    >最低电量<UiHelpTip :text="FIELD_HELP.report.socMin"
                  /></span>
                </th>
                <th class="px-4 py-2 text-right font-medium">
                  <span class="inline-flex items-center justify-end gap-1"
                    >最高电量<UiHelpTip :text="FIELD_HELP.report.socMax"
                  /></span>
                </th>
                <th class="px-4 py-2 text-right font-medium">
                  <span class="inline-flex items-center justify-end gap-1"
                    >样本数<UiHelpTip :text="FIELD_HELP.report.samples"
                  /></span>
                </th>
              </tr>
            </template>
            <tr
              v-for="row in availabilityRows"
              :key="row.deviceId"
              class="border-b border-border/60 text-ink last:border-b-0"
            >
              <td v-overflow-title class="px-4 py-2" :class="textClasses.cell">
                {{ row.name }}
              </td>
              <td class="px-4 py-2 text-right font-mono tabular-nums">
                {{ fmtPct(row.onlineRatio) }}
              </td>
              <td class="px-4 py-2 text-right font-mono tabular-nums">
                {{ fmtSoc(row.socMean) }}
              </td>
              <td class="px-4 py-2 text-right font-mono tabular-nums">
                {{ fmtSoc(row.socMin) }}
              </td>
              <td class="px-4 py-2 text-right font-mono tabular-nums">
                {{ fmtSoc(row.socMax) }}
              </td>
              <td class="px-4 py-2 text-right font-mono tabular-nums">
                {{ row.totalSamples }}
              </td>
            </tr>
          </UiScrollTable>
        </details>
      </UiBusyRegion>

      <!-- Section 消息分析: how the period's messages were handled — the daily disposition mix, which
           kinds of message recur, and how long they took to clear. Severity / device / date×hour
           cuts live on 消息史, so this section does not repeat them. -->
      <UiBusyRegion
        role="region"
        aria-labelledby="alerts-heading"
        :busy="alertPending && Boolean(alertResult)"
        content-class="flex flex-col gap-3"
      >
        <h2 id="alerts-heading" class="m-0 text-sm font-semibold text-ink">消息分析</h2>
        <div
          v-if="alertError"
          class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-raised p-4"
        >
          <p class="m-0 text-sm text-critical-ink" role="alert">
            {{ alertError }}<template v-if="alertResult">（当前显示上次查询结果）</template>
          </p>
          <UiButton variant="secondary" size="sm" @click="loadAlerts">重试消息报表</UiButton>
        </div>
        <div v-if="alertPending && !alertResult" class="grid gap-4 lg:grid-cols-3">
          <UiLoading kind="block" class="h-[272px]" label="正在加载消息报表" />
          <UiLoading kind="block" class="h-[272px]" />
          <UiLoading kind="block" class="h-[272px]" />
        </div>
        <p
          v-else-if="alertResult?.available === false"
          class="m-0 rounded-md border border-border bg-surface-raised p-4 text-sm text-ink-muted"
          role="status"
        >
          暂无历史消息可聚合：报表依赖后端连接 MongoDB
          <RouterLink
            v-if="canSeeSystemStatus"
            to="/system"
            class="text-brand-ink underline underline-offset-2"
          >
            系统 / 状态
          </RouterLink>
        </p>
        <div v-else-if="alertStats" class="grid gap-4 lg:grid-cols-3">
          <div class="rounded-md border border-border bg-surface-raised p-4">
            <StackedBarChart
              v-if="hasAlertData"
              :categories="dispositionData.categories"
              :series="dispositionData.series"
              label="处置趋势"
              category-label="日期"
              :category-width="4"
              unit="条"
              orientation="vertical"
              :height="240"
            />
            <p v-else class="m-0 py-8 text-center text-sm text-ink-muted">该时间段没有消息</p>
          </div>
          <div class="rounded-md border border-border bg-surface-raised p-4">
            <CategoryBarChart
              v-if="hasAlertData"
              :data="typeData"
              label="高频消息类型"
              unit="条"
              orientation="horizontal"
              :height="240"
              scroll
            >
              <template #actions>
                <TopNSelect v-model="typeTopN" aria-label="显示的消息类型数量" />
              </template>
            </CategoryBarChart>
            <p v-else class="m-0 py-8 text-center text-sm text-ink-muted">该时间段没有消息</p>
          </div>
          <div class="rounded-md border border-border bg-surface-raised p-4">
            <!-- The card owns the 饼图/柱状图 toggle (as 消息史's 按严重度分布 does), so both charts
               retain their data-table alternatives. -->
            <template v-if="hasDurationData">
              <div class="mb-2 flex items-center justify-between gap-3">
                <span class="text-sm font-medium text-ink">处置时长分布</span>
                <div class="flex flex-wrap justify-end gap-1">
                  <UiButton
                    variant="ghost"
                    size="sm"
                    :aria-pressed="durationView === 'bar'"
                    @click="switchDurationChart"
                  >
                    {{ durationView === "pie" ? "柱状图" : "饼图" }}
                  </UiButton>
                  <UiButton
                    variant="ghost"
                    size="sm"
                    :aria-label="`处置时长分布：${showDurationTable ? '图表' : '数据表'}`"
                    :aria-pressed="showDurationTable"
                    @click="showDurationTable = !showDurationTable"
                  >
                    {{ showDurationTable ? "图表" : "数据表" }}
                  </UiButton>
                </div>
              </div>
              <PieChart
                v-if="durationView === 'pie'"
                :data="durationPie"
                label="处置时长分布"
                unit="条"
                :height="240"
                rose
                label-hidden
                :table-view="showDurationTable"
              />
              <StackedBarChart
                v-else
                :categories="durationData.categories"
                :series="durationData.series"
                label="处置时长分布"
                category-label="时长"
                :category-width="7"
                unit="条"
                orientation="vertical"
                :height="240"
                label-hidden
                :table-view="showDurationTable"
              />
            </template>
            <p v-else class="m-0 py-8 text-center text-sm text-ink-muted">
              {{ hasAlertData ? "该时间段还没有已清除的消息" : "该时间段没有消息" }}
            </p>
          </div>
        </div>
      </UiBusyRegion>
    </div>
  </PageHeader>
</template>
