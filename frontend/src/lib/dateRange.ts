/**
 * Date-only helpers for filters.
 *
 * A date input represents a local calendar day, not a UTC timestamp. Keeping the conversion here
 * prevents each page from choosing a different midnight or accidentally cutting the end day off in
 * the deployment timezone.
 */

/** Format a Date in the browser's local calendar as `YYYY-MM-DD`. */
export const dateInputValue = (date: Date): string => {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const year = String(date.getFullYear()).padStart(4, "0");
  return `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/** Convert an ISO timestamp to the local calendar date shown by a date input. */
export const dateInputFromIso = (iso: string): string => dateInputValue(new Date(iso));

/** The local calendar date `days` before `now`, preserving calendar boundaries across DST. */
export const dateInputDaysAgo = (days: number, now = new Date()): string => {
  const date = new Date(now);
  date.setDate(date.getDate() - days);
  return dateInputValue(date);
};

/** The current local calendar date shown by a date input. */
export const dateInputToday = (now = new Date()): string => dateInputValue(now);

/** A calendar date from a URL must round-trip without JavaScript normalizing it. */
export const dateFilterInput = (value: unknown): string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) {
    return "";
  }
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value ? value : "";
};

type DayBounds = { from?: string; to?: string };
type DayRange = { bounds: DayBounds; error?: never } | { bounds?: never; error: string };

/** Validate the raw bounds before expanding them to inclusive local day edges. */
export const localDayBounds = (from: unknown, to: unknown): DayRange => {
  const start = dateFilterInput(from);
  const end = dateFilterInput(to);
  const lower = start ? new Date(`${start}T00:00:00`) : undefined;
  const upper = end ? new Date(`${end}T23:59:59.999`) : undefined;
  // Repeat query keys are arrays. Also reject dates skipped entirely in the local timezone.
  if (from != null && from !== "" && (!lower || dateInputValue(lower) !== start)) {
    return { error: "请选择有效的起始日期" };
  }
  if (to != null && to !== "" && (!upper || dateInputValue(upper) !== end)) {
    return { error: "请选择有效的结束日期" };
  }
  if (start && end && start > end) return { error: "起始日期不能晚于结束日期" };
  return {
    bounds: {
      ...(lower ? { from: lower.toISOString() } : {}),
      ...(upper ? { to: upper.toISOString() } : {}),
    },
  };
};

/** A partly edited native date has an empty value too, but isn't an intentional clear. */
export const applyDateFilterInput = (event: Event, apply: (value: string) => void): void => {
  const input = event.target as HTMLInputElement;
  if (!input.validity.badInput) apply(input.value);
};
