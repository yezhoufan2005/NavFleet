/**
 * Pure alert-statistics pipeline and mapper, with no database access or implicit clock.
 * Unit tests can pin grouping, disposition and exact median semantics without a Mongo server.
 * Stored firstSeenAt/clearedAt are BSON dates; ts is ISO text. Bucket occurrence counts by
 * firstSeenAt and measure duration as clearedAt - firstSeenAt; TTL uses lastSeenAt.
 */

import type { Document } from "mongodb";
import { DURATION_BUCKETS, SEVERITIES, emptyDurationBuckets } from "@navfleet/shared";
import type {
  AlertStatsReport,
  DurationBucketKey,
  ReportDailyDisposition,
  ReportDeviceCount,
  ReportMessageType,
  Severity,
} from "@navfleet/shared";

/**
 * Server cap on message types; the console selects Top-N within these results.
 */
export const MESSAGE_TYPES_CAP = 50;

/**
 * Shared mutually exclusive disposition predicates for totals and daily counts:
 * claimed excludes ignored; ignored wins over a claim; auto-recovered is cleared without handling.
 */
const IS_CLAIMED = {
  $and: [{ $ifNull: ["$claimedBy", false] }, { $not: [{ $ifNull: ["$ignoredBy", false] }] }],
};
const IS_IGNORED = { $ifNull: ["$ignoredBy", false] };
const IS_AUTO_RECOVERED = {
  $and: [
    { $eq: [{ $type: "$clearedAt" }, "date"] },
    { $not: [{ $ifNull: ["$claimedBy", false] }] },
    { $not: [{ $ifNull: ["$ignoredBy", false] }] },
  ],
};
const countIf = (condition: Document): Document => ({ $sum: { $cond: [condition, 1, 0] } });

/**
 * The severity's position in `SEVERITIES` (0 = worst), so `$min` picks a message type's worst tier.
 * Anything unrecognized ranks as the lightest.
 */
const SEVERITY_RANK = {
  $switch: {
    branches: SEVERITIES.map((severity, rank) => ({
      case: { $eq: ["$severity", severity] },
      then: rank,
    })),
    default: SEVERITIES.length - 1,
  },
};

/**
 * Duration bucket from the same DURATION_BUCKETS table as the shared durationBucketOf helper.
 */
const DURATION_BUCKET_OF = {
  $switch: {
    branches: DURATION_BUCKETS.filter((bucket) => Number.isFinite(bucket.maxMs)).map((bucket) => ({
      case: { $lt: ["$ms", bucket.maxMs] },
      then: bucket.key,
    })),
    default: DURATION_BUCKETS[DURATION_BUCKETS.length - 1]!.key,
  },
};

/**
 * Cleared-occurrence durations reused by exact statistics and distribution buckets.
 */
const CLEARED_DURATION: Document[] = [
  // Require actual BSON dates; active occurrences have no clearedAt to measure.
  { $match: { clearedAt: { $type: "date" }, firstSeenAt: { $type: "date" } } },
  {
    $project: {
      severity: 1,
      ms: {
        $dateDiff: { startDate: "$firstSeenAt", endDate: "$clearedAt", unit: "millisecond" },
      },
    },
  },
  // Discard negative durations, such as clock rollback, before mean/median calculation.
  { $match: { ms: { $gte: 0 } } },
];

export interface AlertStatsPipelineParams {
  /**
   * Inclusive onset lower bound; null leaves it unbounded.
   */
  from: Date | null;
  /**
   * Inclusive upper bound; null leaves it unbounded.
   */
  to: Date | null;
  /**
   * Selected devices, or the whole fleet when absent/empty; matches availability filtering.
   */
  deviceIds?: string[] | null;
  /**
   * Maximum number of device ranking entries.
   */
  topN: number;
  /**
   * IANA time zone for local-day dateToString buckets.
   */
  timezone: string;
}

/**
 * One facet computes severity, rankings, daily counts, dispositions and cleared durations
 * from one matched onset range rather than independent repeated scans.
 */
export const buildAlertStatsPipeline = (params: AlertStatsPipelineParams): Document[] => {
  const { from, to, deviceIds, topN, timezone } = params;
  const pipeline: Document[] = [];

  // Filter selected devices before the onset range, matching availability semantics.
  if (deviceIds && deviceIds.length > 0) {
    pipeline.push({ $match: { deviceId: { $in: [...deviceIds] } } });
  }

  // No time bounds means the whole retained collection; bounds target BSON firstSeenAt.
  const range: Record<string, Date> = {};
  if (from) range.$gte = from;
  if (to) range.$lte = to;
  if (from || to) {
    pipeline.push({ $match: { firstSeenAt: range } });
  }

  pipeline.push({
    $facet: {
      bySeverity: [{ $group: { _id: "$severity", count: { $sum: 1 } } }],
      topDevices: [
        { $group: { _id: "$deviceId", count: { $sum: 1 } } },
        // Break count ties by id so the Top-N cutoff is stable.
        { $sort: { count: -1, _id: 1 } },
        { $limit: topN },
      ],
      daily: [
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m-%d",
                date: "$firstSeenAt",
                timezone,
              },
            },
            count: { $sum: 1 },
            claimed: countIf(IS_CLAIMED),
            ignored: countIf(IS_IGNORED),
            autoRecovered: countIf(IS_AUTO_RECOVERED),
          },
        },
        { $sort: { _id: 1 } },
      ],
      topTypes: [
        {
          $group: {
            _id: { title: "$title", code: { $ifNull: ["$code", null] } },
            count: { $sum: 1 },
            rank: { $min: SEVERITY_RANK },
            // The stored code detail identifies the dictionary meaning more precisely than a generic title.
            detail: { $first: "$detail" },
          },
        },
        // Break count ties by title for a stable ranking.
        { $sort: { count: -1, "_id.title": 1 } },
        { $limit: MESSAGE_TYPES_CAP },
      ],
      durationBuckets: [
        ...CLEARED_DURATION,
        {
          $group: {
            _id: { bucket: DURATION_BUCKET_OF, severity: "$severity" },
            count: { $sum: 1 },
          },
        },
      ],
      totals: [
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            // All disposition rates share total message count as their denominator.
            claimed: countIf(IS_CLAIMED),
            ignored: countIf(IS_IGNORED),
            autoRecovered: countIf(IS_AUTO_RECOVERED),
          },
        },
      ],
      durations: [
        ...CLEARED_DURATION,
        // Messages are sparser than telemetry; pass duration samples to the exact mean/median mapper,
        // rather than depend on approximate percentile semantics.
        { $group: { _id: null, values: { $push: "$ms" } } },
      ],
    },
  });

  return pipeline;
};

/**
 * One facet count bucket. The grouped string (severity, device id or local day) may be null
 * when the source field is absent.
 */
interface CountBucket {
  _id: string | null;
  count: number;
}

/**
 * Loose single-document facet shape: each key holds one subpipeline's result array.
 */
export interface AlertStatsFacet {
  bySeverity?: CountBucket[];
  topDevices?: CountBucket[];
  daily?: (CountBucket & { claimed?: number; ignored?: number; autoRecovered?: number })[];
  topTypes?: {
    _id: { title?: string | null; code?: number | null };
    count: number;
    rank?: number;
    detail?: string | null;
  }[];
  durationBuckets?: { _id: { bucket?: string; severity?: string | null }; count: number }[];
  totals?: {
    total?: number;
    claimed?: number;
    ignored?: number;
    autoRecovered?: number;
  }[];
  durations?: { values?: number[] }[];
}

const median = (sortedOrNot: readonly number[]): number | null => {
  if (sortedOrNot.length === 0) return null;
  const sorted = [...sortedOrNot].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
};

/**
 * Normalize absent/unknown severity to the lightest tier, matching the console.
 */
const normalizeSeverity = (value: unknown): Severity =>
  (SEVERITIES as readonly string[]).includes(value as string) ? (value as Severity) : "notice";

/**
 * Map facets to report counts, zero-safe rates and exact duration statistics. This mapper
 * returns an available report; the persistence layer owns the unavailable case.
 */
export const mapAlertStatsFacet = (facet: AlertStatsFacet): AlertStatsReport => {
  const bySeverity: Record<Severity, number> = {
    critical: 0,
    warning: 0,
    notice: 0,
  };
  for (const bucket of facet.bySeverity ?? []) {
    bySeverity[normalizeSeverity(bucket._id)] += bucket.count;
  }

  const topDevices: ReportDeviceCount[] = (facet.topDevices ?? []).map((bucket) => ({
    deviceId: String(bucket._id ?? ""),
    count: bucket.count,
  }));

  const daily: ReportDailyDisposition[] = (facet.daily ?? []).map((bucket) => ({
    day: String(bucket._id ?? ""),
    count: bucket.count,
    claimed: bucket.claimed ?? 0,
    ignored: bucket.ignored ?? 0,
    autoRecovered: bucket.autoRecovered ?? 0,
  }));

  const topTypes: ReportMessageType[] = (facet.topTypes ?? []).map((bucket) => ({
    title: String(bucket._id?.title ?? "") || "（无标题）",
    code: typeof bucket._id?.code === "number" ? bucket._id.code : null,
    detail: typeof bucket._id?.code === "number" ? String(bucket.detail ?? "") : "",
    severity: SEVERITIES[bucket.rank ?? SEVERITIES.length - 1] ?? "notice",
    count: bucket.count,
  }));

  // Keep every known duration bucket in canonical order; unknown buckets are discarded.
  const durationBuckets = emptyDurationBuckets();
  for (const bucket of facet.durationBuckets ?? []) {
    const slot = durationBuckets.find(
      (entry) => entry.bucket === (bucket._id?.bucket as DurationBucketKey),
    );
    if (slot) slot.bySeverity[normalizeSeverity(bucket._id?.severity)] += bucket.count;
  }

  const totals = facet.totals?.[0];
  const total = totals?.total ?? 0;
  const rate = (count: number | undefined): number | null =>
    total > 0 ? (count ?? 0) / total : null;

  const values = facet.durations?.[0]?.values ?? [];
  const mean =
    values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

  return {
    total,
    bySeverity,
    topDevices,
    daily,
    topTypes,
    durationBuckets,
    claimRate: rate(totals?.claimed),
    ignoreRate: rate(totals?.ignored),
    autoRecoverRate: rate(totals?.autoRecovered),
    duration: {
      count: values.length,
      meanMs: mean,
      p50Ms: median(values),
    },
    available: true,
  };
};
