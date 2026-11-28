import { describe, it, expect } from "vitest";
import {
  DURATION_BUCKETS,
  durationBucketOf,
  emptyDurationBuckets,
  emptyAlertStatsReport,
  emptyAvailabilityReport,
  buildAvailabilityCsv,
  buildBatteryCsv,
  formatBucketStart,
  summarizeAvailability,
  type AvailabilityReport,
} from "../src/index";

const report = (devices: AvailabilityReport["devices"]): AvailabilityReport => ({
  bucket: "day",
  devices,
  available: true,
});

const iso = (h: number) => new Date(Date.UTC(2026, 8, 1, h)).toISOString();

describe("empty report shapes", () => {
  it("states whether history exists, with zeroes rather than a missing field", () => {
    const stats = emptyAlertStatsReport(false);
    expect(stats.available).toBe(false);
    expect(stats.total).toBe(0);
    expect(stats.bySeverity).toEqual({ critical: 0, warning: 0, notice: 0 });
    expect(stats.claimRate).toBeNull();
    expect(stats.ignoreRate).toBeNull();
    expect(stats.autoRecoverRate).toBeNull();
    expect(emptyAlertStatsReport(true).available).toBe(true);
  });

  it("keeps the requested bucket on an empty availability report", () => {
    expect(emptyAvailabilityReport("day", true)).toEqual({
      bucket: "day",
      devices: [],
      available: true,
    });
  });
});

describe("formatBucketStart", () => {
  it("writes a bucket start as the deployment's local time", () => {
    // A UTC+8 day bucket starts at 16:00Z the day before; read raw, a spreadsheet dates it a day early.
    expect(formatBucketStart("2026-10-29T16:00:00.000Z", "Asia/Shanghai")).toBe("2026-10-30 00:00");
    expect(formatBucketStart("2026-10-29T16:00:00.000Z", "UTC")).toBe("2026-10-29 16:00");
    expect(formatBucketStart("not a date", "UTC")).toBe("not a date");
  });
});

describe("buildAvailabilityCsv", () => {
  it("is the one file both the console export and the report email write", () => {
    const csv = buildAvailabilityCsv(
      {
        bucket: "day",
        available: true,
        devices: [
          {
            deviceId: "agv-1",
            buckets: [
              {
                bucketStart: "2026-10-29T16:00:00.000Z",
                onlineSamples: 3,
                totalSamples: 4,
                onlineSeconds: 30,
                spanSeconds: 40,
                onlineRatio: 0.75,
                socMean: null,
                socMin: 12,
                socMax: 90,
              },
            ],
          },
        ],
      },
      (id) => `=${id}`,
      "Asia/Shanghai",
    );
    const [header, row] = csv.split("\n");
    expect(header).toContain("时间桶（Asia/Shanghai）");
    // Local day, percent, a blank null mean, min and max, and a formula-looking name defused.
    expect(row).toBe("agv-1,'=agv-1,2026-10-30 00:00,3,4,30,40,75.0,,12,90");
  });
});

describe("buildBatteryCsv", () => {
  it("exports just the battery columns, blank for a null mean", () => {
    const csv = buildBatteryCsv(
      {
        bucket: "day",
        available: true,
        devices: [
          {
            deviceId: "agv-1",
            buckets: [
              {
                bucketStart: "2026-10-29T16:00:00.000Z",
                onlineSamples: 3,
                totalSamples: 4,
                onlineSeconds: 30,
                spanSeconds: 40,
                onlineRatio: 0.75,
                socMean: null,
                socMin: 12,
                socMax: 88,
              },
            ],
          },
        ],
      },
      (id) => id,
      "Asia/Shanghai",
    );
    const [header, row] = csv.split("\n");
    expect(header).toBe("设备ID,设备名称,时间桶（Asia/Shanghai）,电量均值,电量最低,电量最高");
    // No online-rate columns; the null mean is a blank cell, not 0.
    expect(row).toBe("agv-1,agv-1,2026-10-30 00:00,,12,88");
  });
});

describe("duration buckets", () => {
  it("covers every duration, the upper bound of each bucket exclusive", () => {
    expect(durationBucketOf(0)).toBe("lt5m");
    expect(durationBucketOf(5 * 60_000 - 1)).toBe("lt5m");
    expect(durationBucketOf(5 * 60_000)).toBe("5m-30m");
    expect(durationBucketOf(59 * 60_000)).toBe("30m-1h");
    expect(durationBucketOf(3_600_000)).toBe("gt1h");
    expect(durationBucketOf(30 * 86_400_000)).toBe("gt1h");
  });

  it("starts every report with all buckets present and zeroed", () => {
    const buckets = emptyDurationBuckets();
    expect(buckets.map((bucket) => bucket.bucket)).toEqual(
      DURATION_BUCKETS.map((bucket) => bucket.key),
    );
    expect(emptyAlertStatsReport(true).durationBuckets).toEqual(buckets);
    expect(buckets[0]!.bySeverity).toEqual({
      critical: 0,
      warning: 0,
      notice: 0,
    });
  });
});

describe("summarizeAvailability", () => {
  it("weights the online ratio by time and soc by samples, not by bucket", () => {
    // Bucket A covers 100 s, 90 online, soc 80 over 100 frames; bucket B covers 10 s, none online,
    // soc 20 over 10 frames. A per-bucket average would weight the tiny bucket equally.
    const summary = summarizeAvailability(
      report([
        {
          deviceId: "agv-1",
          buckets: [
            {
              bucketStart: iso(0),
              onlineSamples: 90,
              totalSamples: 100,
              onlineSeconds: 90,
              spanSeconds: 100,
              onlineRatio: 0.9,
              socMean: 80,
              socMin: 70,
            },
            {
              bucketStart: iso(1),
              onlineSamples: 0,
              totalSamples: 10,
              onlineSeconds: 0,
              spanSeconds: 10,
              onlineRatio: 0.0,
              socMean: 20,
              socMin: 20,
            },
          ],
        },
      ]),
    );
    expect(summary.onlineRatio).toBeCloseTo(90 / 110, 10);
    expect(summary.socMean).toBeCloseTo((80 * 100 + 20 * 10) / 110, 10);
    expect(summary.deviceCount).toBe(1);
  });

  it("returns nulls instead of dividing by zero, and skips null-soc buckets in the mean", () => {
    const summary = summarizeAvailability(
      report([
        {
          deviceId: "agv-1",
          buckets: [
            {
              bucketStart: iso(0),
              onlineSamples: 0,
              totalSamples: 0,
              onlineSeconds: 0,
              spanSeconds: 0,
              onlineRatio: 0,
              socMean: null,
              socMin: null,
            },
          ],
        },
      ]),
    );
    expect(summary.onlineRatio).toBeNull();
    expect(summary.socMean).toBeNull();
  });
});
