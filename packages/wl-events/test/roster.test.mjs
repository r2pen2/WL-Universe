// WL-29 / WL-30: the roster, check-in, admin cancel / refund and the charge.refunded webhook, over
// HTTP with a fake Firestore, a fake wl-auth /whoami and a fake Stripe (refunds.create).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, world, ACCOUNT } from "./helpers/setup.mjs";
import { listen } from "./helpers/http.mjs";
const require = createRequire(import.meta.url);

useEnv({ WL_EVENTS_API_KEY: "ops-test-key", WL_AUTH_API_KEY: "auth-test-key" });
const Stripe = require("stripe");
const signer = new Stripe("sk_test_fake_for_unit_tests");
const app = require("../server.js");
const { setDbForTests } = require("../lib/firebase.js");
const { setStripeForTests, resetStripeForTests } = require("../lib/stripe-client.js");

const ADMIN = { "X-Firebase-Auth": "Bearer admin-token" };
let srv;
let auth;
before(async () => {
  auth = await listen((req, res) => {
    const token = /^Bearer (.+)$/.exec(req.headers["x-firebase-auth"] || "")?.[1];
    const perms = { "admin-token": { events: true }, "visitor-token": { events: false } }[token];
    if (!perms) return res.writeHead(401, { "Content-Type": "application/json" }).end('{"ok":false}');
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, uid: token, email: "heidi@example.com", permissions: perms }));
  });
  process.env.WL_AUTH_URL = auth.url;
  srv = await listen(app);
});
after(async () => {
  resetStripeForTests();
  await srv.close();
  await auth.close();
});

/** A fake Stripe that records refunds; `state.error` makes the next call throw it. */
function fakeStripe() {
  const refunds = [];
  const state = { error: null };
  setStripeForTests({
    webhooks: signer.webhooks,
    refunds: {
      async create(params, options) {
        if (state.error) throw state.error;
        refunds.push({ params, options });
        return { id: `re_test_${refunds.length}`, amount: 4000, status: "succeeded" };
      },
    },
  });
  return { refunds, state };
}

function reg(id, overrides = {}) {
  return {
    id,
    eventId: "ev1",
    status: "paid",
    quantity: 2,
    name: "Ada Lovelace",
    email: "ada@example.com",
    amountTotal: 4000,
    currency: "usd",
    paymentIntentId: `pi_${id}`,
    stripeAccount: ACCOUNT,
    paidAt: "2027-01-05T12:00:00.000Z",
    checkedIn: false,
    ...overrides,
  };
}

/** An event (capacity 6, or `eventOverrides`) with paid registrations r1 (2 spots), r2 (1) and an expired one. */
function seeded(eventOverrides = {}) {
  const w = world({ capacity: 6, ...eventOverrides });
  w.db._put("registrations-R01/r1", reg("r1"));
  w.db._put("registrations-R01/r2", reg("r2", { name: "Bea", email: "bea@example.com", quantity: 1, amountTotal: 2000 }));
  w.db._put("registrations-R01/r3", reg("r3", { status: "expired", paymentIntentId: null }));
  w.db._put("eventCounters-R01/ev1", { eventId: "ev1", held: 0, paid: 3 });
  setDbForTests("room01890", w.db);
  return w.db;
}

const call = async (method, path, { body, headers = ADMIN } = {}) => {
  const res = await fetch(`${srv.url}${path}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const base = "/v1/events/room01890/ev1";

test("the roster lists paid registrations with counts, and needs an admin [WL-29]", async () => {
  const db = seeded();
  db._put("storefrontSettings-R01/storefront", { cancellationPolicy: "Full refund up to 48 hours before." });
  assert.equal((await call("GET", `${base}/roster`, { headers: {} })).status, 401);
  assert.equal((await call("GET", `${base}/roster`, { headers: { "X-Firebase-Auth": "Bearer visitor-token" } })).status, 403);
  assert.equal((await call("GET", "/v1/events/room01890/nope/roster")).status, 404);
  const res = await call("GET", `${base}/roster`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.registrations.map((r) => [r.name, r.quantity, r.status]), [["Ada Lovelace", 2, "paid"], ["Bea", 1, "paid"]]);
  assert.deepEqual(res.body.counts, { capacity: 6, paid: 3, held: 0, left: 3, checkedIn: 0, refunded: 0, cancelled: 0 });
  assert.equal(res.body.event.title, "Mahjong Tournament");
  assert.equal(res.body.policy, "Full refund up to 48 hours before.");
  assert.equal(res.body.registrations[0].paymentIntentId, undefined, "no Stripe ids in the roster");
});

test("check-in toggles on paid registrations only [WL-29]", async () => {
  const db = seeded();
  db._put("registrations-R01/h1", reg("h1", { status: "held" }));
  const on = await call("POST", `${base}/registrations/r1/check-in`, { body: { checkedIn: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.registration.checkedIn, true);
  assert.ok(db._get("registrations-R01/r1").checkedInAt);
  assert.equal(db._get("registrations-R01/r1").checkedInBy, "heidi@example.com");
  assert.equal((await call("GET", `${base}/roster`)).body.counts.checkedIn, 2);
  const off = await call("POST", `${base}/registrations/r1/check-in`, { body: { checkedIn: false } });
  assert.equal(off.body.registration.checkedIn, false);
  assert.equal(db._get("registrations-R01/r1").checkedInAt, null);
  assert.equal((await call("POST", `${base}/registrations/r1/check-in`, { body: {} })).status, 400);
  assert.equal((await call("POST", `${base}/registrations/h1/check-in`, { body: { checkedIn: true } })).status, 409);
  assert.equal((await call("POST", `${base}/registrations/missing/check-in`, { body: { checkedIn: true } })).status, 404);
  // A registration of another event isn't reachable through this one.
  db._put("registrations-R01/other", reg("other", { eventId: "ev2" }));
  assert.equal((await call("POST", `${base}/registrations/other/check-in`, { body: { checkedIn: true } })).status, 404);
});

test("refund: a full refund on the connected account, then the spots are free [WL-30]", async () => {
  const db = seeded();
  const stripe = fakeStripe();
  const res = await call("POST", `${base}/registrations/r1/cancel`, { body: { refund: true } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.registration.status, "refunded");
  assert.equal(res.body.refundId, "re_test_1");
  const [{ params, options }] = stripe.refunds;
  assert.equal(params.payment_intent, "pi_r1");
  assert.equal(params.amount, undefined, "a full refund");
  assert.deepEqual(options, { stripeAccount: ACCOUNT, idempotencyKey: "wl-events-refund-r1" });
  const stored = db._get("registrations-R01/r1");
  assert.equal(stored.status, "refunded");
  assert.equal(stored.amountRefunded, 4000);
  assert.equal(stored.refundSource, "admin");
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 1 });
  // Again: already refunded, no second Stripe call.
  const again = await call("POST", `${base}/registrations/r1/cancel`, { body: { refund: true } });
  assert.equal(again.status, 200);
  assert.equal(stripe.refunds.length, 1);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 1 });
});

test("cancel without refund frees the spots; a later refund doesn't free them twice [WL-30]", async () => {
  const db = seeded();
  const stripe = fakeStripe();
  const res = await call("POST", `${base}/registrations/r2/cancel`, { body: { refund: false } });
  assert.equal(res.body.registration.status, "cancelled");
  assert.equal(stripe.refunds.length, 0);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 2 });
  const later = await call("POST", `${base}/registrations/r2/cancel`, { body: { refund: true } });
  assert.equal(later.body.registration.status, "refunded");
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 2 });
});

test("refund errors: Stripe refusing is a 503 and changes nothing; a held checkout is 409 [WL-30]", async () => {
  const db = seeded();
  db._put("registrations-R01/h1", reg("h1", { status: "held" }));
  const stripe = fakeStripe();
  stripe.state.error = Object.assign(new Error("No such payment_intent"), { type: "StripeInvalidRequestError", statusCode: 400 });
  const res = await call("POST", `${base}/registrations/r1/cancel`, { body: { refund: true } });
  assert.equal(res.status, 503);
  assert.equal(res.body.reason, "stripe-error");
  assert.equal(db._get("registrations-R01/r1").status, "paid");
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 3 });
  stripe.state.error = Object.assign(new Error("already refunded"), { type: "StripeInvalidRequestError", code: "charge_already_refunded" });
  const already = await call("POST", `${base}/registrations/r1/cancel`, { body: { refund: true } });
  assert.equal(already.status, 200, "refunded in the dashboard first: just record it");
  assert.equal(db._get("registrations-R01/r1").status, "refunded");
  assert.equal((await call("POST", `${base}/registrations/h1/cancel`, { body: { refund: true } })).status, 409);
});

test("refund everyone only on a cancelled event [WL-30]", async () => {
  seeded();
  fakeStripe();
  const open = await call("POST", `${base}/refund-all`);
  assert.equal(open.status, 409);
  assert.equal(open.body.reason, "not-cancelled");
  const db = seeded({ status: "cancelled" });
  const stripe = fakeStripe();
  const res = await call("POST", `${base}/refund-all`);
  assert.equal(res.status, 200);
  assert.equal(res.body.refunded, 2);
  assert.deepEqual(res.body.failed, []);
  assert.deepEqual(stripe.refunds.map((r) => r.params.payment_intent).sort(), ["pi_r1", "pi_r2"]);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 0 });
});

// --- charge.refunded from Stripe (a refund Heidi makes in her own dashboard) ---------------------
let n = 0;
async function webhook(charge, { account = ACCOUNT, id = `evt_refund_${++n}` } = {}) {
  const payload = JSON.stringify({ id, object: "event", type: "charge.refunded", account, data: { object: { object: "charge", id: "ch_1", ...charge } } });
  const header = signer.webhooks.generateTestHeaderString({ payload, secret: process.env.WL_EVENTS_STRIPE_WEBHOOK_SECRET });
  const res = await fetch(`${srv.url}/v1/webhooks/stripe`, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": header }, body: payload });
  return { status: res.status, body: await res.json() };
}

test("a full refund in Stripe marks the registration refunded and frees the spots, once [WL-30]", async () => {
  resetStripeForTests();
  const db = seeded();
  const evt = { payment_intent: "pi_r1", amount: 4000, amount_refunded: 4000, refunded: true, metadata: {} };
  const res = await webhook(evt, { id: "evt_full" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "refunded");
  assert.equal(db._get("registrations-R01/r1").refundSource, "stripe");
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 1 });
  assert.equal((await webhook(evt, { id: "evt_full" })).body.duplicate, true);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 1 });
});

test("a partial refund in Stripe records the amount and keeps the spots [WL-30]", async () => {
  const db = seeded();
  const res = await webhook({ payment_intent: "pi_r1", amount: 4000, amount_refunded: 2000, refunded: false, metadata: { site: "room01890", registrationId: "r1" } });
  assert.equal(res.body.partial, true);
  assert.equal(db._get("registrations-R01/r1").status, "paid");
  assert.equal(db._get("registrations-R01/r1").amountRefunded, 2000);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 3 });
});

test("a full refund of a booking cancels it and frees its time [WL-30]", async () => {
  const db = seeded();
  db._put("bookings-R01/b1", { id: "b1", status: "confirmed", start: "2027-01-21T10:00", end: "2027-01-21T11:00", paymentIntentId: "pi_b1", amountTotal: 5000 });
  db._put("roomDays-R01/2027-01-21", { date: "2027-01-21", intervals: [{ start: "2027-01-21T10:00", end: "2027-01-21T11:00", bookingId: "b1", usesRoom: true }] });
  const res = await webhook({ payment_intent: "pi_b1", amount: 5000, amount_refunded: 5000, refunded: true, metadata: {} });
  assert.equal(res.body.bookingId, "b1");
  assert.equal(db._get("bookings-R01/b1").status, "cancelled");
  assert.deepEqual(db._get("roomDays-R01/2027-01-21").intervals, []);
});

test("refunds that aren't ours, or from another account, are ignored", async () => {
  const db = seeded();
  assert.equal((await webhook({ payment_intent: "pi_unknown", refunded: true, metadata: {} })).body.ignored, true);
  const other = await webhook({ payment_intent: "pi_r1", refunded: true, metadata: {} }, { account: "acct_SOMEONEELSE" });
  assert.equal(other.body.ignored, true);
  assert.equal(db._get("registrations-R01/r1").status, "paid");
});
