// Task 7 / 8: the Connect webhook with signed fixtures (stripe.webhooks.generateTestHeaderString),
// through the real Express route, a fake Firestore and a fake site-mail (R4.1, R4.2, R4.3, R3.3).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, world, NOW, ACCOUNT } from "./helpers/setup.mjs";
import { listen, fakeSiteMail } from "./helpers/http.mjs";
const require = createRequire(import.meta.url);

useEnv({ SITE_MAIL_API_KEY: "mail-test-key" });
const Stripe = require("stripe");
const signer = new Stripe("sk_test_fake_for_unit_tests");
const SECRET = process.env.WL_EVENTS_STRIPE_WEBHOOK_SECRET;
const app = require("../server.js");
const { setDbForTests } = require("../lib/firebase.js");
const { resetStripeForTests } = require("../lib/stripe-client.js");
const holds = require("../lib/holds.js");
const { readEvent } = require("../lib/events.js");

let srv;
let mail;
before(async () => {
  resetStripeForTests();
  srv = await listen(app);
  mail = await fakeSiteMail();
  process.env.SITE_MAIL_URL = mail.url;
});
after(async () => {
  await srv.close();
  await mail.close();
});

let n = 0;
function stripeEvent(type, session, { account = ACCOUNT, id = `evt_test_${++n}` } = {}) {
  return { id, object: "event", type, account, created: Math.floor(NOW / 1000), livemode: false, data: { object: session } };
}
function session(registrationId, extra = {}) {
  return {
    id: "cs_test_abc",
    object: "checkout.session",
    payment_status: "paid",
    status: "complete",
    amount_total: 4000,
    currency: "usd",
    payment_intent: "pi_test_123",
    customer_details: { email: "ada@example.com" },
    metadata: { site: "room01890", eventId: "ev1", registrationId, quantity: "2" },
    ...extra,
  };
}
async function post(evt, { secret = SECRET, signature } = {}) {
  const payload = JSON.stringify(evt);
  const header = signature ?? signer.webhooks.generateTestHeaderString({ payload, secret });
  const res = await fetch(`${srv.url}/v1/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": header },
    body: payload,
  });
  return { status: res.status, body: await res.json() };
}
async function heldWorld(quantity = 2, overrides = {}) {
  const w = world({ capacity: 4, ...overrides });
  setDbForTests("room01890", w.db);
  const ev = await readEvent(w.db, w.site, "ev1");
  const { registrationId } = await holds.holdSpots(w.db, w.site, ev, { quantity, name: "Ada Lovelace", email: "ada@example.com" }, { now: NOW });
  return { ...w, registrationId };
}

test("rejects a bad or missing signature [R4.2]", async () => {
  const { registrationId, db } = await heldWorld();
  const evt = stripeEvent("checkout.session.completed", session(registrationId));
  assert.equal((await post(evt, { secret: "whsec_wrong" })).status, 400);
  assert.equal((await post(evt, { signature: "" })).status, 400);
  assert.equal(db._get(`registrations-R01/${registrationId}`).status, "held");
});

test("a paid checkout marks the registration paid and records buyer, amount and Stripe ids [R4.1]", async () => {
  const { registrationId, db } = await heldWorld();
  mail.sent.length = 0;
  const res = await post(stripeEvent("checkout.session.completed", session(registrationId)));
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "paid");
  const reg = db._get(`registrations-R01/${registrationId}`);
  assert.equal(reg.status, "paid");
  assert.equal(reg.name, "Ada Lovelace");
  assert.equal(reg.email, "ada@example.com");
  assert.equal(reg.quantity, 2);
  assert.equal(reg.amountTotal, 4000);
  assert.equal(reg.currency, "usd");
  assert.equal(reg.paymentIntentId, "pi_test_123");
  assert.equal(reg.stripeAccount, ACCOUNT);
  assert.equal(reg.sessionId, "cs_test_abc");
  assert.equal(reg.checkedIn, false);
  assert.ok(reg.paidAt);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 2 });
});

test("the same Stripe event twice is processed once, with one email [R4.2, R4.3]", async () => {
  const { registrationId, db } = await heldWorld();
  mail.sent.length = 0;
  const evt = stripeEvent("checkout.session.completed", session(registrationId));
  await post(evt);
  const second = await post(evt);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 2 });
  // A different event for the same session (async_payment_succeeded) doesn't count it twice either.
  await post(stripeEvent("checkout.session.async_payment_succeeded", session(registrationId)));
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 2 });
  assert.equal(mail.sent.length, 1);
});

test("the confirmation goes to the buyer from the site's own sender [R4.3]", async () => {
  const { registrationId, db } = await heldWorld();
  mail.sent.length = 0;
  await post(stripeEvent("checkout.session.completed", session(registrationId)));
  const [m] = mail.sent;
  assert.equal(m.path, "/v1/send");
  assert.equal(m.auth, "Bearer mail-test-key");
  assert.equal(m.body.site, "room01890");
  assert.equal(m.body.to, "ada@example.com");
  assert.match(m.body.subject, /You're in: Mahjong Tournament/);
  assert.match(m.body.text, /2 spots/);
  assert.match(m.body.text, /\$40\.00/);
  assert.ok(db._get(`registrations-R01/${registrationId}`).confirmationSentAt);
});

test("the confirmation adds the storefront's cancellation policy only when it's set [WL-40 R3.2, R6.3]", async () => {
  const withPolicy = await heldWorld();
  withPolicy.db._put("storefrontSettings-R01/storefront", { cancellationPolicy: "  Full refund up to 48 hours before.  " });
  mail.sent.length = 0;
  await post(stripeEvent("checkout.session.completed", session(withPolicy.registrationId)));
  assert.match(mail.sent[0].body.text, /\nFull refund up to 48 hours before\.\n/);
  assert.match(mail.sent[0].body.html, /Full refund up to 48 hours before\./);

  const without = await heldWorld();
  without.db._put("storefrontSettings-R01/storefront", { cancellationPolicy: "   " });
  mail.sent.length = 0;
  await post(stripeEvent("checkout.session.completed", session(without.registrationId)));
  assert.doesNotMatch(mail.sent[0].body.text, /refund/i);
});

test("if site-mail fails, the webhook answers 500 and Stripe's retry sends the email [R4.3]", async () => {
  const { registrationId, db } = await heldWorld();
  mail.sent.length = 0;
  mail.state.fail = true;
  const evt = stripeEvent("checkout.session.completed", session(registrationId));
  assert.equal((await post(evt)).status, 500);
  assert.equal(db._get(`registrations-R01/${registrationId}`).status, "paid", "payment is recorded anyway");
  mail.state.fail = false;
  assert.equal((await post(evt)).status, 200);
  assert.equal(mail.sent.length, 1);
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 2 });
});

test("an expired checkout releases its hold [R3.3]", async () => {
  const { registrationId, db } = await heldWorld(3);
  const res = await post(stripeEvent("checkout.session.expired", session(registrationId, { payment_status: "unpaid", status: "expired" })));
  assert.equal(res.status, 200);
  assert.equal(db._get(`registrations-R01/${registrationId}`).status, "expired");
  assert.deepEqual(db._get("eventCounters-R01/ev1"), { eventId: "ev1", held: 0, paid: 0 });
});

test("a completed but unpaid session changes nothing [R4.1]", async () => {
  const { registrationId, db } = await heldWorld();
  const res = await post(stripeEvent("checkout.session.completed", session(registrationId, { payment_status: "unpaid" })));
  assert.equal(res.body.ignored, true);
  assert.equal(db._get(`registrations-R01/${registrationId}`).status, "held");
});

test("ignores other accounts' events, other checkouts and other event types", async () => {
  const { registrationId, db } = await heldWorld();
  const other = await post(stripeEvent("checkout.session.completed", session(registrationId), { account: "acct_SOMEONEELSE" }));
  assert.equal(other.body.reason, "account-mismatch");
  const notOurs = await post(stripeEvent("checkout.session.completed", session(registrationId, { metadata: {} })));
  assert.equal(notOurs.body.ignored, true);
  const otherType = await post(stripeEvent("payment_intent.succeeded", { id: "pi_1" }));
  assert.equal(otherType.body.ignored, true);
  assert.equal(db._get(`registrations-R01/${registrationId}`).status, "held");
});

// --- The owner's email for every ticket sale -------------------------------------------------------
const OWNER = "owner@example.com";
async function saleWorld() {
  const w = await heldWorld();
  w.db._put("siteContacts-R01/form-recipient-1", { type: "formRecipient", value: OWNER });
  mail.sent.length = 0;
  mail.state.fail = false;
  return { ...w, evt: stripeEvent("checkout.session.completed", session(w.registrationId)), stored: () => w.db._get(`registrations-R01/${w.registrationId}`) };
}
const recipients = () => mail.sent.map((m) => m.body.to);

test("a sale emails the buyer and the owner, once each, also when Stripe delivers in parallel", async () => {
  const w = await saleWorld();
  const other = stripeEvent("checkout.session.async_payment_succeeded", session(w.registrationId));
  const results = await Promise.all([post(w.evt), post(w.evt), post(other)]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  await post(w.evt);
  assert.deepEqual(recipients().sort(), ["ada@example.com", OWNER]);
  const notice = mail.sent.find((m) => m.body.to === OWNER).body;
  assert.equal(notice.replyTo, "ada@example.com");
  assert.match(notice.text, /Spots sold so far: 2 of 4/);
  assert.ok(w.stored().confirmationSentAt && w.stored().ownerNotifiedAt);
});

test("one email failing doesn't stop the other, and the retry sends only the missing one", async () => {
  for (const [failing, sentFirst] of [[OWNER, "ada@example.com"], ["ada@example.com", OWNER]]) {
    const w = await saleWorld();
    mail.state.fail = (body) => body.to === failing;
    assert.equal((await post(w.evt)).status, 500, "Stripe will retry");
    assert.deepEqual(recipients(), [sentFirst]);
    mail.state.fail = false;
    assert.equal((await post(w.evt)).status, 200);
    assert.deepEqual(recipients(), [sentFirst, failing]);
    await post(w.evt);
    assert.equal(mail.sent.length, 2);
  }
});

test("without an owner address the buyer still gets their email", async () => {
  const w = await saleWorld();
  w.db._put("siteContacts-R01/form-recipient-1", { type: "phone", value: "555" });
  assert.equal((await post(w.evt)).status, 200);
  assert.deepEqual(recipients(), ["ada@example.com"]);
});

test("a registration confirmed before owners were emailed stays quiet when its event is redelivered", async () => {
  const w = await saleWorld();
  w.db._put(`registrations-R01/${w.registrationId}`, { ...w.stored(), status: "paid", confirmationSentAt: "2026-12-01T00:00:00.000Z" });
  assert.equal((await post(w.evt)).status, 200);
  assert.equal(mail.sent.length, 0);
});
