// Task 5: POST /v1/checkout logic with a mocked Stripe (R2.2, R2.3, R2.5).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, world, NOW, ACCOUNT } from "./helpers/setup.mjs";
import { createFakeStripe } from "./helpers/fake-firestore.mjs";
const require = createRequire(import.meta.url);

useEnv();
const { createCheckout, validateInput } = require("../lib/checkout.js");
const { getSite } = require("../lib/sites.js");

const body = (extra = {}) => ({ site: "room01890", eventId: "ev1", quantity: 2, name: " Ada  Lovelace ", email: "ada@example.com", ...extra });
const run = (w, stripe, b = body(), opts = {}) => createCheckout({ site: w.site, db: w.db, body: b, stripe, now: NOW, ...opts });

test("creates the session on the site's connected account: direct charge, no fee, card only [R2.2]", async () => {
  const w = world();
  const stripe = createFakeStripe();
  const out = await run(w, stripe);
  assert.equal(out.url, "https://checkout.stripe.com/c/pay/cs_test_1");
  const [{ params, options }] = stripe.created;
  assert.equal(options.stripeAccount, ACCOUNT);
  assert.equal(options.idempotencyKey, `wl-events-checkout-${out.registrationId}`);
  assert.equal(params.mode, "payment");
  assert.deepEqual(params.payment_method_types, ["card"]);
  assert.equal(params.payment_intent_data.application_fee_amount, undefined);
  assert.equal(params.application_fee_amount, undefined);
  assert.equal(params.customer_email, "ada@example.com");
  assert.equal(params.client_reference_id, out.registrationId);
  assert.deepEqual(params.metadata, { site: "room01890", eventId: "ev1", registrationId: out.registrationId, quantity: "2" });
  assert.equal(params.expires_at, Math.floor(NOW / 1000) + 31 * 60, "31 minutes: over Stripe's 30-minute minimum [A3]");
  assert.equal(params.success_url, "https://room01890.com/events/ev1?registered={CHECKOUT_SESSION_ID}");
  assert.equal(params.cancel_url, "https://room01890.com/events/ev1");
  const reg = w.db._get(`registrations-R01/${out.registrationId}`);
  assert.equal(reg.sessionId, "cs_test_1");
  assert.equal(reg.name, "Ada Lovelace");
  assert.equal(reg.status, "held");
});

test("amount, title and capacity come from the stored event, never the browser [R2.3]", async () => {
  const w = world({ ticketPrice: 12.5, title: "Game Night", capacity: 2 });
  const stripe = createFakeStripe();
  await run(w, stripe, body({ ticketPrice: 0.01, unit_amount: 1, title: "Free stuff", capacity: 99, quantity: 2 }));
  const item = stripe.created[0].params.line_items[0];
  assert.equal(item.price_data.unit_amount, 1250);
  assert.equal(item.price_data.currency, "usd");
  assert.equal(item.price_data.product_data.name, "Game Night");
  assert.equal(item.quantity, 2);
  // Capacity 2 is now full.
  await assert.rejects(run(w, stripe, body({ quantity: 1, email: "x@example.com" })), { statusCode: 409, reason: "sold-out" });
});

test("refuses, with no session and no hold, when the event can't be sold [R2.5]", async () => {
  const cases = [
    [{ status: "closed" }, "status"],
    [{ status: "draft" }, "status"],
    [{ ticketPrice: null }, "no-price"],
    [{ startsAt: "2027-01-10T06:00" }, "started"], // 11:00 UTC, before NOW
  ];
  for (const [overrides, reason] of cases) {
    const w = world(overrides);
    const stripe = createFakeStripe();
    await assert.rejects(run(w, stripe), (e) => {
      assert.equal(e.statusCode, 409);
      assert.equal(e.reason, reason);
      assert.ok(e.message.length > 10);
      return true;
    });
    assert.equal(stripe.created.length, 0);
    assert.equal(w.db._paths().filter((p) => p.startsWith("registrations-")).length, 0);
  }
});

test("refuses when the site has no connected account [R2.5, R5.3]", async () => {
  const w = world();
  const site = { ...getSite("room01890"), stripeAccount: null };
  const stripe = createFakeStripe();
  await assert.rejects(createCheckout({ site, db: w.db, body: body(), stripe, now: NOW }), { statusCode: 409, reason: "not-connected" });
  assert.equal(stripe.created.length, 0);
});

test("answers 503 when Stripe isn't configured, and refuses a live key on QA [R6.2]", async () => {
  const w = world();
  await assert.rejects(run(w, createFakeStripe(), body(), { env: { ...process.env, WL_EVENTS_STRIPE_SECRET_KEY: "" } }), {
    statusCode: 503,
  });
  const qaLive = { ...process.env, WL_EVENTS_STRIPE_SECRET_KEY: "sk_live_x", WL_EVENTS_REQUIRE_TEST_MODE: "true" };
  await assert.rejects(run(w, createFakeStripe(), body(), { env: qaLive }), { statusCode: 503 });
});

test("404 for an unknown event, 400 for bad input [R2.5]", async () => {
  const w = world();
  await assert.rejects(run(w, createFakeStripe(), body({ eventId: "nope" })), { statusCode: 404 });
  for (const bad of [{ quantity: 0 }, { quantity: 5 }, { quantity: 1.5 }, { name: "" }, { email: "nope" }, { eventId: "a/b" }]) {
    assert.throws(() => validateInput(body(bad)), { statusCode: 400 });
  }
});

test("releases the hold when Stripe fails [R2.5, R3.3]", async () => {
  const w = world({ capacity: 2 });
  const stripe = createFakeStripe({ fail: true });
  await assert.rejects(run(w, stripe), { statusCode: 503, reason: "stripe-error" });
  assert.deepEqual(w.db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 0 });
  const [path] = w.db._paths().filter((p) => p.startsWith("registrations-"));
  assert.equal(w.db._get(path).status, "expired");
  assert.equal(w.db._get(path).releaseReason, "stripe-error");
});

test("at most two open checkouts per email per event", async () => {
  const w = world({ capacity: null });
  const stripe = createFakeStripe();
  await run(w, stripe, body({ quantity: 1 }));
  await run(w, stripe, body({ quantity: 1 }));
  await assert.rejects(run(w, stripe, body({ quantity: 1 })), { statusCode: 429 });
  await run(w, stripe, body({ quantity: 1, email: "someone-else@example.com" }));
});

test("sends the buyer back to the page's own origin only if it's the site's (or its QA preview) [R2.4]", async () => {
  const w = world({ capacity: null });
  const urls = async (returnOrigin, email) => {
    const stripe = createFakeStripe();
    await run(w, stripe, body({ returnOrigin, email }));
    return stripe.created[0].params.cancel_url;
  };
  assert.equal(await urls("https://pr-140-room01890.joed.dev", "a@example.com"), "https://pr-140-room01890.joed.dev/events/ev1");
  assert.equal(await urls("https://evil.example.com", "b@example.com"), "https://room01890.com/events/ev1");
  assert.equal(await urls("https://pr-140-room01890.joed.dev.evil.com", "c@example.com"), "https://room01890.com/events/ev1");
});

test("8 spots: simultaneous buyers can't get a ninth, whether spots are held or paid", async () => {
  const w = world({ capacity: 8 });
  const stripe = createFakeStripe();
  const buy = (n) => run(w, stripe, body({ quantity: 1, email: `b${n}@example.com` }));
  const first = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(buy));
  const { settleInTransaction } = require("../lib/holds.js");
  for (const { registrationId } of first) await w.db.runTransaction((tx) => settleInTransaction(tx, w.db, w.site, registrationId, "paid"));
  const race = await Promise.allSettled([buy(8), buy(9)]);
  assert.deepEqual(race.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(race.find((r) => r.status === "rejected").reason.reason, "sold-out");
  await assert.rejects(buy(10), { statusCode: 409, reason: "sold-out" });
  assert.equal(stripe.created.length, 8);
  assert.deepEqual(w.db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 1, paid: 7 });
});

test("an edited ticket price is charged on the next checkout", async () => {
  const w = world({ ticketPrice: 20, capacity: 8 });
  const stripe = createFakeStripe();
  await run(w, stripe, body({ quantity: 1, email: "a@example.com" }));
  w.db._put("events-R01/ev1", { ...w.db._get("events-R01/ev1"), ticketPrice: 35 });
  await run(w, stripe, body({ quantity: 1, email: "b@example.com" }));
  assert.deepEqual(stripe.created.map((c) => c.params.line_items[0].price_data.unit_amount), [2000, 3500]);
});
