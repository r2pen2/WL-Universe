/**
 * Shared rules for storefront settings (WL-40; see `WLStorefrontSettings` in models.ts): opening
 * hours, closed dates and the cancellation policy. The site and the wl-events service both use these,
 * the same way they share ./events.js, so keep this file's only import ./events.js (wl-events loads
 * both with plain Node: deploy/docker/wl-events.Dockerfile copies them).
 *
 * Hours are wall-clock times in the venue's zone (America/New_York), whatever zone the code runs in.
 */
import { EVENT_TIME_ZONE, parseEventTimeInZone } from "./events.js";

/** The settings fields for each weekday, indexed like Date#getDay() (0 = Sunday). */
export const HOURS_FIELDS = ["hoursSun", "hoursMon", "hoursTue", "hoursWed", "hoursThu", "hoursFri", "hoursSat"];

/** Weekday names in the same order as HOURS_FIELDS. */
export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Reads one day's hours, e.g. "10:00-18:00" (a spaced or en-dash range works too; "24:00" closes at
 * midnight). @returns {{open: number, close: number}|null} minutes after midnight, or null when the
 * value is empty (closed) or can't be read.
 */
export function parseHours(value) {
  const match = /^\s*(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})\s*$/.exec(String(value ?? ""));
  if (!match) return null;
  const [oh, om, ch, cm] = match.slice(1).map(Number);
  if (om > 59 || cm > 59 || oh > 23 || ch > 24 || (ch === 24 && cm !== 0)) return null;
  const open = oh * 60 + om;
  const close = ch * 60 + cm;
  return open < close ? { open, close } : null;
}

/** The closed dates as a sorted, de-duplicated list of "YYYY-MM-DD" (other lines are ignored). */
export function closedDates(settings) {
  const dates = String(settings?.closedDates ?? "")
    .split(/[\n,]+/)
    .map((line) => line.trim())
    .filter((line) => /^\d{4}-\d{2}-\d{2}$/.test(line));
  return [...new Set(dates)].sort();
}

/** { date: "YYYY-MM-DD", weekday: 0-6, minutes } of an instant, on the wall clock in `timeZone`. */
function wallClock(ms, timeZone) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(ms))) {
    parts[p.type] = p.value;
  }
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const weekday = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day))).getUTCDay();
  return { date, weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** "YYYY-MM-DD" of the calendar day after `date`. */
function dayAfter(date) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** An instant in ms from a Date, a timestamp, or a stored datetime-local value (read in `timeZone`). */
function instant(value, timeZone) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return parseEventTimeInZone(value, timeZone)?.getTime() ?? NaN;
}

/**
 * Whether a booking from `start` to `end` fits inside the storefront's opening hours (WL-40, R2.3),
 * in America/New_York. `start` / `end` are Dates, timestamps or datetime-local values
 * ("2027-01-15T19:00", read as New York time). False when the day is closed (empty hours or a
 * closed date), when the booking starts before opening or ends after closing, when it runs past
 * midnight, or when it isn't a real range. Nothing already scheduled is checked or changed.
 */
export function isWithinOperatingHours(settings, start, end, timeZone = EVENT_TIME_ZONE) {
  const startMs = instant(start, timeZone);
  const endMs = instant(end, timeZone);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false;
  const from = wallClock(startMs, timeZone);
  const to = wallClock(endMs, timeZone);
  // Ending at midnight counts as the end of the start day (minute 1440).
  let endMinutes = to.minutes;
  if (to.date !== from.date) {
    if (to.minutes !== 0 || to.date !== dayAfter(from.date)) return false;
    endMinutes = 1440;
  }
  if (closedDates(settings).includes(from.date)) return false;
  const hours = parseHours(settings?.[HOURS_FIELDS[from.weekday]]);
  if (!hours) return false;
  return from.minutes >= hours.open && endMinutes <= hours.close;
}

/** The storefront's cancellation and refund policy, trimmed, or "" when there isn't one (R3.2). */
export function policyText(settings) {
  return String(settings?.cancellationPolicy ?? "").trim();
}
