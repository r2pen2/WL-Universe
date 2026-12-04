// Connecting a site owner's Stripe account (R5). The account is Standard-equivalent: the owner gets
// the full Stripe Dashboard, pays Stripe's fees and Stripe collects their details. Checked against
// docs.stripe.com/connect/migrate-to-controller-properties (Dec 2026): Standard maps to
// losses.payments=stripe, fees.payer=account, requirement_collection=stripe, stripe_dashboard.type=full.
// Only the acct_ id is ever kept, in WL_EVENTS_ACCOUNTS_JSON; never the owner's keys (R5.3).
const { getStripe } = require("./stripe-client");

const STANDARD_CONTROLLER = {
  stripe_dashboard: { type: "full" },
  fees: { payer: "account" },
  losses: { payments: "stripe" },
  requirement_collection: "stripe",
};

function publicUrl(env = process.env) {
  return (env.WL_EVENTS_PUBLIC_URL || "https://wl-events.joed.dev").replace(/\/$/, "");
}

/**
 * A single-use Stripe-hosted onboarding link for the site's account (R5.1). With no account mapped
 * yet, `createAccount: true` creates one first; its id must then be added to WL_EVENTS_ACCOUNTS_JSON.
 * Without it, 409, so repeated calls can't pile up stray accounts.
 */
async function onboardingLink(site, { createAccount = false, stripe, env = process.env } = {}) {
  const client = stripe || getStripe();
  let account = site.stripeAccount;
  let created = false;
  if (!account) {
    if (!createAccount) {
      const error = new Error(
        `No connected account is set for '${site.slug}'. Send {"createAccount": true} to create one, then add its id to WL_EVENTS_ACCOUNTS_JSON.`,
      );
      error.statusCode = 409;
      throw error;
    }
    const acct = await client.accounts.create({
      country: "US",
      controller: STANDARD_CONTROLLER,
      metadata: { wlSite: site.slug },
    });
    account = acct.id;
    created = true;
  }
  const base = `${publicUrl(env)}/v1/connect/${encodeURIComponent(site.slug)}`;
  const link = await client.accountLinks.create({
    account,
    type: "account_onboarding",
    refresh_url: `${base}/refresh`,
    return_url: `${base}/return`,
  });
  return {
    ok: true,
    site: site.slug,
    account,
    created,
    url: link.url,
    expiresAt: link.expires_at ? new Date(link.expires_at * 1000).toISOString() : null,
    ...(created
      ? { nextStep: `Add "${site.slug}": "${account}" to the WL_EVENTS_ACCOUNTS_JSON variable, then redeploy wl-events.` }
      : {}),
  };
}

/** Whether the site's account can take charges (R5.2). */
async function accountStatus(site, { stripe } = {}) {
  if (!site.stripeAccount) return { ok: true, site: site.slug, connected: false, chargesEnabled: false };
  const acct = await (stripe || getStripe()).accounts.retrieve(site.stripeAccount);
  return {
    ok: true,
    site: site.slug,
    connected: true,
    account: acct.id,
    chargesEnabled: Boolean(acct.charges_enabled),
    payoutsEnabled: Boolean(acct.payouts_enabled),
    detailsSubmitted: Boolean(acct.details_submitted),
    currentlyDue: acct.requirements?.currently_due || [],
    disabledReason: acct.requirements?.disabled_reason || null,
    dashboard: acct.controller?.stripe_dashboard?.type || null,
    feesPayer: acct.controller?.fees?.payer || null,
  };
}

module.exports = { STANDARD_CONTROLLER, onboardingLink, accountStatus, publicUrl };
