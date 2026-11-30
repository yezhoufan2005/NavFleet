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
    expect(localDayBounds("2026-11-01", "2026-11-09")).toEqual({
      bounds: {
        from: new Date("2026-11-01T00:00:00").toISOString(),
        to: new Date("2026-11-09T23:59:59.999").toISOString(),
      },
    });
  });

  it("allows intentionally open bounds and includes a valid leap day", () => {
    expect(localDayBounds(undefined, null)).toEqual({ bounds: {} });
    expect(localDayBounds("", "2024-02-29")).toEqual({
      bounds: { to: new Date("2024-02-29T23:59:59.999").toISOString() },
    });
  });

  it.each(
    [
      "not-a-date",
      "2026-02-29",
      "2026-02-30",
      "2026-13-01",
      "2026-01-01T00:00:00Z",
      "0000-01-01",
      ["2026-01-01", "2026-01-02"],
    ].map((from) => ({ from })),
  )("rejects $from without producing partial bounds", ({ from }) => {
    expect(localDayBounds(from, "2026-03-01")).toEqual({ error: "请选择有效的起始日期" });
  });

  it("rejects malformed end dates and reversed ranges", () => {
    expect(localDayBounds("2026-01-02", "no")).toEqual({ error: "请选择有效的结束日期" });
    expect(localDayBounds("2026-01-02", "2026-01-01")).toEqual({
      error: "起始日期不能晚于结束日期",
    });
  });
});
