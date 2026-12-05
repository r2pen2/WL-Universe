import {
  bookingEnd,
  bookingPrice,
  busyFrom,
  isBookable,
  slotProblem,
  slotsForDay,
  venueDate,
  visitorPicksLength,
  wallTime,
} from "../../../api/booking";

// WL-39 (docs/specs/WL-39-bookings). Wall-clock times are America/New_York.
const settings = {
  hoursSun: "10:00-14:00",
  hoursMon: "",
  hoursTue: "10:00-12:00",
  hoursWed: "10:00-12:00",
  hoursThu: "10:00-12:00",
  hoursFri: "10:00-12:00",
  hoursSat: "10:00-12:00",
  closedDates: "2027-01-08",
};
const consultation = { id: "c", name: "Consultation", price: 75, priceUnit: "per booking", defaultMinutes: 60, usesRoom: false };
const rental = { id: "r", name: "Space rental", price: 40, priceUnit: "per hour", defaultMinutes: 120, usesRoom: true };
// Tuesday 2027-01-05, 8:00 New York (13:00 UTC).
const NOW = Date.parse("2027-01-05T13:00:00Z");

describe("slotsForDay() [R1.1, A1, A5]", () => {
  test("30-minute grid inside operating hours", () => {
    expect(slotsForDay(settings, consultation, "2027-01-06", [], { now: NOW })).toEqual(["2027-01-06T10:00", "2027-01-06T10:30", "2027-01-06T11:00"]);
    expect(slotsForDay(settings, rental, "2027-01-06", [], { now: NOW })).toEqual(["2027-01-06T10:00"]);
    expect(slotsForDay(settings, rental, "2027-01-06", [], { now: NOW, minutes: 30 })).toHaveLength(4);
  });
  test("closed days and closed dates have none", () => {
    expect(slotsForDay(settings, consultation, "2027-01-11", [], { now: NOW })).toEqual([]); // Monday
    expect(slotsForDay(settings, consultation, "2027-01-08", [], { now: NOW })).toEqual([]); // closed date
    expect(slotsForDay(settings, consultation, "not-a-date", [], { now: NOW })).toEqual([]);
  });
  test("at least 2 hours ahead", () => {
    // 8:45 New York: 10:00 is less than 2 hours away, 11:00 isn't.
    const now = Date.parse("2027-01-05T13:45:00Z");
    expect(slotsForDay(settings, consultation, "2027-01-05", [], { now })).toEqual(["2027-01-05T11:00"]);
  });
  test("at most 60 days out", () => {
    expect(slotsForDay(settings, consultation, "2027-03-05", [], { now: NOW })).toHaveLength(3); // 59 days
    expect(slotsForDay(settings, consultation, "2027-03-08", [], { now: NOW })).toEqual([]); // 62 days
  });
  test("busy time removes overlapping starts only", () => {
    const busy = busyFrom([{ id: "e", startsAt: "2027-01-06T10:30", endsAt: "2027-01-06T11:00" }], [], consultation);
    expect(slotsForDay(settings, consultation, "2027-01-06", busy, { now: NOW })).toEqual(["2027-01-06T11:00"]);
  });
  test("across the DST changes, times stay New York wall-clock", () => {
    const early = Date.parse("2027-03-01T12:00:00Z");
    // Spring forward on Sunday 2027-03-14 and fall back on Sunday 2027-11-07: the same wall-clock grid.
    const spring = slotsForDay(settings, consultation, "2027-03-14", [], { now: early });
    expect(spring).toEqual(["2027-03-14T10:00", "2027-03-14T10:30", "2027-03-14T11:00", "2027-03-14T11:30", "2027-03-14T12:00", "2027-03-14T12:30", "2027-03-14T13:00"]);
    const autumn = slotsForDay(settings, consultation, "2027-11-07", [], { now: Date.parse("2027-10-20T12:00:00Z") });
    expect(autumn).toEqual(spring.map((s) => s.replace("2027-03-14", "2027-11-07")));
    // An event at 10:00 EDT blocks 10:00 wall clock, not 10:00 EST.
    const busy = busyFrom([{ startsAt: "2027-03-14T10:00", endsAt: "2027-03-14T11:00" }], [], consultation);
    expect(slotsForDay(settings, consultation, "2027-03-14", busy, { now: early })[0]).toBe("2027-03-14T11:00");
  });
  test("a time skipped by the spring change is never offered", () => {
    const night = { ...settings, hoursSun: "00:00-05:00" };
    const slots = slotsForDay(night, consultation, "2027-03-14", [], { now: Date.parse("2027-03-01T12:00:00Z") });
    expect(slots).not.toContain("2027-03-14T02:00");
    expect(slots).not.toContain("2027-03-14T02:30");
  });
});

describe("busyFrom() [R1.2, A4]", () => {
  test("events block; cancelled events don't; an event without an end blocks its day", () => {
    const busy = busyFrom(
      [
        { id: "a", startsAt: "2027-01-06T10:00", endsAt: "2027-01-06T11:00" },
        { id: "b", startsAt: "2027-01-06T10:00", status: "cancelled" },
        { id: "c", startsAt: "2027-01-07T09:00" },
      ],
      [],
      rental,
    );
    expect(busy.map((b) => b.id)).toEqual(["a", "c"]);
    expect(slotsForDay(settings, consultation, "2027-01-07", busy, { now: NOW })).toEqual([]);
  });
  test("every booking blocks: room bookings block the room, any booking blocks Heidi", () => {
    const intervals = [
      { start: "2027-01-06T10:00", end: "2027-01-06T10:30", bookingId: "x", usesRoom: false },
      { start: "2027-01-06T11:30", end: "2027-01-06T12:00", bookingId: "y", usesRoom: true },
    ];
    for (const offering of [consultation, rental]) {
      expect(busyFrom([], intervals, offering).map((b) => b.id)).toEqual(["x", "y"]);
    }
    expect(slotsForDay(settings, consultation, "2027-01-06", busyFrom([], intervals, consultation), { now: NOW })).toEqual(["2027-01-06T10:30"]);
  });
});

describe("slotProblem() [R2.3, R2.4]", () => {
  test("says why a start can't be booked", () => {
    expect(slotProblem(settings, "2027-01-06T10:00", 60, [], { now: NOW })).toBe(null);
    expect(slotProblem(settings, "2027-01-06T10:15", 60, [], { now: NOW })).toBe("grid");
    expect(slotProblem(settings, "2027-01-06T11:30", 60, [], { now: NOW })).toBe("hours");
    expect(slotProblem(settings, "2027-01-05T10:00", 60, [], { now: NOW + 60000 })).toBe("too-soon");
    expect(slotProblem(settings, "2027-03-09T10:00", 60, [], { now: NOW })).toBe("too-far");
    expect(slotProblem(settings, "2027-01-06T10:00", 60, [{ start: 0, end: Infinity }], { now: NOW })).toBe("taken");
    expect(slotProblem(settings, "2027-01-06", 60, [], { now: NOW })).toBe("invalid");
    expect(slotProblem(settings, "2027-01-06T10:00", 0, [], { now: NOW })).toBe("invalid");
  });
});

describe("bookingPrice() and offerings [R2.2, R2.3, R1.3]", () => {
  test("per booking, per hour × hours, or free", () => {
    expect(bookingPrice(consultation, 90)).toBe(7500);
    expect(bookingPrice(rental, 90)).toBe(6000);
    expect(bookingPrice({ ...rental, price: null }, 90)).toBe(0);
    expect(bookingPrice({ price: 0 }, 60)).toBe(0);
  });
  test("space rental (per hour) lets the visitor pick the length; inactive offerings aren't bookable", () => {
    expect(visitorPicksLength(rental)).toBe(true);
    expect(visitorPicksLength(consultation)).toBe(false);
    expect(isBookable(consultation)).toBe(true);
    expect(isBookable({ ...consultation, active: false })).toBe(false);
  });
  test("wall-clock helpers", () => {
    expect(wallTime("2027-01-06", 24 * 60)).toBe("2027-01-07T00:00");
    expect(bookingEnd("2027-01-06T23:30", 60)).toBe("2027-01-07T00:30");
    expect(venueDate(Date.parse("2027-01-06T03:00:00Z"))).toBe("2027-01-05");
  });
});
