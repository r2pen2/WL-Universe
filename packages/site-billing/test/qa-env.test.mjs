import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// scripts/qa/site-billing-qa-env.mjs: the PR preview's read-only live key must prove it can't write before
// it's used. Fake fetch, fake file writes: no network, no sudo.

const qa = await import(new URL("../../../scripts/qa/site-billing-qa-env.mjs", import.meta.url));
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const publicCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8"));

const READ_KEY = "rk_live_abc123";
const stripeAnswer = (status, error) => async (url, init) => {
  stripeAnswer.last = { url, init };
  return new Response(JSON.stringify(error ? { error } : { id: "cus_doesnotexist" }), { status, headers: { "Content-Type": "application/json" } });
};
const refused = stripeAnswer(403, { type: "invalid_request_error", message: "The provided key 'rk_live_***123' does not have the required permissions" });
const canWrite = stripeAnswer(404, { type: "invalid_request_error", code: "resource_missing", message: "No such customer: 'cus_doesnotexist'" });

test("read key check: only a 403 on a harmless write counts as read-only", async () => {
  const ok = await qa.checkReadOnlyKey(READ_KEY, { fetchImpl: refused });
  assert.equal(ok.ok, true);
  assert.equal(stripeAnswer.last.url, "https://api.stripe.com/v1/customers/cus_doesnotexist");
  assert.equal(stripeAnswer.last.init.method, "POST");
  assert.match(stripeAnswer.last.init.body, /^metadata\[/);

  const writable = await qa.checkReadOnlyKey(READ_KEY, { fetchImpl: canWrite });
  assert.equal(writable.ok, false);
  assert.match(writable.reason, /CAN write/);

  assert.equal((await qa.checkReadOnlyKey(READ_KEY, { fetchImpl: stripeAnswer(200) })).ok, false);
  assert.equal((await qa.checkReadOnlyKey(READ_KEY, { fetchImpl: stripeAnswer(401, { type: "invalid_request_error" }) })).ok, false);
  assert.equal((await qa.checkReadOnlyKey(READ_KEY, { fetchImpl: async () => { throw new Error("offline"); } })).ok, false);

  let called = false;
  const spy = async () => { called = true; return new Response("{}", { status: 403 }); };
  for (const key of ["sk_live_abc", "rk_test_abc", "sk_test_abc", ""]) {
    assert.equal((await qa.checkReadOnlyKey(key, { fetchImpl: spy })).ok, false, key);
  }
  assert.equal(called, false, "non rk_live_ keys aren't even tried");

  for (const r of [ok, writable]) assert.doesNotMatch(r.reason, /rk_live_|abc123/, "never echoes the key");
});

function deps(overrides = {}) {
  const writes = {};
  const logs = [];
  return {
    writes,
    logs,
    args: {
      pr: "157",
      apps: ["site-billing"],
      key: undefined, // no test key: a fallback writes a no-Stripe env without network
      readKey: READ_KEY,
      clientsJson: JSON.stringify({ "nicole-levin": { stripeCustomerId: "cus_TESTnl" }, "beyond-the-bell": { subscriptionStartsAt: "2027-03-01" } }),
      log: (line) => logs.push(line),
      write: (file, text) => (writes[file] = text),
      writeState: (pr, name, text) => {
        const file = `${qa.qaBillingStateDir(pr)}/${name}`;
        writes[file] = text;
        return file;
      },
      prodCatalog: () => ({ product: { stripePriceId: "price_LIVE", stripeProductId: "prod_LIVE" }, sites: [] }),
      publicCatalog: () => structuredClone(publicCatalog),
      fetchImpl: refused,
      ...overrides,
    },
  };
}

test("ensure with a proven read-only key: SITE_BILLING_READ_ONLY=true and the real catalog in the PR's state volume", async () => {
  const d = deps();
  const result = await qa.ensure(d.args);
  assert.equal(result.readOnly, true);

  const env = d.writes["/opt/services/data/app-env/qa/pr-157/site-billing.env"];
  assert.match(env, /^STRIPE_SECRET_KEY=rk_live_abc123$/m);
  assert.match(env, /^SITE_BILLING_READ_ONLY=true$/m);
  assert.match(env, /^SITE_BILLING_CATALOG_PATH=\/opt\/services\/data\/app-assets\/site-billing\/sites\.json$/m);
  assert.match(env, /^SITE_BILLING_PRICE_ID=$/m, "the price comes from the catalog");
  assert.match(env, /^SITE_BILLING_PUBLIC_URL=https:\/\/pr-157-site-billing\.joed\.dev$/m);

  const catalog = JSON.parse(d.writes["/opt/services/data/app-assets/qa/pr-157/site-billing/sites.json"]);
  assert.equal(catalog.product.stripePriceId, "price_LIVE");
  assert.equal(catalog.product.stripeProductId, "prod_LIVE");
  assert.equal(catalog.sites.find((s) => s.id === "nicole-levin").stripeCustomerId, "cus_TESTnl");
  assert.equal(catalog.sites.find((s) => s.id === "beyond-the-bell").subscriptionStartsAt, "2027-03-01");

  const printed = d.logs.join("\n");
  assert.doesNotMatch(printed, /rk_live_abc123|cus_TESTnl|price_LIVE/, "no key, customer or price values in the log");
});

test("ensure: no prod catalog leaves the price unset", async () => {
  const d = deps({ prodCatalog: () => null });
  await qa.ensure(d.args);
  const catalog = JSON.parse(d.writes["/opt/services/data/app-assets/qa/pr-157/site-billing/sites.json"]);
  assert.equal(catalog.product.stripePriceId, null);
  assert.ok(d.logs.some((l) => l.startsWith("::warning::no live price")));
});

test("ensure: a read key that can write is refused with a warning and never written anywhere", async () => {
  const d = deps({ fetchImpl: canWrite });
  const result = await qa.ensure(d.args);
  assert.equal(result.stripe, false, "falls back (here: no test key, so no Stripe)");
  assert.ok(d.logs.some((l) => /^::warning::SITE_BILLING_QA_STRIPE_READ_KEY not used: it CAN write/.test(l)));
  const env = d.writes["/opt/services/data/app-env/qa/pr-157/site-billing.env"];
  assert.doesNotMatch(env, /rk_live_/);
  assert.match(env, /^SITE_BILLING_READ_ONLY=false$/m);
  assert.equal(Object.keys(d.writes).some((f) => f.endsWith("/sites.json")), false);
});

test("ensure: a secret live key in the read-key slot is refused too", async () => {
  const d = deps({ readKey: "sk_live_abc" });
  await qa.ensure(d.args);
  assert.doesNotMatch(d.writes["/opt/services/data/app-env/qa/pr-157/site-billing.env"], /sk_live_/);
});

test("ensure: bad SITE_BILLING_CLIENTS_JSON still gives a read-only preview, without client ids and without echoing it", async () => {
  const d = deps({ clientsJson: "{not json cus_SECRET" });
  const result = await qa.ensure(d.args);
  assert.equal(result.readOnly, true);
  assert.doesNotMatch(d.logs.join("\n"), /cus_SECRET/);
});

test("ensure does nothing for previews without site-billing", async () => {
  const d = deps({ apps: ["wl-events"] });
  assert.equal(await qa.ensure(d.args), null);
  assert.deepEqual(d.writes, {});
});
