/**
 * Helpers for WLEvent records (see `WLEvent` in models.ts): status, upcoming vs. past, and display text.
 *
 * Times are stored as the wall-clock value of a datetime-local input ("2027-01-15T19:00"), with no
 * time zone: an event is at 7 PM where it happens. They're read in the visitor's time zone, which for
 * a local venue is the same one.
 */

/** Statuses an event can have. Anything else (or nothing) counts as "open". */
export const EVENT_STATUSES = ["open", "closed", "cancelled", "draft"];

/** @returns {"open"|"closed"|"cancelled"|"draft"} */
export function eventStatus(event) {
  const status = String(event?.status || "").trim().toLowerCase();
  return EVENT_STATUSES.includes(status) ? status : "open";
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
