import { WLEvent } from "../../../api/models";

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
