// Unit tests for the integration helpers' guards (WL-33 task 5): test keys only, prefix required on
// `pr`, and replayed events signed the way wl-events checks them. No network, no Firestore.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { target, parseUrls, appUrl, defer, runDeferred, parseEnvFile, setting } from "./target.mjs";
import { assertTestKey, isTestKey, stripeClient, formEncode, signPayload, replayEvent, testAccountParams } from "./stripe.mjs";
import { checkCollection, siteFirestore } from "./firestore.mjs";

// Resolve stripe the way wl-events does (its own node_modules, or hoisted to the root).
const require = createRequire(new URL("../../../packages/wl-events/package.json", import.meta.url));

test("stripe: only test-mode keys are accepted", () => {
  for (const ok of ["sk_test_abc123", "rk_test_XYZ9"]) assert.equal(isTestKey(ok), true, ok);
  for (const bad of ["sk_live_abc123", "rk_live_abc", "pk_test_abc", "", null, undefined, "sk_test_", "whsec_abc"]) {
    assert.equal(isTestKey(bad), false, String(bad));
  }
  assert.throws(() => assertTestKey("sk_live_secretvalue"), (e) => /isn't test mode/.test(e.message) && !e.message.includes("secretvalue"));
  assert.throws(() => assertTestKey(""), /No Stripe key/);
  assert.throws(() => stripeClient("sk_live_secretvalue"), /isn't test mode/);
});

test("stripe: client sends the pinned version and the connected account", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ id: "x" }) };
  };
  const s = stripeClient("sk_test_abc", { fetchImpl });
  await s.request("POST", "/checkout/sessions/cs_1/expire", {}, { account: "acct_1" });
  await s.request("GET", "/events", { type: "checkout.session.completed", limit: 5 });
  assert.equal(calls[0].init.headers["Stripe-Account"], "acct_1");
  assert.equal(calls[0].init.headers["Stripe-Version"], "2024-06-20");
  assert.match(calls[1].url, /\/v1\/events\?type=checkout\.session\.completed&limit=5$/);
});

test("stripe: form encoding nests like Stripe expects", () => {
  const qs = formEncode({ a: { b: { c: 1 } }, list: ["x", "y"], skip: null }).toString();
  assert.equal(decodeURIComponent(qs), "a[b][c]=1&list[0]=x&list[1]=y");
});

test("stripe: test account is platform-collected, tagged and charge-ready", () => {
  const p = testAccountParams("qa", { now: 0 });
  assert.deepEqual(p.controller, {
    fees: { payer: "application" },
    losses: { payments: "application" },
    requirement_collection: "application",
    stripe_dashboard: { type: "none" },
  });
  assert.equal(p.metadata.sdet, "true");
  assert.equal(p.metadata.sdet_env, "qa");
  assert.equal(p.capabilities.card_payments.requested, true);
});

test("stripe: a replayed event passes wl-events' signature check", async () => {
  const Stripe = require("stripe");
  const secret = "whsec_test_unit";
  let sent;
  const fetchImpl = async (_url, init) => {
    sent = init;
    return { status: 200, json: async () => ({ ok: true, duplicate: true }) };
  };
  const res = await replayEvent({ id: "evt_1", type: "checkout.session.completed", data: { object: {} } }, { secret, url: "http://x", account: "acct_9", fetchImpl });
  assert.equal(res.body.duplicate, true);
  const event = new Stripe("sk_test_x").webhooks.constructEvent(sent.body, sent.headers["Stripe-Signature"], secret);
  assert.equal(event.id, "evt_1");
  assert.equal(event.account, "acct_9");
  assert.throws(() => signPayload("{}", "not-a-secret"), /whsec_/);
});

test("target: pr needs a PR number and gets the prefix", () => {
  const t = target({ SDET_TARGET: "pr", SDET_PR: "135", SDET_RUN_ID: "sdet-1-1", SDET_URLS: '{"wl-events":"https://pr-135-wl-events.joed.dev/"}' });
  assert.deepEqual([t.kind, t.pr, t.prefix, t.runId], ["pr", "135", "qa-pr-135-", "sdet-1-1"]);
  assert.equal(appUrl(t, "wl-events"), "https://pr-135-wl-events.joed.dev");
  assert.equal(appUrl(t, "room01890"), "https://pr-135-room01890.joed.dev");
  assert.throws(() => target({ SDET_TARGET: "pr" }), /SDET_PR/);
  assert.throws(() => target({ SDET_TARGET: "staging" }), /pr" or "prod/);
  assert.equal(target({}).configured, false);
  assert.equal(target({ SDET_TARGET: "prod" }).prefix, "");
});

test("target: urls accept {app:url} and [{app,url}]", () => {
  assert.deepEqual(parseUrls('[{"app":"a","url":"https://a/"},{"app":"b","url":"https://b"}]'), { a: "https://a", b: "https://b" });
  assert.deepEqual(parseUrls('{"a":"https://a"}'), { a: "https://a" });
  assert.deepEqual(parseUrls(""), {});
});

test("target: deferred cleanup runs last-first and survives failures", async () => {
  const order = [];
  defer("one", () => order.push(1));
  defer("boom", () => {
    throw new Error("nope");
  });
  defer("three", () => order.push(3));
  const failures = await runDeferred(() => {});
  assert.deepEqual(order, [3, 1]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].label, "boom");
});

test("target: settings come from env first; prod never reads the QA file", () => {
  assert.deepEqual(parseEnvFile("A=1\n# c\nB=x=y\r\n"), { A: "1", B: "x=y" });
  assert.equal(setting({ kind: "prod" }, "X", { X: "from-env" }), "from-env");
  assert.equal(setting({ kind: "prod" }, "X", {}), "");
});

test("firestore: pr runs refuse collections without the prefix", () => {
  const pr = { kind: "pr", pr: "135", prefix: "qa-pr-135-" };
  assert.equal(checkCollection(pr, "qa-pr-135-events-R01", { write: true }), "qa-pr-135-events-R01");
  assert.throws(() => checkCollection(pr, "events-R01"), /must start with "qa-pr-135-"/);
  assert.throws(() => checkCollection(pr, "qa-pr-136-events-R01", { write: true }), /must start/);
  assert.throws(() => checkCollection({ ...pr, prefix: "" }, "events-R01"), /must start/);
  assert.throws(() => checkCollection(pr, "qa-pr-135-a/b"), /Bad collection/);
});

test("firestore: prod runs read but never write", () => {
  const prod = { kind: "prod", prefix: "" };
  assert.equal(checkCollection(prod, "events-R01"), "events-R01");
  assert.throws(() => checkCollection(prod, "events-R01", { write: true }), /don't write to prod/);
  assert.throws(() => checkCollection({ kind: null, prefix: "" }, "events-R01"), /SDET_TARGET/);
});

test("firestore: the site helper adds the prefix itself", async () => {
  const written = [];
  const fakeDb = {
    collection: (name) => ({
      doc: (id) => ({ set: async (d) => written.push([name, id, d]), get: async () => ({ exists: false }), delete: async () => {} }),
    }),
  };
  const fs = siteFirestore({ kind: "pr", pr: "7", prefix: "qa-pr-7-" }, "room01890", { db: fakeDb });
  await fs.set("events-R01", "e1", { title: "t" });
  assert.deepEqual(written[0], ["qa-pr-7-events-R01", "e1", { title: "t" }]);
  assert.equal(await fs.get("events-R01", "nope"), null);
  const prodFs = siteFirestore({ kind: "prod", prefix: "" }, "room01890", { db: fakeDb });
  await assert.rejects(prodFs.set("events-R01", "e1", {}), /don't write to prod/);
});
