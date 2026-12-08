// Auth for billing.joed.dev/admin.
//
// The real gate is Traefik: the site-billing-admin router puts the joed.dev SSO chain (sso@file, see
// r2pen2/it auth/traefik/sso.yml) in front of /admin. oauth2-proxy's forwardAuth copies the signed-in
// Google account's email into X-Auth-Request-Email, overwriting anything the browser sent; the public
// router strips that header (deploy/compose/site-billing.yml), so only the SSO router can set it.
// As defence in depth the app also checks that header against SITE_BILLING_ADMIN_EMAILS.
//
// Refusals answer 404, not 401/403: the SSO chain's sso-errors middleware turns any 401-403 from the app
// into a redirect to sign in, which for an already signed-in non-admin would loop forever.

const IDENTITY_HEADER = "x-auth-request-email";

function adminEmails(env = process.env) {
  return String(env.SITE_BILLING_ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function refuse(req, res, message) {
  if (req.path.startsWith("/api/") || !req.accepts("html")) {
    return res.status(404).json({ ok: false, error: message });
  }
  return res
    .status(404)
    .type("html")
    .send(`<!doctype html><meta charset="utf-8"><title>Not found</title><p style="font-family:system-ui;margin:20vh auto;max-width:30rem">${message}</p>`);
}

/** Only an admin email, as forwarded by the SSO chain, gets through. */
function requireAdmin(req, res, next) {
  // Traefik's PathPrefix(`/admin`) is case-sensitive but Express routing isn't: /ADMIN would come in
  // through the public router. Only the exact path is ever served.
  if (!/^\/admin(\/|$|\?)/.test(req.originalUrl)) return refuse(req, res, "Not found");
  const allowed = adminEmails();
  if (!allowed.length) return refuse(req, res, "The billing admin isn't configured (SITE_BILLING_ADMIN_EMAILS).");
  const email = String(req.get(IDENTITY_HEADER) || "").trim().toLowerCase();
  if (!email) return refuse(req, res, "Not signed in.");
  if (!allowed.includes(email)) return refuse(req, res, `${email} isn't a billing admin.`);
  req.adminEmail = email;
  return next();
}

/**
 * CSRF guard for admin POSTs: JSON only (a cross-site form can't send it without a CORS preflight, which
 * /admin never answers) and the browser's Origin must be this host. Without an Origin header, accept only
 * Sec-Fetch-Site: same-origin.
 */
function requireSameOrigin(req, res, next) {
  if (!req.is("application/json")) {
    return res.status(415).json({ ok: false, error: "Send JSON (Content-Type: application/json)." });
  }
  const origin = req.get("origin");
  const host = req.get("host");
  let sameOrigin = false;
  if (origin) {
    try {
      sameOrigin = new URL(origin).host === host;
    } catch {
      sameOrigin = false;
    }
  } else {
    sameOrigin = req.get("sec-fetch-site") === "same-origin";
  }
  if (!sameOrigin) {
    return res.status(400).json({ ok: false, error: "Cross-origin request refused." });
  }
  return next();
}

module.exports = { IDENTITY_HEADER, adminEmails, requireAdmin, requireSameOrigin };
