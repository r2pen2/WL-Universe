import { closedDates, isWithinOperatingHours, parseHours, policyText } from "../../../api/storefront";

// WL-40 (docs/specs/WL-40-storefront-settings/requirements.md).
const settings = {
  hoursMon: "",
  hoursTue: "10:00-18:00",
  hoursWed: "10:00-18:00",
  hoursThu: "10:00-18:00",
  hoursFri: "10:00 - 22:00",
  hoursSat: "09:00-24:00",
  hoursSun: "12:00-17:00",
  closedDates: "2027-12-25\n 2027-01-01 \nnot a date\n",
};

describe("parseHours() [R2.1]", () => {
  test("reads HH:MM-HH:MM as minutes after midnight", () => {
    expect(parseHours("10:00-18:00")).toEqual({ open: 600, close: 1080 });
    expect(parseHours(" 9:30 – 17:15 ")).toEqual({ open: 570, close: 1035 });
    expect(parseHours("09:00-24:00")).toEqual({ open: 540, close: 1440 });
  });

  test("empty means closed; nonsense and backwards ranges are null", () => {
    for (const value of ["", null, undefined, "closed", "10-18", "18:00-10:00", "10:00-10:00", "25:00-26:00", "10:60-11:00", "10:00-24:30"]) {
      expect(parseHours(value)).toEqual(null);
    }
  });
});

describe("closedDates() [R2.2]", () => {
  test("one YYYY-MM-DD per line, trimmed, sorted, other lines ignored", () => {
    expect(closedDates(settings)).toEqual(["2027-01-01", "2027-12-25"]);
    expect(closedDates({})).toEqual([]);
  });
});

describe("isWithinOperatingHours() in America/New_York [R2.3]", () => {
  // Jan 2027: Tue 12, Mon 11, Fri 15, Sat 16, Sun 17. Fri Jan 1 is a closed date.
  test("inside the day's hours, edges included", () => {
    expect(isWithinOperatingHours(settings, "2027-01-12T10:00", "2027-01-12T18:00")).toBe(true);
    expect(isWithinOperatingHours(settings, "2027-01-12T13:00", "2027-01-12T14:30")).toBe(true);
  });

  test("outside the hours, by a minute either side", () => {
    expect(isWithinOperatingHours(settings, "2027-01-12T09:59", "2027-01-12T11:00")).toBe(false);
    expect(isWithinOperatingHours(settings, "2027-01-12T17:00", "2027-01-12T18:01")).toBe(false);
  });

  test("closed days (empty hours) and closed dates", () => {
    expect(isWithinOperatingHours(settings, "2027-01-11T12:00", "2027-01-11T13:00")).toBe(false); // Monday
    expect(isWithinOperatingHours(settings, "2027-01-01T12:00", "2027-01-01T13:00")).toBe(false); // Friday, closed date
    expect(isWithinOperatingHours(settings, "2027-01-08T12:00", "2027-01-08T13:00")).toBe(true); // the Friday after
    expect(isWithinOperatingHours({}, "2027-01-12T12:00", "2027-01-12T13:00")).toBe(false);
    expect(isWithinOperatingHours(null, "2027-01-12T12:00", "2027-01-12T13:00")).toBe(false);
  });

  test("a booking can end at midnight when the day closes at 24:00, but not run past it", () => {
    expect(isWithinOperatingHours(settings, "2027-01-16T22:00", "2027-01-17T00:00")).toBe(true); // Sat 09:00-24:00
    expect(isWithinOperatingHours(settings, "2027-01-16T23:00", "2027-01-17T00:30")).toBe(false);
    expect(isWithinOperatingHours(settings, "2027-01-15T21:00", "2027-01-16T00:00")).toBe(false); // Fri closes 22:00
  });

  test("not a real range", () => {
    expect(isWithinOperatingHours(settings, "2027-01-12T12:00", "2027-01-12T12:00")).toBe(false);
    expect(isWithinOperatingHours(settings, "2027-01-12T13:00", "2027-01-12T12:00")).toBe(false);
    expect(isWithinOperatingHours(settings, "", "2027-01-12T12:00")).toBe(false);
    expect(isWithinOperatingHours(settings, "soon", "later")).toBe(false);
  });

  test("Dates are read on the New York wall clock, whatever zone this runs in", () => {
    // 15:00 UTC on Tue Jan 12 2027 is 10:00 EST.
    expect(isWithinOperatingHours(settings, new Date("2027-01-12T15:00:00Z"), new Date("2027-01-12T16:00:00Z"))).toBe(true);
    // 14:30 UTC is 09:30 EST: before opening.
    expect(isWithinOperatingHours(settings, new Date("2027-01-12T14:30:00Z"), new Date("2027-01-12T16:00:00Z"))).toBe(false);
    // 23:30 UTC Tue is 18:30 EST Tue (not Wednesday): after closing.
    expect(isWithinOperatingHours(settings, Date.parse("2027-01-12T23:30:00Z"), Date.parse("2027-01-12T23:45:00Z"))).toBe(false);
  });

  test("DST: the wall-clock hours hold on both sides of the spring and autumn changes", () => {
    // Sun Mar 14 2027 (spring forward) and Sun Nov 7 2027 (fall back): open 12:00-17:00.
    // 16:00 UTC is 12:00 EDT on Mar 14 (it would be 11:00 EST the week before).
    expect(isWithinOperatingHours(settings, new Date("2027-03-14T16:00:00Z"), new Date("2027-03-14T21:00:00Z"))).toBe(true);
    expect(isWithinOperatingHours(settings, new Date("2027-03-07T16:00:00Z"), new Date("2027-03-07T17:00:00Z"))).toBe(false);
    expect(isWithinOperatingHours(settings, new Date("2027-03-07T17:00:00Z"), new Date("2027-03-07T22:00:00Z"))).toBe(true);
    // 17:00 UTC is 12:00 EST on Nov 7 (it was 13:00 EDT the week before).
    expect(isWithinOperatingHours(settings, new Date("2027-11-07T17:00:00Z"), new Date("2027-11-07T22:00:00Z"))).toBe(true);
    expect(isWithinOperatingHours(settings, new Date("2027-11-07T16:00:00Z"), new Date("2027-11-07T17:00:00Z"))).toBe(false);
    expect(isWithinOperatingHours(settings, "2027-11-07T12:00", "2027-11-07T17:00")).toBe(true);
    expect(isWithinOperatingHours(settings, "2027-03-14T12:00", "2027-03-14T17:00")).toBe(true);
  });
});

describe("policyText() [R3.2]", () => {
  test("the trimmed policy, or empty", () => {
    expect(policyText({ cancellationPolicy: "  Full refund up to 48 hours before.\n" })).toEqual("Full refund up to 48 hours before.");
    expect(policyText({ cancellationPolicy: "   " })).toEqual("");
    expect(policyText({})).toEqual("");
    expect(policyText(null)).toEqual("");
  });
});
