const fs = require("fs");
const path = require("path");
const express = require("express");
const { requireAdmin, requireSameOrigin } = require("./admin-auth");
const notices = require("./notices");
const logger = require("./logger");

// billing.joed.dev/admin/notices: Joe approves (or skips) every late-payment email before it goes to a
// client (lib/notices.js). Behind the same joed.dev SSO as /admin (Traefik's site-billing-admin router
// covers PathPrefix(`/admin`); lib/admin-auth.js checks the identity header and the exact path). Mounted
// before lib/admin.js's router, whose catch-all would otherwise answer 404.

function attachNoticeRoutes(app, deps = {}) {
  const router = express.Router();
  const opts = () => ({ now: deps.now ? deps.now() : new Date(), send: deps.send, stripe: deps.stripe, env: deps.env || process.env });

  const file = (name, type) => (_req, res) => {
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    res.type(type).send(fs.readFileSync(path.join(__dirname, "..", "public", name), "utf8"));
  };
  const run = (fn) => async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.status(200).json(await fn(req));
    } catch (error) {
      if (!error.statusCode) logger.error("notices_admin_failed", { path: req.path, error: error.message });
      // Never 401/403 behind the SSO (it turns those into a sign-in loop).
      const status = error.statusCode && ![401, 403].includes(error.statusCode) ? error.statusCode : 500;
      res.status(status).json({ ok: false, error: error.message });
    }
  };

  router.get("/", file("notices.html", "html"));
  router.get("/notices.js", file("notices.js", "js"));
  router.get("/api/list", run(() => notices.listNotices(opts())));
  router.post(
    "/api/decide",
    requireSameOrigin,
    run((req) => {
      const { kind, site, action } = req.body || {};
      return notices.decide({ kind, site, action, by: req.adminEmail }, opts());
    }),
  );
  router.use((_req, res) => res.status(404).json({ ok: false, error: "Not found" }));

  app.use("/admin/notices", requireAdmin, router);
}

module.exports = { attachNoticeRoutes };
