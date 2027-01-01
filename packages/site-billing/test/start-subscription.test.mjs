import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// The admin's "Start subscription" (lib/start-subscription.js) against a fake Stripe and a fake site-mail.

const require = createRequire(import.meta.url);
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const { mergeClients } = await import(new URL("../../../scripts/billing/merge-private-clients.mjs", import.meta.url));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-start-"));
const merged = JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8"));
merged.product.stripePriceId = "price_20";
merged.sites.find((s) => s.id === "room01890").stripePriceId = "price_40";
mergeClients(merged, {
  "nicole-levin": { stripeCustomerId: "cus_SECRETnl" },
  "a-new-day-coaching": { stripeCustomerId: "cus_SECRETandc", subscriptionStartsAt: "2027-02-01" },
});
fs.writeFileSync(path.join(tmp, "sites.json"), JSON.stringify(merged));
process.env.SITE_BILLING_CATALOG_PATH = path.join(tmp, "sites.json");
process.env.SITE_BILLING_STATE_DIR = path.join(tmp, "state");
process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH = path.join(tmp, "traefik", "billing-blocks.yml");
delete process.env.SITE_BILLING_READ_ONLY;

const directory = require("../lib/stripe-directory.js");
const start = require("../lib/start-subscription.js");

const NOW = Date.parse("2026-12-08T12:00:00Z");
const ENV = { SITE_MAIL_API_KEY: "mail-key", SITE_MAIL_URL: "https://mail.test", STRIPE_SECRET_KEY: "sk_live_x" };

function fakeStripe({ customers = [], subscriptions = [], livemode = true } = {}) {
  const db = { customers: structuredClone(customers), subscriptions: structuredClone(subscriptions) };
  const calls = [];
  const byKey = new Map();
  return {
    db,
    calls,
    customers: {
      list: async (p) => {
        calls.push(["customers.list", p]);
        return { data: db.customers.filter((c) => c.email === p.email), has_more: false };
      },
      retrieve: async (id) => db.customers.find((c) => c.id === id) || { id, deleted: true },
      create: async (p, opts) => {
        calls.push(["customers.create", p, opts]);
        if (byKey.has(opts?.idempotencyKey)) return byKey.get(opts.idempotencyKey);
        const c = { id: `cus_new${db.customers.length}`, created: 2_000_000_000, ...p };
        db.customers.push(c);
        byKey.set(opts?.idempotencyKey, c);
        return c;
      },
    },
    subscriptions: {
      list: async (p) => ({
        data: db.subscriptions.map((s) => ({ ...s, customer: (p.expand || []).length ? db.customers.find((c) => c.id === s.customer) || s.customer : s.customer })),
        has_more: false,
      }),
      create: async (p, opts) => {
        calls.push(["subscriptions.create", p, opts]);
        if (byKey.has(opts?.idempotencyKey)) return byKey.get(opts.idempotencyKey);
        const trial = Boolean(p.trial_end);
        const sub = {
          id: `sub_new${db.subscriptions.length}`,
          customer: p.customer,
          status: trial ? "trialing" : "active",
          livemode,
          created: 2_100_000_000,
          metadata: p.metadata,
          items: { data: p.items.map((i) => ({ price: { id: i.price, unit_amount: 2000, currency: "usd", recurring: { interval: "month" } } })) },
        };
        db.subscriptions.push(sub);
        const out = { ...sub, latest_invoice: { id: "in_1", livemode, status: trial ? "paid" : "draft", amount_due: trial ? 0 : 2000, hosted_invoice_url: trial ? "https://invoice.stripe.com/i/trial" : null } };
        byKey.set(opts?.idempotencyKey, out);
        return out;
      },
    },
    invoices: {
      finalizeInvoice: async (id) => {
        calls.push(["invoices.finalizeInvoice", id]);
        return { id, livemode, status: "open", amount_due: 2000, due_date: Math.floor(NOW / 1000) + 7 * 86400, hosted_invoice_url: "https://invoice.stripe.com/i/pay" };
      },
      sendInvoice: async () => assert.fail("never ask Stripe to send its own invoice email"),
    },
  };
}

function fakeMail({ fail = false } = {}) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return fail ? new Response("down", { status: 502 }) : new Response("{}", { status: 200 });
  };
  return { sent, fetchImpl };
}

function fresh() {
  directory.resetForTests();
  fs.rmSync(directory.directoryPath(), { force: true });
}

const statusOf = async (p) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return e.statusCode;
  }
};

test("plan first: the customer it will use, the price, and the exact email; nothing written or sent", async () => {
  fresh();
  const stripe = fakeStripe({ customers: [{ id: "cus_SECRETnl", email: "nicole@example.com", name: "Nicole", created: 1 }] });
  const mail = fakeMail();
  const r = await start.startSubscription({ site: "nicole-levin", email: " Nicole@Example.com " }, { stripe, now: NOW, env: ENV, fetchImpl: mail.fetchImpl });
  assert.equal(r.needsConfirm, true);
  const { plan } = r;
  assert.deepEqual(plan.customer, { id: "cus_SECRETnl", email: "nicole@example.com", name: "Nicole" });
  assert.deepEqual(plan.price, { id: "price_20", name: "Standard web hosting", monthlyUsd: 20 });
  assert.equal(plan.daysUntilDue, 7);
  assert.equal(plan.trialEnd, null);
  assert.equal(plan.mail.to, "nicole@example.com");
  assert.equal(plan.mail.cc, "joe@joed.dev,billing@joed.dev");
  assert.equal(plan.mail.replyTo, "joe@joed.dev");
  assert.equal(plan.mail.subject, "Hosting for Nicole Levin: invoice for $20.00");
  assert.match(plan.mail.text, /first invoice for hosting Nicole Levin \(nicolelevin\.org\): \$20\.00 a month, due December 15, 2026/);
  assert.match(plan.mail.text, /Pay it here: \[the Stripe payment link/);
  assert.match(plan.mail.text, /Thanks,\nJoe$/);
  assert.match(plan.summary, /existing Stripe customer Nicole <nicole@example.com>/);
  assert.equal(plan.params, undefined, "internal params stay on the server");
  assert.equal(stripe.calls.filter(([n]) => /create|finalize/.test(n)).length, 0);
  assert.equal(mail.sent.length, 0);
});

test("confirm: send_invoice subscription linked to the site and riders, invoice finalized, our email with Cc, Dashboard links", async () => {
  fresh();
  const stripe = fakeStripe();
  const mail = fakeMail();
  const r = await start.startSubscription({ site: "nicole-levin", email: "nicole@example.com", confirm: true }, { stripe, now: NOW, env: ENV, fetchImpl: mail.fetchImpl });

  const [, cust, custOpts] = stripe.calls.find(([n]) => n === "customers.create");
  assert.deepEqual(cust, { email: "nicole@example.com", name: "Nicole Levin", metadata: { wlSiteId: "nicole-levin" } });
  assert.match(custOpts.idempotencyKey, /^wl-admin-start-customer:nicole-levin:nicole@example.com:/);

  const [, params, opts] = stripe.calls.find(([n]) => n === "subscriptions.create");
  assert.deepEqual(params, {
    customer: r.customer.id,
    items: [{ price: "price_20" }],
    collection_method: "send_invoice",
    days_until_due: 7,
    metadata: { wlSiteId: "nicole-levin", site_ids: "nicole-levin" },
    payment_settings: { save_default_payment_method: "on_subscription" },
    expand: ["latest_invoice"],
  });
  assert.match(opts.idempotencyKey, /^wl-admin-start:nicole-levin:nicole@example.com:/);
  assert.ok(stripe.calls.some(([n, id]) => n === "invoices.finalizeInvoice" && id === "in_1"));

  assert.equal(mail.sent.length, 1);
  const { url, auth, body } = mail.sent[0];
  assert.equal(url, "https://mail.test/v1/send");
  assert.equal(auth, "Bearer mail-key");
  assert.equal(body.site, "billing");
  assert.equal(body.to, "nicole@example.com");
  assert.equal(body.cc, "joe@joed.dev,billing@joed.dev");
  assert.match(body.text, /Pay it here: https:\/\/invoice\.stripe\.com\/i\/pay/);
  assert.match(body.html, /<a href="https:\/\/invoice\.stripe\.com\/i\/pay">/);
  assert.match(body.text, /Paying it saves your card, and each month after that is charged to it automatically/);
  assert.equal(require("../lib/invoice-emails.js").claim("in_1", "webhook"), false, "the Start flow claimed its invoice, so the webhook won't email it");

  assert.equal(r.mailed, true);
  assert.equal(r.subscription.dashboardUrl, `https://dashboard.stripe.com/subscriptions/${r.subscription.id}`);
  assert.equal(r.invoice.dashboardUrl, "https://dashboard.stripe.com/invoices/in_1");
  assert.equal(r.invoice.hostedUrl, "https://invoice.stripe.com/i/pay");

  const linked = directory.snapshot().bySite["nicole-levin"];
  assert.equal(linked.subscriptionId, r.subscription.id, "the directory is refreshed: the row shows as linked");
  assert.equal(await statusOf(start.startSubscription({ site: "nicole-levin", email: "nicole@example.com", confirm: true }, { stripe, now: NOW, env: ENV, fetchImpl: mail.fetchImpl })), 409, "already linked to a live subscription");
});

test("room01890 starts at its own $40: the plan, the subscription and the email", async () => {
  fresh();
  const stripe = fakeStripe();
  const mail = fakeMail();
  const input = { site: "room01890", email: "client@example.com" };
  const ctx = { stripe, now: NOW, env: ENV, fetchImpl: mail.fetchImpl };
  const { plan } = await start.startSubscription(input, ctx);
  assert.deepEqual(plan.price, { id: "price_40", name: "Standard web hosting", monthlyUsd: 40 });
  assert.match(plan.summary, /\(\$40\.00\/month\) for room01890/);
  await start.startSubscription({ ...input, confirm: true }, ctx);
  const [, params] = stripe.calls.find(([n]) => n === "subscriptions.create");
  assert.deepEqual(params.items, [{ price: "price_40" }]);
  assert.equal(mail.sent[0].body.subject, "Hosting for Room 01890: invoice for $40.00");
  assert.match(mail.sent[0].body.text, /\$40\.00 a month/);
});

test("a double click is one subscription: same idempotency keys within ten minutes", async () => {
  fresh();
  const stripe = fakeStripe();
  const mail = fakeMail();
  const input = { site: "nicole-levin", email: "nicole@example.com", confirm: true };
  const ctx = { stripe, now: NOW, env: ENV, fetchImpl: mail.fetchImpl };
  const [a, b] = await Promise.all([start.startSubscription(input, ctx), start.startSubscription(input, ctx)]);
  assert.equal(a.subscription.id, b.subscription.id);
  assert.equal(stripe.db.subscriptions.length, 1);
  const keys = stripe.calls.filter(([n]) => n === "subscriptions.create").map(([, , o]) => o.idempotencyKey);
  assert.equal(new Set(keys).size, 1);
});

test("trial: subscriptionStartsAt becomes trial_end; riders are in site_ids; a 'starts on' email instead of an invoice", async () => {
  fresh();
  const stripe = fakeStripe({ livemode: false });
  const mail = fakeMail();
  const r = await start.startSubscription(
    { site: "a-new-day-coaching", email: "rachel@example.com", confirm: true },
    { stripe, now: NOW, env: { ...ENV, STRIPE_SECRET_KEY: "sk_test_x" }, fetchImpl: mail.fetchImpl },
  );
  const [, params] = stripe.calls.find(([n]) => n === "subscriptions.create");
  assert.equal(params.trial_end, Date.parse("2027-02-01") / 1000);
  assert.deepEqual(params.metadata, { wlSiteId: "a-new-day-coaching", site_ids: "a-new-day-coaching,a-new-day-coaching-crm" });
  assert.ok(!stripe.calls.some(([n]) => n === "invoices.finalizeInvoice"));
  const { body } = mail.sent[0];
  assert.equal(body.cc, "joe@joed.dev,billing@joed.dev");
  assert.match(body.subject, /^Hosting for A New Day Coaching \(marketing\) starts /);
  assert.match(body.text, /Nothing is due before then/);
  assert.doesNotMatch(body.text, /Pay it here/);
  assert.equal(r.subscription.dashboardUrl, `https://dashboard.stripe.com/test/subscriptions/${r.subscription.id}`, "test mode gets /test/");
  assert.equal(r.invoice.dashboardUrl, "https://dashboard.stripe.com/test/invoices/in_1");
});

test("refusals: read-only, no site-mail, riders, exempt, bad email; nothing created", async () => {
  fresh();
  const stripe = fakeStripe();
  const mail = fakeMail();
  const run = (input, env = ENV) => statusOf(start.startSubscription({ ...input, confirm: true }, { stripe, now: NOW, env, fetchImpl: mail.fetchImpl }));
  assert.equal(await run({ site: "nicole-levin", email: "n@example.com" }, { ...ENV, SITE_BILLING_READ_ONLY: "true" }), 409);
  assert.equal(await run({ site: "nicole-levin", email: "n@example.com" }, { STRIPE_SECRET_KEY: "sk_live_x" }), 503, "no site-mail: refused before any subscription");
  assert.equal(await run({ site: "a-new-day-coaching-crm", email: "n@example.com" }), 409);
  assert.equal(await run({ site: "talk-about-dreams", email: "n@example.com" }), 409);
  assert.equal(await run({ site: "nope", email: "n@example.com" }), 404);
  assert.equal(await run({ site: "nicole-levin", email: "not-an-email" }), 400);
  assert.equal(stripe.calls.filter(([n]) => /create/.test(n)).length, 0);
  assert.equal(mail.sent.length, 0);
});

test("a failed email after the subscription exists says so, with the payment link to forward", async () => {
  fresh();
  const stripe = fakeStripe();
  const mail = fakeMail({ fail: true });
  const r = await start.startSubscription({ site: "nicole-levin", email: "nicole@example.com", confirm: true }, { stripe, now: NOW, env: ENV, fetchImpl: mail.fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.mailed, false);
  assert.match(r.mailError, /subscription exists, but the email to nicole@example.com failed .*Forward them the payment link: https:\/\/invoice\.stripe\.com\/i\/pay/);
  assert.equal(stripe.db.subscriptions.length, 1);
});
