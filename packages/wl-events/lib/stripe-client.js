// Copy of site-billing/lib/stripe-client.js (WL-28 design, "Copy or extract?": copy), with wl-events' own key.
// This is Joe's platform key; requests for a site's sales add { stripeAccount: "acct_..." } (lib/sites.js).
const Stripe = require("stripe");

/** Pinned like site-billing. Controller properties and Checkout on connected accounts work on this version. */
const STRIPE_API_VERSION = "2024-06-20";

let stripeSingleton = null;

function stripeConfigured() {
  return Boolean(process.env.WL_EVENTS_STRIPE_SECRET_KEY);
}

/**
 * QA previews set WL_EVENTS_REQUIRE_TEST_MODE=true so a live key can never be used there.
 * Returns an error message, or null when the key is fine.
 */
function keyProblem(env = process.env) {
  const key = env.WL_EVENTS_STRIPE_SECRET_KEY || "";
  if (!key) return "WL_EVENTS_STRIPE_SECRET_KEY is not configured";
  if (String(env.WL_EVENTS_REQUIRE_TEST_MODE) === "true" && !/^(sk|rk)_test_/.test(key)) {
    return "This environment only accepts a Stripe test-mode key";
  }
  return null;
}

/** "live", "test", "missing" or "unknown", from the key's prefix (docs.stripe.com/keys). Never the key itself. */
function keyMode(env = process.env) {
  const key = env.WL_EVENTS_STRIPE_SECRET_KEY || "";
  if (!key) return "missing";
  const match = /^(?:sk|rk)_(live|test)_/.exec(key);
  return match ? match[1] : "unknown";
}

function getStripe() {
  if (stripeSingleton) return stripeSingleton;
  const problem = keyProblem();
  if (problem) {
    const error = new Error(problem);
    error.statusCode = 503;
    throw error;
  }
  stripeSingleton = new Stripe(process.env.WL_EVENTS_STRIPE_SECRET_KEY, {
    apiVersion: STRIPE_API_VERSION,
  });
  return stripeSingleton;
}

/** Tests: use a fake Stripe (or null to go back to the real one). */
function setStripeForTests(fake) {
  stripeSingleton = fake;
}

function resetStripeForTests() {
  stripeSingleton = null;
}

module.exports = { STRIPE_API_VERSION, getStripe, stripeConfigured, keyProblem, keyMode, setStripeForTests, resetStripeForTests };
