import { WLEvent, WLOffering, WLStorefrontSettings } from "../../../api/models";

// WL-28 (docs/specs/WL-28-event-checkout/requirements.md).
describe("WLEvent.ticketPrice [R1.1, R1.2]", () => {
  test("is a number field, separate from the display-only price text [R1.1]", () => {
    const e = new WLEvent();
    expect(e.numbers).toHaveProperty("ticketPrice", null);
    expect(e.shortStrings).toHaveProperty("price", "");
    expect(e.fieldLabels.ticketPrice).toMatch(/USD/);
    expect(e.numberDecimals.ticketPrice).toEqual(true);
  });

  test("fromFirestore() keeps it, and toFirestore() writes it back [R1.1]", () => {
    const e = new WLEvent().fromFirestore({ id: "e1", title: "Mahjong", price: "$20 entry", ticketPrice: 12.5, capacity: 16 });
    expect(e.numbers.ticketPrice).toEqual(12.5);
    expect(e.shortStrings.price).toEqual("$20 entry");
    expect(e.toFirestore()).toMatchObject({ ticketPrice: 12.5, price: "$20 entry", capacity: 16 });
  });

  test("an event saved before WL-28 has no ticket price [R1.2]", () => {
    expect(new WLEvent().fromFirestore({ id: "old", title: "Old" }).numbers.ticketPrice).toEqual(null);
  });
});

// WL-40 (docs/specs/WL-40-storefront-settings/requirements.md).
describe("WLStorefrontSettings [R2.1, R2.2, R3.1, R5.1, R6.1]", () => {
  test("is a static model in storefrontSettings with the documented fields and defaults", () => {
    const s = new WLStorefrontSettings();
    expect(s.static).toBe(true);
    expect(s.collection).toEqual("storefrontSettings");
    expect(Object.keys(s.shortStrings)).toEqual(["hoursMon", "hoursTue", "hoursWed", "hoursThu", "hoursFri", "hoursSat", "hoursSun"]);
    expect(Object.keys(s.longStrings)).toEqual(["closedDates", "cancellationPolicy"]);
    expect(s.numbers).toEqual({ defaultLessonCapacity: 8, roomCapacityTables: 8, roomCapacityRows: 15 });
    for (const key of [...Object.keys(s.shortStrings), ...Object.keys(s.longStrings), ...Object.keys(s.numbers)]) {
      expect(s.fieldLabels[key]).toBeTruthy();
    }
  });

  test("fromFirestore() reads a stored record and toFirestore() writes it back", () => {
    const stored = { id: "storefront", hoursTue: "10:00-18:00", closedDates: "2027-12-25", cancellationPolicy: "No refunds.", defaultLessonCapacity: 6 };
    const s = new WLStorefrontSettings().fromFirestore(stored);
    expect(s.id).toEqual("storefront");
    expect(s.shortStrings.hoursTue).toEqual("10:00-18:00");
    expect(s.shortStrings.hoursMon).toEqual("");
    expect(s.longStrings.cancellationPolicy).toEqual("No refunds.");
    expect(s.toFirestore()).toMatchObject({ hoursTue: "10:00-18:00", closedDates: "2027-12-25", defaultLessonCapacity: 6, roomCapacityTables: 8, roomCapacityRows: 15 });
  });

  test("with no stored record it has the defaults and the fixed id, so saving creates the one record", () => {
    const s = new WLStorefrontSettings().fromFirestore(undefined);
    expect(s.id).toEqual(WLStorefrontSettings.DOCUMENT_ID);
    expect(s.numbers.defaultLessonCapacity).toEqual(8);
    expect(s.longStrings.cancellationPolicy).toEqual("");
  });
});

describe("WLOffering [R4.2, R6.1]", () => {
  test("has the documented fields, a decimal price and the price-unit options", () => {
    const o = new WLOffering();
    expect(o.collection).toEqual("offerings");
    expect(o.static).toBeUndefined();
    expect(o.shortStrings).toEqual({ name: "", priceUnit: "per booking" });
    expect(o.longStrings).toEqual({ description: "" });
    expect(o.numbers).toEqual({ price: null, defaultMinutes: 60, order: null });
    expect(o.booleans).toEqual({ usesRoom: false, active: true });
    expect(o.numberDecimals.price).toBe(true);
    expect(o.shortStringOptions.priceUnit).toEqual(["per booking", "per hour"]);
  });

  test("fromFirestore() keeps a stored offering; an empty price stays empty", () => {
    const o = new WLOffering().fromFirestore({ id: "o1", name: "Space rental", priceUnit: "per hour", price: 42.5, defaultMinutes: 120, usesRoom: true, active: false, order: 2 });
    expect(o.toFirestore()).toEqual({ usesRoom: true, active: false, name: "Space rental", priceUnit: "per hour", description: "", price: 42.5, defaultMinutes: 120, order: 2 });
    const free = new WLOffering().fromFirestore({ id: "o2", name: "Consultation", price: null, priceUnit: "whenever" });
    expect(free.numbers.price).toEqual(null);
    expect(free.shortStrings.priceUnit).toEqual("per booking");
    expect(free.booleans.active).toBe(true);
  });
});
