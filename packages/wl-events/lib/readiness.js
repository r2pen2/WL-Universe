// Is a site ready to sell for real? (WL-31) The checks behind `scripts/connect.mjs <site> check`.
// Read-only towards Stripe and Firestore. Each result is { name, level: "ok"|"fail"|"warn", detail, fix }.
const { keyMode } = require("./stripe-client");
const { accountStatus, publicUrl } = require("./connect");
const { registrationsCollection, bookingsCollection } = require("./collections");

/** What the production webhook endpoint must send: lib/webhooks.js's checkout events, and refunds (WL-30). */
const REQUIRED_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "charge.refunded",
];

/** Stripe's messages can quote part of a key ("The provided key 'sk_live_****1234' ..."): hide it. */
function hideSecrets(text) {
  return String(text).replace(/\b(?:sk|rk|pk|whsec)_[^\s'",)]+/g, "[key hidden]");
}

const ok = (name, detail) => ({ name, level: "ok", detail });
const fail = (name, detail, fix) => ({ name, level: "fail", detail, fix });
const warn = (name, detail, fix) => ({ name, level: "warn", detail, fix });

/** The key's mode, and a failure unless it's the expected one. Nothing else is worth checking if it fails. */
function checkKey({ env = process.env, expect = "live" } = {}) {
  const mode = keyMode(env);
  if (mode === expect) {
    return ok("Stripe key", mode === "live" ? "LIVE: real cards, real money" : "TEST: only test cards work, no real money");
  }
  if (mode === "missing") {
    return fail("Stripe key", "not set", "Set the GitHub secret WL_EVENTS_STRIPE_SECRET_KEY, then redeploy wl-events.");
  }
  if (mode === "unknown") {
    return fail("Stripe key", "set, but it isn't a secret key (sk_... or rk_...)", "Set the GitHub secret WL_EVENTS_STRIPE_SECRET_KEY again, then redeploy wl-events.");
  }
  return expect === "live"
    ? fail("Stripe key", "TEST, but a live one is needed: real cards would be refused", "Put the live key in the GitHub secret WL_EVENTS_STRIPE_SECRET_KEY and redeploy wl-events. For a rehearsal in test mode, add --test.")
    : fail("Stripe key", "LIVE, but --test was given", "Leave out --test to work on the live account.");
}

/** Codes Stripe answers when this key can't see that account (docs.stripe.com/error-codes). */
const NO_ACCESS = new Set(["account_invalid", "resource_missing", "livemode_mismatch"]);

/** Why the account couldn't be read, in words; the usual reason is an account from the other mode. */
function accountProblem(error, account, mode) {
  if (NO_ACCESS.has(error.code)) {
    const other = mode === "live" ? "test" : "live";
    return fail(
      "Connected account",
      `this ${mode} key can't use ${account} (${error.code})`,
      `It's probably a ${other}-mode account, which a ${mode} key never sees, or it was disconnected. ` +
        (mode === "live"
          ? `Set WL_EVENTS_ACCOUNTS_JSON to {} so sales stay closed, then create the live account with: link --create-account`
          : `Use an account created with the test key.`),
    );
  }
  return fail("Connected account", `couldn't read ${account}: ${hideSecrets(error.message)}`, "Check the key's permissions and status.stripe.com, then try again.");
}

async function checkAccount(site, { stripe, env = process.env } = {}) {
  const mode = keyMode(env);
  if (!site.stripeAccount) {
    return [fail("Connected account", "none is mapped for this site, so it can't sell", "Create one with link --create-account, or check one that isn't mapped yet with --account acct_...")];
  }
  let status;
  try {
    status = await accountStatus(site, { stripe });
  } catch (error) {
    return [accountProblem(error, site.stripeAccount, mode)];
  }
  if (status.wlSite && status.wlSite !== site.slug) {
    return [fail("Connected account", `${status.account} was created for '${status.wlSite}', not '${site.slug}'`, "Fix the account id.")];
  }
  const again = "The owner finishes this in Stripe: send them through a fresh link (link), or they sign in at dashboard.stripe.com.";
  const out = [ok("Connected account", `${status.account}, readable with the ${mode} key`)];
  out.push(status.detailsSubmitted ? ok("Onboarding", "finished") : fail("Onboarding", "not finished", again));
  out.push(
    status.chargesEnabled
      ? ok("Charges", "enabled")
      : fail("Charges", `off${status.disabledReason ? ` (${status.disabledReason})` : ""}: every checkout would fail`, again),
  );
  out.push(
    status.cardPayments === "active"
      ? ok("Card payments", "active")
      : fail("Card payments", `capability is ${status.cardPayments || "not requested"}`, "Checkout takes cards only. It turns on once Stripe has verified the owner's details; if it stays off, look at the account in the platform's Stripe Dashboard (Connect > Connected accounts)."),
  );
  out.push(status.payoutsEnabled ? ok("Payouts", "enabled") : fail("Payouts", "off: money would stay in Stripe", `${again} Usually the bank account is missing.`));
  const due = [...new Set([...status.pastDue, ...status.currentlyDue])];
  out.push(due.length ? fail("Requirements", `Stripe still needs: ${due.join(", ")}`, again) : ok("Requirements", "nothing outstanding"));
  if (status.pendingVerification.length) {
    out.push(warn("Verification", `Stripe is still checking: ${status.pendingVerification.join(", ")}`, "Nothing to do; run this again later."));
  }
  out.push(
    status.statementDescriptor
      ? ok("Statement descriptor", `"${status.statementDescriptor}" (what buyers see on their card statement)`)
      : warn("Statement descriptor", "not set", "The owner sets it in their Stripe Dashboard, business settings, so buyers recognise the charge."),
  );
  return out;
}

async function webhookEndpoints(stripe) {
  const all = [];
  let startingAfter;
  for (;;) {
    const page = await stripe.webhookEndpoints.list({ limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    all.push(...page.data);
    if (!page.has_more || !page.data.length) return all;
    startingAfter = page.data[page.data.length - 1].id;
  }
}

async function checkWebhook({ stripe, env = process.env } = {}) {
  const url = `${publicUrl(env)}/v1/webhooks/stripe`;
  const mode = keyMode(env);
  const out = [];
  let endpoints = null;
  try {
    endpoints = (await webhookEndpoints(stripe)).filter((e) => e.url === url);
  } catch (error) {
    out.push(fail("Webhook endpoint", `couldn't list them: ${hideSecrets(error.message)}`, "The key needs read access to webhook endpoints."));
  }
  const live = (endpoints || []).filter((e) => e.status === "enabled");
  if (endpoints && !endpoints.length) {
    out.push(
      fail("Webhook endpoint", `no ${mode}-mode endpoint for ${url}: payments would never be recorded`, `In the platform's Stripe Dashboard (${mode} mode), add one with "Events from: Connected accounts" and these events: ${REQUIRED_WEBHOOK_EVENTS.join(", ")}.`),
    );
  } else if (endpoints && !live.length) {
    out.push(fail("Webhook endpoint", `${endpoints[0].id} is disabled`, "Turn it on in the platform's Stripe Dashboard."));
  } else if (live.length > 1) {
    out.push(fail("Webhook endpoint", `${live.length} enabled endpoints have this URL (${live.map((e) => e.id).join(", ")}), but the service knows one signing secret`, "Delete all but the one whose signing secret is in WL_EVENTS_STRIPE_WEBHOOK_SECRET."));
  } else if (live.length) {
    const [endpoint] = live;
    const has = new Set(endpoint.enabled_events);
    const missing = has.has("*") ? [] : REQUIRED_WEBHOOK_EVENTS.filter((e) => !has.has(e));
    out.push(
      missing.length
        ? fail("Webhook endpoint", `${endpoint.id} doesn't send: ${missing.join(", ")}`, "Edit the endpoint in the platform's Stripe Dashboard and add them.")
        : ok("Webhook endpoint", `${endpoint.id} sends every event the service needs`),
    );
    // Stripe's API returns neither the scope nor the secret after creation, so nothing here can prove them.
    out.push(warn("Webhook scope", "Stripe's API doesn't say whose events the endpoint gets", 'Look in the Dashboard: it must say "Connected accounts", not "Your account".'));
  }
  const secret = env.WL_EVENTS_STRIPE_WEBHOOK_SECRET || "";
  const fix = "Put that endpoint's signing secret in the GitHub secret WL_EVENTS_STRIPE_WEBHOOK_SECRET, then redeploy wl-events.";
  if (!secret) out.push(fail("Webhook secret", "not set: every webhook is refused", fix));
  else if (!secret.startsWith("whsec_")) out.push(fail("Webhook secret", "set, but it isn't a signing secret (whsec_...)", fix));
  else out.push(ok("Webhook secret", `set (the first real payment proves it's the ${mode} endpoint's)`));
  return out;
}

/** Spots and bookings paid with test cards: they still take up real places after the switch. */
async function checkTestRecords(site, { db } = {}) {
  const name = "Test payments";
  try {
    const [regs, books] = await Promise.all([
      db.collection(registrationsCollection(site)).where("status", "==", "paid").get(),
      db.collection(bookingsCollection(site)).where("status", "==", "confirmed").get(),
    ]);
    const isTest = (d) => String(d.data().sessionId || "").startsWith("cs_test_");
    const events = [...new Set(regs.docs.filter(isTest).map((d) => d.data().eventId))];
    const regCount = regs.docs.filter(isTest).length;
    const bookings = books.docs.filter(isTest).map((d) => d.id);
    if (!regCount && !bookings.length) return ok(name, "none are holding spots or times");
    const parts = [];
    if (regCount) parts.push(`${regCount} registration(s) on event(s) ${events.join(", ")}`);
    if (bookings.length) parts.push(`booking(s) ${bookings.join(", ")}`);
    return warn(name, `still holding places: ${parts.join("; ")}`, "Cancel them on the site, without a refund: a live key can't refund a test payment.");
  } catch (error) {
    return warn(name, `couldn't read the site's records: ${hideSecrets(error.message)}`, "Look for old test registrations and bookings on the site by hand.");
  }
}

/** Every check, in order. `dbFor` is only called with a live key. */
async function readiness(site, { getStripe, dbFor, env = process.env, expect = "live" }) {
  const key = checkKey({ env, expect });
  if (key.level === "fail") return [key];
  let stripe;
  try {
    stripe = getStripe();
  } catch (error) {
    return [fail("Stripe key", hideSecrets(error.message), "Fix WL_EVENTS_STRIPE_SECRET_KEY, then redeploy wl-events.")];
  }
  const [account, webhook] = await Promise.all([checkAccount(site, { stripe, env }), checkWebhook({ stripe, env })]);
  const records = [];
  if (expect === "live") {
    let db = null;
    try {
      db = dbFor(site.slug);
    } catch (error) {
      records.push(fail("Firestore", hideSecrets(error.message), "Sales can't be recorded without it; check the site's service account file."));
    }
    if (db) records.push(await checkTestRecords(site, { db }));
  }
  return [key, ...account, ...webhook, ...records];
}

module.exports = { REQUIRED_WEBHOOK_EVENTS, hideSecrets, checkKey, accountProblem, checkAccount, checkWebhook, checkTestRecords, readiness };
