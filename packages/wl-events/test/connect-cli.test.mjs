// WL-31: the operator CLI (scripts/connect.mjs) and its readiness check, with a mocked Stripe.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createFakeFirestore } from "./helpers/fake-firestore.mjs";
import { useEnv, ACCOUNT } from "./helpers/setup.mjs";
import { run } from "../scripts/connect.mjs";
const require = createRequire(import.meta.url);

useEnv();
const { REQUIRED_WEBHOOK_EVENTS, hideSecrets } = require("../lib/readiness.js");
const { OUTCOMES, REFUND_EVENTS = [] } = require("../lib/webhooks.js");
const { keyMode } = require("../lib/stripe-client.js");

const LIVE_KEY = "sk_live_fakeForUnitTests";
const HOOK = "https://wl-events.joed.dev/v1/webhooks/stripe";
const READY = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  capabilities: { card_payments: "active" },
  requirements: { currently_due: [], past_due: [], pending_verification: [] },
  settings: { payments: { statement_descriptor: "ROOM 01890" } },
  metadata: { wlSite: "room01890" },
};
const endpoint = (extra = {}) => ({ id: "we_1", url: HOOK, status: "enabled", enabled_events: [...REQUIRED_WEBHOOK_EVENTS], ...extra });
const stripeError = (code, message) => Object.assign(new Error(message), { code, statusCode: 403 });

/** `accounts`: what the key can see, by id; anything else is Stripe's account_invalid. */
function fakeStripe({ accounts = { [ACCOUNT]: READY }, endpoints = [endpoint()], linkError } = {}) {
  const calls = { created: [], links: [] };
  const pageOf = (all) => async ({ starting_after } = {}) => {
    // One per page, so paging is exercised.
    const i = starting_after ? all.findIndex((x) => x.id === starting_after) + 1 : 0;
    return { data: all.slice(i, i + 1), has_more: i + 1 < all.length };
  };
  return {
    calls,
    accounts: {
      create: async (p) => (calls.created.push(p), { id: "acct_NEW123" }),
      retrieve: async (id) => {
        if (!accounts[id]) throw stripeError("account_invalid", `The provided key 'sk_live_****ests' does not have access to account '${id}'`);
        return { id, ...accounts[id] };
      },
      list: pageOf(Object.entries(accounts).map(([id, a]) => ({ id, ...a }))),
    },
    accountLinks: {
      create: async (p) => {
        if (linkError) throw linkError;
        calls.links.push(p);
        return { url: "https://connect.stripe.com/setup/s/x", expires_at: 1800000000 };
      },
    },
    webhookEndpoints: { list: pageOf(endpoints) },
  };
}

async function cli(args, { stripe = fakeStripe(), key = LIVE_KEY, accounts = { room01890: ACCOUNT }, db = createFakeFirestore(), env = {} } = {}) {
  const lines = [];
  const code = await run(args.split(" "), {
    env: { WL_EVENTS_STRIPE_SECRET_KEY: key, WL_EVENTS_STRIPE_WEBHOOK_SECRET: "whsec_fakeForUnitTests", WL_EVENTS_ACCOUNTS_JSON: JSON.stringify(accounts), ...env },
    getStripe: () => stripe,
    dbFor: () => db,
    print: (l) => lines.push(l),
  });
  const text = lines.join("\n");
  assert.doesNotMatch(text, /(sk|rk|whsec)_(live|test|fake)/, "never prints a key");
  return { code, text, stripe };
}

test("key mode comes from the prefix; secrets are hidden in any message", () => {
  const mode = (k) => keyMode({ WL_EVENTS_STRIPE_SECRET_KEY: k });
  assert.deepEqual(["sk_live_a", "rk_live_a", "sk_test_a", "", "pk_live_a"].map(mode), ["live", "live", "test", "missing", "unknown"]);
  assert.equal(hideSecrets("key 'sk_live_****1234' and whsec_abc."), "key '[key hidden]' and [key hidden]");
});

test("the required webhook events cover everything lib/webhooks.js handles, plus refunds", () => {
  const handled = new Set([...Object.keys(OUTCOMES), ...REFUND_EVENTS, "charge.refunded"]);
  assert.deepEqual([...REQUIRED_WEBHOOK_EVENTS].sort(), [...handled].sort());
});

test("check: everything in place is READY, and says what it can't see", async () => {
  const { code, text, stripe } = await cli("room01890 check");
  assert.equal(code, 0);
  assert.match(text, /LIVE/);
  assert.match(text, /READY: real sales are on/);
  assert.match(text, /Webhook scope.*\n.*Connected accounts/);
  assert.deepEqual(stripe.calls, { created: [], links: [] }, "read-only");
});

test("check: a test key fails at once, unless --test; a live key with --test fails too", async () => {
  const test1 = await cli("room01890 check", { key: "sk_test_fake" });
  assert.equal(test1.code, 1);
  assert.match(test1.text, /FAIL {2}Stripe key: TEST/);
  const rehearsal = await cli("room01890 check --test", { key: "sk_test_fake" });
  assert.equal(rehearsal.code, 0);
  assert.match(rehearsal.text, /says nothing about live mode/);
  assert.equal((await cli("room01890 check --test")).code, 1);
  assert.match((await cli("room01890 check", { key: "" })).text, /FAIL {2}Stripe key: not set/);
});

test("a live key with the leftover test account fails clearly in every command", async () => {
  const stripe = fakeStripe({ accounts: {} });
  for (const command of ["status", "check", "link"]) {
    const { code, text } = await cli(`room01890 ${command}`, { stripe });
    assert.equal(code, 1, command);
    assert.match(text, /live key can't use acct_TESTroom01890/, command);
    assert.match(text, /probably a test-mode account/, command);
  }
  assert.equal(stripe.calls.links.length, 0);
});

test("check: an unfinished account lists what's wrong", async () => {
  const unfinished = { charges_enabled: false, payouts_enabled: false, details_submitted: false, requirements: { currently_due: ["external_account"], past_due: ["external_account"], disabled_reason: "requirements.past_due" } };
  const { code, text } = await cli("room01890 check", { stripe: fakeStripe({ accounts: { [ACCOUNT]: unfinished } }) });
  assert.equal(code, 1);
  for (const name of ["Onboarding", "Charges", "Card payments", "Payouts", "Requirements"]) assert.match(text, new RegExp(`FAIL {2}${name}:`));
  assert.match(text, /still needs: external_account\n/);
  assert.match(text, /NOT READY: 5 problem/);
});

test("check: webhook endpoint missing, disabled, duplicated, or without charge.refunded", async () => {
  const text = async (endpoints, env) => {
    const r = await cli("room01890 check", { stripe: fakeStripe({ endpoints }), env });
    assert.equal(r.code, 1);
    return r.text;
  };
  assert.match(await text([endpoint({ url: "https://elsewhere.example/hook" })]), /no live-mode endpoint/);
  assert.match(await text([endpoint({ status: "disabled" })]), /we_1 is disabled/);
  assert.match(await text([endpoint(), endpoint({ id: "we_2" })]), /2 enabled endpoints/);
  assert.match(await text([endpoint({ enabled_events: REQUIRED_WEBHOOK_EVENTS.slice(0, 4) })]), /doesn't send: charge\.refunded/);
  assert.match(await text([endpoint()], { WL_EVENTS_STRIPE_WEBHOOK_SECRET: "" }), /FAIL {2}Webhook secret: not set/);
  assert.match(await text([endpoint()], { WL_EVENTS_STRIPE_WEBHOOK_SECRET: "nope" }), /isn't a signing secret/);
  assert.equal((await cli("room01890 check", { stripe: fakeStripe({ endpoints: [endpoint({ enabled_events: ["*"] })] }) })).code, 0);
});

test("check: test payments still holding places are pointed out, without names", async () => {
  const db = createFakeFirestore();
  db._put("registrations-R01/r1", { status: "paid", sessionId: "cs_test_1", eventId: "ev1", name: "Pat Example" });
  db._put("registrations-R01/r2", { status: "paid", sessionId: "cs_live_1", eventId: "ev2" });
  db._put("bookings-R01/b1", { status: "confirmed", sessionId: "cs_test_2" });
  db._put("bookings-R01/b2", { status: "confirmed", sessionId: null });
  const { code, text } = await cli("room01890 check", { db });
  assert.equal(code, 0);
  assert.match(text, /1 registration\(s\) on event\(s\) ev1; booking\(s\) b1\n/);
  assert.doesNotMatch(text, /Pat/);
});

test("check --account: a ready account that isn't mapped yet gets the exact variable value", async () => {
  const { code, text } = await cli("room01890 check --account acct_LIVE9", { accounts: {}, stripe: fakeStripe({ accounts: { acct_LIVE9: READY } }) });
  assert.equal(code, 0);
  assert.match(text, /sales are NOT on/);
  assert.match(text, /^ {2}\{"room01890":"acct_LIVE9"\}$/m);
});

test("link --create-account creates one account and prints the variable value", async () => {
  const { code, text, stripe } = await cli("room01890 link --create-account", { accounts: {}, stripe: fakeStripe({ accounts: {} }) });
  assert.equal(code, 0);
  assert.equal(stripe.calls.created.length, 1);
  assert.equal(stripe.calls.links[0].account, "acct_NEW123");
  assert.match(text, /https:\/\/connect\.stripe\.com\/setup\/s\/x/);
  assert.match(text, /^ {2}\{"room01890":"acct_NEW123"\}$/m);
});

test("link --create-account refuses when an account is mapped, or exists unmapped", async () => {
  const mapped = await cli("room01890 link --create-account");
  assert.equal(mapped.code, 1);
  assert.match(mapped.text, /already mapped/);
  const other = { ...READY, metadata: {} };
  const unmapped = await cli("room01890 link --create-account", { accounts: {}, stripe: fakeStripe({ accounts: { acct_OTHER: other, acct_LOST: READY } }) });
  assert.equal(unmapped.code, 1);
  assert.match(unmapped.text, /link --account acct_LOST/);
  assert.equal(mapped.stripe.calls.created.length + unmapped.stripe.calls.created.length, 0);
});

test("link: refuses the wrong mode, no account, and another site's account", async () => {
  const wrong = await cli("room01890 link", { key: "sk_test_fake" });
  assert.equal(wrong.code, 1);
  assert.match(wrong.text, /FAIL {2}Stripe key: TEST/);
  assert.match((await cli("room01890 link", { accounts: {} })).text, /none is mapped/);
  const foreign = await cli("room01890 link --account acct_B", { stripe: fakeStripe({ accounts: { acct_B: { ...READY, metadata: { wlSite: "other" } } } }) });
  assert.equal(foreign.code, 1);
  assert.equal(wrong.stripe.calls.links.length + foreign.stripe.calls.links.length, 0);
  assert.equal((await cli("room01890 link")).code, 0);
});

test("link: if Stripe creates the account but not the link, the new id is still printed", async () => {
  const stripe = fakeStripe({ accounts: {}, linkError: new Error("Set your platform's name first") });
  const { code, text } = await cli("room01890 link --create-account", { accounts: {}, stripe });
  assert.equal(code, 1);
  assert.match(text, /Created account acct_NEW123/);
});

test("status finds an account that was created but never mapped", async () => {
  const { code, text } = await cli("room01890 status", { accounts: {} });
  assert.equal(code, 0);
  assert.match(text, /not mapped: acct_TESTroom01890/);
});

test("bad arguments print the usage and exit 2", async () => {
  for (const args of ["room01890", "nowhere status", "room01890 sell", "room01890 check --create-account", "room01890 link --account nope", "room01890 status --wat"]) {
    const { code, text } = await cli(args);
    assert.equal(code, 2, args);
    assert.match(text, /Usage:/);
  }
});
