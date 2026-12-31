const express = require("express");
const defaultLogger = require("../lib/logger");

// POST /sign-in-events: how an admin sign-in went in the browser. Google sign-in runs entirely between the
// browser and Google, so without this a failure leaves no trace on the server. FooterAuthButton sends
// "started", then "failed" (with Firebase's error code) or "signed_in" (with whether the account can edit
// the site), sharing an attempt id. A "started" with nothing after it is a sign-in window that never reported back.
//
// The API key ships to browsers, so these are unverified claims: good for debugging, never for access.

const LIMIT_PER_MINUTE = 60;
const LEVELS = { started: "info", signed_in: "info", failed: "warn" };

const text = (value, max) => (typeof value === "string" && value ? value.slice(0, max) : undefined);

function createSignInEventsRouter({ logger = defaultLogger, now = Date.now } = {}) {
  const router = express.Router();
  let windowStart = 0;
  let count = 0;

  router.post("/", (req, res) => {
    const body = req.body || {};
    if (!Object.hasOwn(LEVELS, body.outcome)) {
      return res.status(400).json({ ok: false, error: "Unknown outcome" });
    }
    if (now() - windowStart >= 60 * 1000) {
      windowStart = now();
      count = 0;
    }
    count += 1;
    if (count > LIMIT_PER_MINUTE) return res.sendStatus(429);

    const signedIn = body.outcome === "signed_in";
    const level = signedIn && body.admin !== true ? "warn" : LEVELS[body.outcome];
    logger[level](`sign_in_${body.outcome}`, {
      site: req.wlSite.slug,
      attempt: text(body.attempt, 40),
      code: text(body.code, 100),
      detail: text(body.detail, 300),
      email: signedIn ? text(body.email, 200) : undefined,
      uid: signedIn ? text(body.uid, 128) : undefined,
      admin: signedIn ? body.admin === true : undefined,
      host: text(body.host, 200),
      userAgent: text(req.get("user-agent"), 300),
    });
    return res.sendStatus(204);
  });

  return router;
}

module.exports = { createSignInEventsRouter, LIMIT_PER_MINUTE };
