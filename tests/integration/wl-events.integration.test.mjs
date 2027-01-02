/**
 * wl-events integration tests (WL-33 / WL-36): service-to-service checks against a deployed
 * preview, over HTTP only. No browser, no simulated buyer, no Stripe test accounts or payments, no
 * host files or secrets.
 *
 *   room01890  /wl-config.js gives the public CMS key, as the site's own pages use it
 *   wl-cms     /site-models writes the test event (into qa-pr-<n>-events-R01 on a preview) and
 *              must refuse wl-events' private collections
 *   wl-events  /health, availability, checkout and the Stripe webhook, checked against the
 *              configuration /health reports (with or without a Stripe key / connected account),
 *              and the storefront settings wl-cms stored (WL-40, GET /v1/settings/:site)
 *
 * Bookings (WL-39) have their own suite at the end: slots, a free booking, 409, cancel, private collections.
 *
 * The test event carries the run id and is deleted in after(), pass or fail. The test storefront
 * settings (WL-40) carry it too; whatever record the preview had before is put back afterwards.
 */
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { target, appUrl, defer, runDeferred } from "./lib/target.mjs";
import { http, fetchWlConfig } from "./lib/services.mjs";

const SITE = "room01890";
const SITE_KEY = "R01";

const t = target();
const skip = !t.configured ? "SDET_TARGET is not set (run through r2pen2/sdet, or set SDET_TARGET=pr SDET_PR=<n>)" : false;
// Steps that write (an event through wl-cms, a hold through checkout) only run on a PR preview.
const writes = t.kind === "prod" ? "prod run: steps that write data run on PR previews only" : false;

const ctx = {
  eventsUrl: appUrl(t, "wl-events"),
  siteUrl: appUrl(t, SITE),
  cms: null, // { url, apiKey, site } from the site's /wl-config.js
  health: null,
  eventId: `int-${t.runId}`.replace(/[^A-Za-z0-9_-]/g, "-"),
  eventCreated: false,
};

/** What /health says about this deploy's Stripe setup: which documented behaviour to expect. */
const stripeReady = () => ctx.health?.stripe?.configured === true;
const siteConnected = () => (ctx.health?.sites || []).find((s) => s.site === SITE)?.connected === true;

const cmsRequest = (method, path, body) =>
  http(method, `${ctx.cms.url}${path}`, { body, headers: { Authorization: `Bearer ${ctx.cms.apiKey}`, "X-WL-Site": ctx.cms.site } });
const availability = (eventId = ctx.eventId) => http("GET", `${ctx.eventsUrl}/v1/events/${SITE}/${encodeURIComponent(eventId)}/availability`);
const checkout = (fields) =>
  http("POST", `${ctx.eventsUrl}/v1/checkout`, {
    body: { site: SITE, eventId: ctx.eventId, quantity: 1, name: `Integration ${t.runId}`, email: "integration@example.com", returnOrigin: ctx.siteUrl, ...fields },
  });

/** A stored record as wl-cms takes it back (its id goes in documentId, not the data). */
function withoutId(record) {
  const { id: _id, ...rest } = record || {};
  return rest;
}

/** "YYYY-MM-DDT19:00" in America/New_York, `days` from now: how the event editor stores startsAt. */
function wallClock(days) {
  const d = new Date(Date.now() + days * 86400000);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T19:00`;
}

describe("wl-events (room01890) on the deployed services", { skip, timeout: 5 * 60 * 1000 }, () => {
  before(async () => {
    ctx.cms = await fetchWlConfig(ctx.siteUrl, "WL_CMS");
  });

  after(async () => {
    const failures = await runDeferred();
    if (failures.length) console.error(`::warning::${failures.length} cleanup step(s) failed; see above`);
  });

  test("1. wl-events /health answers and reports its configuration, with no secrets", async (tt) => {
    const res = await http("GET", `${ctx.eventsUrl}/health`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.service, "wl-events");
    assert.equal(typeof res.body.stripe?.configured, "boolean");
    assert.equal(typeof res.body.stripe?.webhookSecret, "boolean");
    const site = (res.body.sites || []).find((s) => s.site === SITE);
    assert.ok(site, `/health doesn't list ${SITE}`);
    assert.equal(site.firestore, true, `${SITE} has no Firestore service account on this deploy`);
    assert.doesNotMatch(res.text, /(sk|rk)_(test|live)_|whsec_|acct_/, "/health must not show keys, secrets or account ids");
    ctx.health = res.body;
    tt.diagnostic(
      `config: stripe ${res.body.stripe.configured ? "configured" : `not configured (${res.body.stripe.problem})`}, ` +
        `webhook secret ${res.body.stripe.webhookSecret}, ${SITE} connected ${site.connected}, mail ${res.body.mail}`,
    );
  });

  test("2. wl-cms /site-models creates the test event (open, future start, capacity 2, $20)", { skip: writes }, async (tt) => {
    const event = {
      title: `Integration test ${t.runId}`,
      startsAt: wallClock(30),
      endsAt: "",
      location: "Nowhere (automated test)",
      price: "$20",
      status: "open",
      registerUrl: "",
      description: `Created by the WL-33 integration tests, run ${t.runId}. Deleted when the run ends.`,
      capacity: 2,
      ticketPrice: 20,
      image: "",
    };
    defer("delete the test event", async () => {
      const res = await cmsRequest("POST", "/site-models", { collection: "events", action: "delete", documentId: ctx.eventId });
      if (res.status !== 200) throw new Error(`wl-cms delete answered ${res.status}`);
    });
    const res = await cmsRequest("POST", "/site-models", { collection: "events", documentId: ctx.eventId, documentData: event });
    assert.equal(res.status, 200, `wl-cms save answered ${res.status}: ${res.text}`);
    ctx.eventCreated = true;
    tt.diagnostic(`event ${ctx.eventId} in ${t.prefix}events-${SITE_KEY} via ${ctx.cms.url} (deleted at the end): ${ctx.siteUrl}/events/${ctx.eventId}`);
  });

  test("3. wl-events availability reads the event wl-cms wrote: capacity 2, 2 left, $20", { skip: writes }, async () => {
    assert.ok(ctx.eventCreated, "needs step 2");
    const res = await availability();
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.capacity, 2);
    assert.equal(res.body.left, 2);
    assert.equal(res.body.taken, 0);
    assert.equal(res.body.ticketPrice, 20);
    if (stripeReady() && siteConnected()) {
      assert.equal(res.body.onSale, true, `expected on sale, got ${res.body.reason}`);
      assert.equal(res.body.maxQuantity, 2);
    } else {
      // Documented: without a usable key or a connected account the event isn't on sale.
      assert.equal(res.body.onSale, false);
      assert.equal(res.body.reason, "not-connected");
    }
    const missing = await availability(`missing-${ctx.eventId}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, "We couldn't find that event.");
  });

  test("4. checkout validates its input (or answers 503 without Stripe)", async () => {
    if (!stripeReady()) {
      // Documented: no Stripe key, so checkout answers 503 before reading anything.
      const res = await checkout({ quantity: 99 });
      assert.equal(res.status, 503, res.text);
      assert.equal(res.body.reason, "stripe-not-configured");
      return;
    }
    const qty = await checkout({ quantity: 5 });
    assert.equal(qty.status, 400, qty.text);
    assert.equal(qty.body.error, "You can get 1 to 4 spots at a time.");
    const zero = await checkout({ quantity: 0 });
    assert.equal(zero.status, 400, zero.text);
    const email = await checkout({ email: "not-an-email" });
    assert.equal(email.status, 400, email.text);
    assert.equal(email.body.error, "Please enter a valid email address.");
    const site = await checkout({ site: "no-such-site" });
    assert.equal(site.status, 400, site.text);
    const unknown = await checkout({ eventId: `missing-${ctx.eventId}` });
    if (siteConnected()) {
      assert.equal(unknown.status, 404, unknown.text);
      assert.equal(unknown.body.error, "We couldn't find that event.");
    } else {
      assert.equal(unknown.status, 409, unknown.text);
      assert.equal(unknown.body.reason, "not-connected");
    }
  });

  test("5. checkout for the event answers as documented for this configuration, and leaves no hold", { skip: writes }, async (tt) => {
    assert.ok(ctx.eventCreated, "needs step 2");
    const res = await checkout({});
    if (!stripeReady()) {
      assert.equal(res.status, 503, res.text.slice(0, 200));
      assert.equal(res.body?.reason, "stripe-not-configured");
      tt.diagnostic("no Stripe key on this deploy: checkout answered 503 (stripe-not-configured)");
    } else if (!siteConnected()) {
      assert.equal(res.status, 409, res.text);
      assert.equal(res.body.reason, "not-connected");
      tt.diagnostic(`${SITE} has no connected account on this deploy: checkout answered 409 (not-connected)`);
    } else {
      // The mapped connected account can't take charges yet, so Stripe refuses the session; wl-events
      // releases the hold it took and answers 503 "stripe-error" (JSON, through Cloudflare).
      assert.equal(res.status, 503, `expected Stripe to refuse the session (503), got ${res.status}: ${res.text.slice(0, 200)}`);
      assert.equal(res.body?.reason, "stripe-error", res.text.slice(0, 200));
      assert.equal(res.body.error, "We couldn't start checkout. Please try again.");
      tt.diagnostic("Stripe refused the Checkout Session (the connected account can't take charges): 503 stripe-error, hold released");
    }
    const after = await availability();
    assert.equal(after.status, 200, after.text);
    assert.equal(after.body.left, 2, "the hold must be released");
    assert.equal(after.body.taken, 0);
  });

  test("6. the Stripe webhook refuses a missing or bad signature", async () => {
    const payload = JSON.stringify({ id: "evt_integration_bad_signature", type: "checkout.session.completed", data: { object: {} } });
    const url = `${ctx.eventsUrl}/v1/webhooks/stripe`;
    const json = { "Content-Type": "application/json" };
    const none = await http("POST", url, { raw: payload, headers: json });
    assert.equal(none.status, 400, none.text);
    assert.equal(none.body.error, "Missing stripe-signature");
    const bad = await http("POST", url, { raw: payload, headers: { ...json, "Stripe-Signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` } });
    if (ctx.health?.stripe?.webhookSecret) {
      assert.equal(bad.status, 400, bad.text);
      assert.equal(bad.body.error, "Invalid signature");
    } else {
      // Documented: without a signing secret, webhooks are refused with 503.
      assert.equal(bad.status, 503, bad.text);
    }
  });

  test("7. wl-cms /site-models refuses wl-events' private collections (403)", async () => {
    const names = ["registrations", "eventCounters", "stripeEvents", `registrations-${SITE_KEY}`, `eventCounters-${SITE_KEY}`, `stripeEvents-${SITE_KEY}`];
    if (t.prefix) names.push(`${t.prefix}registrations-${SITE_KEY}`);
    for (const name of names) {
      const read = await cmsRequest("GET", `/site-models?collection=${encodeURIComponent(name)}`);
      assert.equal(read.status, 403, `GET ${name}: ${read.status}`);
    }
    if (!writes) {
      const write = await cmsRequest("POST", "/site-models", { collection: "eventCounters", documentId: ctx.eventId, documentData: { held: 0, paid: 99 } });
      assert.equal(write.status, 403, `POST eventCounters: ${write.status}`);
    }
  });

  test("8. wl-events reads the storefront settings wl-cms stored: the policy, then none (WL-40)", async (tt) => {
    const read = () => http("GET", `${ctx.eventsUrl}/v1/settings/${SITE}`);
    const first = await read();
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.ok, true);
    assert.equal(typeof first.body.policy, "string");
    assert.deepEqual(Object.keys(first.body).sort(), ["ok", "policy"], "only the policy is public");
    if (writes) return tt.diagnostic(`policy on prod: ${first.body.policy ? "set" : "none"} (read only)`);

    // Keep whatever record the preview has, and put it back afterwards.
    const list = await cmsRequest("GET", "/site-models?collection=storefrontSettings");
    assert.equal(list.status, 200, list.text);
    const before = (list.body || []).find((r) => r.id === "storefront") || null;
    defer("restore the storefront settings", async () => {
      const res = before
        ? await cmsRequest("POST", "/site-models", { collection: "storefrontSettings", documentId: "storefront", documentData: withoutId(before) })
        : await cmsRequest("POST", "/site-models", { collection: "storefrontSettings", action: "delete", documentId: "storefront" });
      if (res.status !== 200) throw new Error(`wl-cms restore answered ${res.status}`);
    });

    const policy = `Integration test policy ${t.runId}. Full refund up to 48 hours before.`;
    const save = (cancellationPolicy) =>
      cmsRequest("POST", "/site-models", {
        collection: "storefrontSettings",
        documentId: "storefront",
        documentData: { ...withoutId(before), cancellationPolicy, defaultLessonCapacity: 8, roomCapacityTables: 8, roomCapacityRows: 15 },
      });
    const saved = await save(`  ${policy}\n`);
    assert.equal(saved.status, 200, `wl-cms save answered ${saved.status}: ${saved.text}`);
    const withPolicy = await read();
    assert.equal(withPolicy.status, 200, withPolicy.text);
    assert.equal(withPolicy.body.policy, policy, "wl-events returns the trimmed policy wl-cms stored");

    const cleared = await save("   ");
    assert.equal(cleared.status, 200, cleared.text);
    const none = await read();
    assert.equal(none.body.policy, "", "an empty policy reads as none");

    const unknown = await http("GET", `${ctx.eventsUrl}/v1/settings/no-such-site`);
    assert.equal(unknown.status, 400, unknown.text);
    tt.diagnostic(`storefront settings in ${t.prefix}storefrontSettings-${SITE_KEY}/storefront (${before ? "restored" : "deleted"} at the end)`);
  });
});

/**
 * Bookings (WL-39), service-level: wl-cms stores a free test offering, a test event and opening
 * hours; wl-events' /slots must leave out the event's time; a free booking takes its slot and the
 * same slot again is 409; cancelling (operator key, on a PR preview only) opens it again; wl-cms
 * refuses the private bookings and roomDays collections. No browser, no payments. Everything carries
 * the run id; the offering and event are deleted and the settings restored in after().
 */
describe("wl-events bookings (room01890) on the deployed services", { skip, timeout: 5 * 60 * 1000 }, () => {
  const id = `int-${t.runId}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const b = { offeringId: `${id}-offering`, eventId: `${id}-booking-event`, day: wallClock(10).slice(0, 10), bookingId: null };
  // The QA preview's operator key is the public stub in deploy/qa/env/wl-events.env.example, not a secret.
  const QA_OPERATOR_KEY = "qa-not-for-production";
  const slots = () => http("GET", `${ctx.eventsUrl}/v1/bookings/${SITE}/slots?offering=${encodeURIComponent(b.offeringId)}&date=${b.day}`);
  const book = (start) =>
    http("POST", `${ctx.eventsUrl}/v1/bookings`, {
      body: { site: SITE, offeringId: b.offeringId, start: `${b.day}T${start}`, name: `Integration ${t.runId}`, email: `${id}@example.com`, message: t.runId },
    });

  before(async () => {
    ctx.cms = ctx.cms || (await fetchWlConfig(ctx.siteUrl, "WL_CMS"));
  });

  after(async () => {
    const failures = await runDeferred();
    if (failures.length) console.error(`::warning::${failures.length} cleanup step(s) failed; see above`);
  });

  test("B1. wl-cms stores opening hours, a free test offering and a test event", { skip: writes }, async () => {
    const list = await cmsRequest("GET", "/site-models?collection=storefrontSettings");
    assert.equal(list.status, 200, list.text);
    const before = (list.body || []).find((r) => r.id === "storefront") || null;
    defer("restore the storefront settings (bookings)", async () => {
      const res = before
        ? await cmsRequest("POST", "/site-models", { collection: "storefrontSettings", documentId: "storefront", documentData: withoutId(before) })
        : await cmsRequest("POST", "/site-models", { collection: "storefrontSettings", action: "delete", documentId: "storefront" });
      if (res.status !== 200) throw new Error(`wl-cms restore answered ${res.status}`);
    });
    const hours = Object.fromEntries(["hoursSun", "hoursMon", "hoursTue", "hoursWed", "hoursThu", "hoursFri", "hoursSat"].map((k) => [k, "09:00-21:00"]));
    const saved = await cmsRequest("POST", "/site-models", {
      collection: "storefrontSettings",
      documentId: "storefront",
      documentData: { ...withoutId(before), ...hours, closedDates: "", cancellationPolicy: `Integration test ${t.runId}` },
    });
    assert.equal(saved.status, 200, saved.text);

    defer("delete the test offering", async () => {
      const res = await cmsRequest("POST", "/site-models", { collection: "offerings", action: "delete", documentId: b.offeringId });
      if (res.status !== 200) throw new Error(`wl-cms delete answered ${res.status}`);
    });
    const offering = { name: `Integration ${t.runId}`, price: null, priceUnit: "per booking", defaultMinutes: 60, usesRoom: true, active: true, description: "", order: 999 };
    const o = await cmsRequest("POST", "/site-models", { collection: "offerings", documentId: b.offeringId, documentData: offering });
    assert.equal(o.status, 200, o.text);

    defer("delete the test booking event", async () => {
      const res = await cmsRequest("POST", "/site-models", { collection: "events", action: "delete", documentId: b.eventId });
      if (res.status !== 200) throw new Error(`wl-cms delete answered ${res.status}`);
    });
    const event = { title: `Integration booking block ${t.runId}`, startsAt: `${b.day}T12:00`, endsAt: `${b.day}T14:00`, status: "open", description: "", location: "", price: "", registerUrl: "", order: null };
    const e = await cmsRequest("POST", "/site-models", { collection: "events", documentId: b.eventId, documentData: event });
    assert.equal(e.status, 200, e.text);
  });

  test("B2. /slots leaves out the event's time", { skip: writes }, async () => {
    const res = await slots();
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.minutes, 60);
    assert.equal(res.body.price, 0);
    assert.ok(res.body.slots.includes(`${b.day}T10:00`), res.text);
    for (const blocked of ["11:30", "12:00", "13:30"]) assert.ok(!res.body.slots.includes(`${b.day}T${blocked}`), `${blocked} overlaps the event`);
  });

  test("B3. a free booking is confirmed, and the same slot again is 409", { skip: writes }, async () => {
    const first = await book("10:00");
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.confirmed, true);
    b.bookingId = first.body.bookingId;
    defer("cancel the test booking", async () => {
      await http("POST", `${ctx.eventsUrl}/v1/bookings/${SITE}/${encodeURIComponent(b.bookingId)}/cancel`, { headers: { Authorization: `Bearer ${QA_OPERATOR_KEY}` } });
    });
    const again = await book("10:00");
    assert.equal(again.status, 409, again.text);
    assert.ok(!(await slots()).body.slots.includes(`${b.day}T10:00`), "the booked slot is no longer open");
  });

  test("B4. the admin routes refuse callers without credentials", async () => {
    const list = await http("GET", `${ctx.eventsUrl}/v1/bookings/${SITE}`);
    assert.equal(list.status, 401, list.text);
    const cancel = await http("POST", `${ctx.eventsUrl}/v1/bookings/${SITE}/nope/cancel`, { headers: { "X-Firebase-Auth": "Bearer not-a-token" } });
    assert.ok([401, 503].includes(cancel.status), cancel.text);
  });

  test("B5. cancelling (operator key, PR preview) opens the slot again", { skip: writes || (t.kind !== "pr" ? "operator key only on PR previews" : false) }, async (tt) => {
    if (!b.bookingId) return tt.skip("no booking from B3");
    const res = await http("POST", `${ctx.eventsUrl}/v1/bookings/${SITE}/${encodeURIComponent(b.bookingId)}/cancel`, { headers: { Authorization: `Bearer ${QA_OPERATOR_KEY}` } });
    if (res.status === 401) return tt.skip("the preview's operator key isn't the QA stub; cancel is covered by unit tests");
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.status, "cancelled");
    assert.ok((await slots()).body.slots.includes(`${b.day}T10:00`), "the slot is open again");
  });

  test("B6. wl-cms /site-models refuses bookings and roomDays (403)", async () => {
    for (const name of ["bookings", "roomDays", `bookings-${SITE_KEY}`, `roomDays-${SITE_KEY}`]) {
      const read = await cmsRequest("GET", `/site-models?collection=${encodeURIComponent(name)}`);
      assert.equal(read.status, 403, `GET ${name}: ${read.status}`);
    }
    const write = await cmsRequest("POST", "/site-models", { collection: "roomDays", documentId: b.day, documentData: { intervals: [] } });
    assert.equal(write.status, 403, write.text);
  });
});

/**
 * Lessons (WL-38), roster and check-in (WL-29), refunds (WL-30), service-level: wl-cms stores a
 * lesson with a level; wl-events' roster, check-in, cancel / refund and refund-all routes refuse
 * callers without credentials and, with the QA preview's operator key, answer as documented for an
 * event nobody has paid for (an empty roster, 404 for unknown registrations, 409 for refund-all on
 * an event that isn't cancelled). Paid registrations and real refunds need Stripe payments, so
 * they're covered by the unit tests (mocked Stripe), not here. The lesson is deleted in after().
 */
describe("wl-events roster, check-in and refunds (room01890) on the deployed services", { skip, timeout: 5 * 60 * 1000 }, () => {
  const lessonId = `int-${t.runId}-lesson`.replace(/[^A-Za-z0-9_-]/g, "-");
  const QA_OPERATOR_KEY = "qa-not-for-production";
  const op = { Authorization: `Bearer ${QA_OPERATOR_KEY}` };
  const path = (rest, eventId = lessonId) => `${ctx.eventsUrl}/v1/events/${SITE}/${encodeURIComponent(eventId)}${rest}`;
  const opOnly = writes || (t.kind !== "pr" ? "operator key only on PR previews" : false);
  let lessonCreated = false;

  before(async () => {
    ctx.cms = ctx.cms || (await fetchWlConfig(ctx.siteUrl, "WL_CMS"));
  });

  after(async () => {
    const failures = await runDeferred();
    if (failures.length) console.error(`::warning::${failures.length} cleanup step(s) failed; see above`);
  });

  test("R1. wl-cms stores a lesson with its kind and level (WL-38)", { skip: writes }, async () => {
    defer("delete the test lesson", async () => {
      const res = await cmsRequest("POST", "/site-models", { collection: "events", action: "delete", documentId: lessonId });
      if (res.status !== 200) throw new Error(`wl-cms delete answered ${res.status}`);
    });
    const lesson = {
      title: `Integration lesson ${t.runId}`,
      startsAt: wallClock(20),
      endsAt: "",
      location: "Nowhere (automated test)",
      price: "",
      status: "open",
      registerUrl: "",
      description: "",
      capacity: 8,
      ticketPrice: null,
      image: "",
      kind: "lesson",
      level: "intermediate",
    };
    const saved = await cmsRequest("POST", "/site-models", { collection: "events", documentId: lessonId, documentData: lesson });
    assert.equal(saved.status, 200, saved.text);
    lessonCreated = true;
    const list = await cmsRequest("GET", "/site-models?collection=events");
    const stored = (list.body || []).find((e) => e.id === lessonId);
    assert.ok(stored, "the lesson is listed");
    assert.equal(stored.kind, "lesson");
    assert.equal(stored.level, "intermediate");
  });

  test("R2. the roster, check-in and refund routes refuse callers without credentials", async () => {
    const eventId = "no-such-event";
    const roster = await http("GET", path("/roster", eventId));
    assert.equal(roster.status, 401, roster.text);
    const checkIn = await http("POST", path("/registrations/nope/check-in", eventId), { body: { checkedIn: true } });
    assert.equal(checkIn.status, 401, checkIn.text);
    const cancel = await http("POST", path("/registrations/nope/cancel", eventId), { body: { refund: true }, headers: { "X-Firebase-Auth": "Bearer not-a-token" } });
    assert.ok([401, 503].includes(cancel.status), cancel.text);
    const all = await http("POST", path("/refund-all", eventId), { headers: { Authorization: "Bearer wrong-key" } });
    assert.equal(all.status, 401, all.text);
  });

  test("R3. with the operator key: an empty roster, 404 for unknown registrations, refund-all needs a cancelled event", { skip: opOnly }, async (tt) => {
    assert.ok(lessonCreated, "needs R1");
    const roster = await http("GET", path("/roster"), { headers: op });
    if (roster.status === 401) return tt.skip("the preview's operator key isn't the QA stub; covered by unit tests");
    assert.equal(roster.status, 200, roster.text);
    assert.deepEqual(roster.body.registrations, []);
    assert.equal(roster.body.counts.capacity, 8);
    assert.equal(roster.body.counts.paid, 0);
    assert.equal(roster.body.counts.left, 8);
    assert.equal(typeof roster.body.policy, "string");
    assert.doesNotMatch(roster.text, /pi_|acct_|cs_(test|live)_/, "no Stripe ids in the roster");

    const missingEvent = await http("GET", path("/roster", `missing-${lessonId}`), { headers: op });
    assert.equal(missingEvent.status, 404, missingEvent.text);
    const checkIn = await http("POST", path("/registrations/nope/check-in"), { headers: op, body: { checkedIn: true } });
    assert.equal(checkIn.status, 404, checkIn.text);
    const badBody = await http("POST", path("/registrations/nope/check-in"), { headers: op, body: { checkedIn: "yes" } });
    assert.equal(badBody.status, 400, badBody.text);
    const cancel = await http("POST", path("/registrations/nope/cancel"), { headers: op, body: { refund: false } });
    assert.equal(cancel.status, 404, cancel.text);
    const all = await http("POST", path("/refund-all"), { headers: op });
    assert.equal(all.status, 409, all.text);
    assert.equal(all.body.reason, "not-cancelled");
  });

  test("R4. the webhook refuses an unsigned charge.refunded", async () => {
    const payload = JSON.stringify({ id: "evt_integration_refund", type: "charge.refunded", data: { object: { object: "charge", payment_intent: "pi_x", refunded: true } } });
    const res = await http("POST", `${ctx.eventsUrl}/v1/webhooks/stripe`, { raw: payload, headers: { "Content-Type": "application/json" } });
    assert.equal(res.status, 400, res.text);
  });
});
