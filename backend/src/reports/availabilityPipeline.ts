/**
 * Pure raw-telemetry aggregation and mapping, shared with hourly-rollup construction.
 * BSON ts supplies time bounds; measurements.online is boolean and SOC may be absent.
 * Online rate is duration-weighted, not frame-weighted: an online frame covers up to its
 * successor, capped by maxGapMs. Uncovered time counts offline, and bucket denominators are
 * clipped to the query window. Explicit time-zone boundaries and numeric SOC counts avoid
 * silently shifting days or treating missing charge as zero.
 */

import type { Document } from "mongodb";
import type {
  AvailabilityBucket,
  AvailabilityDeviceSeries,
  AvailabilityReport,
  ReportBucketUnit,
} from "@navfleet/shared";

export interface AvailabilityPipelineParams {
  /**
   * Selected device ids; null/empty means the whole fleet.
   */
  deviceIds: string[] | null;
  /**
   * Inclusive BSON ts lower bound; null leaves it unbounded.
   */
  from: Date | null;
  /**
   * Inclusive upper bound; null leaves it unbounded.
   */
  to: Date | null;
  /**
   * Bucket granularity: hour, day or month.
   */
  bucket: ReportBucketUnit;
  /**
   * IANA time zone for dateTrunc boundaries.
   */
  timezone: string;
  /**
   * Maximum frame coverage in milliseconds; the remaining gap counts offline.
   */
  maxGapMs: number;
  /**
   * Actual right edge min(to, now); clips last-frame coverage and the denominator.
   */
  horizon: Date;
  /**
   * How far past `to` to read frames only to learn each in-range frame's successor (ms). A slice
   * that stops at an hour the rollup already covers needs it: otherwise the slice's last frame
   * would stand for `horizon − ts` instead of the gap to the frame that really follows it.
   * Omitted (0) for a slice that ends at the window's right edge, where nothing follows yet.
   */
  lookaheadMs?: number;
}

/**
 * Aggregate raw frames by device and time bucket, preserving online coverage, sample counts
 * and SOC sums/counts/extrema for exact merging with hourly rows. Sort by device and bucket
 * so the mapper can build one comparable series per device.
 */
export const buildAvailabilityPipeline = (params: AvailabilityPipelineParams): Document[] => {
  const { deviceIds, from, to, bucket, timezone, maxGapMs, horizon } = params;
  const lookaheadMs = to ? Math.max(0, params.lookaheadMs ?? 0) : 0;
  const pipeline: Document[] = [];

  const match: Record<string, unknown> = {};
  if (deviceIds && deviceIds.length > 0) {
    match["meta.deviceId"] = deviceIds.length === 1 ? deviceIds[0] : { $in: deviceIds };
  }
  const range: Record<string, Date> = {};
  if (from) range.$gte = from;
  if (to) range.$lte = lookaheadMs ? new Date(to.getTime() + lookaheadMs) : to;
  if (from || to) match.ts = range;
  if (Object.keys(match).length > 0) {
    pipeline.push({ $match: match });
  }

  pipeline.push(
    // Only what the report reads: the window stage below sorts every frame in range, so keeping
    // the full measurements document would multiply its memory for nothing.
    {
      $project: {
        ts: 1,
        "meta.deviceId": 1,
        "measurements.online": 1,
        "measurements.vehicleInfo.soc": 1,
      },
    },
    // Each frame's successor on the same vehicle, to know how long the frame stands for.
    {
      $setWindowFields: {
        partitionBy: "$meta.deviceId",
        sortBy: { ts: 1 },
        output: { nextTs: { $shift: { output: "$ts", by: 1 } } },
      },
    },
    // The lookahead frames were read only to give the slice's last frames a successor.
    ...(lookaheadMs && to ? [{ $match: { ts: { $lte: to } } }] : []),
    {
      $addFields: {
        coveredMs: {
          $max: [
            0,
            {
              $min: [maxGapMs, { $subtract: [{ $ifNull: ["$nextTs", horizon] }, "$ts"] }],
            },
          ],
        },
      },
    },
    {
      $group: {
        _id: {
          deviceId: "$meta.deviceId",
          bucketStart: {
            $dateTrunc: { date: "$ts", unit: bucket, timezone },
          },
        },
        onlineSamples: {
          $sum: { $cond: ["$measurements.online", 1, 0] },
        },
        totalSamples: { $sum: 1 },
        onlineMs: {
          $sum: { $cond: ["$measurements.online", "$coveredMs", 0] },
        },
        // Numeric SOC sum/count avoids replacing absent readings with zero.
        // Sum and count rather than `$avg`, so a bucket split between raw frames and the hourly
        // rollup can be merged into one exact mean.
        socSum: { $sum: "$measurements.vehicleInfo.soc" },
        socCount: { $sum: { $cond: [{ $isNumber: "$measurements.vehicleInfo.soc" }, 1, 0] } },
        socMin: { $min: "$measurements.vehicleInfo.soc" },
        socMax: { $max: "$measurements.vehicleInfo.soc" },
      },
    },
    {
      $addFields: {
        bucketEnd: {
          $dateAdd: { startDate: "$_id.bucketStart", unit: bucket, amount: 1, timezone },
        },
      },
    },
    { $sort: { "_id.deviceId": 1, "_id.bucketStart": 1 } },
  );

  return pipeline;
};

/**
 * Sorted group row; bucketStart is the BSON date from dateTrunc.
 */
export interface AvailabilityRow {
  _id: { deviceId?: string | null; bucketStart?: Date | string | null };
  onlineSamples?: number;
  totalSamples?: number;
  /**
   * Milliseconds covered by online frames.
   */
  onlineMs?: number;
  /**
   * Zone-aware dateAdd right edge, including calendar month length; absent means no usable span.
   */
  bucketEnd?: Date | string | null;
  /** Numeric soc readings summed / counted; the mean is `socSum / socCount`. */
  socSum?: number;
  socCount?: number;
  /** A precomputed mean, for rows that carry no sum/count. */
  socMean?: number | null;
  socMin?: number | null;
  socMax?: number | null;
}

/**
 * Round numeric charge to three decimals for display; propagate missing/non-finite values as null.
 */
const round3 = (value: number | null | undefined): number | null =>
  value === null || value === undefined || !Number.isFinite(value)
    ? null
    : Math.round(value * 1000) / 1000;

/**
 * Normalize Mongo dates and test-double strings to ISO text.
 */
const toIso = (value: Date | string | null | undefined): string => {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? "");
};

const toMs = (value: Date | string | null | undefined): number =>
  value instanceof Date ? value.getTime() : Date.parse(String(value ?? ""));

/** The bucket's mean soc: from sum/count when the row carries them, else its own mean. */
const socMeanOf = (row: AvailabilityRow): number | null | undefined =>
  row.socCount !== undefined
    ? row.socCount > 0
      ? (row.socSum ?? 0) / row.socCount
      : null
    : row.socMean;

/**
 * Fold rows describing the same (device, bucket) into one — the raw slices and the hourly rollup
 * each report their part of a bucket. Counts and covered time add, soc sums add, the minimum is
 * the smaller one; a bucket with a single row passes through untouched. Output is sorted by device
 * then bucket, as `mapAvailabilityRows` expects.
 */
export const mergeAvailabilityRows = (rows: readonly AvailabilityRow[]): AvailabilityRow[] => {
  const groups = new Map<string, AvailabilityRow[]>();
  for (const row of rows) {
    const key = `${String(row._id.deviceId ?? "")}|${toIso(row._id.bucketStart)}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const merged = [...groups.values()].map((group): AvailabilityRow => {
    const [first] = group;
    if (group.length === 1 && first) return first;
    const mins = group.map((row) => row.socMin).filter((v): v is number => typeof v === "number");
    const maxs = group.map((row) => row.socMax).filter((v): v is number => typeof v === "number");
    const sum = (pick: (row: AvailabilityRow) => number | undefined): number =>
      group.reduce((total, row) => total + (pick(row) ?? 0), 0);
    return {
      _id: first?._id ?? {},
      bucketEnd: group.find((row) => row.bucketEnd)?.bucketEnd ?? null,
      onlineSamples: sum((row) => row.onlineSamples),
      totalSamples: sum((row) => row.totalSamples),
      onlineMs: sum((row) => row.onlineMs),
      socSum: sum((row) => row.socSum),
      socCount: sum((row) => row.socCount),
      socMin: mins.length ? Math.min(...mins) : null,
      socMax: maxs.length ? Math.max(...maxs) : null,
    };
  });
  return merged.sort((left, right) => {
    const byDevice = String(left._id.deviceId ?? "").localeCompare(
      String(right._id.deviceId ?? ""),
    );
    return byDevice || toMs(left._id.bucketStart) - toMs(right._id.bucketStart);
  });
};

/**
 * Clip bucket duration to [from, horizon]; an absent lower bound does not clip the left edge.
 */
export interface AvailabilityWindow {
  from: Date | null;
  horizon: Date;
}

/**
 * Map sorted rows to per-device series with duration-weighted, zero-safe online ratios
 * and rounded charge readings. Keep each device separate for comparison; persistence owns
 * the unavailable report case.
 */
export const mapAvailabilityRows = (
  rows: readonly AvailabilityRow[],
  bucket: ReportBucketUnit,
  window: AvailabilityWindow,
): AvailabilityReport => {
  const windowStart = window.from ? window.from.getTime() : Number.NEGATIVE_INFINITY;
  const windowEnd = window.horizon.getTime();
  const devices: AvailabilityDeviceSeries[] = [];
  let current: AvailabilityDeviceSeries | null = null;

  for (const row of rows) {
    const deviceId = String(row._id.deviceId ?? "");
    if (!current || current.deviceId !== deviceId) {
      current = { deviceId, buckets: [] };
      devices.push(current);
    }
    const total = row.totalSamples ?? 0;
    const online = row.onlineSamples ?? 0;
    const start = Math.max(toMs(row._id.bucketStart), windowStart);
    const end = Math.min(toMs(row.bucketEnd), windowEnd);
    const spanMs = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
    // A frame's coverage can run past its bucket's right edge (it is attributed to the bucket the
    // frame sits in, and a gap is at most the offline threshold), so clamp to 100%.
    const onlineMs = Math.min(row.onlineMs ?? 0, spanMs);
    const entry: AvailabilityBucket = {
      bucketStart: toIso(row._id.bucketStart),
      onlineSamples: online,
      totalSamples: total,
      onlineSeconds: Math.round(onlineMs / 1000),
      spanSeconds: Math.round(spanMs / 1000),
      onlineRatio: spanMs > 0 ? onlineMs / spanMs : 0,
      socMean: round3(socMeanOf(row)),
      socMin: round3(row.socMin),
      socMax: round3(row.socMax),
    };
    current.buckets.push(entry);
  }

  return { bucket, devices, available: true };
};
