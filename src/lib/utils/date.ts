/**
 * Date Utilities
 * Centralized date handling for Eastern timezone operations
 * @module lib/utils/date
 */

/**
 * Get today's date in Eastern timezone (YYYY-MM-DD format)
 * Uses Intl.DateTimeFormat for reliable timezone conversion
 * @returns {string} Today's date in YYYY-MM-DD format
 * @example
 * const today = getTodayET(); // "2026-02-04"
 */
export function getTodayET(): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  return `${parts.find(p => p.type === 'year')?.value}-${parts.find(p => p.type === 'month')?.value}-${parts.find(p => p.type === 'day')?.value}`;
}

/**
 * Get yesterday's date in Eastern timezone (YYYY-MM-DD format)
 * @returns {string} Yesterday's date in YYYY-MM-DD format
 */
export function getYesterdayET(): string {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(yesterday);
  return `${parts.find(p => p.type === 'year')?.value}-${parts.find(p => p.type === 'month')?.value}-${parts.find(p => p.type === 'day')?.value}`;
}

/**
 * Convert UTC date string to Eastern timezone date (YYYY-MM-DD)
 * @param {string} utcDateStr - UTC date string (ISO format)
 * @returns {string} Date in YYYY-MM-DD format (Eastern timezone)
 */
export function toEasternDate(utcDateStr: string): string {
  try {
    const date = new Date(utcDateStr);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date);
    const year = parts.find(p => p.type === 'year')?.value;
    const month = parts.find(p => p.type === 'month')?.value;
    const day = parts.find(p => p.type === 'day')?.value;
    return `${year}-${month}-${day}`;
  } catch {
    return utcDateStr.split('T')[0];
  }
}

/**
 * Get current year from Eastern timezone
 * @returns {string} Current year (e.g., "2026")
 */
export function getCurrentYearET(): string {
  return getTodayET().split('-')[0];
}

/**
 * First ET date of a "last N days" window that includes today (ET), e.g. N=7 on
 * 2026-11-11 -> 2026-11-05. pick_date columns hold ET dates, so windows are ET too.
 */
export function windowStartET(days: number): string {
  const [y, m, d] = getTodayET().split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - (Math.max(1, days) - 1))).toISOString().slice(0, 10);
}

/**
 * Long US date in Eastern time, e.g. "December 2, 2026" (or "Wednesday, December 2, 2026").
 * Use this for every "Today" label: the server and the browser then agree on the day.
 */
export function formatLongDateET(date: Date = new Date(), withWeekday = false): string {
  return date.toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    ...(withWeekday ? { weekday: 'long' } : {}),
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}
