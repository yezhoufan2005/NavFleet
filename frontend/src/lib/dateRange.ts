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
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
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

/** Convert an inclusive local date range into ISO bounds for a backend query. */
export const localDayBounds = (
  from: string | null | undefined,
  to: string | null | undefined,
): { from?: string; to?: string } => ({
  ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
  ...(to ? { to: new Date(`${to}T23:59:59.999`).toISOString() } : {}),
});
