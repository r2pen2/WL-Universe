import {
  canRegister,
  eventStatus,
  eventTicketPrice,
  formatEventWhen,
  isOnSale,
  parseEventTime,
  parseEventTimeInZone,
  saleStatus,
  splitEvents,
} from "../../../api/events";

const now = new Date(2027, 0, 15, 12, 0); // Jan 15 2027, noon

describe("WLEvent helpers", () => {
  test("eventStatus() defaults to open and ignores case", () => {
    expect(eventStatus({})).toEqual("open");
    expect(eventStatus({ status: " Draft " })).toEqual("draft");
    expect(eventStatus({ status: "whatever" })).toEqual("open");
  });

  test("parseEventTime() reads datetime-local values as local time", () => {
    const d = parseEventTime("2027-01-15T19:30");
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2027, 0, 15, 19, 30]);
    expect(parseEventTime("")).toEqual(null);
    expect(parseEventTime("soon")).toEqual(null);
  });

  test("splitEvents() sorts upcoming soonest first, past latest first, and hides drafts", () => {
    const events = [
      { id: "later", startsAt: "2027-02-01T19:00" },
      { id: "today-morning", startsAt: "2027-01-15T09:00" }, // no end: upcoming until the day ends
      { id: "ended", startsAt: "2027-01-15T08:00", endsAt: "2027-01-15T10:00" },
      { id: "last-week", startsAt: "2027-01-08T19:00" },
      { id: "tba" },
      { id: "draft", startsAt: "2027-01-20T19:00", status: "draft" },
    ];
    const { upcoming, past } = splitEvents(events, { now });
    expect(upcoming.map((e) => e.id)).toEqual(["today-morning", "later", "tba"]);
    expect(past.map((e) => e.id)).toEqual(["ended", "last-week"]);
    expect(splitEvents(events, { now, includeDrafts: true }).upcoming.map((e) => e.id)).toContain("draft");
  });

  test("formatEventWhen() collapses same-day end times", () => {
    expect(formatEventWhen({ startsAt: "2027-01-15T19:00", endsAt: "2027-01-15T22:00" })).toEqual(
      "Friday, January 15, 2027 · 7:00 PM – 10:00 PM"
    );
    expect(formatEventWhen({})).toEqual("Date to be announced");
  });

  test("canRegister() needs an open, unfinished event with a link", () => {
    const base = { startsAt: "2027-01-20T19:00", registerUrl: "https://example.com/pay" };
    expect(canRegister(base, now)).toEqual(true);
    expect(canRegister({ ...base, status: "closed" }, now)).toEqual(false);
    expect(canRegister({ ...base, registerUrl: "" }, now)).toEqual(false);
    expect(canRegister({ ...base, startsAt: "2027-01-01T19:00" }, now)).toEqual(false);
  });
});

// WL-28: ticket sales. Ids in brackets are requirement ids in docs/specs/WL-28-event-checkout/requirements.md.
describe("isOnSale() / saleStatus() [R2.1, R2.5, A4]", () => {
  const sale = { status: "open", startsAt: "2027-01-20T19:00", ticketPrice: 20 };
  const at = (iso) => new Date(iso);

  test("an open, priced event that hasn't started is on sale [R2.1]", () => {
    expect(saleStatus(sale, at("2027-01-15T12:00:00Z"))).toEqual({ onSale: true, reason: null });
    expect(isOnSale(sale, at("2027-01-15T12:00:00Z"))).toEqual(true);
  });

  test("closed, cancelled and draft events aren't [R2.5]", () => {
    for (const status of ["closed", "cancelled", "draft"]) {
      expect(saleStatus({ ...sale, status }, at("2027-01-15T12:00:00Z"))).toEqual({ onSale: false, reason: "status" });
    }
  });

  test("no ticket price, or under Stripe's $0.50 minimum, means no online sales [R1.2, R2.5]", () => {
    for (const ticketPrice of [null, undefined, "", 0, -5, "abc", 0.25]) {
      expect(saleStatus({ ...sale, ticketPrice }, at("2027-01-15T12:00:00Z")).reason).toEqual("no-price");
    }
    expect(isOnSale({ ...sale, ticketPrice: "12.50" }, at("2027-01-15T12:00:00Z"))).toEqual(true);
  });

  test("sales close when the event starts, read in America/New_York [A4]", () => {
    // 7 PM EST on Jan 20 is 00:00 UTC on Jan 21.
    expect(isOnSale(sale, at("2027-01-20T23:59:00Z"))).toEqual(true);
    expect(saleStatus(sale, at("2027-01-21T00:00:00Z"))).toEqual({ onSale: false, reason: "started" });
  });

  test("an event with no start time can't be sold", () => {
    expect(saleStatus({ ...sale, startsAt: "" }, at("2027-01-15T12:00:00Z")).reason).toEqual("no-start");
  });

  test("parseEventTimeInZone() follows daylight saving time [A4]", () => {
    const iso = (v) => parseEventTimeInZone(v).toISOString();
    expect(iso("2027-01-15T19:00")).toEqual("2027-01-16T00:00:00.000Z"); // EST, UTC-5
    expect(iso("2027-07-04T19:00")).toEqual("2027-07-04T23:00:00.000Z"); // EDT, UTC-4
    // Spring forward, Mar 14 2027: 1:59 is EST, 3:00 is EDT, and the skipped 2:30 reads as 3:30 EDT.
    expect(iso("2027-03-14T01:59")).toEqual("2027-03-14T06:59:00.000Z");
    expect(iso("2027-03-14T03:00")).toEqual("2027-03-14T07:00:00.000Z");
    expect(iso("2027-03-14T02:30")).toEqual("2027-03-14T07:30:00.000Z");
    // Fall back, Nov 7 2027: the repeated 1:30 reads as its first (EDT) occurrence.
    expect(iso("2027-11-07T01:30")).toEqual("2027-11-07T05:30:00.000Z");
    expect(iso("2027-11-07T02:00")).toEqual("2027-11-07T07:00:00.000Z");
    expect(parseEventTimeInZone("soon")).toEqual(null);
  });

  test("sales close at the right instant across the DST change [A4]", () => {
    const dst = { ...sale, startsAt: "2027-03-14T19:00" }; // EDT: 23:00 UTC
    expect(isOnSale(dst, at("2027-03-14T22:59:00Z"))).toEqual(true);
    expect(isOnSale(dst, at("2027-03-14T23:00:00Z"))).toEqual(false);
  });

  test("eventTicketPrice() reads numbers and numeric strings", () => {
    expect(eventTicketPrice({ ticketPrice: 20 })).toEqual(20);
    expect(eventTicketPrice({ ticketPrice: "7.5" })).toEqual(7.5);
    expect(eventTicketPrice({})).toEqual(null);
  });
});
