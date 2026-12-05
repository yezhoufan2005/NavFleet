/**
 * Pure report presentation helpers: server aggregates become KPIs, chart series and CSV.
 * Keeping window conversion, weighting, zero-denominator handling and escaping outside the
 * view makes them testable without rendering. Availability/charge come from per-device buckets
 * in `/reports/availability`; message aggregates come from `/reports/alerts`.
 * ISO bucket starts become epoch/value pairs, ordered oldest first for time-series charts.
 */

import { buildAvailabilityCsv, buildBatteryCsv, csvField } from "@navfleet/shared";
import {
  DURATION_BUCKETS,
  type AlertStatsReport,
  type AvailabilityReport,
  type ReportMessageType,
} from "@navfleet/shared";
import type { StackedSeries } from "@/components/charts/stackedBarOption";
import type { ChartPalette } from "@/composables/useChartTheme";
import type { TimeSeries } from "@/components/charts/timeSeriesOption";
import { SEVERITY_LABELS } from "@/lib/severity";

export type RangePreset = "12h" | "24h" | "7d" | "30d";

export interface RangeWindow {
  from: string;
  to: string;
}

const PRESET_HOURS: Record<RangePreset, number> = {
  "12h": 12,
  "24h": 24,
  "7d": 24 * 7,
  "30d": 24 * 30,
};

/** ISO from/to window ending at `now` (epoch ms, injected so the window is unit-testable). */
export const windowForPreset = (preset: RangePreset, now: number): RangeWindow => ({
  from: new Date(now - PRESET_HOURS[preset] * 3_600_000).toISOString(),
  to: new Date(now).toISOString(),
});

/**
 * Default granularity adapts to the window: hourly buckets preserve short-window trends,
 * while daily/monthly buckets bound long-window density. An explicit URL bucket wins over
 * this default.
 */
export const defaultBucketForSpanMs = (spanMs: number): "hour" | "day" | "month" => {
  const days = spanMs / 86_400_000;
  if (days <= 2) return "hour";
  if (days <= 92) return "day";
  return "month";
};

/** Default bucket unit for a preset lookback. */
export const defaultBucketForPreset = (preset: RangePreset): "hour" | "day" | "month" =>
  defaultBucketForSpanMs(PRESET_HOURS[preset] * 3_600_000);

/** deviceId → display name; falls back to the id when the fleet store has no name for it. */
export type DeviceNameOf = (deviceId: string) => string;

/** ISO bucket start to epoch milliseconds; callers discard NaN. */
const bucketMs = (iso: string): number => Date.parse(iso);

interface BucketFold {
  /** Online and window seconds for time-weighted availability. */
  online: number;
  total: number;
  socWeighted: number;
  socWeight: number;
}

/**
 * Fold device/bucket rows into fleet-wide buckets. The unfiltered trend uses one line so
 * large fleets do not bury the chart and table in series; with one selected device, the
 * same fold describes that device. Availability is time-weighted, charge sample-weighted.
 */
const foldByBucket = (report: AvailabilityReport): Map<number, BucketFold> => {
  const byBucket = new Map<number, BucketFold>();
  for (const device of report.devices) {
    for (const bucket of device.buckets) {
      const ms = bucketMs(bucket.bucketStart);
      if (!Number.isFinite(ms)) continue;
      const fold = byBucket.get(ms) ?? {
        online: 0,
        total: 0,
        socWeighted: 0,
        socWeight: 0,
      };
      fold.online += bucket.onlineSeconds;
      fold.total += bucket.spanSeconds;
      // Charge is sample-weighted; missing readings do not become zero.
      if (bucket.socMean !== null && bucket.totalSamples > 0) {
        fold.socWeighted += bucket.socMean * bucket.totalSamples;
        fold.socWeight += bucket.totalSamples;
      }
      byBucket.set(ms, fold);
    }
  }
  return byBucket;
};

/** One selected device keeps its name; a multi-device fold names the fleet mean. */
const foldedName = (report: AvailabilityReport, nameOf: DeviceNameOf): string =>
  report.devices.length === 1 ? nameOf(report.devices[0]!.deviceId) : "全部设备均值";

/** Device online percentages, oldest first; skip buckets without covered window time. */
const deviceOnlinePoints = (device: AvailabilityReport["devices"][number]): [number, number][] =>
  device.buckets
    .filter((bucket) => bucket.spanSeconds > 0)
    .map((bucket) => [bucketMs(bucket.bucketStart), bucket.onlineRatio * 100] as [number, number])
    .filter(([ms]) => Number.isFinite(ms))
    .sort((left, right) => left[0] - right[0]);

/** Device mean-charge points, oldest first; missing charge is skipped, not drawn as zero. */
const deviceSocPoints = (device: AvailabilityReport["devices"][number]): [number, number][] =>
  device.buckets
    .filter((bucket) => bucket.socMean !== null)
    .map((bucket) => [bucketMs(bucket.bucketStart), bucket.socMean!] as [number, number])
    .filter(([ms]) => Number.isFinite(ms))
    .sort((left, right) => left[0] - right[0]);

/**
 * Online percentage series. `perDevice` keeps selected devices separate for comparison;
 * otherwise the fleet line uses summed online seconds / summed window seconds, not frame counts.
 */
export const onlineRatioSeries = (
  report: AvailabilityReport,
  nameOf: DeviceNameOf,
  options: { perDevice?: boolean } = {},
): TimeSeries[] => {
  if (options.perDevice) {
    return report.devices
      .map((device) => ({
        name: nameOf(device.deviceId),
        points: deviceOnlinePoints(device),
      }))
      .filter((series) => series.points.length > 0);
  }
  const points = [...foldByBucket(report).entries()]
    .filter(([, fold]) => fold.total > 0)
    .sort((left, right) => left[0] - right[0])
    .map(([ms, fold]) => [ms, (fold.online / fold.total) * 100] as [number, number]);
  return points.length ? [{ name: foldedName(report, nameOf), points }] : [];
};

/** Mean charge: one line per selected device, otherwise one sample-weighted fleet line. */
export const socSeries = (
  report: AvailabilityReport,
  nameOf: DeviceNameOf,
  options: { perDevice?: boolean } = {},
): TimeSeries[] => {
  if (options.perDevice) {
    return report.devices
      .map((device) => ({
        name: nameOf(device.deviceId),
        points: deviceSocPoints(device),
      }))
      .filter((series) => series.points.length > 0);
  }
  const points = [...foldByBucket(report).entries()]
    .filter(([, fold]) => fold.socWeight > 0)
    .sort((left, right) => left[0] - right[0])
    .map(([ms, fold]) => [ms, fold.socWeighted / fold.socWeight] as [number, number]);
  return points.length ? [{ name: foldedName(report, nameOf), points }] : [];
};

/** Per-device detail rows for the expandable availability section. */
export interface DeviceAvailabilityRow {
  deviceId: string;
  /** Live fleet name, falling back to the device ID. */
  name: string;
  /** Summed online seconds / summed window seconds; null without data. */
  onlineRatio: number | null;
  /** Sample-weighted mean charge; null without charge samples. */
  socMean: number | null;
  /** Minimum charge over the window; null without samples. */
  socMin: number | null;
  /** Maximum charge over the window; null without samples. */
  socMax: number | null;
  totalSamples: number;
}

/**
 * One comparison row per real device, sorted by received sample count. Across buckets,
 * online rate is time-weighted and charge is sample-weighted, matching the KPI definitions.
 */
export const deviceAvailabilityRows = (
  report: AvailabilityReport,
  nameOf: DeviceNameOf,
): DeviceAvailabilityRow[] => {
  const rows = report.devices.map((device) => {
    let online = 0;
    let total = 0;
    let samples = 0;
    let socWeighted = 0;
    let socWeight = 0;
    let socMin: number | null = null;
    let socMax: number | null = null;
    for (const bucket of device.buckets) {
      online += bucket.onlineSeconds;
      total += bucket.spanSeconds;
      samples += bucket.totalSamples;
      if (bucket.socMean !== null && bucket.totalSamples > 0) {
        socWeighted += bucket.socMean * bucket.totalSamples;
        socWeight += bucket.totalSamples;
      }
      if (bucket.socMin !== null) {
        socMin = socMin === null ? bucket.socMin : Math.min(socMin, bucket.socMin);
      }
      if (bucket.socMax != null) {
        socMax = socMax === null ? bucket.socMax : Math.max(socMax, bucket.socMax);
      }
    }
    return {
      deviceId: device.deviceId,
      name: nameOf(device.deviceId),
      onlineRatio: total > 0 ? online / total : null,
      socMean: socWeight > 0 ? socWeighted / socWeight : null,
      socMin,
      socMax,
      // Received frames, not elapsed seconds: different reporting cadences must remain visible.
      totalSamples: samples,
    };
  });
  // Most sampled devices first.
  return rows.sort((left, right) => right.totalSamples - left.totalSamples);
};

/**
 * First series as SVG sparkline points, reusing fetched data without another request.
 * Normalize into `width × height` and invert y for SVG's top-left origin. Fewer than two
 * points cannot form a line, so return an empty string for the template to omit.
 */
export const sparklinePoints = (
  series: readonly TimeSeries[],
  width: number,
  height: number,
): string => {
  const points = series[0]?.points ?? [];
  if (points.length < 2) return "";
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  // Keep a 2px vertical inset so the stroke never sits on the box edge (where half of it is
  // clipped and the line reads as a hairline — the 平均在线率/电量 卡 symptom). A flat line then
  // lands on the lower inset line, drawn at full width.
  const pad = 2;
  const usable = Math.max(1, height - pad * 2);
  return points
    .map(([x, y]) => {
      const px = ((x - minX) / spanX) * width;
      const py = height - pad - ((y - minY) / spanY) * usable;
      return `${px.toFixed(1)},${py.toFixed(1)}`;
    })
    .join(" ");
};

/**
 * Shared device-by-bucket CSV builder also used by scheduled-report attachments.
 * Prefer the report's deployment timezone; absent timezone falls back to the browser's.
 */
export const availabilityCsv = (report: AvailabilityReport, nameOf: DeviceNameOf): string =>
  buildAvailabilityCsv(
    report,
    nameOf,
    report.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );

/** Charge-only CSV with the same timezone and buckets as the availability export. */
export const batteryCsv = (report: AvailabilityReport, nameOf: DeviceNameOf): string =>
  buildBatteryCsv(
    report,
    nameOf,
    report.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );

/**
 * Aggregate-message CSV in long form (group/item/value), not raw occurrence rows.
 * Includes severity, device Top-N, daily counts/composition, types, duration buckets and KPIs.
 * Null rates remain blank rather than a misleading zero. Device IDs resolve through the
 * live fleet with an ID fallback; the device ranking is exported even though the UI chart
 * ranks message types.
 */
export const buildAlertStatsCsv = (report: AlertStatsReport, nameOf: DeviceNameOf): string => {
  const lines = [["分组", "项", "数值"].map(csvField).join(",")];
  const push = (group: string, item: string, value: string | number): void => {
    lines.push([group, item, value].map(csvField).join(","));
  };

  // Duration is onset → cleared, not the time until a human handles the message.
  const seconds = (ms: number | null): number | "" => (ms === null ? "" : Math.round(ms / 1000));
  const percent = (value: number | null): string =>
    value === null ? "" : (value * 100).toFixed(1);
  push("汇总", "消息总数", report.total);
  push("汇总", "认领率(%)", percent(report.claimRate));
  push("汇总", "忽略率(%)", percent(report.ignoreRate));
  push("汇总", "自动恢复率(%)", percent(report.autoRecoverRate));
  push("汇总", "平均持续时长(秒)", seconds(report.duration.meanMs));
  push("汇总", "持续时长中位数(秒)", seconds(report.duration.p50Ms));

  for (const key of ["critical", "warning", "notice"] as const) {
    push("严重度", SEVERITY_LABELS[key], report.bySeverity[key]);
  }
  for (const device of report.topDevices) {
    push("设备", nameOf(device.deviceId), device.count);
  }
  for (const entry of report.daily) {
    push("按天", entry.day, entry.count);
  }
  for (const entry of report.daily) {
    for (const [name, value] of dispositionParts(entry)) {
      push(`按天处置·${name}`, entry.day, value);
    }
  }
  for (const type of report.topTypes) {
    push("消息类型", messageTypeLabel(type), type.count);
  }
  for (const [index, bucket] of report.durationBuckets.entries()) {
    const label = DURATION_BUCKETS[index]?.label ?? bucket.bucket;
    for (const key of ["critical", "warning", "notice"] as const) {
      push(`处置时长·${SEVERITY_LABELS[key]}`, label, bucket.bySeverity[key]);
    }
  }

  return lines.join("\n");
};

// ── Message analysis: handling trends, message types and durations ────────────────────

/**
 * Daily disjoint handling segments, in legend/stack order. Unhandled is the non-negative
 * remainder after claimed, ignored and automatically recovered (see `ReportDailyDisposition`).
 */
const dispositionParts = (entry: AlertStatsReport["daily"][number]): [string, number][] => [
  ["已认领", entry.claimed],
  ["已忽略", entry.ignored],
  ["自动恢复", entry.autoRecovered],
  ["未处置", Math.max(0, entry.count - entry.claimed - entry.ignored - entry.autoRecovered)],
];

/**
 * Daily handling composition uses fixed categorical palette slots, not severity colours.
 */
export const dispositionTrend = (
  report: AlertStatsReport,
  palette: ChartPalette,
): { categories: string[]; series: StackedSeries[] } => {
  const parts = report.daily.map(dispositionParts);
  const names = ["已认领", "已忽略", "自动恢复", "未处置"];
  return {
    // Compact MM-DD labels save room in the card; the surrounding filter states the full window.
    categories: report.daily.map((entry) => entry.day.slice(5)),
    series: names.map((name, index) => ({
      name,
      color: palette.series[index] ?? palette.axis,
      data: parts.map((part) => part[index]![1]),
    })),
  };
};

/**
 * Compact type label: code for report-code messages, title for derived rules.
 * Meanings stay out of axis labels for alignment and can be read in history or the codebook.
 */
export const messageTypeLabel = (type: Pick<ReportMessageType, "title" | "code">): string =>
  type.code === null ? type.title : String(type.code);

/** Top `n` message types (`Infinity` means all), coloured by each type's worst severity. */
export const topMessageTypes = (
  report: AlertStatsReport,
  n: number,
  palette: ChartPalette,
): { label: string; value: number; color: string }[] =>
  report.topTypes.slice(0, n).map((type) => ({
    label: messageTypeLabel(type),
    value: type.count,
    color: palette.status[type.severity],
  }));

/** One bar per duration bucket, stacked by severity using status colours. */
export const durationHistogram = (
  report: AlertStatsReport,
  palette: ChartPalette,
): { categories: string[]; series: StackedSeries[] } => ({
  categories: DURATION_BUCKETS.map((bucket) => bucket.label),
  series: (["critical", "warning", "notice"] as const).map((key) => ({
    name: SEVERITY_LABELS[key],
    color: palette.status[key],
    data: DURATION_BUCKETS.map(
      (bucket) =>
        report.durationBuckets.find((entry) => entry.bucket === bucket.key)?.bySeverity[key] ?? 0,
    ),
  })),
});

/** Rose-pie duration slices total all severities, using fixed categorical slots per bucket. */
export const durationSlices = (
  report: AlertStatsReport,
  palette: ChartPalette,
): { label: string; value: number; color: string }[] =>
  DURATION_BUCKETS.map((bucket, index) => {
    const counts = report.durationBuckets.find((entry) => entry.bucket === bucket.key)?.bySeverity;
    return {
      label: bucket.label,
      value: counts ? counts.critical + counts.warning + counts.notice : 0,
      color: palette.series[index] ?? palette.axis,
    };
  });
