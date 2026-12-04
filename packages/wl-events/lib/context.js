// Modelled on wl-forms/lib/context.js (WL-28 design, "Copy or extract?": copy). wl-events takes the
// site from the URL (/v1/events/:site/...) or the JSON body, not a header, since its routes are public.
const { getSite } = require("./sites");
const { getDbForSite } = require("./firebase");
const logger = require("./logger");

/** Sets req.wlSite (with its stripeAccount) and req.wlDb. 400 for an unknown site, 503 without Firestore. */
function resolveSiteMiddleware(req, res, next) {
  const slug = (req.params && req.params.site) || (req.body && req.body.site) || req.query.site || "";
  if (!slug) {
    return res.status(400).json({ ok: false, error: "Missing site" });
  }
  const site = getSite(String(slug));
  if (!site) {
    return res.status(400).json({ ok: false, error: `Unknown site '${slug}'` });
  }
  try {
    req.wlSite = site;
    req.wlDb = getDbForSite(site.slug);
    return next();
  } catch (error) {
    // e.g. no service account on this host: log the detail, tell the visitor something useful.
    logger.error("site_db_unavailable", { site: site.slug, error: error.message });
    return res.status(503).json({ ok: false, error: "Event data isn't available right now. Please try again later." });
  }
}

module.exports = { resolveSiteMiddleware };
