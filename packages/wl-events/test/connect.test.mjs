// Task 9: Connect onboarding and status (R5.1-R5.3), with a mocked Stripe.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv, ACCOUNT } from "./helpers/setup.mjs";
const require = createRequire(import.meta.url);

useEnv();
const { onboardingLink, accountStatus, STANDARD_CONTROLLER } = require("../lib/connect.js");
const { getSite, accountMap } = require("../lib/sites.js");

function fakeStripe(account = {}) {
  const calls = { accounts: [], links: [] };
  return {
    calls,
    accounts: {
      create: async (p) => (calls.accounts.push(p), { id: "acct_NEW123" }),
      retrieve: async (id) => ({ id, ...account }),
    },
    accountLinks: {
      create: async (p) => (calls.links.push(p), { url: "https://connect.stripe.com/setup/s/x", expires_at: 1800000000 }),
    },
  };
}

test("the owner's account is Standard: full Dashboard, owner pays Stripe fees, Stripe handles details [R5.1]", () => {
  assert.deepEqual(STANDARD_CONTROLLER, {
    stripe_dashboard: { type: "full" },
    fees: { payer: "account" },
    losses: { payments: "stripe" },
    requirement_collection: "stripe",
  });
});

test("an onboarding link for a site that already has an account [R5.1]", async () => {
  const stripe = fakeStripe();
  const out = await onboardingLink(getSite("room01890"), { stripe });
  assert.equal(out.account, ACCOUNT);
  assert.equal(out.created, false);
  assert.equal(out.url, "https://connect.stripe.com/setup/s/x");
  assert.equal(stripe.calls.accounts.length, 0);
  assert.deepEqual(stripe.calls.links[0], {
    account: ACCOUNT,
    type: "account_onboarding",
    refresh_url: "https://wl-events.joed.dev/v1/connect/room01890/refresh",
    return_url: "https://wl-events.joed.dev/v1/connect/room01890/return",
  });
});

test("a site with no account needs createAccount, which creates a Standard account [R5.1, R5.3]", async () => {
  const site = { ...getSite("room01890"), stripeAccount: null };
  await assert.rejects(onboardingLink(site, { stripe: fakeStripe() }), { statusCode: 409 });
  const stripe = fakeStripe();
  const out = await onboardingLink(site, { stripe, createAccount: true });
  assert.deepEqual(stripe.calls.accounts[0].controller, STANDARD_CONTROLLER);
  assert.equal(stripe.calls.accounts[0].type, undefined, "controller properties, not the legacy type");
  assert.equal(out.account, "acct_NEW123");
  assert.equal(out.created, true);
  assert.match(out.nextStep, /WL_EVENTS_ACCOUNTS_JSON/);
});

test("status says whether the account can take charges [R5.2]", async () => {
  const ready = await accountStatus(getSite("room01890"), {
    stripe: fakeStripe({ charges_enabled: true, payouts_enabled: true, details_submitted: true, requirements: { currently_due: [] }, controller: { stripe_dashboard: { type: "full" }, fees: { payer: "account" } } }),
  });
  assert.equal(ready.connected, true);
  assert.equal(ready.chargesEnabled, true);
  assert.equal(ready.dashboard, "full");
  const pending = await accountStatus(getSite("room01890"), { stripe: fakeStripe({ charges_enabled: false, requirements: { currently_due: ["external_account"] } }) });
  assert.equal(pending.chargesEnabled, false);
  assert.deepEqual(pending.currentlyDue, ["external_account"]);
  const none = await accountStatus({ ...getSite("room01890"), stripeAccount: null }, { stripe: fakeStripe() });
  assert.equal(none.connected, false);
});

test("only acct_ ids are read from WL_EVENTS_ACCOUNTS_JSON; anything else is dropped [R5.3]", () => {
  const env = { WL_EVENTS_ACCOUNTS_JSON: JSON.stringify({ room01890: "sk_live_oops", "not-a-site": "acct_1" }) };
  assert.deepEqual(accountMap(env), {});
  assert.deepEqual(accountMap({ WL_EVENTS_ACCOUNTS_JSON: "not json" }), {});
  assert.deepEqual(accountMap({}), {});
  assert.deepEqual(accountMap({ WL_EVENTS_ACCOUNTS_JSON: '{"room01890":"acct_9"}' }), { room01890: "acct_9" });
});
