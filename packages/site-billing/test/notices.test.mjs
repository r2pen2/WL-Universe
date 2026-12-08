import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Late-payment notices (lib/notices.js) with fake time, a fake mail sender and a fake Stripe.

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "../../..");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-07-01T12:00:00.000Z"); // a Wednesday; pause on Wednesday, July 8

function clearModules() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}site-billing${path.sep}`)) delete require.cache[key];
  }
}

/** A temp state dir and a catalog copy with per-site overrides; `fn` gets fresh modules. */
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
  };
}

const fakeStripe = {
  customers: {
    async retrieve(id) {
      return { id, email: `${id}@client.example` };
    },
  },
};

function mailbox() {
  const sent = [];
  const send = async (mail) => {
    sent.push(mail);
  };
  return { sent, send };
}

const at = (ms) => new Date(T0 + ms);

async function check(m, box, ms, extra = {}) {
  const before = box.sent.length;
  const result = await m.notices.checkNotices({ now: at(ms), send: box.send, stripe: fakeStripe, ...extra });
  return { result, mails: box.sent.slice(before) };
}

const BTB = { "beyond-the-bell": { stripeCustomerId: "cus_btb", stripeSubscriptionId: "sub_btb" } };

test("each notice fires once at the right time; restart doesn't resend; recovery; a fresh incident", async () => {
  await withEnv(BTB, async ({ load }) => {
    let m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));

    // Right away: the grace email, to the client, cc Joe, with the pause date and a card link.
    let { mails } = await check(m, box, HOUR);
    assert.equal(mails.length, 1);
    const [grace] = mails;
    assert.equal(grace.to, "cus_btb@client.example");
    assert.equal(grace.cc, "joedobbelaar@gmail.com");
    assert.equal(grace.replyTo, "joe@joed.dev");
    assert.match(grace.subject, /didn't go through/);
    assert.match(grace.text, /Wednesday, July 8/);
    assert.match(grace.text, /https:\/\/billing\.example\/card\/beyond-the-bell\/[0-9a-f]{32}/);
    assert.match(grace.text, /beyondthebelleducation\.com/);
    assert.match(grace.text, /\nJoe$/);

    // Not again, not even after a restart.
    ({ mails } = await check(m, box, 2 * HOUR));
    assert.equal(mails.length, 0);
    m = load();
    ({ mails } = await check(m, box, 3 * DAY));
    assert.equal(mails.length, 0);

    // 2 days before the pause: the client's reminder and Joe's note.
    ({ mails } = await check(m, box, 5 * DAY + HOUR));
    assert.deepEqual(mails.map((x) => x.subject).sort(), [
      "Reminder: Beyond the Bell will be paused on Wednesday, July 8",
      "[Billing] Beyond the Bell will be paused on Wednesday, July 8",
    ]);
    const joeNote = mails.find((x) => x.subject.startsWith("[Billing]"));
    assert.equal(joeNote.to, "joedobbelaar@gmail.com");
    assert.equal(joeNote.cc, undefined);
    assert.match(joeNote.text, /cus_btb@client\.example/);
    ({ mails } = await check(m, box, 6 * DAY));
    assert.equal(mails.length, 0);

    // Paused after 7 days: the client and Joe hear about it, once.
    m.enforcer.enforceAll(at(7 * DAY + HOUR));
    ({ mails } = await check(m, box, 7 * DAY + HOUR));
    assert.deepEqual(mails.map((x) => x.subject).sort(), ["Beyond the Bell is paused", "[Billing] Beyond the Bell paused"]);
    m = load();
    ({ mails } = await check(m, box, 15 * DAY)); // suspended now: no new notice
    assert.equal(mails.length, 0);
    assert.equal(m.entitlement.computeEntitlement(m.entitlement.readState().sites["beyond-the-bell"], "past_due", at(15 * DAY)).entitlement, "suspended");

    // The payment clears: "you're back", once.
    m.entitlement.applyStripeStatus("beyond-the-bell", "active", "invoice.paid", at(16 * DAY));
    ({ mails } = await check(m, box, 16 * DAY + HOUR));
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /all set/);
    assert.equal(mails[0].to, "cus_btb@client.example");
    m = load();
    ({ mails } = await check(m, box, 17 * DAY));
    assert.equal(mails.length, 0);

    // A new failure later is a new incident: it starts again from the grace email.
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(40 * DAY));
    ({ mails } = await check(m, box, 40 * DAY + HOUR));
    assert.equal(mails.length, 1);
    assert.match(mails[0].subject, /didn't go through/);
    assert.match(mails[0].text, /August 17/);
    assert.equal(box.sent.length, 7);
  });
});

test("a check that runs late doesn't send stale notices: grace stands in for the reminder; paused skips both", async () => {
  await withEnv(
    { ...BTB, "nicole-levin": { stripeCustomerId: "cus_nl", stripeSubscriptionId: "sub_nl" } },
    async ({ load }) => {
      const m = load();
      const box = mailbox();
      m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
      m.entitlement.applyStripeStatus("nicole-levin", "past_due", "invoice.payment_failed", at(0));
      // First check 6 days in, beyond-the-bell only (nicole-levin's status couldn't be read).
      let { mails } = await check(m, box, 6 * DAY, { skipSites: ["nicole-levin"] });
      assert.deepEqual(mails.map((x) => x.subject).sort(), [
        "Your hosting payment for Beyond the Bell didn't go through",
        "[Billing] Beyond the Bell will be paused on Wednesday, July 8",
      ]);
      ({ mails } = await check(m, box, 6 * DAY + HOUR, { skipSites: ["nicole-levin"] }));
      assert.equal(mails.length, 0, "the reminder was recorded as skipped");
      // nicole-levin's first check is after the pause: only the paused notices.
      ({ mails } = await check(m, box, 8 * DAY));
      // (beyond-the-bell is paused by then too: it had its grace email, so it gets the paused one.)
      assert.deepEqual(mails.map((x) => x.subject).sort(), [
        "Beyond the Bell is paused",
        "Nicole Levin is paused",
        "[Billing] Beyond the Bell paused",
        "[Billing] Nicole Levin paused",
      ]);
    },
  );
});

test("exempt sites, riders and sites with no subscription are never notified or paused", async () => {
  await withEnv(
    {
      "talk-about-dreams": { stripeCustomerId: "cus_tad", stripeSubscriptionId: "sub_tad" },
      "a-new-day-coaching": { stripeCustomerId: "cus_andc", stripeSubscriptionId: "sub_andc" },
      // Signed up nowhere yet: a Stripe customer (email assigned on the admin page) but no subscription.
      "nicole-levin": { stripeCustomerId: "cus_nl" },
      "you-can-do-it-gardening": { stripeCustomerId: "cus_ycdig" },
    },
    async ({ load }) => {
      const m = load();
      const box = mailbox();
      m.entitlement.applyStripeStatus("talk-about-dreams", "past_due", "invoice.payment_failed", at(0));
      m.entitlement.applyStripeStatus("a-new-day-coaching", "past_due", "invoice.payment_failed", at(0));
      m.entitlement.applyStripeStatus("a-new-day-coaching-crm", "past_due", "invoice.payment_failed", at(0));
      // A one-off invoice on the unsubscribed customer fails: ignored, no timer starts.
      const ignored = await m.webhooks.handleStripeEvent({
        type: "invoice.payment_failed",
        data: { object: { id: "in_nl", customer: "cus_nl", subscription: null, billing_reason: "manual" } },
      });
      assert.equal(ignored.ignored, true);
      // A checkout that never completed (first payment never made) isn't a late payment either.
      m.entitlement.applyStripeStatus("you-can-do-it-gardening", "incomplete_expired", "customer.subscription.updated", at(0));

      for (const day of [0, 5, 8, 20]) {
        m.enforcer.enforceAll(at(day * DAY + HOUR));
        await check(m, box, day * DAY + HOUR);
      }
      const state = m.entitlement.readState().sites;
      for (const id of ["talk-about-dreams", "nicole-levin", "you-can-do-it-gardening", "joe-dobbelaar", "wl-admin-portal"]) {
        assert.equal(state[id].entitlement, "active", `${id} stays up`);
        assert.equal(state[id].composeDesired, "running");
        assert.equal(state[id].notices, undefined, `${id} has no notices`);
      }
      // The rider is paused with its parent, but named in the parent's email instead of getting its own.
      assert.equal(state["a-new-day-coaching-crm"].entitlement, "suspended");
      assert.equal(state["a-new-day-coaching-crm"].notices, undefined);
      assert.ok(box.sent.length > 0);
      for (const mail of box.sent) {
        assert.ok(mail.to === "cus_andc@client.example" || mail.to === "joedobbelaar@gmail.com", mail.subject);
        assert.match(mail.subject, /A New Day Coaching/);
      }
      const grace = box.sent.find((x) => /didn't go through/.test(x.subject));
      assert.match(grace.text, /Bluprint CRM/);
      assert.equal(box.sent.filter((x) => /didn't go through/.test(x.subject)).length, 1);
    },
  );
});

test("sites on one Stripe customer get one email between them", async () => {
  await withEnv(
    {
      "boston-mixtape": { stripeCustomerId: "cus_fam", stripeSubscriptionId: "sub_fam" },
      "nicole-levin": { stripeCustomerId: "cus_fam", stripeSubscriptionId: "sub_fam" },
    },
    async ({ load }) => {
      const m = load();
      const box = mailbox();
      await m.webhooks.handleStripeEvent({
        type: "invoice.payment_failed",
        data: { object: { id: "in_f", customer: "cus_fam", subscription: "sub_fam" } },
      });
      const { mails } = await check(m, box, HOUR);
      assert.equal(mails.length, 1, JSON.stringify(mails.map((x) => [x.subject, x.to])));
      assert.match(mails[0].subject, /Nicole Levin and Boston Mixtape|Boston Mixtape \/ Berach and Nicole Levin/);
    },
  );
});

test("read-only mode and the preview send nothing and write nothing", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    const box = mailbox();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));

    const preview = await m.notices.checkNotices({ now: at(HOUR), dryRun: true, send: box.send, stripe: fakeStripe });
    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.notices.map((n) => n.kind), ["grace"]);
    assert.equal(preview.notices[0].to, "cus_btb@client.example");

    process.env.SITE_BILLING_READ_ONLY = "true";
    const ro = await m.notices.checkNotices({ now: at(8 * DAY), send: box.send, stripe: fakeStripe });
    assert.equal(ro.dryRun, true);
    assert.equal(ro.reason, "read-only");
    assert.deepEqual(ro.notices.map((n) => n.kind).sort(), ["joePaused", "paused"]);
    assert.equal(box.sent.length, 0);
    assert.equal(m.entitlement.readState().sites["beyond-the-bell"].notices, undefined);

    // Back to normal: the grace email was never recorded, so it's still due.
    delete process.env.SITE_BILLING_READ_ONLY;
    const { mails } = await check(m, box, HOUR);
    assert.equal(mails.length, 1);
  });
});

test("a failed send is retried next time; one cut off mid-send is never resent", async () => {
  await withEnv(BTB, async ({ load }) => {
    let m = load();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    const failing = await m.notices.checkNotices({
      now: at(HOUR),
      stripe: fakeStripe,
      send: async () => {
        throw new Error("site-mail 502");
      },
    });
    assert.equal(failing.notices[0].error, "site-mail 502");
    assert.equal(m.entitlement.readState().sites["beyond-the-bell"].notices.sent.grace, undefined);

    // Crash between marking and sending: the "sending" mark survives the restart, so no second email.
    m.entitlement.updateSiteState("beyond-the-bell", (e) => {
      e.notices = { incident: e.pastDueSince, sent: { grace: { at: at(2 * HOUR).toISOString(), status: "sending" } } };
      return e;
    });
    m = load();
    const box = mailbox();
    const { mails } = await check(m, box, 3 * HOUR);
    assert.equal(mails.length, 0);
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

test("billingRequired with no subscription (never signed up, or cancelled) stays up and gets no email", async () => {
  // The real catalog: every client site is billingRequired. No Stripe ids at all here.
  await withEnv({}, async ({ load }) => {
    const m = load();
    const box = mailbox();
    assert.equal(m.entitlement.readState().sites["nicole-levin"].billingRequired, true);
    // A cancelled subscription (or one left over from before enforcement was on) doesn't start an incident.
    m.entitlement.applyStripeStatus("boston-mixtape", "canceled", "customer.subscription.deleted", at(0));
    for (const day of [0, 8, 30]) {
      m.enforcer.enforceAll(at(day * DAY));
      await check(m, box, day * DAY);
    }
    for (const s of Object.values(m.entitlement.readState().sites)) {
      assert.equal(s.entitlement, "active", s.id);
      assert.equal(s.softBlocked, false, s.id);
      assert.equal(s.composeDesired, "running", s.id);
    }
    assert.equal(box.sent.length, 0);
  });
});

test("a subscription Stripe cancels during an incident keeps the pause timers", async () => {
  await withEnv(BTB, async ({ load }) => {
    const m = load();
    m.entitlement.applyStripeStatus("beyond-the-bell", "past_due", "invoice.payment_failed", at(0));
    m.entitlement.applyStripeStatus("beyond-the-bell", "canceled", "customer.subscription.deleted", at(3 * DAY));
    m.enforcer.enforceAll(at(8 * DAY));
    assert.equal(m.entitlement.readState().sites["beyond-the-bell"].entitlement, "soft_blocked");
  });
});
