/**
 * Helpers for WLEvent records (see `WLEvent` in models.ts): status, upcoming vs. past, and display text.
 *
 * Times are stored as the wall-clock value of a datetime-local input ("2027-01-15T19:00"), with no
 * time zone: an event is at 7 PM where it happens. They're read in the visitor's time zone, which for
 * a local venue is the same one.
 *
 * Ticket sales (WL-28) don't use the visitor's time zone: `isOnSale()` reads start times in the
 * venue's zone (America/New_York), because the wl-events service runs in UTC and shares this file.
 * Keep this file free of imports: wl-events loads it with plain Node (deploy/docker/wl-events.Dockerfile).
 */

/** Statuses an event can have. Anything else (or nothing) counts as "open". */
export const EVENT_STATUSES = ["open", "closed", "cancelled", "draft"];

/** @returns {"open"|"closed"|"cancelled"|"draft"} */
export function eventStatus(event) {
  const status = String(event?.status || "").trim().toLowerCase();
  return EVENT_STATUSES.includes(status) ? status : "open";
}

/** Kinds of event (WL-38). Anything else (or nothing) counts as "event". */
export const EVENT_KINDS = ["event", "lesson", "tournament"];

/** Lesson levels, easiest first (WL-38). */
export const LESSON_LEVELS = ["beginner", "intermediate", "advanced"];

/** @returns {"event"|"lesson"|"tournament"} */
export function eventKind(event) {
  const kind = String(event?.kind || "").trim().toLowerCase();
  return EVENT_KINDS.includes(kind) ? kind : "event";
}

/** A lesson's level, or null (not a lesson, or no known level). @returns {"beginner"|"intermediate"|"advanced"|null} */
export function eventLevel(event) {
  if (eventKind(event) !== "lesson") return null;
  const level = String(event?.level || "").trim().toLowerCase();
  return LESSON_LEVELS.includes(level) ? level : null;
}

/** "Beginner", "Intermediate", "Advanced" (or "" for none). */
export function levelLabel(level) {
  return level ? level.charAt(0).toUpperCase() + level.slice(1) : "";
}

/** The levels the given events' lessons have, easiest first. */
export function levelsIn(events) {
  const found = new Set((events || []).map(eventLevel).filter(Boolean));
  return LESSON_LEVELS.filter((l) => found.has(l));
}

/** Events at one level (lessons only); every event for an empty or unknown level. */
export function filterByLevel(events, level) {
  const wanted = String(level || "").toLowerCase();
  if (!LESSON_LEVELS.includes(wanted)) return events || [];
  return (events || []).filter((e) => eventLevel(e) === wanted);
}

/** Parses a stored datetime-local value. @returns {Date|null} */
export function parseEventTime(value) {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(value).trim());
  if (!match) return null;
  const [, y, mo, d, h = "0", mi = "0"] = match;
  const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  return isNaN(date.getTime()) ? null : date;
}

/**
 * When an event stops being "upcoming": its end time, or the end of its start day if it has none.
 * Events with no date are always upcoming (shown last, as "Date to be announced").
 */
function eventOver(event) {
  const end = parseEventTime(event.endsAt);
  if (end) return end;
  const start = parseEventTime(event.startsAt);
  if (!start) return null;
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
}

/**
 * Splits events into upcoming (soonest first) and past (most recent first).
 * Drafts are left out unless `includeDrafts` (for admins).
 */
export function splitEvents(events, { now = new Date(), includeDrafts = false } = {}) {
  const upcoming = [];
  const past = [];
  for (const event of events || []) {
    if (!includeDrafts && eventStatus(event) === "draft") continue;
    const over = eventOver(event);
    if (over && over <= now) past.push(event);
    else upcoming.push(event);
  }
  const startOf = (e) => parseEventTime(e.startsAt)?.getTime() ?? Infinity;
  upcoming.sort((a, b) => startOf(a) - startOf(b));
  past.sort((a, b) => startOf(b) - startOf(a));
  return { upcoming, past };
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Human-readable date and time, e.g. "Friday, January 15, 2027 · 7:00 PM – 10:00 PM".
 * Returns "Date to be announced" when the event has no start.
 */
export function formatEventWhen(event, locale = "en-US") {
  const start = parseEventTime(event?.startsAt);
  if (!start) return "Date to be announced";
  const day = (d) => d.toLocaleDateString(locale, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const time = (d) => d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const end = parseEventTime(event.endsAt);
  if (!end || end <= start) return `${day(start)} · ${time(start)}`;
  if (sameDay(start, end)) return `${day(start)} · ${time(start)} – ${time(end)}`;
  return `${day(start)} · ${time(start)} – ${day(end)} · ${time(end)}`;
}

/** Short date for a card or calendar tile: { month: "Jan", day: "15", weekday: "Fri" }, or null. */
export function eventDateParts(event, locale = "en-US") {
  const start = parseEventTime(event?.startsAt);
  if (!start) return null;
  return {
    month: start.toLocaleDateString(locale, { month: "short" }),
    day: String(start.getDate()),
    weekday: start.toLocaleDateString(locale, { weekday: "short" }),
  };
}

/** The event's description as paragraphs (blank lines or single newlines both split). */
export function eventParagraphs(event) {
  return String(event?.description || "")
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Whether to show a "Register" link: the event is open, not over, and has a registration link. */
export function canRegister(event, now = new Date()) {
  if (!event?.registerUrl || eventStatus(event) !== "open") return false;
  const over = eventOver(event);
  return !over || over > now;
}

/** The time zone event times are written in, for ticket sales (WL-28, assumption A4). */
export const EVENT_TIME_ZONE = "America/New_York";

/** Minutes that `timeZone` is ahead of UTC at the instant `ms`. */
function zoneOffsetMinutes(ms, timeZone) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(new Date(ms))) {
    parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return Math.round((asUtc - Math.floor(ms / 60000) * 60000) / 60000);
}

/**
 * Reads a stored datetime-local value as wall-clock time in `timeZone` (default America/New_York),
 * whatever zone this code runs in. A time skipped by the spring DST change reads as the hour after;
 * a repeated autumn time reads as its first (daylight) occurrence.
 * @returns {Date|null}
 */
export function parseEventTimeInZone(value, timeZone = EVENT_TIME_ZONE) {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(value).trim());
  if (!match) return null;
  const [, y, mo, d, h = "0", mi = "0"] = match;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  if (isNaN(wall)) return null;
  // The zone's offsets a day either side; a DST change falls between them at most once.
  const before = zoneOffsetMinutes(wall - 86400000, timeZone);
  const after = zoneOffsetMinutes(wall + 86400000, timeZone);
  const fits = [before, after]
    .map((offset) => wall - offset * 60000)
    .filter((ms) => ms + zoneOffsetMinutes(ms, timeZone) * 60000 === wall);
  // Two fits: the repeated autumn hour, take the first. None: the skipped spring hour, read with the
  // offset from before the change (2:30 becomes 3:30 daylight time).
  const result = fits.length ? Math.min(...fits) : wall - before * 60000;
  return new Date(result);
}

/** An event's online ticket price in US dollars, or null when it has none (WL-28). */
export function eventTicketPrice(event) {
  const raw = event?.ticketPrice;
  if (raw === null || raw === undefined || raw === "") return null;
  const price = Number(raw);
  return Number.isFinite(price) && price > 0 ? price : null;
}

/** Stripe's smallest USD charge. */
export const MIN_TICKET_PRICE = 0.5;

/**
 * Whether tickets can be sold for an event right now, and if not, why (WL-28, R2.1 / R2.5):
 * it must be open (not draft, closed or cancelled), have a ticket price of at least $0.50, and not
 * have started yet, reading its start in America/New_York. An event with no start time can't be sold.
 * Spots left and the site's Stripe account are checked by wl-events, not here.
 * @returns {{ onSale: boolean, reason: null|"status"|"no-price"|"no-start"|"started" }}
 */
export function saleStatus(event, now = new Date()) {
  if (eventStatus(event) !== "open") return { onSale: false, reason: "status" };
  const price = eventTicketPrice(event);
  if (price === null || price < MIN_TICKET_PRICE) return { onSale: false, reason: "no-price" };
  const start = parseEventTimeInZone(event?.startsAt);
  if (!start) return { onSale: false, reason: "no-start" };
  if (start.getTime() <= new Date(now).getTime()) return { onSale: false, reason: "started" };
  return { onSale: true, reason: null };
}

/** `saleStatus(event, now).onSale`. */
export function isOnSale(event, now = new Date()) {
  return saleStatus(event, now).onSale;
}
