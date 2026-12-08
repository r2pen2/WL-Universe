import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Late-payment notices (lib/notices.js): Joe approves every client email. Fake time, a fake mail sender
// and a fake Stripe.

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "../../..");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-07-01T16:00:00.000Z"); // Wednesday, noon Eastern
const JOE = "joedobbelaar@gmail.com";

function clearModules() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}site-billing${path.sep}`)) delete require.cache[key];
  }
}

/** A temp state dir and a catalog copy with per-site overrides. */
async function withEnv(overrides, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-notices-"));
  const prev = { ...process.env };
  const catalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8"));
  catalog.sites = catalog.sites.map((s) => (overrides[s.id] ? { ...s, ...overrides[s.id] } : s));
  fs.writeFileSync(path.join(tmp, "sites.json"), JSON.stringify(catalog));
  process.env.SITE_BILLING_STATE_DIR = path.join(tmp, "state");
  process.env.SITE_BILLING_CATALOG_PATH = path.join(tmp, "sites.json");
  process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH = path.join(tmp, "traefik", "billing-blocks.yml");
  process.env.SITE_BILLING_API_KEY = "test-key";
  process.env.SITE_BILLING_PUBLIC_URL = "https://billing.example";
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.SITE_MAIL_API_KEY;
  delete process.env.SITE_BILLING_READ_ONLY;
  delete process.env.BILLING_NOTICES_ENABLED;
  clearModules();
  try {
    return await fn({ tmp, load });
  } finally {
    process.env = prev;
    clearModules();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Fresh modules, as after a restart (state comes back from the file only). */
function load() {
  clearModules();
  return {
    notices: require("../lib/notices.js"),
    entitlement: require("../lib/entitlement.js"),
    enforcer: require("../lib/enforcer.js"),
    webhooks: require("../lib/webhooks.js"),
    cardLink: require("../lib/card-link.js"),
    noticesAdmin: require("../lib/notices-admin.js"),
  };
}

const fakeStripe = { customers: { async retrieve(id) { return { id, email: `${id}@client.example` }; } } };

function mailbox() {
  const sent = [];
  return { sent, send: async (mail) => { sent.push(mail); } };
}

const at = (ms) => new Date(T0 + ms);
const toClient = (mails) => mails.filter((m) => m.to !== JOE);

/** One scheduled round at T0+ms: enforce, then the notice check. Returns the mails it sent. */
async function tick(m, box, ms, extra = {}) {
  const before = box.sent.length;
  m.enforcer.enforceAll(at(ms));
  await m.notices.checkNotices({ now: at(ms), send: box.send, stripe: fakeStripe, ...extra });
  return box.sent.slice(before);
}

async function decide(m, box, ms, kind, site, action = "approve") {
  const before = box.sent.length;
  const result = await m.notices.decide({ kind, site, action, by: "joe@example.com" }, { now: at(ms), send: box.send, stripe: fakeStripe });
  return { result, mails: box.sent.slice(before) };
}

const entitlementAt = (m, id, ms) => {
  m.enforcer.enforceAll(at(ms));
  return m.entitlement.readState().sites[id].entitlement;
};

const BTB = { "beyond-the-bell": { stripeCustomerId: "cus_btb", stripeSubscriptionId: "sub_btb" } };

test("nothing reaches the client without approval; Joe is asked once; no pause while unwarned", async () => {
  await withEnv(BTB, async ({ load }) => {
    let m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));

    let mails = await tick(m, box, HOUR);
    assert.equal(toClient(mails).length, 0);
    assert.equal(mails.length, 1);
    assert.equal(mails[0].to, JOE);
    assert.equal(mails[0].subject, "[Billing] Approve: payment failed email to cus_btb@client.example for Beyond the Bell");
    assert.match(mails[0].text, /https:\/\/billing\.example\/admin\/notices/);
    assert.match(mails[0].text, /didn't go through/);

    // Not again, not after a restart, and the site isn't paused or stopped while the warning waits.
    m = load();
    for (const day of [1, 5, 8, 15, 30]) {
      mails = await tick(m, box, day * DAY);
      assert.equal(mails.length, 0, `day ${day}`);
    }
    assert.equal(entitlementAt(m, "beyond-the-bell", 30 * DAY), "grace");

    // The page shows it rendered now: pause date 7 days from now (later than the normal day 7).
    const list = await m.notices.listNotices({ now: at(30 * DAY), stripe: fakeStripe });
    assert.equal(list.pending.length, 1);
    assert.equal(list.pending[0].kind, "grace");
    assert.equal(list.pending[0].pauseAt, at(37 * DAY).toISOString());
    assert.match(list.pending[0].text, /Friday, August 7/);
  });
});

test("approval sends once, dated when sent; the pause honours sent + 7 days; the hard stop waits for the paused email", async () => {
  await withEnv(BTB, async ({ load }) => {
    let m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    await tick(m, box, HOUR);

    // Joe approves on day 3: pause = max(day 7, day 3 + 7) = day 10, Saturday July 11.
    const { mails } = await decide(m, box, 3 * DAY, "grace", "beyond-the-bell");
    assert.equal(mails.length, 1);
    const [grace] = mails;
    assert.equal(grace.to, "cus_btb@client.example");
    assert.equal(grace.cc, JOE);
    assert.equal(grace.replyTo, "joe@joed.dev");
    assert.match(grace.text, /by Saturday, July 11/);
    assert.match(grace.text, /https:\/\/billing\.example\/card\/beyond-the-bell\/[0-9a-f]{32}/);
    assert.match(grace.text, /\nJoe$/);
    await assert.rejects(decide(m, box, 3 * DAY + 1, "grace", "beyond-the-bell"), (e) => e.statusCode === 404);

    m = load();
    assert.equal(entitlementAt(m, "beyond-the-bell", 9 * DAY), "grace", "not on the normal day 7");
    // Day 8 = 2 days before the pause: the reminder is queued (Joe asked), Joe's own note goes straight.
    let round = await tick(m, box, 8 * DAY);
    assert.deepEqual(round.map((x) => x.subject).sort(), [
      "[Billing] Approve: pause reminder email to cus_btb@client.example for Beyond the Bell",
      "[Billing] Beyond the Bell will be paused on Saturday, July 11",
    ]);
    const reminder = await decide(m, box, 8 * DAY + HOUR, "reminder", "beyond-the-bell");
    assert.equal(reminder.mails[0].subject, "Reminder: Beyond the Bell will be paused on Saturday, July 11");

    assert.equal(entitlementAt(m, "beyond-the-bell", 10 * DAY + HOUR), "soft_blocked");
    round = await tick(m, box, 10 * DAY + HOUR);
    assert.deepEqual(round.map((x) => x.subject).sort(), [
      "[Billing] Approve: paused email to cus_btb@client.example for Beyond the Bell",
      "[Billing] Beyond the Bell paused",
    ]);
    // Not stopped on the normal day 14, or ever, until the paused email goes out.
    assert.equal(entitlementAt(m, "beyond-the-bell", 20 * DAY), "soft_blocked");
    const paused = await decide(m, box, 20 * DAY, "paused", "beyond-the-bell");
    assert.equal(paused.mails[0].subject, "Beyond the Bell is paused");
    assert.equal(entitlementAt(m, "beyond-the-bell", 27 * DAY - 1), "soft_blocked");
    assert.equal(entitlementAt(m, "beyond-the-bell", 27 * DAY), "suspended");

    // Paid: a "you're back" note is queued for approval.
    m.entitlement.applyStripeStatus("beyond-the-bell", "active", "invoice.paid", at(28 * DAY));
    round = await tick(m, box, 28 * DAY + HOUR);
    assert.equal(toClient(round).length, 0);
    assert.match(round[0].subject, /Approve: you're back email/);
    const back = await decide(m, box, 28 * DAY + 2 * HOUR, "recovered", "beyond-the-bell");
    assert.equal(back.mails[0].subject, "Thanks, Beyond the Bell is all set");

    // A later failure is a new incident: it starts again from the first email.
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(40 * DAY));
    round = await tick(m, box, 40 * DAY + HOUR);
    assert.match(round[0].subject, /Approve: payment failed email/);
    const list = await m.notices.listNotices({ now: at(40 * DAY + HOUR), stripe: fakeStripe });
    assert.deepEqual(list.pending.map((p) => p.kind), ["grace"]);
    assert.ok(list.recent.some((r) => r.kind === "recovered" && r.status === "sent"), "history kept");
    assert.equal(toClient(box.sent).length, 4, "only the four approved emails reached the client");
  });
});

test("skip: no email, and a site whose warnings are skipped isn't paused", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    await tick(m, box, HOUR);
    await decide(m, box, 2 * HOUR, "grace", "beyond-the-bell", "skip");
    // The reminder comes due at the usual time (day 5) as the next chance to warn; skip that too.
    let round = await tick(m, box, 4 * DAY);
    assert.equal(round.length, 0);
    round = await tick(m, box, 5 * DAY);
    assert.match(round[0].subject, /Approve: pause reminder/);
    await decide(m, box, 5 * DAY + HOUR, "reminder", "beyond-the-bell", "skip");
    for (const day of [8, 20, 40]) assert.equal((await tick(m, box, day * DAY)).length, 0);
    assert.equal(entitlementAt(m, "beyond-the-bell", 40 * DAY), "grace");
    assert.equal(toClient(box.sent).length, 0);
    const list = await m.notices.listNotices({ now: at(40 * DAY) });
    assert.deepEqual(list.recent.filter((r) => r.status === "skipped").map((r) => r.kind).sort(), ["grace", "reminder"]);
  });
});

test("a skipped first email, then an approved reminder: pause at least 7 days after the reminder", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    await tick(m, box, HOUR);
    await decide(m, box, 2 * HOUR, "grace", "beyond-the-bell", "skip");
    await tick(m, box, 5 * DAY);
    const { mails } = await decide(m, box, 6 * DAY, "reminder", "beyond-the-bell");
    assert.match(mails[0].subject, /paused on Tuesday, July 14/); // day 13
    assert.equal(entitlementAt(m, "beyond-the-bell", 13 * DAY - 1), "grace");
    assert.equal(entitlementAt(m, "beyond-the-bell", 13 * DAY), "soft_blocked");
  });
});

test("moot notices are dropped: payment clears while one waits", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    await tick(m, box, HOUR);
    m.entitlement.applyStripeStatus("beyond-the-bell", "active", "invoice.paid", at(DAY));
    // Approving now refuses and drops it.
    await assert.rejects(decide(m, box, DAY + HOUR, "grace", "beyond-the-bell"), (e) => e.statusCode === 409);
    assert.equal(toClient(box.sent).length, 0);

    // Second incident: warned, reminder waiting, then paid. The check drops the reminder by itself and
    // queues "you're back" (the client did hear from us).
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(10 * DAY));
    await tick(m, box, 10 * DAY + HOUR);
    await decide(m, box, 10 * DAY + 2 * HOUR, "grace", "beyond-the-bell");
    await tick(m, box, 15 * DAY + 3 * HOUR);
    m.entitlement.applyStripeStatus("beyond-the-bell", "active", "invoice.paid", at(16 * DAY));
    await tick(m, box, 16 * DAY + HOUR);
    const list = await m.notices.listNotices({ now: at(16 * DAY + HOUR) });
    assert.deepEqual(list.pending.map((p) => p.kind), ["recovered"]);
    assert.ok(list.recent.some((r) => r.kind === "reminder" && r.status === "dropped"));
    assert.ok(list.recent.some((r) => r.kind === "grace" && r.status === "dropped"), "the first incident's too");
  });
});

test("read-only: nothing queued, sent or recorded, and decisions are refused", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    process.env.SITE_BILLING_READ_ONLY = "true";
    const ro = await m.notices.checkNotices({ now: at(HOUR), send: box.send, stripe: fakeStripe });
    assert.equal(ro.dryRun, true);
    assert.equal(ro.reason, "read-only");
    assert.deepEqual(ro.wouldQueue, [{ site: "beyond-the-bell", kind: "grace" }]);
    assert.equal(box.sent.length, 0);
    assert.equal(m.entitlement.readState().sites["beyond-the-bell"].notices, undefined);
    await assert.rejects(decide(m, box, HOUR, "grace", "beyond-the-bell"), (e) => e.statusCode === 409);
    const list = await m.notices.listNotices({ now: at(HOUR) });
    assert.equal(list.readOnly, true);

    delete process.env.SITE_BILLING_READ_ONLY;
    const preview = await m.notices.checkNotices({ now: at(HOUR), dryRun: true });
    assert.equal(preview.reason, "preview");
    assert.equal(m.entitlement.readState().sites["beyond-the-bell"].notices, undefined);
  });
});

test("a failed send stays pending; a send cut off mid-way is never repeated", async () => {
  await withEnv(BTB, async ({ load }) => {
    let m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    await tick(m, box, HOUR);
    await assert.rejects(
      m.notices.decide({ kind: "grace", site: "beyond-the-bell", action: "approve" }, { now: at(2 * HOUR), stripe: fakeStripe, send: async () => { throw new Error("site-mail 502"); } }),
      (e) => e.statusCode === 502,
    );
    assert.equal(m.entitlement.readState().sites["beyond-the-bell"].notices.items.grace.status, "pending");
    assert.equal(m.entitlement.readState().sites["beyond-the-bell"].notices.warnedAt, null);

    // Crash between marking and sending: "sending" survives the restart; nothing is sent again.
    m.entitlement.updateSiteState("beyond-the-bell", (e) => {
      e.notices.items.grace.status = "sending";
      return e;
    });
    m = load();
    assert.equal((await tick(m, box, 3 * HOUR)).length, 0);
    await assert.rejects(decide(m, box, 3 * HOUR, "grace", "beyond-the-bell"), (e) => e.statusCode === 404);
  });
});

test("exempt sites, riders and sites with no subscription are never notified or paused", async () => {
  await withEnv(
    {
      "talk-about-dreams": { stripeCustomerId: "cus_tad", stripeSubscriptionId: "sub_tad" },
      "a-new-day-coaching": { stripeCustomerId: "cus_andc", stripeSubscriptionId: "sub_andc" },
      "nicole-levin": { stripeCustomerId: "cus_nl" },
      "you-can-do-it-gardening": { stripeCustomerId: "cus_ycdig" },
    },
    async ({ load }) => {
      const m = load();
      const box = mailbox();
      m.entitlement.applyStripeStatus("talk-about-dreams", "past_due", "invoice.payment_failed", at(0));
      m.entitlement.applyStripeStatus("a-new-day-coaching", "past_due", "invoice.payment_failed", at(0));
      m.entitlement.applyStripeStatus("a-new-day-coaching-crm", "past_due", "invoice.payment_failed", at(0));
      const ignored = await m.webhooks.handleStripeEvent({
        type: "invoice.payment_failed",
        data: { object: { id: "in_nl", customer: "cus_nl", subscription: null, billing_reason: "manual" } },
      });
      assert.equal(ignored.ignored, true);
      m.entitlement.applyStripeStatus("you-can-do-it-gardening", "incomplete_expired", "customer.subscription.updated", at(0));

      await tick(m, box, HOUR);
      const { mails } = await decide(m, box, 2 * HOUR, "grace", "a-new-day-coaching");
      assert.match(mails[0].text, /Bluprint CRM/, "the rider is named in its parent's email");
      for (const day of [5, 8, 20]) await tick(m, box, day * DAY);

      const state = m.entitlement.readState().sites;
      for (const id of ["talk-about-dreams", "nicole-levin", "you-can-do-it-gardening", "joe-dobbelaar", "wl-admin-portal"]) {
        assert.equal(state[id].entitlement, "active", `${id} stays up`);
        assert.equal(state[id].notices, undefined, `${id} has no notices`);
      }
      assert.deepEqual(state["a-new-day-coaching-crm"].notices.items, {}, "no emails of its own");
      assert.ok(state["a-new-day-coaching-crm"].notices.warnedAt, "shares its parent's warning");
      assert.equal(state["a-new-day-coaching-crm"].entitlement, "soft_blocked", "paused with its parent");
      for (const mail of box.sent) assert.match(mail.subject, /A New Day Coaching/);
    },
  );
});

test("sites on one Stripe customer share one email and one approval", async () => {
  await withEnv(
    {
      "boston-mixtape": { stripeCustomerId: "cus_fam", stripeSubscriptionId: "sub_fam" },
      "nicole-levin": { stripeCustomerId: "cus_fam", stripeSubscriptionId: "sub_fam" },
    },
    async ({ load }) => {
      const m = load();
      const box = mailbox();
      await m.webhooks.handleStripeEvent({ type: "invoice.payment_failed", data: { object: { id: "in_f", customer: "cus_fam", subscription: "sub_fam" } } });
      const round = await tick(m, box, HOUR);
      assert.equal(round.length, 1);
      const { mails } = await decide(m, box, 2 * HOUR, "grace", "boston-mixtape");
      assert.equal(mails.length, 1);
      assert.match(mails[0].subject, /Nicole Levin and Boston Mixtape|Boston Mixtape \/ Berach and Nicole Levin/);
      const state = m.entitlement.readState().sites;
      assert.ok(state["nicole-levin"].notices.warnedAt && state["boston-mixtape"].notices.warnedAt);
    },
  );
});

test("billingRequired with no subscription (never signed up, or cancelled) stays up and gets no email", async () => {
  await withEnv({}, async ({ load }) => {
    const m = load();
    const box = mailbox();
    assert.equal(m.entitlement.readState().sites["nicole-levin"].billingRequired, true);
    m.entitlement.applyStripeStatus("boston-mixtape", "canceled", "customer.subscription.deleted", at(0));
    for (const day of [0, 8, 30]) await tick(m, box, day * DAY);
    for (const s of Object.values(m.entitlement.readState().sites)) {
      assert.equal(s.entitlement, "active", s.id);
      assert.equal(s.composeDesired, "running", s.id);
    }
    assert.equal(box.sent.length, 0);
  });
});

test("a subscription Stripe cancels during an incident keeps the pause timers", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    await tick(m, box, HOUR);
    await decide(m, box, 2 * HOUR, "grace", "beyond-the-bell");
    m.entitlement.applyStripeStatus("beyond-the-bell", "canceled", "customer.subscription.deleted", at(3 * DAY));
    assert.equal(entitlementAt(m, "beyond-the-bell", 8 * DAY), "soft_blocked");
  });
});

test("approval page: SSO identity required, same-origin JSON posts, read-only refused", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    await tick(m, box, HOUR);
    const express = require("express");
    const app = express();
    app.use(express.json());
    m.noticesAdmin.attachNoticeRoutes(app, { now: () => at(2 * HOUR), send: box.send, stripe: fakeStripe });
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const who = { "X-Auth-Request-Email": "joe@example.com" };
    try {
      assert.equal((await fetch(`${base}/admin/notices/api/list`)).status, 404, "no identity");
      const page = await fetch(`${base}/admin/notices`, { headers: { ...who, Accept: "text/html" } });
      assert.match(await page.text(), /Billing emails to approve/);
      const list = await (await fetch(`${base}/admin/notices/api/list`, { headers: who })).json();
      assert.equal(list.pending[0].subject, "Your hosting payment for Beyond the Bell didn't go through");

      const post = (headers) =>
        fetch(`${base}/admin/notices/api/decide`, {
          method: "POST",
          headers: { ...who, "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ kind: "grace", site: "beyond-the-bell", action: "approve" }),
        });
      assert.equal((await post({ Origin: "https://evil.example" })).status, 400);
      process.env.SITE_BILLING_READ_ONLY = "true";
      assert.equal((await post({ Origin: base })).status, 409);
      delete process.env.SITE_BILLING_READ_ONLY;
      assert.equal(toClient(box.sent).length, 0);
      const ok = await post({ Origin: base });
      assert.equal(ok.status, 200);
      assert.equal(toClient(box.sent).length, 1);
      const rec = m.entitlement.readState().sites["beyond-the-bell"].notices.items.grace;
      assert.equal(rec.decidedBy, "joe@example.com");
    } finally {
      server.close();
    }
  });
});

test("card link: HMAC token, a fresh portal session per click", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const { cardToken, validCardToken, startCardUpdate } = m.cardLink;
    assert.equal(validCardToken("beyond-the-bell", cardToken("beyond-the-bell")), true);
    assert.equal(validCardToken("beyond-the-bell", cardToken("nicole-levin")), false);
    await assert.rejects(startCardUpdate("beyond-the-bell", "nope", { stripe: {} }), (e) => e.statusCode === 404);
    await assert.rejects(startCardUpdate("a-new-day-coaching-crm", cardToken("a-new-day-coaching-crm"), { stripe: {} }), (e) => e.statusCode === 404);
    let sessions = 0;
    const stripe = {
      billingPortal: {
        sessions: {
          async create({ customer, return_url }) {
            sessions += 1;
            assert.equal(customer, "cus_btb");
            assert.equal(return_url, "https://beyondthebelleducation.com/");
            return { url: `https://portal.example/${sessions}` };
          },
        },
      },
    };
    assert.equal((await startCardUpdate("beyond-the-bell", cardToken("beyond-the-bell"), { stripe })).redirect, "https://portal.example/1");
    assert.equal((await startCardUpdate("beyond-the-bell", cardToken("beyond-the-bell"), { stripe })).redirect, "https://portal.example/2");
  });
});
