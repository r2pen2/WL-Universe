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
