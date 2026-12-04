import { canRegister, eventStatus, formatEventWhen, parseEventTime, splitEvents } from "../../../api/events";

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
