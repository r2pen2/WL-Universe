const crypto = require("crypto");
const catalog = require("./catalog");
const { createPortalSession } = require("./portal");
const { joinToken, startJoin } = require("./join");
const { readState } = require("./entitlement");
const { getStripe } = require("./stripe-client");
const logger = require("./logger");
const { assertWritable } = require("./read-only");

// "Update your card" links for late-payment emails: https://billing.joed.dev/card/<site>/<token>.
//
// A Stripe Customer Portal session expires within minutes, so it can't go in an email. This link never
// expires: each click opens a fresh portal session for the site's Stripe customer. When the subscription
// has ended (canceled), the portal can't fix it, so the click starts a new sign-up (the join flow) instead.
// The token is an HMAC of the site id with SITE_BILLING_API_KEY (like join links, with a different
// prefix), so links can't be guessed or swapped between sites.

const ENDED = new Set(["canceled", "incomplete_expired"]);

function secret() {
  const key = process.env.SITE_BILLING_API_KEY;
  if (!key) throw new Error("SITE_BILLING_API_KEY is not configured");
  return key;
}

function cardToken(siteId) {
  return crypto.createHmac("sha256", secret()).update(`card:${siteId}`).digest("hex").slice(0, 32);
}

function cardUrl(siteId, base = process.env.SITE_BILLING_PUBLIC_URL || "https://billing.joed.dev") {
  return `${base.replace(/\/$/, "")}/card/${encodeURIComponent(siteId)}/${cardToken(siteId)}`;
}

function validCardToken(siteId, token) {
  const expected = Buffer.from(cardToken(siteId));
  const given = Buffer.from(String(token || ""));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** Where a click on the site's card link goes: { redirect } to the portal or Checkout, or { page }. */
async function startCardUpdate(siteId, token, { stripe } = {}) {
  const site = catalog.getSite(siteId);
  if (!site || site.billedWith || !validCardToken(siteId, token)) {
    const err = new Error("This link isn't valid.");
    err.statusCode = 404;
    throw err;
  }
  assertWritable(); // a portal session is a Stripe write; the read-only preview can't make one
  if (!site.stripeCustomerId) {
    const err = new Error("Billing for this site isn't set up yet.");
    err.statusCode = 409;
    throw err;
  }
  stripe = stripe || getStripe();
  const status = readState().sites[site.id]?.stripeStatus || null;
  if (!site.stripeSubscriptionId || ENDED.has(status)) {
    const joined = await startJoin(site.id, joinToken(site.id), { stripe });
    if (joined.redirect) return { redirect: joined.redirect, site };
  }
  const host = (site.hosts && site.hosts[0]) || "joed.dev";
  const session = await createPortalSession(site.id, `https://${host}/`, { stripe });
  return { redirect: session.url, site };
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222;line-height:1.5}h1{font-size:1.4rem}</style></head>
<body><h1>${title}</h1><p>${body}</p><p>Questions? <a href="mailto:joe@joed.dev">joe@joed.dev</a></p></body></html>`;
}

function attachCardRoutes(app, deps = {}) {
  app.get("/card/:site/:token", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = await startCardUpdate(req.params.site, req.params.token, deps);
      if (result.redirect) return res.redirect(303, result.redirect);
      return res.status(200).type("html").send(page("You're all set", "Nothing to update."));
    } catch (error) {
      const status = error.statusCode || 502;
      if (status === 502) logger.error("card_link_failed", { site: req.params.site, error: error.message });
      return res
        .status(status)
        .type("html")
        .send(page("Link problem", status === 502 ? "Something went wrong reaching our payment provider. Please try again in a minute." : error.message));
    }
  });
}

module.exports = { cardToken, cardUrl, validCardToken, startCardUpdate, attachCardRoutes };
