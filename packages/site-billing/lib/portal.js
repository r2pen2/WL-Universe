const { getSite, listSites, sharedPriceId, refreshFromStripe } = require("./catalog");
const { SITE_IDS_KEY, PRIMARY_KEY } = require("./stripe-directory");
const { assertWritable } = require("./read-only");
const logger = require("./logger");
const { getStripe } = require("./stripe-client");

async function createPortalSession(siteId, returnUrl, { stripe } = {}) {
  assertWritable();
  const site = getSite(siteId);
  if (!site) {
    const err = new Error(`Unknown site '${siteId}'`);
    err.statusCode = 404;
    throw err;
  }
  if (!site.stripeCustomerId) {
    const err = new Error(
      `Site '${siteId}' has no billing customer yet: send its join link or link its subscription on billing.joed.dev/admin`,
    );
    err.statusCode = 400;
    throw err;
  }

  const defaultReturn =
    process.env.SITE_BILLING_PORTAL_RETURN_URL ||
    "https://billing.joed.dev/v1/status";
  const session = await (stripe || getStripe()).billingPortal.sessions.create({
    customer: site.stripeCustomerId,
    return_url: returnUrl || defaultReturn,
  });

  return {
    ok: true,
    site: site.id,
    url: session.url,
  };
}

/**
 * Bootstrap helper: create (or reuse) a Stripe Customer + Subscription
 * and return ids to paste into deploy/billing/sites.json.
 */
async function createSubscription({
  siteId,
  customerEmail,
  priceId,
  customerName,
}) {
  assertWritable();
  const site = getSite(siteId);
  if (!site) {
    const err = new Error(`Unknown site '${siteId}'`);
    err.statusCode = 404;
    throw err;
  }

  const stripe = getStripe();
  const price = priceId || sharedPriceId();
  if (!price) {
    const err = new Error(
      "priceId is required (body or catalog product.stripePriceId)",
    );
    err.statusCode = 400;
    throw err;
  }
  if (!customerEmail) {
    const err = new Error("customerEmail is required");
    err.statusCode = 400;
    throw err;
  }

  let customerId = site.stripeCustomerId;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: customerEmail,
      name: customerName || site.label || site.id,
      metadata: { wlSiteId: site.id },
    });
    customerId = customer.id;
  }

  const subscription = await stripe.subscriptions.create({
    customer: customerId,
    items: [{ price }],
    // The record of which sites this subscription pays for (lib/stripe-directory.js).
    metadata: {
      [PRIMARY_KEY]: site.id,
      [SITE_IDS_KEY]: [site.id, ...listSites().filter((s) => s.billedWith === site.id).map((s) => s.id)].join(","),
    },
    payment_behavior: "default_incomplete",
    expand: ["latest_invoice.payment_intent"],
  });

  await refreshFromStripe(stripe).catch((error) => logger.error("stripe_directory_refresh_failed", { error: error.message }));

  return {
    ok: true,
    site: site.id,
    stripeCustomerId: customerId,
    stripeSubscriptionId: subscription.id,
    stripePriceId: price,
    status: subscription.status,
    note: "Paste stripeCustomerId / stripeSubscriptionId into deploy/billing/sites.json; price lives on catalog.product.",
  };
}

module.exports = { createPortalSession, createSubscription };
