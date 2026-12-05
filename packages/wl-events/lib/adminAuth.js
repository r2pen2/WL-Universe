// Admin routes for bookings (WL-39, R4): the signed-in admin's Firebase ID token, checked by wl-auth
// (GET /whoami: Firebase Admin verifyIdToken on the site's project, then the site's permissions), and
// the site's "events" permission (or op). wl-events doesn't verify tokens itself, so there's one
// place that decides who an admin is. The operator key (WL_EVENTS_API_KEY) is also accepted, as on
// /v1/connect/*.
const logger = require("./logger");

/** Bearer token from a header value, or "". */
function bearer(value) {
  const match = /^Bearer\s+(.+)$/i.exec(String(value || "").trim());
  return match ? match[1].trim() : "";
}

/**
 * Express middleware for routes with req.wlSite set. 401 without credentials or with a bad token,
 * 403 without the "events" permission, 503 when wl-auth isn't configured or can't be reached.
 */
function createRequireBookingsAdmin({ env: fixedEnv, fetchImpl = (...a) => fetch(...a) } = {}) {
  return async function requireBookingsAdmin(req, res, next) {
    const env = fixedEnv || process.env;
    const operatorKey = env.WL_EVENTS_API_KEY;
    const key = bearer(req.get("authorization"));
    if (operatorKey && key && key === operatorKey) {
      req.wlAdmin = { operator: true };
      return next();
    }
    const idToken = bearer(req.get("x-firebase-auth"));
    if (!idToken) return res.status(401).json({ ok: false, error: "Sign in first" });
    const authKey = env.WL_AUTH_API_KEY;
    if (!authKey) {
      logger.error("admin_auth_unconfigured", { site: req.wlSite.slug, reason: "WL_AUTH_API_KEY is not configured" });
      return res.status(503).json({ ok: false, error: "Admin sign-in isn't available right now." });
    }
    const url = `${(env.WL_AUTH_URL || "https://wl-auth.joed.dev").replace(/\/$/, "")}/whoami`;
    let answer;
    try {
      const r = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${authKey}`, "X-WL-Site": req.wlSite.slug, "X-Firebase-Auth": `Bearer ${idToken}` },
        signal: AbortSignal.timeout(10000),
      });
      answer = { status: r.status, body: await r.json().catch(() => null) };
    } catch (error) {
      logger.error("admin_auth_unreachable", { site: req.wlSite.slug, error: error.message });
      return res.status(503).json({ ok: false, error: "Admin sign-in isn't available right now." });
    }
    if (answer.status === 401) return res.status(401).json({ ok: false, error: "Sign in again" });
    if (answer.status !== 200 || !answer.body?.ok) {
      logger.error("admin_auth_failed", { site: req.wlSite.slug, status: answer.status });
      return res.status(503).json({ ok: false, error: "Admin sign-in isn't available right now." });
    }
    const permissions = answer.body.permissions || {};
    if (permissions.op !== true && permissions.events !== true) {
      return res.status(403).json({ ok: false, error: "Only the site's admins can see bookings." });
    }
    req.wlAdmin = { uid: answer.body.uid, email: answer.body.email || "" };
    return next();
  };
}

module.exports = { bearer, createRequireBookingsAdmin };
