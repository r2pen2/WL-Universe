// WL-39 tasks 3 and 6: the booking routes over HTTP. Public /slots and POST /v1/bookings; the admin
// list and cancel take the admin's Firebase ID token, checked by a fake wl-auth /whoami (R4, R6.1).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv } from "./helpers/setup.mjs";
import { createFakeFirestore } from "./helpers/fake-firestore.mjs";
import { listen } from "./helpers/http.mjs";
const require = createRequire(import.meta.url);

useEnv({ WL_EVENTS_API_KEY: "ops-test-key", WL_AUTH_API_KEY: "auth-test-key" });
const app = require("../server.js");
const { setDbForTests } = require("../lib/firebase.js");

// The routes use the real clock: book a weekday 10 days ahead, open all day.
const ALL_DAY = "00:00-24:00";
const SETTINGS = Object.fromEntries(["hoursSun", "hoursMon", "hoursTue", "hoursWed", "hoursThu", "hoursFri", "hoursSat"].map((k) => [k, ALL_DAY]));
const DAY = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);

const tokens = { "admin-token": { events: true }, "op-token": { op: true }, "visitor-token": { events: false } };
let srv;
let auth;
const seen = [];
before(async () => {
  auth = await listen((req, res) => {
    seen.push({ path: req.url, key: req.headers.authorization, site: req.headers["x-wl-site"] });
    const token = /^Bearer (.+)$/.exec(req.headers["x-firebase-auth"] || "")?.[1];
    if (!(token in tokens)) return res.writeHead(401, { "Content-Type": "application/json" }).end('{"ok":false}');
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, uid: token, email: `${token}@example.com`, permissions: tokens[token] }));
  });
  process.env.WL_AUTH_URL = auth.url;
  srv = await listen(app);
});
after(async () => {
  await srv.close();
  await auth.close();
});

function world() {
  const db = createFakeFirestore();
  db._put("storefrontSettings-R01/storefront", SETTINGS);
  db._put("offerings-R01/consult", { name: "Consultation", price: null, defaultMinutes: 60, active: true });
  db._put(`events-R01/e1`, { title: "Lesson", startsAt: `${DAY}T12:00`, endsAt: `${DAY}T14:00` });
  setDbForTests("room01890", db);
  return db;
}
const call = async (method, path, { body, headers = {} } = {}) => {
  const res = await fetch(`${srv.url}${path}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const book = (start, n = 1) =>
  call("POST", "/v1/bookings", { body: { site: "room01890", offeringId: "consult", start: `${DAY}T${start}`, name: `V ${n}`, email: `v${n}@example.com` } });

test("/slots lists open times without the event's; booking takes one; the same again is 409 [R1.1, R2.1, R2.4]", async () => {
  world();
  const slots = await call("GET", `/v1/bookings/room01890/slots?offering=consult&date=${DAY}`);
  assert.equal(slots.status, 200);
  assert.equal(slots.body.minutes, 60);
  assert.equal(slots.body.price, 0);
  assert.ok(slots.body.slots.includes(`${DAY}T10:00`));
  assert.ok(!slots.body.slots.includes(`${DAY}T12:00`) && !slots.body.slots.includes(`${DAY}T11:30`), "the event blocks the room");
  assert.equal((await book("10:00")).body.confirmed, true);
  const again = await book("10:00", 2);
  assert.equal(again.status, 409);
  assert.equal(again.body.reason, "taken");
  assert.equal((await call("GET", `/v1/bookings/room01890/slots?offering=nope&date=${DAY}`)).status, 404);
  assert.equal((await call("GET", `/v1/bookings/room01890/slots?offering=consult&date=soon`)).status, 400);
});

test("the admin list needs a signed-in admin with the events permission, checked by wl-auth [R4.1, R6.1]", async () => {
  world();
  await book("10:00");
  const path = "/v1/bookings/room01890";
  assert.equal((await call("GET", path)).status, 401);
  assert.equal((await call("GET", path, { headers: { "X-Firebase-Auth": "Bearer forged" } })).status, 401);
  assert.equal((await call("GET", path, { headers: { "X-Firebase-Auth": "Bearer visitor-token" } })).status, 403);
  assert.equal((await call("GET", path, { headers: { Authorization: "Bearer wrong-key" } })).status, 401);
  for (const headers of [{ "X-Firebase-Auth": "Bearer admin-token" }, { "X-Firebase-Auth": "Bearer op-token" }, { Authorization: "Bearer ops-test-key" }]) {
    const list = await call("GET", path, { headers });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.bookings.map((b) => [b.name, b.email, b.start, b.status]), [["V 1", "v1@example.com", `${DAY}T10:00`, "confirmed"]]);
  }
  const last = seen.at(-1);
  assert.deepEqual([last.path, last.key, last.site], ["/whoami", "Bearer auth-test-key", "room01890"]);
});

test("cancel frees the time [R4.2]", async () => {
  world();
  const { body } = await book("10:00");
  const admin = { "X-Firebase-Auth": "Bearer admin-token" };
  assert.equal((await call("POST", `/v1/bookings/room01890/${body.bookingId}/cancel`, { headers: { "X-Firebase-Auth": "Bearer visitor-token" } })).status, 403);
  const res = await call("POST", `/v1/bookings/room01890/${body.bookingId}/cancel`, { headers: admin });
  assert.deepEqual(res.body, { ok: true, status: "cancelled" });
  assert.equal((await call("POST", `/v1/bookings/room01890/missing/cancel`, { headers: admin })).status, 404);
  assert.equal((await book("10:00", 2)).status, 200, "the slot is open again");
  assert.deepEqual((await call("GET", "/v1/bookings/room01890", { headers: admin })).body.bookings.map((b) => b.name), ["V 2"]);
});

test("without wl-auth's key, admin sign-in is a clear 503 (the operator key still works)", async () => {
  world();
  const saved = process.env.WL_AUTH_API_KEY;
  delete process.env.WL_AUTH_API_KEY;
  try {
    assert.equal((await call("GET", "/v1/bookings/room01890", { headers: { "X-Firebase-Auth": "Bearer admin-token" } })).status, 503);
    assert.equal((await call("GET", "/v1/bookings/room01890", { headers: { Authorization: "Bearer ops-test-key" } })).status, 200);
  } finally {
    process.env.WL_AUTH_API_KEY = saved;
  }
});
