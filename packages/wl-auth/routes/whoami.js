const express = require("express");
const { getAuth } = require("firebase-admin/auth");
const logger = require("../lib/logger");
const { getAppForSite } = require("../lib/firebase");
const { effectivePermissionsFor } = require("../lib/sso");

// GET /whoami (WL-39): who the caller is on this site, checked server-side. Another WL service (wl-events'
// admin routes) forwards a signed-in admin's Firebase ID token here instead of verifying it itself: the same
// check /change-requests does (Firebase Admin verifyIdToken on the site's project, then the site's users
// doc plus joed.dev SSO admins), so there is one place that decides who an admin is.
//
//   X-Firebase-Auth: Bearer <Firebase ID token>   →   200 { ok, uid, email, permissions }
//   401 without a token or with a bad/expired one.

/**
 * @param {object} deps - injectable for tests
 * @param {(slug: string, idToken: string) => Promise<{uid, email}>} deps.verifyIdToken
 */
function createWhoamiRouter(deps = {}) {
  const verifyIdToken =
    deps.verifyIdToken || ((slug, idToken) => getAuth(getAppForSite(slug)).verifyIdToken(idToken));
  const router = express.Router();

  router.get("/", async (req, res) => {
    const site = req.wlSite.slug;
    const match = /^Bearer\s+(.+)$/i.exec(String(req.get("x-firebase-auth") || "").trim());
    if (!match) return res.status(401).json({ ok: false, error: "Sign in first" });
    let token;
    try {
      token = await verifyIdToken(site, match[1]);
    } catch (error) {
      logger.warn("whoami_bad_token", { site, error: error.message });
      return res.status(401).json({ ok: false, error: "Sign in again" });
    }
    try {
      const doc = await req.wlCtx.db.collection(req.wlSite.usersCollection).doc(token.uid).get();
      const permissions = await effectivePermissionsFor(site, token.uid, doc.exists ? doc.data() : null, deps);
      return res.status(200).json({ ok: true, uid: token.uid, email: token.email || "", permissions });
    } catch (error) {
      logger.error("whoami_permission_error", { site, error: error.message });
      return res.sendStatus(500);
    }
  });

  return router;
}

module.exports = { createWhoamiRouter };
