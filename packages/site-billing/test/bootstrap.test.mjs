import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs the real scripts/billing/bootstrap-stripe.mjs the way the deploy does (copied out of the repo on its
// own, on a fresh copy of the public catalog) against a fake Stripe. What matters: no run ever reprices an
// existing client, and room01890's own amount is never replaced by the shared one.

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "../../..");
const publicCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8"));
const WEBHOOK = "https://billing.joed.dev/v1/webhooks/stripe";

const price = (id, usd) => ({ id, product: "prod_host", unit_amount: usd * 100, currency: "usd", recurring: { interval: "month" } });
const sub = (id, priceId, customer = `cus_${id}`) => ({ id, customer, status: "active", items: { data: [{ id: `si_${id}`, price: { id: priceId } }] } });

/** Stripe as it is today: the shared $20 price, and live clients on it or on older prices. */
const liveStripe = (extra = {}) => ({
  writes: [],
  products: [{ id: "prod_host", name: "Standard web hosting", metadata: { wlKind: "standard-web-hosting" } }],
  prices: [price("price_20", 20)],
  subscriptions: [sub("sub_nl", "price_20"), sub("sub_btb", "price_20")],
  webhook_endpoints: [{ id: "we_1", url: WEBHOOK, enabled_events: ["*"] }],
  ...extra,
});

function setup(db) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-bootstrap-"));
  const script = path.join(tmp, "wl-billing-bootstrap-stripe.mjs");
  const dbFile = path.join(tmp, "stripe.json");
  const catalogFile = path.join(tmp, "sites.json");
  fs.copyFileSync(path.join(repoRoot, "scripts/billing/bootstrap-stripe.mjs"), script);
  fs.writeFileSync(dbFile, JSON.stringify(db));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SITE_BILLING_|STRIPE_|DRY_RUN|NODE_)/.test(k)));
  return {
    catalogFile,
    stripe: () => JSON.parse(fs.readFileSync(dbFile, "utf8")),
    /** One deploy: a fresh catalog copy (optionally edited), then bootstrap. */
    run(edit = () => {}, args = []) {
      const catalog = structuredClone(publicCatalog);
      edit(catalog, (id) => catalog.sites.find((s) => s.id === id));
      fs.writeFileSync(catalogFile, JSON.stringify(catalog));
      const r = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(path.join(here, "helpers/fake-stripe-fetch.mjs")).href, script, "--write-catalog", catalogFile, ...args],
        { encoding: "utf8", env: { ...env, FAKE_STRIPE_DB: dbFile, SITE_BILLING_API_KEY: "test-key", STRIPE_SECRET_KEY: `sk_test_${"x".repeat(24)}` } },
      );
      const out = JSON.parse(fs.readFileSync(catalogFile, "utf8"));
      return { ...r, catalog: out, site: (id) => out.sites.find((s) => s.id === id) };
    },
  };
}

const priceOf = (db, id) => db.subscriptions.find((s) => s.id === id).items.data[0].price.id;
const subWrites = (db) => db.writes.filter((w) => w.path.startsWith("/v1/subscriptions"));

test("the catalogs: $20 shared, room01890 at $40, and no other site has its own amount", () => {
  for (const file of ["deploy/billing/sites.json", "packages/site-billing/data/sites.json"]) {
    const c = JSON.parse(fs.readFileSync(path.join(repoRoot, file), "utf8"));
    assert.equal(c.product.monthlyRetainerUsd, 20, file);
    assert.deepEqual(c.sites.filter((s) => s.monthlyRetainerUsd != null).map((s) => [s.id, s.monthlyRetainerUsd]), [["room01890", 40]], file);
  }
});

test("deploys: the only Stripe write is one new $40 price; re-running writes nothing; no subscription is touched", () => {
  const t = setup(liveStripe());
  for (let i = 0; i < 2; i++) {
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.catalog.product.stripePriceId, "price_20");
    assert.equal(r.site("room01890").stripePriceId, "prices_new1");
    assert.equal(r.site("room01890").monthlyRetainerUsd, 40);
    assert.deepEqual(r.catalog.sites.filter((s) => s.stripePriceId).map((s) => s.id), ["room01890"]);
    assert.deepEqual(t.stripe().writes, [
      { path: "/v1/prices", form: { product: "prod_host", currency: "usd", unit_amount: "4000", "recurring[interval]": "month" } },
    ]);
  }
});

test("even a catalog that names subscriptions: $20 clients stay on $20 and room01890 on $40, run after run", () => {
  const db = liveStripe();
  db.prices.push(price("price_40", 40));
  db.subscriptions.push(sub("sub_room", "price_40"));
  const t = setup(db);
  const named = (_c, site) => {
    site("nicole-levin").stripeSubscriptionId = "sub_nl";
    site("beyond-the-bell").stripeSubscriptionId = "sub_btb";
    site("room01890").stripeSubscriptionId = "sub_room";
  };
  for (let i = 0; i < 2; i++) {
    const r = t.run(named);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(t.stripe().writes, []);
  }
});

test("repricing the shared product on purpose moves the $20 clients it names, never room01890", () => {
  const db = liveStripe();
  db.prices.push(price("price_40", 40));
  db.subscriptions.push(sub("sub_room", "price_40"));
  const t = setup(db);
  const r = t.run((c, site) => {
    c.product.monthlyRetainerUsd = 25;
    site("nicole-levin").stripeSubscriptionId = "sub_nl";
    site("room01890").stripeSubscriptionId = "sub_room";
  });
  assert.equal(r.status, 0, r.stderr);
  const after = t.stripe();
  assert.equal(priceOf(after, "sub_nl"), r.catalog.product.stripePriceId);
  assert.equal(priceOf(after, "sub_room"), "price_40");
  assert.equal(subWrites(after).length, 1);
});

test("bootstrapping room01890 itself (--site) subscribes it at $40 and keeps its amount in the catalog", () => {
  const t = setup(liveStripe({ customers: [] }));
  const r = t.run(undefined, ["--site", "room01890"]);
  assert.equal(r.status, 0, r.stderr);
  const [created] = subWrites(t.stripe());
  assert.equal(created.form["items[0][price]"], r.site("room01890").stripePriceId);
  assert.notEqual(r.site("room01890").stripePriceId, r.catalog.product.stripePriceId);
  assert.equal(r.site("room01890").monthlyRetainerUsd, 40);
});

test("a bad amount stops the deploy before any Stripe write", () => {
  for (const bad of ["40", 0, -1]) {
    const t = setup(liveStripe());
    const r = t.run((_c, site) => { site("room01890").monthlyRetainerUsd = bad; });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /'room01890': monthlyRetainerUsd must be a positive number/);
    assert.deepEqual(t.stripe().writes, []);
  }
});

test("what bootstrap writes is what sign-ups use: room01890 $40, everyone else the shared $20", () => {
  const t = setup(liveStripe());
  const r = t.run();
  process.env.SITE_BILLING_CATALOG_PATH = t.catalogFile;
  process.env.SITE_BILLING_STATE_DIR = path.join(path.dirname(t.catalogFile), "state");
  const catalog = require("../lib/catalog.js");
  for (const site of catalog.listSites()) {
    const own = site.id === "room01890";
    assert.equal(catalog.priceIdFor(site), own ? r.site("room01890").stripePriceId : "price_20", site.id);
    assert.equal(catalog.monthlyUsdFor(site), own ? 40 : 20, site.id);
  }
});

test("provision-site refuses to offer room01890 any other amount", () => {
  const r = spawnSync(process.execPath, [path.join(repoRoot, "scripts/billing/provision-site.mjs")], {
    encoding: "utf8",
    env: { ...process.env, DRY_RUN: "1", STRIPE_SECRET_KEY: "unused", SITE_IDS: "", SITE_ID: "room01890", PRICE_PER_MONTH: "20", CUSTOMER_EMAIL: "client@example.com" },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /'room01890' is \$40\/month in sites\.json/);
});
