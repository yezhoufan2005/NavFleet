import { describe, expect, it } from "vitest";
import {
  dateInputDaysAgo,
  dateInputFromIso,
  dateInputToday,
  localDayBounds,
} from "@/lib/dateRange";

describe("dateRange", () => {
  it("formats local calendar dates for date inputs", () => {
    const date = new Date(2026, 10, 9, 12);
    expect(dateInputToday(date)).toBe("2026-11-09");
    expect(dateInputDaysAgo(10, date)).toBe("2026-10-30");
  });

  it("converts an ISO timestamp using the local calendar", () => {
    expect(dateInputFromIso("2026-11-09T12:34:56.000Z")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("covers both ends of an inclusive local day range", () => {
    const bounds = localDayBounds("2026-11-01", "2026-11-09");
    expect(bounds.from).toBe(new Date("2026-11-01T00:00:00").toISOString());
    expect(bounds.to).toBe(new Date("2026-11-09T23:59:59.999").toISOString());
  });
});
