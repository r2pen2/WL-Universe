/**
 * wl-events checkout, end to end (WL-36; WL-33 R5.1–R5.8): PR #135's manual "Task 12" test, automated.
 * Runs against a PR's QA preview (SDET_TARGET=pr) on the glados runner:
 *   - the site:     https://pr-<n>-room01890.joed.dev (real browser, Playwright)
 *   - the service:  https://pr-<n>-wl-events.joed.dev
 *   - Stripe:       test mode, the sdet test connected account (tests/integration/lib/stripe.mjs)
 *   - Firestore:    the PR's qa-pr-<n>- collections (wladminportal service account on the runner)
 *
 * The steps share one event (capacity 2, $20) and run in order. Everything the run creates carries
 * its run id and is deleted in after(), pass or fail.
 */
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { target, appUrl, defer, runDeferred, setting } from "./lib/target.mjs";
import {
  assertTestKey,
  stripeClient,
  ensureTestConnectedAccount,
  expireSession,
  getSession,
  findSessionEvent,
  replayEvent,
} from "./lib/stripe.mjs";
import { siteFirestore } from "./lib/firestore.mjs";

const SITE = "room01890";
const SITE_KEY = "R01";
const EVENTS = `events-${SITE_KEY}`;
const REGISTRATIONS = `registrations-${SITE_KEY}`;
const COUNTERS = `eventCounters-${SITE_KEY}`;
const STRIPE_EVENTS = `stripeEvents-${SITE_KEY}`;

const t = target();
const skip = !t.configured ? "SDET_TARGET is not set (run through r2pen2/sdet, or set SDET_TARGET=pr SDET_PR=<n>)" : false;
// Payments only run on a PR preview for now; prod runs (WL-37) check health only.
const prOnly = t.kind === "prod" ? "prod run: payment steps run on PR previews only (WL-37)" : false;

const ctx = {
  runId: t.runId,
  eventId: `int-${t.runId}`.replace(/[^A-Za-z0-9_-]/g, "-"),
  eventsUrl: null,
  siteUrl: null,
  stripe: null,
  account: null,
  whsec: null,
  db: null,
  paid: null, // { registrationId, sessionId, fallback }
  lastSpot: null, // { registrationId, sessionId }
  confirmationSentAt: null,
  links: [],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` until it returns a truthy value; throws `what` with the last value on timeout. */
async function waitFor(what, fn, { timeoutMs = 90000, everyMs = 2000 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() > end) throw new Error(`Timed out after ${timeoutMs / 1000}s waiting for ${what}`);
    await sleep(everyMs);
  }
}

async function http(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const availability = () => http("GET", `${ctx.eventsUrl}/v1/events/${SITE}/${encodeURIComponent(ctx.eventId)}/availability`);
const startCheckout = (email, quantity = 1) =>
  http("POST", `${ctx.eventsUrl}/v1/checkout`, {
    site: SITE,
    eventId: ctx.eventId,
    quantity,
    name: `Integration ${ctx.runId}`,
    email,
    returnOrigin: ctx.siteUrl,
  });
const email = (tag) => `integration+${ctx.runId}-${tag}@example.com`.toLowerCase();
const registrations = () => ctx.db.where(REGISTRATIONS, "eventId", ctx.eventId);
const counter = async () => {
  const c = (await ctx.db.get(COUNTERS, ctx.eventId)) || {};
  return { held: Number(c.held) || 0, paid: Number(c.paid) || 0 };
};
/** Records something this run created: a diagnostic on the test (sdet shows those in the job summary). */
const link = (tt, label, href) => {
  ctx.links.push(`${label}: ${href}`);
  tt.diagnostic(`${label}: ${href}`);
};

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

/** Expires the Checkout Sessions of this event's registrations that are still held. */
async function expireOpenHolds() {
  for (const reg of await registrations()) {
    if (reg.status !== "held" || !reg.sessionId) continue;
    await expireSession(ctx.stripe, reg.sessionId, ctx.account).catch(() => {});
  }
}

describe("wl-events checkout (room01890, Stripe test mode)", { skip, timeout: 10 * 60 * 1000 }, () => {
  before(async () => {
    ctx.eventsUrl = appUrl(t, "wl-events");
    ctx.siteUrl = appUrl(t, SITE);
    if (prOnly) return;
    const key = setting(t, "WL_EVENTS_STRIPE_SECRET_KEY");
    if (!key && t.kind === "pr") {
      throw new Error(
        `The preview has no Stripe key: the QA deploy's "wl-events Stripe test settings" step didn't set Stripe up ` +
          `(its ::warning says why), so qa/pr-${t.pr}/wl-events.env has an empty key.`,
      );
    }
    assertTestKey(key); // R2.2: never a live key
    ctx.stripe = stripeClient(key);
    ctx.whsec = setting(t, "WL_EVENTS_STRIPE_WEBHOOK_SECRET");
    ctx.account = await ensureTestConnectedAccount(ctx.stripe, "qa");
    ctx.db = siteFirestore(t, SITE);
  });

  after(async () => {
    if (ctx.db) {
      // Anything still open, then every document this run made in the PR's collections.
      // Deferred work runs last-registered first: expire, then delete, then the event and browser.
      defer("delete registrations, counter and webhook records", async () => {
        const regs = await registrations();
        for (const reg of regs) {
          for (const rec of await ctx.db.where(STRIPE_EVENTS, "registrationId", reg.id)) await ctx.db.del(STRIPE_EVENTS, rec.id);
          await ctx.db.del(REGISTRATIONS, reg.id);
        }
        await ctx.db.del(COUNTERS, ctx.eventId);
      });
      defer("expire open checkouts", expireOpenHolds);
    }
    const failures = await runDeferred();
    if (ctx.db) await ctx.db.close();
    if (ctx.links.length) console.log(`\nCreated in this run (${ctx.runId}):\n  ${ctx.links.join("\n  ")}`);
    if (failures.length) console.error(`::warning::${failures.length} cleanup step(s) failed; see above`);
  });

  test("the preview's wl-events is up in Stripe test mode with a connected room01890", async () => {
    const { status, body } = await http("GET", `${ctx.eventsUrl}/health`);
    assert.equal(status, 200, "GET /health");
    if (prOnly) return;
    assert.equal(body.stripe?.configured, true, `Stripe isn't configured on the preview: ${body.stripe?.problem || "no key"}`);
    assert.equal(body.stripe?.webhookSecret, true, "The preview has no webhook signing secret");
    const site = (body.sites || []).find((s) => s.site === SITE);
    assert.equal(site?.connected, true, "room01890 has no connected account on the preview");
    assert.equal(site?.firestore, true, "room01890 has no Firestore service account on the preview");
    assert.ok(ctx.whsec?.startsWith("whsec_"), "The runner can't read the PR's webhook secret (needed for R5.8)");
  });

  test("R5.1 an open event with a future start, capacity 2 and a $20 ticket", { skip: prOnly }, async (tt) => {
    defer("delete the test event", () => ctx.db.del(EVENTS, ctx.eventId));
    await ctx.db.set(EVENTS, ctx.eventId, {
      title: `Integration test ${ctx.runId}`,
      startsAt: wallClock(30),
      endsAt: "",
      location: "Nowhere (automated test)",
      price: "$20",
      status: "open",
      registerUrl: "",
      description: `Created by the WL-33 integration tests, run ${ctx.runId}. Deleted when the run ends.`,
      capacity: 2,
      ticketPrice: 20,
      image: "",
    });
    link(tt, "event", `${ctx.siteUrl}/events/${ctx.eventId}`);
  });

  test("R5.2 availability reports 2 spots left", { skip: prOnly }, async () => {
    const { status, body } = await availability();
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.onSale, true, `not on sale: ${body.reason} ${body.message || ""}`);
    assert.equal(body.capacity, 2);
    assert.equal(body.left, 2);
    assert.equal(body.ticketPrice, 20);
  });

  test("R5.3 buying 1 spot on the site through Stripe Checkout (card 4242) lands on \"You're in\"", { skip: prOnly }, async (tt) => {
    const { launch, payOnHostedCheckout, withRetries } = await import("./lib/browser.mjs");
    const { browser, context } = await launch();
    defer("close the browser", () => browser.close());
    const shots = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), "integration-"));
    let reachedStripe = false;

    const result = await withRetries(
      context,
      async (page, attempt) => {
        // wl-cms caches model lists for 30s, so a fresh event can take a reload or two to appear.
        await waitFor(
          "the event page's ticket box",
          async () => {
            await page.goto(`${ctx.siteUrl}/events/${ctx.eventId}`, { waitUntil: "domcontentloaded" });
            return page
              .getByRole("form", { name: "Get a spot" })
              .waitFor({ timeout: 10000 })
              .then(() => true)
              .catch(() => false);
          },
          { timeoutMs: 75000, everyMs: 5000 },
        );
        const form = page.getByRole("form", { name: "Get a spot" });
        await form.getByText(/2 spots left/).waitFor({ timeout: 10000 }); // R5.2 on the page too
        await form.getByLabel("Name").fill(`Integration ${ctx.runId}`);
        await form.getByLabel("Email").fill(email(`buyer${attempt}`));
        await form.getByRole("button", { name: "Get a spot" }).click();
        await page.waitForURL(/checkout\.stripe\.com/, { timeout: 30000 });
        reachedStripe = true;
        await payOnHostedCheckout(page, { name: `Integration ${ctx.runId}`, returnUrl: /[?&]registered=cs_test_/ });
        await page.getByText("You're in!").waitFor({ timeout: 20000 });
        return new URL(page.url()).searchParams.get("registered");
      },
      { tries: 3, dir: shots, label: "checkout", afterFailure: expireOpenHolds },
    );

    if (result.ok) {
      ctx.paid = { sessionId: result.value, fallback: false };
      if (result.attempts > 1) tt.diagnostic(`paid on attempt ${result.attempts} of 3`);
      return;
    }
    // Failures on our own site are real failures. Only Stripe's hosted page gets the API fallback.
    if (!reachedStripe) {
      throw new Error(`The site's checkout never reached Stripe (${result.attempts} tries; screenshot ${result.screenshot}): ${result.error?.message}`);
    }
    tt.diagnostic(
      `FALLBACK: couldn't pay on Stripe's hosted Checkout page after ${result.attempts} tries (${result.error?.message}; ` +
        `screenshot ${result.screenshot}). Completing the purchase with a signed checkout.session.completed instead; ` +
        "the payment-on-the-connected-account check (R5.4) is skipped.",
    );
    console.log(`::warning::R5.3 used the API fallback: Stripe's hosted Checkout page couldn't be automated (${result.error?.message})`);
    await expireOpenHolds();
    const started = await startCheckout(email("fallback"));
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const reg = await waitFor("the hold's session id", async () => {
      const r = await ctx.db.get(REGISTRATIONS, started.body.registrationId);
      return r?.sessionId ? r : null;
    });
    const session = await getSession(ctx.stripe, reg.sessionId, ctx.account);
    const event = {
      id: `evt_sdet_${ctx.runId.replace(/[^A-Za-z0-9]/g, "")}`,
      object: "event",
      type: "checkout.session.completed",
      account: ctx.account,
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: { object: { ...session, status: "complete", payment_status: "paid", amount_total: 2000, customer_details: { email: reg.email } } },
    };
    const res = await replayEvent(event, { secret: ctx.whsec, url: `${ctx.eventsUrl}/v1/webhooks/stripe`, account: ctx.account });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    ctx.paid = { sessionId: reg.sessionId, fallback: true, event };
  });

  test("R5.4 the registration is paid (1 spot, 2000 cents), the counter is {held 0, paid 1}, the money is on the connected account with no fee", { skip: prOnly }, async (tt) => {
    assert.ok(ctx.paid, "needs R5.3");
    const reg = await waitFor("the paid registration (webhook)", async () => (await registrations()).find((r) => r.sessionId === ctx.paid.sessionId && r.status === "paid"));
    ctx.paid.registrationId = reg.id;
    assert.equal(reg.quantity, 1);
    assert.equal(reg.amountTotal, 2000);
    assert.equal(reg.stripeAccount, ctx.account);
    assert.deepEqual(await counter(), { held: 0, paid: 1 });
    link(tt, "checkout session", `${ctx.paid.sessionId} on ${ctx.account}`);
    if (ctx.paid.fallback) {
      tt.diagnostic("skipped the Stripe payment check: R5.3 used the API fallback, so there's no real payment");
      return;
    }
    assert.ok(reg.paymentIntentId, "the registration has no paymentIntentId");
    link(tt, "payment", `https://dashboard.stripe.com/test/connect/accounts/${ctx.account}/payments/${reg.paymentIntentId}`);
    const pi = await ctx.stripe.request("GET", `/payment_intents/${reg.paymentIntentId}`, {}, { account: ctx.account });
    assert.equal(pi.status, "succeeded");
    assert.equal(pi.amount, 2000);
    assert.equal(pi.currency, "usd");
    assert.equal(pi.application_fee_amount ?? null, null, "the platform must take no application fee");
    // A direct charge: the platform account itself has no such payment.
    await assert.rejects(ctx.stripe.request("GET", `/payment_intents/${reg.paymentIntentId}`), (e) => e.status === 404);
  });

  test("R5.5 the confirmation email was sent once (confirmationSentAt is set)", { skip: prOnly }, async () => {
    assert.ok(ctx.paid?.registrationId, "needs R5.4");
    const reg = await waitFor("confirmationSentAt", async () => {
      const r = await ctx.db.get(REGISTRATIONS, ctx.paid.registrationId);
      return r?.confirmationSentAt ? r : null;
    }, { timeoutMs: 60000 });
    assert.equal(reg.confirmationError ?? null, null);
    ctx.confirmationSentAt = reg.confirmationSentAt;
  });

  test("R5.6 the last spot can be bought; the next attempt gets 409 \"sold out\"", { skip: prOnly }, async (tt) => {
    assert.ok(ctx.paid, "needs R5.3");
    const last = await startCheckout(email("last"));
    assert.equal(last.status, 200, `checkout for the last spot: ${JSON.stringify(last.body)}`);
    assert.match(last.body.url, /^https:\/\/checkout\.stripe\.com\//);
    const reg = await waitFor("the last spot's session id", async () => {
      const r = await ctx.db.get(REGISTRATIONS, last.body.registrationId);
      return r?.sessionId ? r : null;
    }, { timeoutMs: 30000 });
    ctx.lastSpot = { registrationId: reg.id, sessionId: reg.sessionId };
    link(tt, "last-spot checkout session (expired in R5.7)", `${reg.sessionId} on ${ctx.account}`);
    assert.equal(reg.status, "held");
    const avail = await availability();
    assert.equal(avail.body.left, 0);
    assert.equal(avail.body.reason, "sold-out");

    const third = await startCheckout(email("third"));
    assert.equal(third.status, 409, JSON.stringify(third.body));
    assert.equal(third.body.reason, "sold-out");
    assert.match(third.body.error, /sold out/i);
  });

  test("R5.7 an abandoned checkout releases its hold when the session expires", { skip: prOnly }, async () => {
    assert.ok(ctx.lastSpot, "needs R5.6");
    await expireSession(ctx.stripe, ctx.lastSpot.sessionId, ctx.account); // Stripe sends checkout.session.expired
    const reg = await waitFor("the hold to be released (checkout.session.expired webhook)", async () => {
      const r = await ctx.db.get(REGISTRATIONS, ctx.lastSpot.registrationId);
      return r?.status === "expired" ? r : null;
    });
    assert.equal(reg.releaseReason, "checkout.session.expired");
    assert.deepEqual(await counter(), { held: 0, paid: 1 });
    const avail = await availability();
    assert.equal(avail.body.left, 1);
    assert.equal(avail.body.onSale, true);
  });

  test("R5.8 replaying a processed webhook changes nothing (duplicate: true)", { skip: prOnly }, async (tt) => {
    assert.ok(ctx.paid?.registrationId, "needs R5.4");
    const event = ctx.paid.fallback
      ? ctx.paid.event
      : await waitFor("the real checkout.session.completed event", () =>
          findSessionEvent(ctx.stripe, { type: "checkout.session.completed", sessionId: ctx.paid.sessionId, account: ctx.account }),
        { timeoutMs: 30000 });
    link(tt, "replayed event", event.id);
    const res = await replayEvent(event, { secret: ctx.whsec, url: `${ctx.eventsUrl}/v1/webhooks/stripe`, account: ctx.account });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.duplicate, true, `expected duplicate: true, got ${JSON.stringify(res.body)}`);
    assert.deepEqual(await counter(), { held: 0, paid: 1 });
    const reg = await ctx.db.get(REGISTRATIONS, ctx.paid.registrationId);
    assert.equal(reg.status, "paid");
    if (ctx.confirmationSentAt) assert.equal(reg.confirmationSentAt, ctx.confirmationSentAt, "the confirmation must not be sent again");
  });
});
