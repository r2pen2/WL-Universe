import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// The admin page and Stripe-as-record (lib/admin.js, lib/admin-auth.js, lib/stripe-directory.js) against a
// fake Stripe. No network, no real Stripe.

const require = createRequire(import.meta.url);
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const { mergeClients } = await import(new URL("../../../scripts/billing/merge-private-clients.mjs", import.meta.url));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-admin-"));
const publicCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8"));
const merged = structuredClone(publicCatalog);
merged.product.stripePriceId = "price_20";
// What SITE_BILLING_CLIENTS_JSON would merge in (made-up ids): the fallback.
mergeClients(merged, {
  "beyond-the-bell": { stripeCustomerId: "cus_SECRETbtb", subscriptionStartsAt: "2027-03-01" },
  "nicole-levin": { stripeCustomerId: "cus_SECRETnl" },
});
fs.writeFileSync(path.join(tmp, "sites.json"), JSON.stringify(merged));
process.env.SITE_BILLING_CATALOG_PATH = path.join(tmp, "sites.json");
process.env.SITE_BILLING_STATE_DIR = path.join(tmp, "state");
process.env.SITE_BILLING_TRAEFIK_DYNAMIC_PATH = path.join(tmp, "traefik", "billing-blocks.yml");
process.env.SITE_BILLING_API_KEY = "test-key";
delete process.env.STRIPE_SECRET_KEY;

const express = require("express");
const directory = require("../lib/stripe-directory.js");
const catalog = require("../lib/catalog.js");
const admin = require("../lib/admin.js");

const NOW = Date.parse("2026-12-08T12:00:00Z");
const PRICE = "price_20";

function fakeStripe({ customers = [], subscriptions = [] } = {}) {
  const db = { customers: structuredClone(customers), subscriptions: structuredClone(subscriptions) };
  const calls = [];
  let n = 0;
  const find = (id) => db.customers.find((c) => c.id === id);
  return {
    db,
    calls,
    writes: () => calls.filter(([name]) => !/\.(list|retrieve)$/.test(name)),
    customers: {
      list: async (p) => {
        calls.push(["customers.list", p]);
        return { data: db.customers.filter((c) => !p.email || c.email === p.email), has_more: false };
      },
      retrieve: async (id) => {
        calls.push(["customers.retrieve", id]);
        return structuredClone(find(id)) || { id, deleted: true };
      },
      create: async (p) => {
        calls.push(["customers.create", p]);
        const c = { id: `cus_new${++n}`, created: 2_000_000_000 + n, ...structuredClone(p) };
        db.customers.push(c);
        return structuredClone(c);
      },
      update: async (id, p) => {
        calls.push(["customers.update", id, p]);
        const c = find(id);
        c.metadata = { ...c.metadata, ...p.metadata };
        for (const [k, v] of Object.entries(c.metadata)) if (v === "") delete c.metadata[k];
        return structuredClone(c);
      },
    },
    subscriptions: {
      list: async (p) => {
        calls.push(["subscriptions.list", p]);
        const data = db.subscriptions.filter(
          (s) => (!p.customer || s.customer === p.customer) && (!p.price || s.items.data.some((i) => i.price.id === p.price)),
        );
        return { data, has_more: false };
      },
      create: async (p, opts) => {
        calls.push(["subscriptions.create", p, opts]);
        const sub = { id: "sub_new", status: p.trial_end ? "trialing" : "active", customer: p.customer, created: 2_100_000_000, items: { data: p.items.map((i) => ({ price: { id: i.price } })) } };
        db.subscriptions.push(sub);
        const amount = p.trial_end ? 0 : 2000;
        return { ...sub, latest_invoice: { id: "in_1", status: p.trial_end ? "paid" : "draft", amount_due: amount } };
      },
    },
    invoices: {
      finalizeInvoice: async (id) => {
        calls.push(["invoices.finalizeInvoice", id]);
        return { id, status: "open", amount_due: 2000, hosted_invoice_url: "https://invoice.stripe.com/i/x" };
      },
      sendInvoice: async (id) => {
        calls.push(["invoices.sendInvoice", id]);
        return { id, status: "open", amount_due: 2000, hosted_invoice_url: "https://invoice.stripe.com/i/x" };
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
  };
}

const cust = (id, email, sites, extra = {}) => ({ id, email, name: email.split("@")[0], created: 1_700_000_000, metadata: sites ? { wl_site: sites } : {}, ...extra });
const sub = (id, customer, status = "active", extra = {}) => ({ id, customer, status, cancel_at_period_end: false, created: 1_800_000_000, items: { data: [{ price: { id: PRICE } }] }, ...extra });

function fresh() {
  directory.resetForTests();
  fs.rmSync(directory.directoryPath(), { force: true });
}

// ---------------------------------------------------------------------------------------------------

test("metadata: comma-separated wl_site tags", () => {
  assert.deepEqual(directory.parseSites({ wl_site: " nicole-levin, boston-mixtape,,nicole-levin " }), ["nicole-levin", "boston-mixtape"]);
  assert.deepEqual(directory.parseSites({}), []);
  assert.deepEqual(directory.parseSites(null), []);
  assert.equal(directory.formatSites(["b", "a", "b"]), "a,b");
  assert.equal(directory.formatSites([]), "");
});

test("Stripe tags decide each site's customer and subscription; the private catalog is only the fallback", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [
      cust("cus_A", "nicole@example.com", "nicole-levin"),
      cust("cus_FAM", "family@example.com", "boston-mixtape, a-new-day-coaching", { metadata: { wl_site: "boston-mixtape, a-new-day-coaching", wl_starts_at: "2027-10-01" } }),
      cust("cus_SECRETbtb", "bell@example.com", null),
      cust("cus_unrelated", "someone@example.com", null),
    ],
    subscriptions: [sub("sub_FAM", "cus_FAM", "trialing"), sub("sub_old", "cus_FAM", "canceled", { created: 1_900_000_000 })],
  });

  // Before any refresh: the catalog alone.
  assert.equal(catalog.getSite("nicole-levin").stripeCustomerId, "cus_SECRETnl");
  assert.equal(catalog.getSite("nicole-levin").billingSource, "catalog");

  const dir = await catalog.refreshFromStripe(stripe);
  assert.equal(dir.customers.cus_unrelated, undefined, "untagged customers the catalog doesn't name are ignored");
  assert.equal(dir.customers.cus_SECRETbtb.email, "bell@example.com", "fallback customers are looked up for their email");

  const nl = catalog.getSite("nicole-levin");
  assert.equal(nl.stripeCustomerId, "cus_A", "the Stripe tag wins over the secret");
  assert.equal(nl.billingSource, "stripe");

  const bbm = catalog.getSite("boston-mixtape");
  assert.equal(bbm.stripeCustomerId, "cus_FAM");
  assert.equal(bbm.stripeSubscriptionId, "sub_FAM", "the live subscription, not the newer cancelled one");
  assert.equal(bbm.subscriptionStartsAt, "2027-10-01");

  const crm = catalog.getSite("a-new-day-coaching-crm");
  assert.equal(crm.stripeCustomerId, "cus_FAM", "a billedWith site follows its parent's tag");
  assert.equal(crm.stripeSubscriptionId, "sub_FAM");
  assert.deepEqual(
    catalog.getSitesByCustomerId("cus_FAM").map((s) => s.id).sort(),
    ["a-new-day-coaching", "a-new-day-coaching-crm", "boston-mixtape"],
  );

  const btb = catalog.getSite("beyond-the-bell");
  assert.equal(btb.stripeCustomerId, "cus_SECRETbtb");
  assert.equal(btb.billingSource, "catalog");
  assert.equal(btb.subscriptionStartsAt, "2027-03-01");

  assert.equal(catalog.getSite("talk-about-dreams").stripeCustomerId, null);

  // Survives a restart through the state file.
  directory.resetForTests();
  assert.equal(catalog.getSite("nicole-levin").stripeCustomerId, "cus_A");
});

test("a site tagged on two customers goes to the one with a live subscription", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [
      cust("cus_old", "old@example.com", "nicole-levin", { created: 1_600_000_000 }),
      cust("cus_newer", "newer@example.com", "nicole-levin", { created: 1_900_000_000 }),
    ],
    subscriptions: [sub("sub_old", "cus_old", "active")],
  });
  await catalog.refreshFromStripe(stripe);
  assert.equal(catalog.getSite("nicole-levin").stripeCustomerId, "cus_old");
  const row = admin.siteRows().find((r) => r.id === "nicole-levin");
  assert.deepEqual(row.conflicts, [{ id: "cus_newer", email: "newer@example.com" }]);
});

test("assign email: plan first, then move the site from the old customer to an existing one", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [
      cust("cus_A", "old@example.com", "nicole-levin,talk-about-dreams"),
      cust("cus_B", "new@example.com", "you-can-do-it-gardening"),
    ],
    subscriptions: [sub("sub_A", "cus_A")],
  });

  const planned = await admin.assignEmail({ site: "nicole-levin", email: " New@Example.com " }, { stripe });
  assert.equal(planned.needsConfirm, true);
  assert.match(planned.plan.summary, /existing Stripe customer .*cus_B/);
  assert.match(planned.plan.summary, /Remove Nicole Levin from old@example.com/);
  assert.match(planned.plan.warnings[0], /still has subscription sub_A/);
  assert.equal(stripe.writes().length, 0, "nothing written without confirm");

  const done = await admin.assignEmail({ site: "nicole-levin", email: "new@example.com", confirm: true }, { stripe });
  assert.equal(done.created, false);
  assert.equal(done.customer.id, "cus_B");
  assert.equal(stripe.db.customers.find((c) => c.id === "cus_B").metadata.wl_site, "nicole-levin,you-can-do-it-gardening");
  assert.equal(stripe.db.customers.find((c) => c.id === "cus_A").metadata.wl_site, "talk-about-dreams");
  assert.equal(catalog.getSite("nicole-levin").stripeCustomerId, "cus_B", "directory refreshed after the action");
  assert.equal(catalog.getSite("talk-about-dreams").stripeCustomerId, "cus_A");
});

test("assign email: a new address creates a tagged customer and keeps the start date; the last site off a customer clears its tag", async () => {
  fresh();
  const stripe = fakeStripe({ customers: [cust("cus_A", "old@example.com", "beyond-the-bell")] });
  const done = await admin.assignEmail({ site: "beyond-the-bell", email: "bell@example.org", confirm: true }, { stripe });
  assert.equal(done.created, true);
  const [, created] = stripe.calls.find(([name]) => name === "customers.create");
  assert.deepEqual(created, {
    email: "bell@example.org",
    name: "Beyond the Bell",
    metadata: { wl_site: "beyond-the-bell", wl_starts_at: "2027-03-01" },
  });
  assert.equal(stripe.db.customers.find((c) => c.id === "cus_A").metadata.wl_site, undefined);
  assert.equal(catalog.getSite("beyond-the-bell").stripeCustomerId, done.customer.id);
});

test("assign email: tags the catalog's untagged customer when its email is given (a one-site backfill)", async () => {
  fresh();
  const stripe = fakeStripe({ customers: [cust("cus_SECRETnl", "nicole@example.com", null)] });
  const done = await admin.assignEmail({ site: "nicole-levin", email: "nicole@example.com", confirm: true }, { stripe });
  assert.equal(done.customer.id, "cus_SECRETnl");
  assert.equal(stripe.db.customers[0].metadata.wl_site, "nicole-levin");
  assert.equal(catalog.getSite("nicole-levin").billingSource, "stripe");
});

test("assign email refuses riders, unknown sites and bad emails", async () => {
  fresh();
  const stripe = fakeStripe();
  const code = async (input) => {
    try {
      await admin.assignEmail({ ...input, confirm: true }, { stripe });
      return 200;
    } catch (e) {
      return e.statusCode;
    }
  };
  assert.equal(await code({ site: "a-new-day-coaching-crm", email: "x@example.com" }), 409);
  assert.equal(await code({ site: "nope", email: "x@example.com" }), 404);
  assert.equal(await code({ site: "nicole-levin", email: "not-an-email" }), 400);
  assert.equal(await code({ site: "nicole-levin", email: "x@example.com", startsAt: "soon" }), 400);
  assert.equal(stripe.writes().length, 0);
});

test("send invoice: send_invoice subscription on the shared price, 7 days to pay, emailed now", async () => {
  fresh();
  const stripe = fakeStripe({ customers: [cust("cus_A", "nicole@example.com", "nicole-levin")] });
  const planned = await admin.sendInvoice({ site: "nicole-levin" }, { stripe, now: NOW });
  assert.equal(planned.needsConfirm, true);
  assert.match(planned.plan.summary, /email the first invoice to nicole@example.com now/);
  assert.equal(stripe.writes().length, 0);

  const done = await admin.sendInvoice({ site: "nicole-levin", confirm: true }, { stripe, now: NOW });
  const [, params, opts] = stripe.calls.find(([name]) => name === "subscriptions.create");
  assert.deepEqual(params, {
    customer: "cus_A",
    items: [{ price: PRICE }],
    collection_method: "send_invoice",
    days_until_due: 7,
    metadata: { wlSiteId: "nicole-levin", site_ids: "nicole-levin" },
    expand: ["latest_invoice"],
  });
  assert.match(opts.idempotencyKey, /^wl-admin-invoice:nicole-levin:/);
  assert.ok(stripe.calls.some(([name, id]) => name === "invoices.finalizeInvoice" && id === "in_1"));
  assert.ok(stripe.calls.some(([name, id]) => name === "invoices.sendInvoice" && id === "in_1"));
  assert.equal(done.emailed, true);
  assert.equal(done.invoice.url, "https://invoice.stripe.com/i/x");
});

test("send invoice: subscriptionStartsAt becomes the trial end; riders go in the metadata", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_R", "rachel@example.com", null, { metadata: { wl_site: "a-new-day-coaching", wl_starts_at: "2027-02-01" } })],
  });
  const done = await admin.sendInvoice({ site: "a-new-day-coaching", confirm: true }, { stripe, now: NOW });
  const [, params] = stripe.calls.find(([name]) => name === "subscriptions.create");
  assert.equal(params.trial_end, Date.parse("2027-02-01") / 1000);
  assert.equal(params.metadata.site_ids, "a-new-day-coaching,a-new-day-coaching-crm");
  assert.equal(done.emailed, false, "nothing to pay now; Stripe sends the invoice when the trial ends");
  assert.ok(!stripe.calls.some(([name]) => name === "invoices.sendInvoice"));
});

test("send invoice refuses an existing subscription, riders, and sites without a customer", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [
      cust("cus_A", "nicole@example.com", "nicole-levin"),
      cust("cus_B", "bbm@example.com", "boston-mixtape"),
      cust("cus_C", "noemail@example.com", "talk-about-dreams", { email: null }),
    ],
    subscriptions: [
      sub("sub_A", "cus_A", "past_due"),
      // An ending subscription on an old price doesn't block a new one.
      sub("sub_B", "cus_B", "active", { cancel_at_period_end: true, items: { data: [{ price: { id: "price_old10" } }] } }),
    ],
  });
  const err = async (site) => {
    try {
      await admin.sendInvoice({ site, confirm: true }, { stripe, now: NOW });
      return null;
    } catch (e) {
      return e;
    }
  };
  const existing = await err("nicole-levin");
  assert.equal(existing.statusCode, 409);
  assert.match(existing.message, /already has a subscription \(sub_A, past_due\)/);
  const rider = await err("a-new-day-coaching-crm");
  assert.equal(rider.statusCode, 409);
  assert.match(rider.message, /billed with a-new-day-coaching/);
  assert.equal((await err("you-can-do-it-gardening")).statusCode, 409, "no customer yet");
  assert.match((await err("talk-about-dreams")).message, /has no email/);
  assert.equal(stripe.calls.filter(([name]) => name === "subscriptions.create").length, 0);
  assert.equal(await err("boston-mixtape"), null);
});

test("backfill tags the customers the deployed catalog names, once", async () => {
  fresh();
  const stripe = fakeStripe({
    customers: [cust("cus_SECRETbtb", "bell@example.com", null), cust("cus_SECRETnl", "nicole@example.com", "nicole-levin")],
  });
  const planned = await admin.backfill({}, { stripe });
  assert.deepEqual(planned.plan.todo.map((t) => t.site), ["beyond-the-bell"]);
  assert.equal(stripe.writes().length, 0);
  const done = await admin.backfill({ confirm: true }, { stripe });
  assert.deepEqual(done.results, [{ site: "beyond-the-bell", customerId: "cus_SECRETbtb", ok: true }]);
  assert.deepEqual(stripe.db.customers[0].metadata, { wl_site: "beyond-the-bell", wl_starts_at: "2027-03-01" });
  const again = await admin.backfill({ confirm: true }, { stripe });
  assert.equal(again.needsConfirm, false);
  assert.equal(again.plan.todo.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// HTTP: auth and CSRF

async function withServer(fn) {
  const stripe = fakeStripe({ customers: [cust("cus_A", "nicole@example.com", "nicole-levin")] });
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

test("admin auth: refuses a missing header, a wrong email, an unconfigured list, and other casings of /admin", async () => {
  fresh();
  process.env.SITE_BILLING_ADMIN_EMAILS = "Joe@Example.com, other@example.com";
  await withServer(async (base) => {
    const get = (p, headers = {}) => fetch(`${base}${p}`, { headers });
    let res = await get("/admin/api/sites");
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /Not signed in/);

    res = await get("/admin/api/sites", { "X-Auth-Request-Email": "mallory@example.com" });
    assert.equal(res.status, 404, "never 401/403: the SSO chain would turn those into a sign-in loop");
    assert.match((await res.json()).error, /isn't a billing admin/);

    res = await get("/ADMIN/api/sites", { "X-Auth-Request-Email": "joe@example.com" });
    assert.equal(res.status, 404, "only the exact /admin path, which Traefik routes through the SSO");

    res = await get("/admin/api/sites", { "X-Auth-Request-Email": "joe@example.com" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.admin, "joe@example.com");
    assert.ok(body.sites.find((s) => s.id === "a-new-day-coaching-crm").billedWith);
    assert.match(body.sites.find((s) => s.id === "nicole-levin").joinUrl, /\/join\/nicole-levin\/[0-9a-f]{32}$/);

    res = await get("/admin", { "X-Auth-Request-Email": "joe@example.com", Accept: "text/html" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.match(await res.text(), /Billing admin/);

    delete process.env.SITE_BILLING_ADMIN_EMAILS;
    res = await get("/admin/api/sites", { "X-Auth-Request-Email": "joe@example.com" });
    assert.equal(res.status, 404);
    assert.match((await res.json()).error, /isn't configured/);
  });
});

test("admin POSTs need JSON from the same origin", async () => {
  fresh();
  process.env.SITE_BILLING_ADMIN_EMAILS = "joe@example.com";
  try {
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
  } finally {
    delete process.env.SITE_BILLING_ADMIN_EMAILS;
  }
});
