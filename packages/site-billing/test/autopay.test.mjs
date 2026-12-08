import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// lib/autopay.js: invoice.paid switches our send_invoice subscriptions to autopay; invoice.finalized emails
// their invoices once. Fake Stripe, fake site-mail.

const require = createRequire(import.meta.url);
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-autopay-"));
const catalogJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8"));
catalogJson.product.stripePriceId = "price_20";
fs.writeFileSync(path.join(tmp, "sites.json"), JSON.stringify(catalogJson));
process.env.SITE_BILLING_CATALOG_PATH = path.join(tmp, "sites.json");
process.env.SITE_BILLING_STATE_DIR = path.join(tmp, "state");
process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH = path.join(tmp, "traefik", "billing-blocks.yml");
delete process.env.SITE_BILLING_READ_ONLY;
delete process.env.STRIPE_SECRET_KEY;

const autopay = require("../lib/autopay.js");
const start = require("../lib/start-subscription.js");
const invoiceEmails = require("../lib/invoice-emails.js");
const directory = require("../lib/stripe-directory.js");

const ENV = { SITE_MAIL_API_KEY: "mail-key", SITE_MAIL_URL: "https://mail.test", STRIPE_SECRET_KEY: "sk_live_x" };
const NOW = Date.parse("2026-12-08T12:00:00Z");

function fakeStripe({ subs = {}, pis = {}, pms = {}, customers = {} } = {}) {
  const calls = [];
  return {
    calls,
    subs,
    updates: () => calls.filter(([n]) => n === "subscriptions.update"),
    subscriptions: {
      retrieve: async (id) => structuredClone(subs[id]),
      update: async (id, p, opts) => {
        calls.push(["subscriptions.update", id, p, opts]);
        Object.assign(subs[id], p);
        return structuredClone(subs[id]);
      },
    },
    paymentIntents: { retrieve: async (id) => (calls.push(["paymentIntents.retrieve", id]), pis[id]) },
    paymentMethods: { retrieve: async (id) => (calls.push(["paymentMethods.retrieve", id]), pms[id]) },
    customers: { retrieve: async (id) => customers[id] },
  };
}

function fakeMail({ fail = false } = {}) {
  const sent = [];
  return {
    sent,
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return fail ? new Response("down", { status: 502 }) : new Response("{}", { status: 200 });
    },
  };
}

const ourSub = (extra = {}) => ({
  id: "sub_1",
  customer: "cus_1",
  status: "active",
  livemode: true,
  collection_method: "send_invoice",
  default_payment_method: null,
  metadata: { wlSiteId: "nicole-levin", site_ids: "nicole-levin" },
  ...extra,
});
const paid = (extra = {}) => ({ type: "invoice.paid", data: { object: { id: "in_paid", livemode: true, subscription: "sub_1", amount_paid: 2000, payment_intent: "pi_1", ...extra } } });

function fresh() {
  fs.rmSync(path.join(process.env.SITE_BILLING_STATE_DIR, "invoice-emails.json"), { force: true });
}

test("invoice.paid: Stripe already saved the card -> switch to charge_automatically; retries are no-ops", async () => {
  fresh();
  const stripe = fakeStripe({ subs: { sub_1: ourSub({ default_payment_method: "pm_saved" }) } });
  const mail = fakeMail();
  const deps = { stripe, env: ENV, fetchImpl: mail.fetchImpl };
  const r = await autopay.handleEvent(paid(), deps);
  assert.deepEqual(r, { autopay: true, paymentMethod: "pm_saved" });
  const [[, id, params, opts]] = stripe.updates();
  assert.equal(id, "sub_1");
  assert.deepEqual(params, { collection_method: "charge_automatically" });
  assert.equal(opts.idempotencyKey, "wl-autopay:sub_1:in_paid");

  const again = await autopay.handleEvent(paid(), deps);
  assert.deepEqual(again, { skipped: "already charge_automatically" });
  assert.equal(stripe.updates().length, 1);
  assert.equal(mail.sent.length, 0);
});

test("invoice.paid: no default yet -> the card the invoice was paid with (saved to the customer) becomes the default", async () => {
  fresh();
  const stripe = fakeStripe({
    subs: { sub_1: ourSub() },
    pis: { pi_1: { id: "pi_1", payment_method: "pm_card" } },
    pms: { pm_card: { id: "pm_card", type: "card", customer: "cus_1" } },
  });
  const r = await autopay.handleEvent(paid(), { stripe, env: ENV, fetchImpl: fakeMail().fetchImpl });
  assert.equal(r.autopay, true);
  assert.deepEqual(stripe.updates()[0][2], { collection_method: "charge_automatically", default_payment_method: "pm_card" });
});

test("invoice.paid without a reusable card: stays send_invoice and Joe gets one note (not on retries)", async () => {
  fresh();
  for (const [label, pms] of [
    ["not saved to the customer", { pm_card: { id: "pm_card", type: "card", customer: null } }],
    ["bank transfer", { pm_card: { id: "pm_card", type: "customer_balance", customer: "cus_1" } }],
  ]) {
    fresh();
    const stripe = fakeStripe({ subs: { sub_1: ourSub() }, pis: { pi_1: { id: "pi_1", payment_method: "pm_card" } }, pms });
    const mail = fakeMail();
    const deps = { stripe, env: ENV, fetchImpl: mail.fetchImpl };
    const r = await autopay.handleEvent(paid(), deps);
    assert.deepEqual(r, { autopay: false, noted: true }, label);
    await autopay.handleEvent(paid(), deps);
    assert.equal(stripe.updates().length, 0, label);
    assert.equal(mail.sent.length, 1, `${label}: one note across retries`);
    const [note] = mail.sent;
    assert.equal(note.to, "joe@joed.dev");
    assert.equal(note.cc, "billing@joed.dev");
    assert.equal(note.subject, "[Billing] Nicole Levin paid but no card saved; next invoice won't auto-charge");
    assert.match(note.text, /https:\/\/dashboard\.stripe\.com\/subscriptions\/sub_1/);
  }
});

test("invoice.paid ignores other subscriptions, $0 trial invoices, and read-only mode", async () => {
  fresh();
  const stripe = fakeStripe({ subs: { sub_1: ourSub({ metadata: {} }), sub_2: ourSub({ id: "sub_2" }) } });
  const deps = { stripe, env: ENV, fetchImpl: fakeMail().fetchImpl };
  assert.deepEqual(await autopay.handleEvent(paid(), deps), { skipped: "not a site-billing subscription" });
  assert.deepEqual(await autopay.handleEvent(paid({ subscription: "sub_2", amount_paid: 0 }), deps), { skipped: "nothing paid" });
  assert.deepEqual(await autopay.handleEvent(paid({ subscription: "sub_2" }), { ...deps, env: { ...ENV, SITE_BILLING_READ_ONLY: "true" } }), { skipped: "read-only" });
  assert.equal(stripe.updates().length, 0);
});

const finalized = (extra = {}) => ({
  type: "invoice.finalized",
  data: { object: { id: "in_trial_end", subscription: "sub_1", status: "open", amount_due: 2000, created: 1_800_000_000, due_date: 1_800_604_800, customer_email: "nicole@example.com", hosted_invoice_url: "https://invoice.stripe.com/i/trial-end", ...extra } },
});

test("invoice.finalized after a trial: the client gets the invoice link once, Cc Joe and billing@", async () => {
  fresh();
  const stripe = fakeStripe({ subs: { sub_1: ourSub({ trial_end: 1_800_000_000 }) } });
  const mail = fakeMail();
  const deps = { stripe, env: ENV, fetchImpl: mail.fetchImpl };
  const r = await autopay.handleEvent(finalized(), deps);
  assert.equal(r.emailed, true);
  assert.deepEqual(await autopay.handleEvent(finalized(), deps), { skipped: "already emailed" }, "a webhook retry doesn't resend");
  assert.equal(mail.sent.length, 1);
  const [m] = mail.sent;
  assert.equal(m.site, "billing");
  assert.equal(m.to, "nicole@example.com");
  assert.equal(m.cc, "joe@joed.dev,billing@joed.dev");
  assert.equal(m.replyTo, "joe@joed.dev");
  assert.equal(m.subject, "Hosting for Nicole Levin: invoice for $20.00");
  assert.match(m.text, /Here's the first invoice for hosting Nicole Levin/);
  assert.match(m.text, /Pay it here: https:\/\/invoice\.stripe\.com\/i\/trial-end/);
  assert.match(m.text, /Paying it saves your card/);
});

test("invoice.finalized skips autopay subscriptions, $0 invoices, other subscriptions and read-only mode", async () => {
  fresh();
  const stripe = fakeStripe({ subs: { sub_1: ourSub({ collection_method: "charge_automatically" }), sub_2: ourSub({ id: "sub_2", metadata: {} }), sub_3: ourSub({ id: "sub_3" }) } });
  const mail = fakeMail();
  const deps = { stripe, env: ENV, fetchImpl: mail.fetchImpl };
  assert.deepEqual(await autopay.handleEvent(finalized(), deps), { skipped: "charged automatically" });
  assert.deepEqual(await autopay.handleEvent(finalized({ subscription: "sub_2" }), deps), { skipped: "not a site-billing subscription" });
  assert.deepEqual(await autopay.handleEvent(finalized({ subscription: "sub_3", amount_due: 0 }), deps), { skipped: "nothing to pay" });
  assert.deepEqual(await autopay.handleEvent(finalized({ subscription: "sub_3" }), { ...deps, env: { ...ENV, SITE_BILLING_READ_ONLY: "true" } }), { skipped: "read-only" });
  assert.equal(mail.sent.length, 0);
});

test("a failed invoice email throws (so Stripe retries the webhook) and the retry sends it", async () => {
  fresh();
  const stripe = fakeStripe({ subs: { sub_1: ourSub() } });
  const down = fakeMail({ fail: true });
  await assert.rejects(autopay.handleEvent(finalized(), { stripe, env: ENV, fetchImpl: down.fetchImpl }), /site-mail 502/);
  const up = fakeMail();
  assert.equal((await autopay.handleEvent(finalized(), { stripe, env: ENV, fetchImpl: up.fetchImpl })).emailed, true);
  assert.equal(up.sent.length, 1);
});

test("no double email: the Start flow's first invoice isn't emailed again by invoice.finalized", async () => {
  fresh();
  directory.resetForTests();
  const db = { customers: [], subscriptions: [] };
  const startStripe = {
    customers: {
      list: async () => ({ data: [], has_more: false }),
      retrieve: async (id) => ({ id, deleted: true }),
      create: async (p) => (db.customers.push({ id: "cus_1", ...p }), { id: "cus_1", ...p }),
    },
    subscriptions: {
      list: async () => ({ data: [], has_more: false }),
      create: async (p) => {
        const sub = { id: "sub_1", livemode: true, status: "active", collection_method: "send_invoice", customer: p.customer, metadata: p.metadata, items: { data: [] } };
        db.subscriptions.push(sub);
        return { ...sub, latest_invoice: { id: "in_first", livemode: true, status: "draft", amount_due: 2000 } };
      },
    },
    invoices: {
      finalizeInvoice: async (id) => ({ id, livemode: true, status: "open", amount_due: 2000, due_date: 1_800_604_800, hosted_invoice_url: "https://invoice.stripe.com/i/first" }),
    },
  };
  const mail = fakeMail();
  await start.startSubscription({ site: "nicole-levin", email: "nicole@example.com", confirm: true }, { stripe: startStripe, now: NOW, env: ENV, fetchImpl: mail.fetchImpl });
  assert.equal(mail.sent.length, 1, "Start's own email");

  const stripe = fakeStripe({ subs: { sub_1: ourSub() } });
  const r = await autopay.handleEvent(finalized({ id: "in_first", hosted_invoice_url: "https://invoice.stripe.com/i/first" }), { stripe, env: ENV, fetchImpl: mail.fetchImpl });
  assert.deepEqual(r, { skipped: "already emailed" });
  assert.equal(mail.sent.length, 1);
  assert.equal(invoiceEmails.read().invoices.in_first.source, "start");
});
