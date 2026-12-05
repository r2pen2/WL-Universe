/**
 * Shared booking rules (WL-39; see `WLOffering` in models.ts): open start times, what blocks them,
 * and the price of a booking. The site and the wl-events service both use these, the same way they
 * share ./events.js and ./storefront.js, so keep this file's only imports those two (wl-events loads
 * all three with plain Node: deploy/docker/wl-events.Dockerfile copies them).
 *
 * Times are wall-clock values in the venue's zone (America/New_York), "YYYY-MM-DDTHH:MM", like events.
 */
import { EVENT_TIME_ZONE, eventStatus, parseEventTimeInZone } from "./events.js";
import { isWithinOperatingHours } from "./storefront.js";

/** Bookings start on this grid (A1). */
export const SLOT_STEP_MINUTES = 30;
/** Not bookable less than this far ahead (A5). */
export const MIN_LEAD_MS = 2 * 60 * 60 * 1000;
/** Not bookable more than this many days ahead (A5). */
export const MAX_DAYS_AHEAD = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

const pad = (n) => String(n).padStart(2, "0");

/** "YYYY-MM-DDTHH:MM" for `minutes` after midnight of `date` (rolls into the next days past 24:00). */
export function wallTime(date, minutes) {
  const [y, m, d] = String(date).split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + minutes * 60000);
  return `${t.toISOString().slice(0, 10)}T${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
}

/** The wall-clock "YYYY-MM-DDTHH:MM" of an instant in `timeZone`. */
export function wallClockOf(ms, timeZone = EVENT_TIME_ZONE) {
  const p = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(ms))) {
    p[part.type] = part.value;
  }
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Today's date ("YYYY-MM-DD") in the venue's zone. */
export function venueDate(now = Date.now(), timeZone = EVENT_TIME_ZONE) {
  return wallClockOf(now, timeZone).slice(0, 10);
}

/** Whether the visitor picks the length (A1): offerings priced per hour, i.e. space rental. */
export function visitorPicksLength(offering) {
  return offering?.priceUnit === "per hour";
}

/** The offering's default length in minutes (60 when it has none). */
export function defaultMinutes(offering) {
  const n = Number(offering?.defaultMinutes);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 60;
}

/** Only active offerings can be booked (R1.3); `active` missing counts as active, as WLOffering reads it. */
export function isBookable(offering) {
  return Boolean(offering) && offering.active !== false;
}

/**
 * The price of one booking in cents, from the stored offering only (R2.3): `price` per booking, or
 * per hour × hours. 0 when the offering has no price (free).
 */
export function bookingPrice(offering, minutes) {
  const price = Number(offering?.price);
  if (offering?.price === null || offering?.price === undefined || offering?.price === "" || !Number.isFinite(price) || price <= 0) return 0;
  if (offering.priceUnit === "per hour") return Math.round((price * 100 * Number(minutes)) / 60);
  return Math.round(price * 100);
}

/** An instant (ms) from a wall-clock value in the venue's zone, or NaN. */
export function instantOf(value, timeZone = EVENT_TIME_ZONE) {
  return parseEventTimeInZone(value, timeZone)?.getTime() ?? NaN;
}
const instant = instantOf;

/**
 * Busy time for `offering` as [{ start, end }] in ms (R1.2): every event (it uses the room, and Heidi
 * runs it), every booking that uses the room, and every booking at all, since Heidi is one person (A4).
 * Together that is every event and every booking; `usesRoom` stays on each interval for when it matters.
 * Cancelled events don't block. An event without an end blocks the rest of its day.
 * `intervals` are a day lock's { start, end, bookingId, usesRoom } (wall-clock values).
 */
export function busyFrom(events, intervals, offering, timeZone = EVENT_TIME_ZONE) {
  const busy = [];
  for (const event of events || []) {
    if (eventStatus(event) === "cancelled") continue;
    const start = instant(event?.startsAt, timeZone);
    if (!Number.isFinite(start)) continue;
    let end = instant(event?.endsAt, timeZone);
    if (!Number.isFinite(end) || end <= start) end = instant(wallTime(String(event.startsAt).slice(0, 10), 24 * 60), timeZone);
    busy.push({ start, end, kind: "event", id: event.id ?? null });
  }
  // A booking that uses the room blocks room offerings, and any booking blocks Heidi's time (A4), so
  // every interval blocks whatever `offering` is.
  void offering;
  for (const interval of intervals || []) {
    const start = instant(interval?.start, timeZone);
    const end = instant(interval?.end, timeZone);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    busy.push({ start, end, kind: "booking", id: interval.bookingId ?? null });
  }
  return busy;
}

/** Whether [start, end) overlaps any busy interval. */
export function overlapsBusy(start, end, busy) {
  return (busy || []).some((b) => start < b.end && b.start < end);
}

/**
 * Why a booking from `start` (wall clock) for `minutes` can't be made, or null when it can (A1, A5,
 * R1.1): on the 30-minute grid, a real wall-clock time (not skipped by DST), inside operating hours
 * (WL-40), at least 2 hours from now, at most 60 days out, and not overlapping `busy`.
 * @returns {null|"invalid"|"grid"|"hours"|"too-soon"|"too-far"|"taken"}
 */
export function slotProblem(settings, start, minutes, busy, { now = Date.now(), timeZone = EVENT_TIME_ZONE } = {}) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(String(start || ""));
  const length = Number(minutes);
  if (!match || !Number.isInteger(length) || length <= 0 || length > 24 * 60) return "invalid";
  const [, date, hh, mm] = match;
  const startMinutes = Number(hh) * 60 + Number(mm);
  if (startMinutes % SLOT_STEP_MINUTES !== 0) return "grid";
  const startMs = instant(start, timeZone);
  if (!Number.isFinite(startMs) || wallClockOf(startMs, timeZone) !== start) return "invalid";
  const end = wallTime(date, startMinutes + length);
  const endMs = instant(end, timeZone);
  if (!isWithinOperatingHours(settings, start, end, timeZone)) return "hours";
  if (startMs < now + MIN_LEAD_MS) return "too-soon";
  if (startMs > now + MAX_DAYS_AHEAD * DAY_MS) return "too-far";
  if (overlapsBusy(startMs, endMs, busy)) return "taken";
  return null;
}

/**
 * Open start times ("YYYY-MM-DDTHH:MM") on `date` for `offering`, `minutes` long (the offering's
 * default unless given), given `busy` from busyFrom() (R1.1).
 */
export function slotsForDay(settings, offering, date, busy, { now = Date.now(), minutes, timeZone = EVENT_TIME_ZONE } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return [];
  const length = minutes ?? defaultMinutes(offering);
  const slots = [];
  for (let m = 0; m + length <= 24 * 60; m += SLOT_STEP_MINUTES) {
    const start = wallTime(date, m);
    if (!slotProblem(settings, start, length, busy, { now, timeZone })) slots.push(start);
  }
  return slots;
}

/** The end ("YYYY-MM-DDTHH:MM") of a booking from `start` for `minutes`. */
export function bookingEnd(start, minutes) {
  return wallTime(String(start).slice(0, 10), Number(String(start).slice(11, 13)) * 60 + Number(String(start).slice(14, 16)) + Number(minutes));
}
