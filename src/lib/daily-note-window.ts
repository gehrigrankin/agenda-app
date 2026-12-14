import { addDays } from "./dates";

export const DAY_WINDOW = 7;

/** Center, −1, +1, −2, +2 … so the likely next page is first in memory. */
export function windowDates(center: string): string[] {
  const out = [center];
  for (let i = 1; i <= DAY_WINDOW; i++) {
    out.push(addDays(center, -i), addDays(center, i));
  }
  return out;
}

/**
 * Prefetch copies of a day the user is not looking at must be dropped after
 * an external write, or flipping onto them remounts the pre-move document and
 * autosaves it over the landing. The currently viewed day stays: its live
 * editor already received the blocks, and deleting the cache row unmounts
 * that editor (loading skeleton, no refetch) and discards unsaved keystrokes.
 */
export function shouldInvalidateCachedDay(
  dateStr: string,
  viewed: string | null,
): boolean {
  return dateStr !== viewed;
}

/** Fill every requested date, representing absent rows as explicit nulls. */
export function dailyWindowValues<T>(
  dates: string[],
  rows: Array<{ date: string; note: T }>,
): Map<string, T | null> {
  const byDate = new Map(rows.map((row) => [row.date, row.note]));
  return new Map(dates.map((date) => [date, byDate.get(date) ?? null]));
}
