<script setup lang="ts">
/**
 * One metric (speed or charge) of one vehicle, with a 实时 / 历史 toggle.
 *
 * 实时: seed a 15-minute window from evenly sampled history. Extend it only with actual telemetry
 * for this device. The shared clock slides the window and detects silence between reports.
 *
 * 历史: the last three calendar days, each day its own line overlaid on one 00:00–24:00 axis
 * (buildMetricHistory), with a per-day data table. Load this separate range on first selection.
 */
import UiLoading from "@/components/ui/UiLoading.vue";
import { computed, onMounted, ref, watch } from "vue";
import { fleetApi, formatDateTime } from "@/lib/fleet";
import type { HistorySample } from "@/lib/fleet";
import { toNumeric } from "@navfleet/shared";
import TimeSeriesChart from "@/components/charts/TimeSeriesChart.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiSegmented from "@/components/ui/UiSegmented.vue";
import UiScrollTable from "@/components/ui/UiScrollTable.vue";
import { useFleetStore } from "@/stores/fleet";
import { useNowTicker } from "@/composables/useNowTicker";
import { useChartTheme } from "@/composables/useChartTheme";
import { useLatestRequest } from "@/composables/useLatestRequest";
import { loadErrorMessage } from "@/lib/errorMessages";
import { buildMetricHistory } from "@/lib/metricHistory";
import type { TimePoint, TimeSeries } from "@/components/charts/timeSeriesOption";

const { deviceId, metric, unit, realtimeLabel, historyLabel } = defineProps<{
  deviceId: string;
  metric: "speed" | "soc";
  unit: string;
  /** Button label and accessible name for the live view (e.g. 实时速度). */
  realtimeLabel: string;
  /** Button label and accessible name for the history view (e.g. 历史速度). */
  historyLabel: string;
}>();

type Mode = "realtime" | "history";

/** 15-minute live window; three calendar days of history in 10-minute buckets. */
const REALTIME_WINDOW_MS = 15 * 60_000;
const HISTORY_DAYS = 3;
const HISTORY_BUCKET_MINUTES = 10;
/**
 * One height for the chart and for the data table alike, so toggling 图表 ⇆ 数据表 never resizes
 * the card — the operator's eye stays put. The table pins to this height and scrolls within it
 * rather than growing to its row count.
 */
const CHART_HEIGHT = 200;

/** 电量 is a full-range 0–100 %; speed anchors at 0 and lets its max follow the data. */
const yMin = metric === "soc" ? 0 : undefined;
const yMax = metric === "soc" ? 100 : undefined;

const mode = ref<Mode>("realtime");
const modeOptions = computed(() => [
  { value: "realtime", label: realtimeLabel },
  { value: "history", label: historyLabel },
]);

const fleet = useFleetStore();
const now = useNowTicker();
const { palette } = useChartTheme();

/**
 * The three history days render 蓝绿橙 rather than the palette's slot-order 蓝橙绿: with one line
 * per day, green reads apart from the first day's blue more easily than orange does, and the order
 * is easier to follow. A per-chart override only — the global slot order is untouched.
 */
const historyColors = computed(() => {
  const slots = palette.value.series;
  return [slots[0], slots[2], slots[1]].filter((color): color is string => Boolean(color));
});

/** Reads this metric off a persisted sample; shape-tolerant, value coerced by the caller. */
const pickSample = (sample: HistorySample): unknown => sample.measurements?.vehicleInfo?.[metric];

// ── 实时 ──────────────────────────────────────────────────────────
type RealtimePoint = TimePoint<number | null>;

// Allow jitter and a few missed reports at the expected 1 Hz cadence. This is a chart gap,
// independent of the backend's configurable offline verdict.
const STALE_AFTER_MS = 5_000;

const telemetry = computed(() => fleet.state.metricTelemetryByDeviceId[deviceId]);
const canReceive = computed(
  () => fleet.state.realtime.linkStatus === "open" && fleet.state.devicesById[deviceId]?.online,
);
const seededPoints = ref<RealtimePoint[]>([]);
const seedWasSampled = ref(false);
const liveBuffer = ref<RealtimePoint[]>([]);
const seedRequest = useLatestRequest();

/** Sample the whole live window within the API cap. In-flight live receipts have their own buffer. */
const seedRealtime = async (id: string): Promise<void> => {
  const isCurrent = seedRequest.begin();
  if (!id) return;
  const requestedAt = Date.now();
  const from = new Date(requestedAt - REALTIME_WINDOW_MS).toISOString();
  const to = new Date(requestedAt).toISOString();
  try {
    const payload = await fleetApi.getHistory(id, { from, to, sampling: "even" });
    if (!isCurrent()) return;
    const points = new Map<number, number | null>();
    for (const sample of payload.items ?? []) {
      const at = Date.parse(sample.ts);
      if (!Number.isFinite(at) || at > requestedAt) continue;
      points.set(at, sample.measurements?.online === false ? null : toNumeric(pickSample(sample)));
    }
    seededPoints.value = [...points].sort(([left], [right]) => left - right);
    seedWasSampled.value = payload.sampled === true;
  } catch {
    // History is optional for the live view; preserve readings collected while it was loading.
  }
};

const appendLive = (point: RealtimePoint): void => {
  const last = liveBuffer.value.at(-1);
  if (last && last[0] > point[0]) return;
  if (last?.[1] === null && point[1] === null) return;
  if (last && last[0] === point[0] && last[1] !== null && point[1] !== null) {
    liveBuffer.value[liveBuffer.value.length - 1] = point;
  } else {
    liveBuffer.value.push(point);
  }
};

watch([() => deviceId, telemetry, canReceive], ([id, report, connected], previous) => {
  if (id !== previous[0]) return;
  if (!connected) {
    if (previous[2]) appendLive([Date.now(), null]);
  } else if (report && report !== previous[1]) {
    // The receipt lives on the same clock as the chart's trailing edge and silence detection.
    appendLive([report.receivedAt, toNumeric(report[metric])]);
  }
});

watch(now, (t) => {
  const floor = t - REALTIME_WINDOW_MS;
  if ((liveBuffer.value[0]?.[0] ?? t) < floor) {
    liveBuffer.value = liveBuffer.value.filter(([at]) => at >= floor);
  }
});

const realtimeXMax = computed(() => Math.max(now.value, liveBuffer.value.at(-1)?.[0] ?? 0));
const realtimeXMin = computed(() => realtimeXMax.value - REALTIME_WINDOW_MS);
const realtimePoints = computed(() => {
  // The history query stops as observation begins. Prefer live receipts (including gaps) if
  // any share that boundary with persisted history.
  const firstLiveAt = liveBuffer.value[0]?.[0] ?? Infinity;
  const historyPoints = seededPoints.value.filter(
    ([at]) => at >= realtimeXMin.value && at < firstLiveAt,
  );
  const points = [...historyPoints, ...liveBuffer.value.filter(([at]) => at >= realtimeXMin.value)];
  const withGaps: RealtimePoint[] = [];
  for (const [index, point] of points.entries()) {
    const prior = withGaps.at(-1);
    // Even sampling can widen the spacing between reports within the seed.
    const canInferSilence = index >= historyPoints.length || !seedWasSampled.value;
    if (canInferSilence && prior && prior[1] !== null && point[0] - prior[0] > STALE_AFTER_MS) {
      withGaps.push([prior[0] + STALE_AFTER_MS, null]);
    }
    if (point[1] !== null || withGaps.at(-1)?.[1] !== null) withGaps.push(point);
  }
  const last = withGaps.at(-1);
  if (last && last[1] !== null && realtimeXMax.value - last[0] >= STALE_AFTER_MS) {
    withGaps.push([last[0] + STALE_AFTER_MS, null]);
  }
  return withGaps;
});
const realtimeSeries = computed<TimeSeries<number | null>[]>(() => [
  { name: realtimeLabel, points: realtimePoints.value },
]);
const lastValidPoint = computed(() => {
  const points = realtimePoints.value;
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const point = points[i];
    if (point && typeof point[1] === "number" && Number.isFinite(point[1])) return point;
  }
  return undefined;
});
const lastReading = computed(() => {
  const point = lastValidPoint.value;
  if (!point || point[1] === null) return "--";
  const value = point[1].toFixed(2);
  return `${value}${unit && unit !== "%" ? " " : ""}${unit}（${formatDateTime(point[0])}）`;
});

// ── 历史 ──────────────────────────────────────────────────────────
const historySamples = ref<readonly HistorySample[]>([]);
/** Captured once per load so the day window does not re-bucket on every 1 Hz tick. */
const historyNowMs = ref(0);
const historyStatus = ref<"idle" | "loading" | "ready" | "error">("idle");
const historyError = ref("");
const historyRequest = useLatestRequest();
/** Each mode opens on its chart. */
const showTable = ref(false);

const loadHistory = async (id: string): Promise<void> => {
  const isCurrent = historyRequest.begin();
  if (!id) return;
  historyStatus.value = "loading";
  historyError.value = "";
  // The three calendar days ending today, from local midnight of the oldest to now. `sampling:
  // "even"` thins the whole span server-side rather than returning only the newest page.
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (HISTORY_DAYS - 1));
  const capturedNow = Date.now();
  try {
    const payload = await fleetApi.getHistory(id, {
      from: start.toISOString(),
      to: new Date(capturedNow).toISOString(),
      sampling: "even",
    });
    if (!isCurrent()) return;
    historySamples.value = payload.items ?? [];
    historyNowMs.value = capturedNow;
    historyStatus.value = "ready";
  } catch (error) {
    if (!isCurrent()) return;
    historyStatus.value = "error";
    historyError.value = loadErrorMessage(error, "历史数据加载失败，请稍后重试");
  }
};

const history = computed(() =>
  buildMetricHistory({
    samples: historySamples.value,
    pick: pickSample,
    days: HISTORY_DAYS,
    bucketMinutes: HISTORY_BUCKET_MINUTES,
    nowMs: historyNowMs.value || Date.now(),
  }),
);

const historyHasData = computed(() =>
  history.value.series.some((entry) => entry.points.length > 0),
);

// First selection of history loads its separate day range; the live view already seeds its own window.
watch(mode, (next) => {
  if (next === "history" && historyStatus.value === "idle") {
    void loadHistory(deviceId);
  }
  showTable.value = false;
});

// A new device: reseed the live window, and reset history (reload only if 历史 is open).
watch(
  () => deviceId,
  (id) => {
    seededPoints.value = [];
    seedWasSampled.value = false;
    liveBuffer.value = [];
    void seedRealtime(id);
    historyRequest.begin();
    historySamples.value = [];
    historyStatus.value = "idle";
    showTable.value = false;
    if (mode.value === "history") void loadHistory(id);
  },
);

onMounted(() => {
  void seedRealtime(deviceId);
});
</script>

<template>
  <section class="flex flex-col gap-3 rounded-md border border-border bg-surface-raised p-4">
    <header class="flex items-center justify-between gap-3">
      <UiSegmented
        :model-value="mode"
        :options="modeOptions"
        :aria-label="`${realtimeLabel} / ${historyLabel}`"
        @update:model-value="mode = $event as Mode"
      />
      <UiButton
        v-if="mode === 'realtime' || (historyStatus === 'ready' && historyHasData)"
        variant="ghost"
        size="sm"
        :aria-pressed="showTable"
        :aria-label="`${mode === 'realtime' ? realtimeLabel : historyLabel}：${showTable ? '图表' : '数据表'}`"
        @click="showTable = !showTable"
      >
        {{ showTable ? "图表" : "数据表" }}
      </UiButton>
    </header>

    <!-- An empty live plot needs a hint while waiting for telemetry to seed the window. -->
    <div v-if="mode === 'realtime'" class="relative">
      <TimeSeriesChart
        :series="realtimeSeries"
        :unit="unit"
        :label="realtimeLabel"
        :height="CHART_HEIGHT"
        label-hidden
        :table-view="showTable"
        table-match-height
        :y-min="yMin"
        :y-max="yMax"
        :show-y-axis="Boolean(lastValidPoint)"
        :show-y-grid="Boolean(lastValidPoint)"
        :show-y-axis-name="false"
        streaming
        :x-min="realtimeXMin"
        :x-max="realtimeXMax"
      />
      <p class="sr-only">{{ realtimeLabel }}最近有效读数：{{ lastReading }}</p>
      <div
        v-if="!lastValidPoint && !showTable"
        class="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-ink-muted"
        role="status"
      >
        正在等待实时数据……设备开始上报后曲线会实时出现
      </div>
    </div>

    <!-- 历史: three days overlaid, or the state that stands in for the chart. -->
    <template v-else>
      <UiLoading
        v-if="historyStatus === 'loading'"
        kind="block"
        :style="{ height: `${CHART_HEIGHT}px` }"
        label="正在加载历史数据"
      />
      <p v-else-if="historyStatus === 'error'" class="text-sm text-critical-ink" role="alert">
        {{ historyError }}
      </p>
      <p v-else-if="!historyHasData" class="text-sm text-ink-muted">
        最近三天还没有落库的历史遥测；持续运行后此处会按天叠加显示曲线
      </p>
      <template v-else>
        <TimeSeriesChart
          v-if="!showTable"
          :series="history.series"
          :unit="unit"
          :label="historyLabel"
          :height="CHART_HEIGHT"
          label-hidden
          :table-view="false"
          :y-min="yMin"
          :y-max="yMax"
          :show-y-axis-name="false"
          day-axis
          :colors="historyColors"
          :x-min="history.axisMin"
          :x-max="history.axisMax"
        />
        <!-- One column per day, rows keyed by time-of-day (HH:mm) — 三天各一列. Pinned to the
             chart height so switching 图表 ⇆ 数据表 never changes the card's size. Columns follow
             the shared width standard: 时间 and each day column sized, slack spread evenly. -->
        <UiScrollTable v-else :label="historyLabel" :height="CHART_HEIGHT" min-width="22rem">
          <template #colgroup>
            <col class="w-16" />
            <col v-for="day in history.table.dayLabels" :key="day" class="w-24" />
          </template>
          <template #head>
            <tr>
              <th scope="col" class="px-3 py-2 font-medium">时间</th>
              <th
                v-for="day in history.table.dayLabels"
                :key="day"
                scope="col"
                class="px-3 py-2 font-medium"
              >
                {{ day }}<template v-if="unit"> ({{ unit }})</template>
              </th>
            </tr>
          </template>
          <tr
            v-for="row in history.table.rows"
            :key="row.time"
            class="border-b border-border last:border-b-0"
          >
            <th
              scope="row"
              class="px-3 py-1.5 font-mono text-xs font-normal whitespace-nowrap text-ink-muted"
            >
              {{ row.time }}
            </th>
            <td
              v-for="(value, index) in row.values"
              :key="index"
              class="px-3 py-1.5 font-mono text-xs text-ink"
            >
              {{ value === null ? "--" : value.toFixed(2) }}
            </td>
          </tr>
        </UiScrollTable>
      </template>
    </template>
  </section>
</template>
