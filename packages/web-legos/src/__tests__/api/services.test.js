import { configureEventsClient, fetchEventAvailability, getEventsClient, startEventCheckout } from "../../../api/services";

// WL-28: the wl-events client needs no API key (its site routes are public).
describe("wl-events client [R2.1, R2.2, R3.5]", () => {
  let calls;
  beforeEach(() => {
    calls = [];
    globalThis.fetch = vi.fn(async (url, init = {}) => {
      calls.push({ url: String(url), init });
      const body = String(url).includes("/availability")
        ? { ok: true, onSale: true, left: 3, maxQuantity: 3 }
        : { ok: true, url: "https://checkout.stripe.com/c/pay/cs_test_1" };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    configureEventsClient({ site: "room01890", apiUrl: "https://wl-events.example.test" });
  });

  test("availability is a GET with no Authorization header", async () => {
    const a = await fetchEventAvailability("ev 1");
    expect(a.left).toEqual(3);
    expect(calls[0].url).toEqual("https://wl-events.example.test/v1/events/room01890/ev%201/availability?site=room01890");
    expect(new Headers(calls[0].init.headers).has("Authorization")).toEqual(false);
  });

  test("checkout posts the buyer's input and the page origin, and returns the Stripe URL", async () => {
    const url = await startEventCheckout({ eventId: "ev1", quantity: 2, name: "Ada", email: "ada@example.com" });
    expect(url).toEqual("https://checkout.stripe.com/c/pay/cs_test_1");
    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({ eventId: "ev1", quantity: 2, name: "Ada", email: "ada@example.com", site: "room01890", returnOrigin: window.location.origin });
    expect(body.ticketPrice).toBeUndefined();
  });

  test("a refusal rejects with the service's message", async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "This event is sold out." }), { status: 409 }));
    await expect(startEventCheckout({ eventId: "ev1", quantity: 1, name: "A", email: "a@example.com" })).rejects.toThrow("This event is sold out.");
  });

  test("is a singleton", () => {
    expect(getEventsClient()).toBe(getEventsClient());
  });
});
