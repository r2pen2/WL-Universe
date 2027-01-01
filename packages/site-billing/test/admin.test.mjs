import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// The admin page and Stripe-subscriptions-as-record (lib/admin.js, lib/admin-auth.js, lib/stripe-directory.js)
// against a fake Stripe. No network, no real Stripe.

const require = createRequire(import.meta.url);
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const { mergeClients } = await import(new URL("../../../scripts/billing/merge-private-clients.mjs", import.meta.url));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-admin-"));
const publicCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8"));
const merged = structuredClone(publicCatalog);
merged.product.stripePriceId = "price_20";
merged.sites.find((s) => s.id === "room01890").stripePriceId = "price_40";
// What SITE_BILLING_CLIENTS_JSON would merge in (made-up ids): the fallback.
mergeClients(merged, {
  "beyond-the-bell": { stripeCustomerId: "cus_SECRETbtb", subscriptionStartsAt: "2027-03-01" },
  "nicole-levin": { stripeCustomerId: "cus_SECRETnl" },
  "you-can-do-it-gardening": { stripeCustomerId: "cus_SECRETgdn" },
});
fs.writeFileSync(path.join(tmp, "sites.json"), JSON.stringify(merged));
process.env.SITE_BILLING_CATALOG_PATH = path.join(tmp, "sites.json");
process.env.SITE_BILLING_STATE_DIR = path.join(tmp, "state");
process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH = path.join(tmp, "traefik", "billing-blocks.yml");
process.env.SITE_BILLING_API_KEY = "test-key";
delete process.env.STRIPE_SECRET_KEY;
delete process.env.SITE_BILLING_READ_ONLY;

const express = require("express");
const directory = require("../lib/stripe-directory.js");
const catalog = require("../lib/catalog.js");
const admin = require("../lib/admin.js");
const join = require("../lib/join.js");
const { enforceAll } = require("../lib/enforcer.js");
const taxReport = require("../lib/taxReport.js");

const NOW = Date.parse("2026-12-08T12:00:00Z");
const PRICE = "price_20";
const DAY = 24 * 3600;

function fakeStripe({ customers = [], subscriptions = [], pageSize = 100 } = {}) {
  const db = { customers: structuredClone(customers), subscriptions: structuredClone(subscriptions) };
  const calls = [];
  const findCustomer = (id) => db.customers.find((c) => c.id === id);
  const findSub = (id) => db.subscriptions.find((s) => s.id === id);
  const withCustomer = (s, expand) => {
    const out = structuredClone(s);
    if (expand) out.customer = structuredClone(findCustomer(s.customer)) || { id: s.customer, deleted: true };
    return out;
  };
  return {
    db,
    calls,
    writes: () => calls.filter(([name]) => !/\.(list|retrieve)$/.test(name)),
    customers: {
      retrieve: async (id) => {
        calls.push(["customers.retrieve", id]);
        return structuredClone(findCustomer(id)) || { id, deleted: true };
      },
    },
    subscriptions: {
      list: async (p) => {
        calls.push(["subscriptions.list", p]);
        const all = db.subscriptions.filter((s) => !p.customer || s.customer === p.customer);
        const start = p.starting_after ? all.findIndex((s) => s.id === p.starting_after) + 1 : 0;
        const size = Math.min(pageSize, p.limit || 10);
        const expand = (p.expand || []).includes("data.customer");
        return { data: all.slice(start, start + size).map((s) => withCustomer(s, expand)), has_more: start + size < all.length };
      },
      retrieve: async (id, opts = {}) => {
        calls.push(["subscriptions.retrieve", id, opts]);
        const s = findSub(id);
        if (!s) throw Object.assign(new Error(`No such subscription: '${id}'`), { statusCode: 404, code: "resource_missing" });
        return withCustomer(s, (opts.expand || []).includes("customer"));
      },
      update: async (id, p) => {
        calls.push(["subscriptions.update", id, p]);
        const s = findSub(id);
        s.metadata = { ...s.metadata, ...p.metadata };
        for (const [k, v] of Object.entries(s.metadata)) if (v === "") delete s.metadata[k];
        return structuredClone(s);
      },
    },
    billingPortal: {
      sessions: {
        create: async (p) => {
          calls.push(["billingPortal.sessions.create", p]);
          return { url: "https://billing.stripe.com/p/session/x" };
        },
      },
    },
    checkout: {
      sessions: {
        create: async (p) => {
          calls.push(["checkout.sessions.create", p]);
          return { url: "https://checkout.stripe.com/c/pay/x" };
        },
      },
    },
  };
}

const cust = (id, email, extra = {}) => ({ id, email, name: email.split("@")[0], created: 1_700_000_000, metadata: {}, ...extra });
const sub = (id, customer, siteIds, extra = {}) => ({
  id,
  customer,
  status: "active",
  cancel_at_period_end: false,
  created: 1_800_000_000,
  current_period_end: 1_900_000_000,
  items: { data: [{ quantity: 1, price: { id: PRICE, unit_amount: 2000, currency: "usd", recurring: { interval: "month", interval_count: 1 } } }] },
  metadata: siteIds == null ? {} : { site_ids: siteIds, wlSiteId: siteIds.split(",")[0] },
  ...extra,
});

function fresh() {
  directory.resetForTests();
  fs.rmSync(directory.directoryPath(), { force: true });
  delete process.env.SITE_BILLING_READ_ONLY;
}

const statusOf = async (promise) => {
  try {
    await promise;
    return 200;
  } catch (e) {
    return e.statusCode;
  }
};

// ---------------------------------------------------------------------------------------------------
// Metadata contract

test("metadata: site_ids is the list; an older subscription with only wlSiteId counts as that one site", () => {
  assert.deepEqual(directory.parseSites({ site_ids: " nicole-levin, boston-mixtape,,nicole-levin ", wlSiteId: "x" }), ["nicole-levin", "boston-mixtape"]);
  assert.deepEqual(directory.parseSites({ wlSiteId: "beyond-the-bell" }), ["beyond-the-bell"]);
  assert.deepEqual(directory.parseSites({}), []);
  assert.deepEqual(directory.parseSites(null), []);
  assert.equal(directory.formatSites(["b", "a", "b"]), "a,b");
  assert.deepEqual(directory.metadataFor(["b", "a"], "b"), { site_ids: "a,b", wlSiteId: "b" }, "keeps the current paying site");
  assert.deepEqual(directory.metadataFor(["a-crm", "a"], "gone", (s) => s === "a-crm"), { site_ids: "a,a-crm", wlSiteId: "a" }, "a rider is never the paying site");
  assert.deepEqual(directory.metadataFor([], "a"), { site_ids: "", wlSiteId: "" }, "empty deletes both keys");
});

// ---------------------------------------------------------------------------------------------------
// Directory mapping

test("subscriptions' site_ids decide each site's subscription and customer; the private catalog is only the fallback", async () => {
  fresh();
  const stripe = fakeStripe({
    pageSize: 2, // exercises pagination
    customers: [
      cust("cus_A", "nicole@example.com"),
      cust("cus_FAM", "family@example.com"),
      cust("cus_RACH", "rachel@example.com"),
      cust("cus_SECRETbtb", "bell@example.com"),
      cust("cus_SECRETgdn", "garden@example.com"),
    ],
    subscriptions: [
      sub("sub_A", "cus_A", "nicole-levin"),
      sub("sub_FAM", "cus_FAM", "boston-mixtape,talk-about-dreams", { status: "trialing", trial_end: 1_850_000_000 }),
      sub("sub_FAM_old", "cus_FAM", "boston-mixtape", { status: "canceled", created: 1_900_000_000, ended_at: Math.floor(NOW / 1000) - 10 * DAY }),
      sub("sub_ANCIENT", "cus_FAM", "joe-dobbelaar", { status: "canceled", ended_at: Math.floor(NOW / 1000) - 400 * DAY }),
      // An older manual subscription: other price, only wlSiteId.
      sub("sub_RACH", "cus_RACH", null, { metadata: { wlSiteId: "a-new-day-coaching" }, items: { data: [{ quantity: 1, price: { id: "price_old15", unit_amount: 1500, currency: "usd", recurring: { interval: "month" } } }] } }),
      // The catalog's fallback customer has an untagged subscription.
      sub("sub_GDN", "cus_SECRETgdn", null),
    ],
  });

  // Before any refresh: the catalog alone.
  assert.equal(catalog.getSite("nicole-levin").stripeCustomerId, "cus_SECRETnl");
  assert.equal(catalog.getSite("nicole-levin").billingSource, "catalog");

  const dir = await catalog.refreshFromStripe(stripe, { now: NOW });
  const listCall = stripe.calls.find(([name]) => name === "subscriptions.list")[1];
  assert.equal(listCall.status, "all");
  assert.equal(listCall.price, undefined, "not filtered to the shared price");
  assert.deepEqual(listCall.expand, ["data.customer"]);
  assert.equal(dir.subscriptions.sub_ANCIENT, undefined, "long-ended subscriptions drop out");
  assert.ok(dir.subscriptions.sub_FAM_old, "recently ended ones stay");
  assert.equal(dir.customers.cus_SECRETbtb.email, "bell@example.com", "fallback customers without a subscription are looked up");
  assert.equal(dir.subscriptions.sub_RACH.amount, 1500);

  const nl = catalog.getSite("nicole-levin");
  assert.equal(nl.stripeCustomerId, "cus_A", "the linked subscription's customer wins over the secret");
  assert.equal(nl.stripeSubscriptionId, "sub_A");
  assert.equal(nl.billingSource, "subscription");

  const bbm = catalog.getSite("boston-mixtape");
  assert.equal(bbm.stripeSubscriptionId, "sub_FAM", "the live subscription, not the newer cancelled one");
  assert.equal(catalog.getSite("talk-about-dreams").stripeSubscriptionId, "sub_FAM", "one subscription can pay for several sites");

  const andc = catalog.getSite("a-new-day-coaching");
  assert.equal(andc.stripeSubscriptionId, "sub_RACH", "wlSiteId alone links an older subscription, on any price");
  const crm = catalog.getSite("a-new-day-coaching-crm");
  assert.equal(crm.stripeCustomerId, "cus_RACH", "a rider follows its parent's subscription");
  assert.equal(crm.stripeSubscriptionId, "sub_RACH");

  const btb = catalog.getSite("beyond-the-bell");
  assert.equal(btb.stripeCustomerId, "cus_SECRETbtb");
  assert.equal(btb.billingSource, "catalog");
  assert.equal(btb.stripeSubscriptionId, null);
  const gdn = catalog.getSite("you-can-do-it-gardening");
  assert.equal(gdn.billingSource, "catalog");
  assert.equal(gdn.stripeSubscriptionId, "sub_GDN", "the fallback customer's live subscription");

  const rows = Object.fromEntries(admin.siteRows().map((r) => [r.id, r]));
  assert.equal(rows["nicole-levin"].state, "linked");
  assert.equal(rows["nicole-levin"].subscription.amount, "$20/month");
  assert.equal(rows["nicole-levin"].subscription.customer.email, "nicole@example.com");
  assert.equal(rows["a-new-day-coaching-crm"].state, "rider");
  assert.equal(rows["a-new-day-coaching-crm"].subscription.id, "sub_RACH");
  assert.equal(rows["talk-about-dreams"].state, "exempt");
  assert.equal(rows["talk-about-dreams"].linked, true, "an exempt site that is somehow linked says so");
  assert.equal(rows["beyond-the-bell"].state, "fallback");
  assert.equal(rows["beyond-the-bell"].customer.email, "bell@example.com");
  assert.equal(rows["you-can-do-it-gardening"].subscription.id, "sub_GDN");

  const choices = admin.subscriptionChoices();
  assert.equal(choices.at(-1).id, "sub_FAM_old", "ended subscriptions last in the picker");
  assert.deepEqual(choices.find((c) => c.id === "sub_FAM").linkedSites.sort(), ["boston-mixtape", "talk-about-dreams"]);

  // Survives a restart through the state file.
  directory.resetForTests();
  assert.equal(catalog.getSite("nicole-levin").stripeCustomerId, "cus_A");
});

test("two live subscriptions claim one site: the continuing one wins, then the newest; the other is a conflict", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_old", "old@example.com"), cust("cus_new", "new@example.com"), cust("cus_end", "ending@example.com")],
    subscriptions: [
      sub("sub_old", "cus_old", "nicole-levin", { created: 1_600_000_000 }),
      sub("sub_new", "cus_new", "nicole-levin", { created: 1_700_000_000 }),
      sub("sub_end", "cus_end", "nicole-levin", { created: 1_900_000_000, cancel_at_period_end: true }),
      sub("sub_dead", "cus_end", "nicole-levin", { created: 1_950_000_000, status: "canceled", ended_at: Math.floor(NOW / 1000) - DAY }),
    ],
  });
  await catalog.refreshFromStripe(stripe, { now: NOW });
  assert.equal(catalog.getSite("nicole-levin").stripeSubscriptionId, "sub_new");
  const row = admin.siteRows().find((r) => r.id === "nicole-levin");
  assert.deepEqual(row.conflicts.map((c) => c.id).sort(), ["sub_end", "sub_old"], "ended subscriptions aren't conflicts");
  assert.equal(row.conflicts.find((c) => c.id === "sub_old").customer.email, "old@example.com");
});

test("room01890's own price: $40 on its row ($20 on the others), and its $40 subscription beats a newer $20 one", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_R", "room@example.com")],
    subscriptions: [
      sub("sub_40", "cus_R", "room01890", { created: 1_600_000_000, items: { data: [{ price: { id: "price_40", unit_amount: 4000, currency: "usd", recurring: { interval: "month" } } }] } }),
      sub("sub_20", "cus_R", "room01890", { created: 1_700_000_000 }),
    ],
  });
  await catalog.refreshFromStripe(stripe, { now: NOW });
  const rows = admin.siteRows();
  for (const r of rows) assert.equal(r.monthlyUsd, r.id === "room01890" ? 40 : 20, r.id);
  const room = rows.find((r) => r.id === "room01890");
  assert.equal(room.subscription.id, "sub_40");
  assert.equal(room.subscription.amount, "$40/month");
});

// ---------------------------------------------------------------------------------------------------
// Link / unlink

test("link: plan first, then add the site to the subscription (merged) and remove it from the other one", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_A", "old@example.com"), cust("cus_B", "new@example.com")],
    subscriptions: [sub("sub_A", "cus_A", "nicole-levin"), sub("sub_B", "cus_B", "you-can-do-it-gardening")],
  });

  const planned = await admin.linkSubscription({ site: "nicole-levin", subscription: "sub_B" }, { stripe });
  assert.equal(planned.needsConfirm, true);
  assert.match(planned.plan.summary, /Link nicole-levin to new <new@example.com>'s subscription sub_B \(active, \$20\/month\), alongside you-can-do-it-gardening/);
  assert.match(planned.plan.summary, /Remove Nicole Levin from sub_A \(old@example.com\)/);
  assert.match(planned.plan.warnings[0], /sub_A .* isn't cancelled/);
  assert.equal(stripe.writes().length, 0, "nothing written without confirm");

  const done = await admin.linkSubscription({ site: "nicole-levin", subscription: "sub_B", confirm: true }, { stripe });
  assert.equal(done.subscription.id, "sub_B");
  assert.deepEqual(stripe.db.subscriptions.find((s) => s.id === "sub_B").metadata, {
    site_ids: "nicole-levin,you-can-do-it-gardening",
    wlSiteId: "you-can-do-it-gardening",
  });
  assert.deepEqual(stripe.db.subscriptions.find((s) => s.id === "sub_A").metadata, {}, "both keys deleted from the old one");
  assert.equal(catalog.getSite("nicole-levin").stripeSubscriptionId, "sub_B", "directory refreshed after the action");
  assert.equal(catalog.getSite("nicole-levin").stripeCustomerId, "cus_B");

  const again = await admin.linkSubscription({ site: "nicole-levin", subscription: "sub_B", confirm: true }, { stripe });
  assert.equal(again.needsConfirm, false);
  assert.match(again.plan.summary, /already linked/);
});

test("link: a site with riders brings them along; an untagged subscription gets wlSiteId", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_R", "rachel@example.com"), cust("cus_X", "x@example.com")],
    subscriptions: [sub("sub_R", "cus_R", null), sub("sub_X", "cus_X", "a-new-day-coaching-crm,boston-mixtape", { metadata: { site_ids: "a-new-day-coaching-crm,boston-mixtape", wlSiteId: "boston-mixtape" } })],
  });
  await admin.linkSubscription({ site: "a-new-day-coaching", subscription: "sub_R", confirm: true }, { stripe });
  assert.deepEqual(stripe.db.subscriptions.find((s) => s.id === "sub_R").metadata, {
    site_ids: "a-new-day-coaching,a-new-day-coaching-crm",
    wlSiteId: "a-new-day-coaching",
  });
  assert.deepEqual(stripe.db.subscriptions.find((s) => s.id === "sub_X").metadata, { site_ids: "boston-mixtape", wlSiteId: "boston-mixtape" }, "the rider leaves the other subscription too; its other site stays");
});

test("link refuses riders, exempt sites, unknown sites, ended or missing subscriptions and bad ids", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_A", "a@example.com")],
    subscriptions: [sub("sub_A", "cus_A", null), sub("sub_dead", "cus_A", null, { status: "canceled", ended_at: Math.floor(NOW / 1000) })],
  });
  const code = (input) => statusOf(admin.linkSubscription({ ...input, confirm: true }, { stripe }));
  assert.equal(await code({ site: "a-new-day-coaching-crm", subscription: "sub_A" }), 409);
  assert.equal(await code({ site: "talk-about-dreams", subscription: "sub_A" }), 409);
  assert.equal(await code({ site: "nope", subscription: "sub_A" }), 404);
  assert.equal(await code({ site: "nicole-levin", subscription: "sub_dead" }), 409);
  assert.equal(await code({ site: "nicole-levin", subscription: "sub_missing" }), 404);
  assert.equal(await code({ site: "nicole-levin", subscription: "cus_A" }), 400);
  assert.equal(stripe.writes().length, 0);
});

test("unlink removes the site (and riders) from every live subscription; exempt sites can be unlinked", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_FAM", "family@example.com"), cust("cus_R", "rachel@example.com")],
    subscriptions: [
      sub("sub_FAM", "cus_FAM", "boston-mixtape,talk-about-dreams", { metadata: { site_ids: "boston-mixtape,talk-about-dreams", wlSiteId: "boston-mixtape" } }),
      sub("sub_R", "cus_R", "a-new-day-coaching,a-new-day-coaching-crm"),
      sub("sub_R_old", "cus_R", "a-new-day-coaching", { status: "canceled", ended_at: Math.floor(NOW / 1000) - DAY }),
    ],
  });
  const planned = await admin.unlinkSubscription({ site: "talk-about-dreams" }, { stripe });
  assert.equal(planned.needsConfirm, true);
  assert.match(planned.plan.summary, /Unlink talk-about-dreams from sub_FAM/);
  assert.equal(stripe.writes().length, 0);
  await admin.unlinkSubscription({ site: "talk-about-dreams", confirm: true }, { stripe });
  assert.deepEqual(stripe.db.subscriptions.find((s) => s.id === "sub_FAM").metadata, { site_ids: "boston-mixtape", wlSiteId: "boston-mixtape" });

  const r = await admin.unlinkSubscription({ site: "a-new-day-coaching", confirm: true }, { stripe });
  assert.deepEqual(r.from.map((s) => s.id), ["sub_R"], "a cancelled subscription isn't edited (Stripe won't)");
  assert.match(r.warnings[0], /sub_R .* isn't cancelled/);
  assert.deepEqual(stripe.db.subscriptions.find((s) => s.id === "sub_R").metadata, {});

  const nothing = await admin.unlinkSubscription({ site: "nicole-levin", confirm: true }, { stripe });
  assert.equal(nothing.needsConfirm, false);
  assert.equal(await statusOf(admin.unlinkSubscription({ site: "a-new-day-coaching-crm" }, { stripe })), 409, "unlink the paying site, not the rider");
});

// ---------------------------------------------------------------------------------------------------
// Backfill

test("backfill links a catalog customer's single live untagged subscription, shows what it skips, and runs once", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_SECRETbtb", "bell@example.com"), cust("cus_SECRETnl", "nicole@example.com"), cust("cus_SECRETgdn", "garden@example.com")],
    subscriptions: [
      sub("sub_BTB", "cus_SECRETbtb", null),
      sub("sub_BTB_old", "cus_SECRETbtb", null, { status: "canceled", ended_at: Math.floor(NOW / 1000) - DAY }),
      sub("sub_NL1", "cus_SECRETnl", null),
      sub("sub_NL2", "cus_SECRETnl", null),
      // garden: none
    ],
  });
  const planned = await admin.backfill({}, { stripe });
  assert.equal(planned.needsConfirm, true);
  assert.deepEqual(planned.plan.todo, [{ subscriptionId: "sub_BTB", email: "bell@example.com", sites: ["beyond-the-bell"] }]);
  assert.deepEqual(
    Object.fromEntries(planned.plan.skipped.map((k) => [k.site, k.reason])),
    {
      "nicole-levin": "nicole@example.com has 2 live subscriptions; link the right one by hand",
      "you-can-do-it-gardening": "garden@example.com has no live subscription (send the join link)",
    },
  );
  assert.match(planned.plan.summary, /beyond-the-bell → sub_BTB \(bell@example.com\)/);
  assert.equal(stripe.writes().length, 0);

  const done = await admin.backfill({ confirm: true }, { stripe });
  assert.deepEqual(done.results, [{ sites: ["beyond-the-bell"], subscriptionId: "sub_BTB", ok: true }]);
  assert.deepEqual(stripe.db.subscriptions[0].metadata, { site_ids: "beyond-the-bell", wlSiteId: "beyond-the-bell" });
  assert.equal(catalog.getSite("beyond-the-bell").billingSource, "subscription");

  const again = await admin.backfill({ confirm: true }, { stripe });
  assert.equal(again.needsConfirm, false);
  assert.equal(again.plan.todo.length, 0);
});

test("backfill skips a subscription already linked to other sites", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_SECRETbtb", "bell@example.com")],
    subscriptions: [sub("sub_BTB", "cus_SECRETbtb", "boston-mixtape")],
  });
  const planned = await admin.backfill({}, { stripe });
  assert.equal(planned.plan.todo.length, 0);
  assert.match(planned.plan.skipped.find((k) => k.site === "beyond-the-bell").reason, /already linked to boston-mixtape/);
});

// ---------------------------------------------------------------------------------------------------
// Join links follow the subscription

test("a join link for a site already linked to a live subscription (any price) opens no Checkout", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_R", "rachel@example.com")],
    subscriptions: [sub("sub_R", "cus_R", null, { metadata: { wlSiteId: "a-new-day-coaching" }, items: { data: [{ price: { id: "price_old15" } }] } })],
  });
  await catalog.refreshFromStripe(stripe, { now: NOW });
  const r = await join.startJoin("a-new-day-coaching", join.joinToken("a-new-day-coaching"), { stripe, now: NOW });
  assert.equal(r.page, "already");
  assert.equal(stripe.calls.filter(([name]) => name === "checkout.sessions.create").length, 0);
});

// ---------------------------------------------------------------------------------------------------
// Read-only mode (the PR preview on a read-only live key)

test("read-only: link, unlink, backfill, join and the tax email refuse or skip; enforcement writes no blocks", async () => {
  fresh();
  const stripe = fakeStripe({ customers: [cust("cus_A", "a@example.com")], subscriptions: [sub("sub_A", "cus_A", "nicole-levin")] });
  process.env.SITE_BILLING_READ_ONLY = "true";
  try {
    assert.equal(await statusOf(admin.linkSubscription({ site: "nicole-levin", subscription: "sub_A" }, { stripe })), 409);
    assert.equal(await statusOf(admin.unlinkSubscription({ site: "nicole-levin", confirm: true }, { stripe })), 409);
    assert.equal(await statusOf(admin.backfill({ confirm: true }, { stripe })), 409);
    assert.equal(await statusOf(join.startJoin("beyond-the-bell", join.joinToken("beyond-the-bell"), { stripe, now: NOW })), 409);
    assert.equal(await statusOf(join.startJoin("beyond-the-bell", "forged", { stripe, now: NOW })), 404, "bad links are still 404");
    assert.equal(stripe.writes().length, 0);
    assert.equal(stripe.calls.length, 0, "refused before reading Stripe");

    const tax = await taxReport.maybeSendMonthlyReport({ now: new Date("2026-12-02T18:00:00Z"), stripe, fetchImpl: async () => assert.fail("must not send") });
    assert.deepEqual(tax, { skipped: "read-only" });

    // Outside read-only mode enforceAll rewrites (here: deletes, nothing is blocked) the Traefik file.
    const traefikFile = process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH;
    fs.mkdirSync(path.dirname(traefikFile), { recursive: true });
    fs.writeFileSync(traefikFile, "sentinel");
    const result = enforceAll(new Date(NOW));
    assert.deepEqual(result.softBlocked, []);
    assert.equal(fs.readFileSync(traefikFile, "utf8"), "sentinel", "the Traefik file isn't touched");
  } finally {
    delete process.env.SITE_BILLING_READ_ONLY;
  }
  enforceAll(new Date(NOW));
  assert.equal(fs.existsSync(process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH), false, "outside read-only mode it is rewritten");
});

// ---------------------------------------------------------------------------------------------------
// HTTP: auth, CSRF and read-only

async function withServer(fn, stripe = fakeStripe({ customers: [cust("cus_SECRETnl", "nicole@example.com")] })) {
  const app = express();
  app.use(express.json());
  admin.attachAdminRoutes(app, { stripe, now: () => NOW });
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, stripe);
  } finally {
    server.close();
  }
}

test("admin auth: needs the SSO identity header (Lumos decides who), and only the exact /admin path", async () => {
  fresh();
  await withServer(async (base) => {
    const get = (p, headers = {}) => fetch(`${base}${p}`, { headers });
    let res = await get("/admin/api/sites");
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /Not signed in/);

    res = await get("/admin/api/sites", { "X-Auth-Request-Email": "not-an-email" });
    assert.equal(res.status, 404, "never 401/403: the SSO chain would turn those into a sign-in loop");

    res = await get("/ADMIN/api/sites", { "X-Auth-Request-Email": "joe@example.com" });
    assert.equal(res.status, 404, "only the exact /admin path, which Traefik routes through the SSO");

    res = await get("/admin/api/sites", { "X-Auth-Request-Email": "joe@example.com" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.admin, "joe@example.com");
    assert.equal(body.readOnly, false);
    assert.ok(Array.isArray(body.subscriptions));
    assert.equal(body.sites.find((s) => s.id === "a-new-day-coaching-crm").state, "rider");
    assert.equal(body.sites.find((s) => s.id === "nicole-levin").joinUrl, undefined, "no join links on the page any more");
    assert.equal(body.sites.find((s) => s.id === "nicole-levin").canStart, true);
    assert.equal(body.sites.find((s) => s.id === "talk-about-dreams").canStart, false, "exempt");
    assert.equal(body.sites.find((s) => s.id === "a-new-day-coaching-crm").canStart, false, "rider");

    for (const gone of ["/admin/api/send-invoice", "/admin/api/assign-email"]) {
      res = await fetch(`${base}${gone}`, { method: "POST", headers: { "X-Auth-Request-Email": "joe@example.com", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: "{}" });
      assert.equal(res.status, 404, `${gone} is gone`);
    }

    res = await get("/admin", { "X-Auth-Request-Email": "joe@example.com", Accept: "text/html" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    const html = await res.text();
    assert.match(html, /Billing admin/);
    assert.doesNotMatch(html, /Assign email|Copy join link/);
  });
});

test("admin POSTs need JSON from the same origin", async () => {
  fresh();
  await withServer(async (base, stripe) => {
    const host = new URL(base).host;
    const post = (headers, body = JSON.stringify({ site: "nicole-levin" })) =>
      fetch(`${base}/admin/api/portal-session`, { method: "POST", headers: { "X-Auth-Request-Email": "joe@example.com", ...headers }, body });

    assert.equal((await post({ "Content-Type": "application/json", Origin: "https://evil.example" })).status, 400);
    assert.equal((await post({ "Content-Type": "application/json" })).status, 400, "no Origin, no Sec-Fetch-Site");
    assert.equal((await post({ "Content-Type": "application/x-www-form-urlencoded", Origin: `http://${host}` }, "site=nicole-levin")).status, 415);
    assert.equal(stripe.calls.length, 0);

    const ok = await post({ "Content-Type": "application/json", Origin: `http://${host}` });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).url, "https://billing.stripe.com/p/session/x");
    const [, params] = stripe.calls.find(([name]) => name === "billingPortal.sessions.create");
    assert.deepEqual(params, { customer: "cus_SECRETnl", return_url: "https://billing.joed.dev/admin" });

    const viaFetchMeta = await post({ "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" });
    assert.equal(viaFetchMeta.status, 200);
  });
});

test("read-only over HTTP: every write route answers 409 'read-only preview'; reading and reconcile still work", async () => {
  fresh();
  process.env.SITE_BILLING_READ_ONLY = "true";
  try {
    await withServer(async (base, stripe) => {
      const headers = { "X-Auth-Request-Email": "joe@example.com", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" };
      for (const [route, body] of [
        ["start", { site: "nicole-levin", email: "nicole@example.com", confirm: true }],
        ["link", { site: "nicole-levin", subscription: "sub_A" }],
        ["unlink", { site: "nicole-levin", confirm: true }],
        ["backfill", { confirm: true }],
        ["portal-session", { site: "nicole-levin" }],
      ]) {
        const res = await fetch(`${base}/admin/api/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
        assert.equal(res.status, 409, route);
        const json = await res.json();
        assert.equal(json.readOnly, true);
        assert.match(json.error, /read-only preview/);
      }
      assert.equal(stripe.writes().length, 0);

      const page = await (await fetch(`${base}/admin/api/sites`, { headers })).json();
      assert.equal(page.readOnly, true);

      const rec = await fetch(`${base}/admin/api/reconcile`, { method: "POST", headers, body: "{}" });
      assert.equal(rec.status, 200);
      assert.equal(stripe.writes().length, 0);
    });
  } finally {
    delete process.env.SITE_BILLING_READ_ONLY;
  }
});
