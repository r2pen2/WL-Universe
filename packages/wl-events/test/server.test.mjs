// Tasks 1, 6, 9, 10: the HTTP surface. /health and a clear 503 without Stripe keys (the deploy must
// not crash-loop), availability (R3.5), operator-only Connect routes (R5.1).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, world, NOW } from "./helpers/setup.mjs";
import { listen } from "./helpers/http.mjs";
const require = createRequire(import.meta.url);

useEnv({ WL_EVENTS_API_KEY: "ops-test-key" });
const app = require("../server.js");
const { setDbForTests } = require("../lib/firebase.js");
const { resetStripeForTests } = require("../lib/stripe-client.js");
const holds = require("../lib/holds.js");
const { readEvent } = require("../lib/events.js");

// The HTTP routes use the real clock, so these events are far in the future.
const FUTURE = "2099-01-20T19:00";

let srv;
before(async () => (srv = await listen(app)));
after(() => srv.close());
const get = async (path, headers = {}) => {
  const res = await fetch(`${srv.url}${path}`, { headers });
  return { status: res.status, body: await res.json() };
};
const postJson = async (path, body, headers = {}) => {
  const res = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test("/liveness and /health answer; /health shows whether Stripe is configured [R6.1, R6.2]", async () => {
  assert.equal((await get("/liveness")).body.service, "wl-events");
  const h = await get("/health");
  assert.equal(h.status, 200);
  assert.equal(h.body.stripe.configured, true);
  assert.deepEqual(h.body.sites.map((s) => [s.site, s.connected]), [["room01890", true]]);
  const saved = { ...process.env };
  try {
    delete process.env.WL_EVENTS_STRIPE_SECRET_KEY;
    delete process.env.WL_EVENTS_STRIPE_WEBHOOK_SECRET;
    delete process.env.WL_EVENTS_ACCOUNTS_JSON;
    const off = await get("/health");
    assert.equal(off.status, 200);
    assert.equal(off.body.ok, true);
    assert.equal(off.body.stripe.configured, false);
    assert.match(off.body.stripe.problem, /not configured/);
    assert.equal(off.body.stripe.webhookSecret, false);
  } finally {
    process.env = saved;
  }
});

test("without Stripe keys, checkout is a clear 503 and the webhook refuses, with no crash [R6.2]", async () => {
  const w = world();
  setDbForTests("room01890", w.db);
  const saved = { ...process.env };
  try {
    delete process.env.WL_EVENTS_STRIPE_SECRET_KEY;
    delete process.env.WL_EVENTS_STRIPE_WEBHOOK_SECRET;
    resetStripeForTests();
    const res = await postJson("/v1/checkout", { site: "room01890", eventId: "ev1", quantity: 1, name: "Ada", email: "ada@example.com" });
    assert.equal(res.status, 503);
    assert.match(res.body.error, /aren't available/);
    const hook = await fetch(`${srv.url}/v1/webhooks/stripe`, { method: "POST", headers: { "Content-Type": "application/json", "Stripe-Signature": "t=1,v1=x" }, body: "{}" });
    assert.equal(hook.status, 503);
    const avail = await get("/v1/events/room01890/ev1/availability");
    assert.equal(avail.status, 200);
    assert.equal(avail.body.onSale, false);
  } finally {
    process.env = saved;
    resetStripeForTests();
  }
});

test("availability shows spots left and the most one purchase can take [R3.5, R2.1]", async () => {
  const w = world({ capacity: 5, startsAt: FUTURE });
  setDbForTests("room01890", w.db);
  const ev = await readEvent(w.db, w.site, "ev1");
  await holds.holdSpots(w.db, w.site, ev, { quantity: 3, name: "A", email: "a@example.com" }, { now: Date.now() });
  const a = await get("/v1/events/room01890/ev1/availability");
  assert.equal(a.status, 200);
  assert.deepEqual(
    { onSale: a.body.onSale, ticketPrice: a.body.ticketPrice, capacity: a.body.capacity, taken: a.body.taken, left: a.body.left, maxQuantity: a.body.maxQuantity },
    { onSale: true, ticketPrice: 20, capacity: 5, taken: 3, left: 2, maxQuantity: 2 },
  );
  await holds.holdSpots(w.db, w.site, ev, { quantity: 2, name: "B", email: "b@example.com" }, { now: Date.now() });
  const full = await get("/v1/events/room01890/ev1/availability");
  assert.equal(full.body.onSale, false);
  assert.equal(full.body.reason, "sold-out");
  assert.equal(full.body.left, 0);
  assert.equal((await get("/v1/events/room01890/missing/availability")).status, 404);
  assert.equal((await get("/v1/events/nowhere/ev1/availability")).status, 400);
});

test("availability with no capacity: unlimited, up to 4 per purchase [R3.4]", async () => {
  setDbForTests("room01890", world({ capacity: null, startsAt: FUTURE }).db);
  const a = await get("/v1/events/room01890/ev1/availability");
  assert.equal(a.body.left, null);
  assert.equal(a.body.maxQuantity, 4);
});

test("checkout over HTTP returns the Stripe URL (mocked Stripe) [R2.2]", async () => {
  const w = world({ capacity: 4, startsAt: FUTURE });
  setDbForTests("room01890", w.db);
  const { setStripeForTests } = require("../lib/stripe-client.js");
  setStripeForTests({ checkout: { sessions: { create: async (p) => ({ id: "cs_test_http", url: "https://checkout.stripe.com/c/pay/cs_test_http", expires_at: p.expires_at }) } } });
  try {
    const ok = await postJson("/v1/checkout", { site: "room01890", eventId: "ev1", quantity: 2, name: "Ada", email: "ada@example.com" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.url, "https://checkout.stripe.com/c/pay/cs_test_http");
    const tooMany = await postJson("/v1/checkout", { site: "room01890", eventId: "ev1", quantity: 3, name: "Bo", email: "bo@example.com" });
    assert.equal(tooMany.status, 409);
    assert.equal(tooMany.body.left, 2);
  } finally {
    resetStripeForTests();
  }
});

test("Connect routes need the operator key; the return page is public [R5.1]", async () => {
  assert.equal((await postJson("/v1/connect/room01890/onboarding-link", {})).status, 401);
  assert.equal((await get("/v1/connect/room01890/status", { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await get("/v1/connect/nowhere/status", { Authorization: "Bearer ops-test-key" })).status, 404);
  const page = await fetch(`${srv.url}/v1/connect/room01890/return`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Room 01890/);
});
