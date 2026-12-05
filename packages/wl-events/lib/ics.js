// Calendar invite for a booking (WL-39, R3.1): one VEVENT in America/New_York, with the zone's
// VTIMEZONE so every calendar app reads the wall-clock times the same way.
const TZID = "America/New_York";

// US Eastern rules since 2007: daylight time from the 2nd Sunday of March to the 1st Sunday of November.
const VTIMEZONE = [
  "BEGIN:VTIMEZONE",
  `TZID:${TZID}`,
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:-0500",
  "TZOFFSETTO:-0400",
  "TZNAME:EDT",
  "DTSTART:20070311T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:-0400",
  "TZOFFSETTO:-0500",
  "TZNAME:EST",
  "DTSTART:20071104T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
  "END:STANDARD",
  "END:VTIMEZONE",
];

/** Escapes a TEXT value (RFC 5545 3.3.11). */
function escapeText(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** Folds a content line at 75 octets (RFC 5545 3.1), never inside a UTF-8 character. */
function fold(line) {
  const out = [];
  let current = "";
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > (out.length ? 74 : 75)) {
      out.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join("\r\n ");
}

/** "2027-01-06T10:00" → "20270106T100000". */
const localStamp = (wall) => `${wall.slice(0, 4)}${wall.slice(5, 7)}${wall.slice(8, 10)}T${wall.slice(11, 13)}${wall.slice(14, 16)}00`;
const utcStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * The .ics text for a booking: UID = booking id, DTSTART/DTEND with TZID America/New_York,
 * SUMMARY = the offering, LOCATION = the room's address, DESCRIPTION = the visitor's message.
 */
function bookingIcs(booking, { location = "", summary, now = Date.now() } = {}) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//WL-Universe//wl-events//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...VTIMEZONE,
    "BEGIN:VEVENT",
    `UID:${booking.id}@wl-events.joed.dev`,
    `DTSTAMP:${utcStamp(now)}`,
    `DTSTART;TZID=${TZID}:${localStamp(booking.start)}`,
    `DTEND;TZID=${TZID}:${localStamp(booking.end)}`,
    `SUMMARY:${escapeText(summary || booking.offeringName || "Booking")}`,
    ...(location ? [`LOCATION:${escapeText(location)}`] : []),
    ...(booking.message ? [`DESCRIPTION:${escapeText(booking.message)}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

/** A site-mail attachment ({ filename, contentType, content: base64 }) for the booking's invite. */
function bookingIcsAttachment(booking, options) {
  return {
    filename: "booking.ics",
    contentType: "text/calendar; charset=utf-8; method=PUBLISH",
    content: Buffer.from(bookingIcs(booking, options), "utf8").toString("base64"),
  };
}

module.exports = { TZID, escapeText, fold, bookingIcs, bookingIcsAttachment };
