import { describe, it, expect } from "vitest";
import { formatNumber, formatStamp } from "@/lib/fleet/formatters";

/**
 * Numeric formatting distinguishes missing/invalid telemetry from a real zero, supports
 * finite numeric strings and rejects values that would fabricate readings through coercion.
 * Timestamp formatting preserves valid dates without inventing an epoch for absent data.
 */
describe("formatNumber", () => {
  it("formats finite numbers to the requested precision with an optional unit", () => {
    expect(formatNumber(1.234)).toBe("1.23");
    expect(formatNumber(1.234, 1)).toBe("1.2");
    expect(formatNumber(0.5, 1, "%")).toBe("0.5%");
    expect(formatNumber(12, 2, " m/s")).toBe("12.00 m/s");
  });

  it("returns the placeholder for values that are not finite numbers", () => {
    expect(formatNumber(undefined)).toBe("--");
    expect(formatNumber(Number.NaN)).toBe("--");
    expect(formatNumber(Number.POSITIVE_INFINITY)).toBe("--");
    expect(formatNumber("not a number")).toBe("--");
  });

  it("coerces numeric strings, because payload fields arrive as strings", () => {
    expect(formatNumber("2.5", 1)).toBe("2.5");
  });

  it("tells a missing reading apart from a reading of zero (parity 9.1)", () => {
    // Number(null) would fabricate zero. Missing/blank readings stay absent while an actual
    // zero below remains a valid measurement.
    expect(formatNumber(null, 1, "%")).toBe("--");
    expect(formatNumber(null, 2, " m/s")).toBe("--");
    expect(formatNumber("", 1, "%")).toBe("--");
    expect(formatNumber("   ", 1, "%")).toBe("--");

    // A real zero still formats — that is the half of the distinction that must not
    // be lost while fixing the other half.
    expect(formatNumber(0, 1, "%")).toBe("0.0%");
    expect(formatNumber("0", 2, " m/s")).toBe("0.00 m/s");
  });

  it("refuses values that are not readings at all, rather than coercing them", () => {
    // `Number(true)` is 1 and `Number([])` is 0; both are finite, so the old guard
    // let them through and invented a measurement out of a boolean.
    expect(formatNumber(true)).toBe("--");
    expect(formatNumber(false)).toBe("--");
    expect(formatNumber([])).toBe("--");
    expect(formatNumber([5])).toBe("--");
    expect(formatNumber({})).toBe("--");
  });
});

describe("formatStamp", () => {
  it("returns the placeholder for falsy stamps", () => {
    expect(formatStamp(null)).toBe("--");
    expect(formatStamp(undefined)).toBe("--");
    expect(formatStamp("")).toBe("--");
    expect(formatStamp(0)).toBe("--");
  });

  it("renders a real timestamp without an am/pm marker", () => {
    const rendered = formatStamp("2026-08-29T12:34:56.000Z");
    expect(rendered).not.toBe("--");
    expect(rendered).not.toMatch(/[AP]M|上午|下午/);
    // Locale and timezone are the runtime's, so assert the shape rather than an
    // exact string — a hardcoded expectation here would fail on a CI box in
    // another timezone.
    expect(rendered).toMatch(/\d{4}/);
  });
});
