/**
 * Shared report results and pure presentation helpers. Aggregation pipelines and execution
 * belong to `backend/src/reports/`, not this package imported by both client and server.
 *
 * MongoDB supplies historical telemetry and message occurrences; the in-memory fallback
 * has active messages but no history. `available: false` distinguishes missing historical
 * storage from a genuinely empty window, so the UI never presents missing data as healthy.
 * Timestamps are ISO-8601 strings, matching serialized MongoDB dates.
 */

import { csvField } from "./csv";
import type { Severity } from "./index";
import type { NotifyRecipient } from "./notify";

/** Device-ranking cap in the aggregate result and CSV; the UI chart ranks message types. */
export const ALERT_STATS_TOP_N = 8;

/**
 * Message statistics bucket onset (`firstSeenAt`) by the deployment's `REPORT_TIMEZONE`,
 * not UTC, so records near local midnight stay on the correct calendar day.
 */
export interface ReportDeviceCount {
  deviceId: string;
  count: number;
}

export interface ReportDailyCount {
  /** Local calendar day `YYYY-MM-DD`, with deployment-timezone boundaries. */
  day: string;
  count: number;
}

/**
 * Daily disjoint handling segments: claimed but not ignored, ignored, cleared with no
 * intervention, and the remaining active/unhandled messages. They sum to `count` and
 * use the same definitions as the report's three rates.
 */
export interface ReportDailyDisposition extends ReportDailyCount {
  claimed: number;
  ignored: number;
  autoRecovered: number;
}

/** Same title and code define one message type; rule messages have no report code. */
export interface ReportMessageType {
  title: string;
  /** Device report code; absent for rule-engine messages. */
  code: number | null;
  /** Codebook meaning; rule details vary by occurrence and therefore use an empty string. */
  detail: string;
  /** Worst severity observed within the type. */
  severity: Severity;
  count: number;
}

/**
 * Duration buckets for cleared messages (`clearedAt - firstSeenAt`), not time to human
 * handling. Upper bounds are exclusive; the final bucket has no ceiling.
 */
export const DURATION_BUCKETS = [
  { key: "lt5m", label: "< 5 m", maxMs: 5 * 60_000 },
  { key: "5m-30m", label: "5 - 30 m", maxMs: 30 * 60_000 },
  { key: "30m-1h", label: "30 m - 1 h", maxMs: 3_600_000 },
  { key: "gt1h", label: "> 1 h", maxMs: Number.POSITIVE_INFINITY },
] as const;

export type DurationBucketKey = (typeof DURATION_BUCKETS)[number]["key"];

/** Severity counts within one duration bucket. */
export interface ReportDurationBucket {
  bucket: DurationBucketKey;
  bySeverity: Record<Severity, number>;
}

/** Bucket containing a duration in milliseconds. */
export const durationBucketOf = (ms: number): DurationBucketKey =>
  (
    DURATION_BUCKETS.find((bucket) => ms < bucket.maxMs) ??
    DURATION_BUCKETS[DURATION_BUCKETS.length - 1]!
  ).key;

export interface ReportDurationStats {
  /** Cleared messages with both onset and clear times, hence a measurable duration. */
  count: number;
  meanMs: number | null;
  /** Median duration; null without samples. */
  p50Ms: number | null;
}

/**
 * Server aggregation over the complete matching `alerts` window, independent of the list
 * endpoint's default 500-row page and its separately configured hard ceiling.
 * `topDevices` feeds CSV and carries IDs only; the console resolves current names from the
 * fleet rather than duplicating a mutable name in every stored occurrence. The ranking chart
 * uses `topTypes`, with the display cut-off chosen by the viewer.
 */
export interface AlertStatsReport {
  total: number;
  bySeverity: Record<Severity, number>;
  /** Device Top-N, count-descending, used by CSV. */
  topDevices: ReportDeviceCount[];
  /** Ascending local days with handling composition. */
  daily: ReportDailyDisposition[];
  /** All message types, count-descending; the console applies its display cut-off. */
  topTypes: ReportMessageType[];
  /** Every duration bucket in `DURATION_BUCKETS` order, with zeros for empty buckets. */
  durationBuckets: ReportDurationBucket[];
  /**
   * Disjoint handling rates, all divided by the window's `total` (null when total is zero).
   * Claim excludes ignored messages; ignore includes cleared-after-ignore; automatic recovery
   * means cleared with neither claim nor ignore. The remainder is still active and unhandled.
   */
  claimRate: number | null;
  ignoreRate: number | null;
  autoRecoverRate: number | null;
  duration: ReportDurationStats;
  /** False means no historical storage; zero fields must not be read as a healthy empty window. */
  available: boolean;
}

/** Complete duration-bucket shape with all counts zero. */
export const emptyDurationBuckets = (): ReportDurationBucket[] =>
  DURATION_BUCKETS.map((bucket) => ({
    bucket: bucket.key,
    bySeverity: { critical: 0, warning: 0, notice: 0 },
  }));

/** Zero result; `available` distinguishes missing storage from a genuinely empty window. */
export const emptyAlertStatsReport = (available: boolean): AlertStatsReport => ({
  total: 0,
  bySeverity: { critical: 0, warning: 0, notice: 0 },
  topDevices: [],
  daily: [],
  topTypes: [],
  durationBuckets: emptyDurationBuckets(),
  claimRate: null,
  ignoreRate: null,
  autoRecoverRate: null,
  duration: { count: 0, meanMs: null, p50Ms: null },
  available,
});

/** Time-bucket units for telemetry availability and charge aggregation. */
export type ReportBucketUnit = "hour" | "day" | "month";

/**
 * One device's availability and charge within a time bucket.
 * `onlineRatio = onlineSeconds / spanSeconds` is time-weighted: each online frame covers
 * until the next frame, capped by the offline threshold; uncovered time is offline. Counting
 * frames alone would miss the periods when an offline device sends nothing.
 * Sample counts remain available for charge weighting and context. Charge statistics come
 * from `vehicleInfo.soc`; missing/non-numeric samples are skipped, never coerced to zero.
 */
export interface AvailabilityBucket {
  /** ISO bucket start, with boundaries in the deployment timezone. */
  bucketStart: string;
  onlineSamples: number;
  totalSamples: number;
  /** Seconds covered by online frames. */
  onlineSeconds: number;
  /** Bucket seconds inside the report window, the online-rate denominator. */
  spanSeconds: number;
  onlineRatio: number;
  socMean: number | null;
  socMin: number | null;
  /** Highest charge sample; absent is treated like null for clients reading partial results. */
  socMax?: number | null;
}

export interface AvailabilityDeviceSeries {
  deviceId: string;
  /** Ascending bucket starts. */
  buckets: AvailabilityBucket[];
}

export interface AvailabilityReport {
  bucket: ReportBucketUnit;
  devices: AvailabilityDeviceSeries[];
  /** False means no historical storage, not a healthy empty result. */
  available: boolean;
  /**
   * Deployment timezone used for bucket boundaries. CSV uses this local time rather than
   * raw UTC so spreadsheet readers do not assign a local-midnight bucket to the previous day.
   */
  timeZone?: string;
}

/** Zero availability result for missing MongoDB or a window without telemetry. */
export const emptyAvailabilityReport = (
  bucket: ReportBucketUnit,
  available: boolean,
): AvailabilityReport => ({
  bucket,
  devices: [],
  available,
});

/** Fleet-wide availability over a report: what the KPI band and the report email both show. */
export interface AvailabilitySummary {
  /** Σ online seconds / Σ covered seconds across every device and bucket; null without data. */
  onlineRatio: number | null;
  /** Sample-weighted mean state of charge, skipping buckets without one; null without samples. */
  socMean: number | null;
  deviceCount: number;
}

/**
 * The online rate is time-weighted (a device sends nothing while offline, so counting frames would
 * miss exactly the time that matters); the charge mean is weighted by `totalSamples`.
 */
export const summarizeAvailability = (report: AvailabilityReport): AvailabilitySummary => {
  let online = 0;
  let total = 0;
  let socWeighted = 0;
  let socWeight = 0;
  for (const device of report.devices) {
    for (const bucket of device.buckets) {
      online += bucket.onlineSeconds;
      total += bucket.spanSeconds;
      if (bucket.socMean !== null && bucket.totalSamples > 0) {
        socWeighted += bucket.socMean * bucket.totalSamples;
        socWeight += bucket.totalSamples;
      }
    }
  }
  return {
    onlineRatio: total > 0 ? online / total : null,
    socMean: socWeight > 0 ? socWeighted / socWeight : null,
    deviceCount: report.devices.length,
  };
};

// ── Scheduled reports ────────────────────────────────────────────────────
// Daily/weekly report emails use reports.json, written as a whole config through
// `PUT /reports/config` with `reports:write`, or edited on disk. Recipients reuse the
// outbound email/user references; named recipient groups come from notify.json.
// No schedules means no sends. SMTP credentials stay in environment variables;
// reports.json contains only the `smtpEnv` variable name.

/** Report lookback ending at generation time. */
export type ReportRangePreset = "24h" | "7d" | "30d";
export const REPORT_RANGE_PRESETS: readonly ReportRangePreset[] = ["24h", "7d", "30d"];

/** Shared range labels for the report page, schedule editor and email. */
export const REPORT_RANGE_LABELS: Record<ReportRangePreset, string> = {
  "24h": "近 24 小时",
  "7d": "近 7 天",
  "30d": "近 30 天",
};

/**
 * One scheduled email at `HH:MM` in `REPORT_TIMEZONE`; a weekday (Sunday=0) makes it
 * weekly, otherwise daily. `smtpEnv` names the environment variable holding the SMTP URL,
 * keeping credentials out of config. An empty resolved recipient list is logged and skipped.
 */
export interface ReportScheduleConfig {
  id: string;
  enabled: boolean;
  /** Lookback window. */
  range: ReportRangePreset;
  /** Send time in the deployment timezone, `HH:MM` (24-hour clock). */
  time: string;
  /** Sunday=0 through Saturday=6; omitted means daily. */
  weekday?: number;
  /** Environment variable holding the SMTP URL; its value is never stored here. */
  smtpEnv: string;
  /** Sender address (`From:`). */
  from: string;
  /** Literal email or username recipient references. */
  recipients?: NotifyRecipient[];
  /** Named recipient groups from notify.json. */
  groups?: string[];
}

export interface ReportsConfig {
  schedules: ReportScheduleConfig[];
}

/** No schedules means no scheduled-report sends. */
export const DEFAULT_REPORTS_CONFIG: ReportsConfig = { schedules: [] };

/** Local bucket time as `YYYY-MM-DD HH:mm`; an invalid timestamp is returned unchanged. */
export const formatBucketStart = (iso: string, timeZone: string): string => {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return iso;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
};

/**
 * Device-by-bucket CSV shared by console exports and scheduled email attachments; callers
 * add the BOM. Bucket times use the named deployment timezone and online rates use one-decimal
 * percentages. Missing charge stays blank: zero would falsely imply an empty battery.
 */
export const buildAvailabilityCsv = (
  report: AvailabilityReport,
  nameOf: (deviceId: string) => string,
  timeZone: string,
): string => {
  const header = [
    "设备ID",
    "设备名称",
    `时间桶（${timeZone}）`,
    "在线帧",
    "总帧",
    "在线秒数",
    "统计秒数",
    "在线率(%)",
    "电量均值",
    "电量最低",
    "电量最高",
  ];
  const lines = [header.map(csvField).join(",")];
  for (const device of report.devices) {
    for (const bucket of device.buckets) {
      lines.push(
        [
          device.deviceId,
          nameOf(device.deviceId),
          formatBucketStart(bucket.bucketStart, timeZone),
          bucket.onlineSamples,
          bucket.totalSamples,
          bucket.onlineSeconds,
          bucket.spanSeconds,
          (bucket.onlineRatio * 100).toFixed(1),
          bucket.socMean ?? "",
          bucket.socMin ?? "",
          bucket.socMax ?? "",
        ]
          .map(csvField)
          .join(","),
      );
    }
  }
  return lines.join("\n");
};

/**
 * Charge-only device-by-bucket export, using the same timezone and bucket definitions
 * as availability. Missing mean/min/max samples remain blank, never a fabricated zero.
 */
export const buildBatteryCsv = (
  report: AvailabilityReport,
  nameOf: (deviceId: string) => string,
  timeZone: string,
): string => {
  const header = [
    "设备ID",
    "设备名称",
    `时间桶（${timeZone}）`,
    "电量均值",
    "电量最低",
    "电量最高",
  ];
  const lines = [header.map(csvField).join(",")];
  for (const device of report.devices) {
    for (const bucket of device.buckets) {
      lines.push(
        [
          device.deviceId,
          nameOf(device.deviceId),
          formatBucketStart(bucket.bucketStart, timeZone),
          bucket.socMean ?? "",
          bucket.socMin ?? "",
          bucket.socMax ?? "",
        ]
          .map(csvField)
          .join(","),
      );
    }
  }
  return lines.join("\n");
};
