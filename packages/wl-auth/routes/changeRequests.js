const express = require("express");
const { getAuth } = require("firebase-admin/auth");
const logger = require("../lib/logger");
const { getAppForSite } = require("../lib/firebase");
const { planeConfig, createPlaneClient } = require("../lib/plane");
const { effectivePermissionsFor } = require("../lib/sso");
const { notifyChangeRequest, buildConfirmationEmail, siteLabel } = require("../lib/notify");

// Each request's email thread, so lib/resolutions.js can reply in it when the ticket is done. Lives in the
// site's own Firestore, keyed by ticket ("WL-24"); only wl-auth (admin SDK) reads or writes it.
const REQUESTS_COLLECTION = "changeRequests";

// POST /change-requests: a site admin files a content change request; it becomes a Plane ticket in the
// Web Legos project, labelled with the site's slug. The wl-auth API key ships to every browser, so the
// caller must also prove who they are with their Firebase ID token, and hold a permission on the site.

const MAX_DESCRIPTION = 5000;
const NAME_LENGTH = 80;
const LIMIT_PER_HOUR = 10;

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function describe({ description, pageUrl, user, site }) {
  const paragraphs = String(description || "")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br />")}</p>`)
    .join("");
  const who = user.name ? `${escapeHtml(user.name)} &lt;${escapeHtml(user.email)}&gt;` : escapeHtml(user.email);
  const page = pageUrl ? `<li>Page: <a href="${escapeHtml(pageUrl)}">${escapeHtml(pageUrl)}</a></li>` : "";
  return `${paragraphs || "<p>(no description)</p>"}<hr /><ul><li>Site: ${escapeHtml(site)}</li><li>Requested by: ${who}</li>${page}</ul>`;
}

/**
 * Plane needs a name for the work item, but requesters only write the details (the ticket number is what
 * they track). Use the first line of the details, cut at a word boundary.
 */
function ticketName(description, site) {
  const line = String(description || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  if (!line) return `Content change on ${site}`;
  if (line.length <= NAME_LENGTH) return line;
  const cut = line.slice(0, NAME_LENGTH - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > NAME_LENGTH / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Save the request's email thread for lib/resolutions.js. Never throws: losing it only skips the "done" email. */
async function saveThread(db, { ticket, site, description, user, pageUrl }) {
  try {
    const { subject } = buildConfirmationEmail({ ticket, site, description, user, pageUrl });
    await db.collection(REQUESTS_COLLECTION).doc(ticket.identifier).set({
      identifier: ticket.identifier,
      site,
      label: siteLabel(site, pageUrl),
      email: user.email,
      name: user.name,
      subject,
      description: description.slice(0, 2000),
      pageUrl,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    logger.error("change_request_record_failed", { site, ticket: ticket.identifier, error: error.message });
  }
}

function validPageUrl(value) {
  if (!value) return "";
  try {
    const url = new URL(String(value));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href.slice(0, 500) : "";
  } catch {
    return "";
  }
}

/**
 * @param {object} deps - injectable for tests
 * @param {(slug: string, idToken: string) => Promise<{uid, email, name}>} deps.verifyIdToken
 * @param {ReturnType<typeof createPlaneClient>} deps.plane
 */
function createChangeRequestsRouter(deps = {}) {
  const verifyIdToken =
    deps.verifyIdToken || ((slug, idToken) => getAuth(getAppForSite(slug)).verifyIdToken(idToken));
  const config = planeConfig();
  const plane = deps.plane || (config.apiKey ? createPlaneClient(config) : null);
  const notify = deps.notify || notifyChangeRequest;
  const recent = new Map(); // uid -> timestamps (ms) of requests in the last hour

  const router = express.Router();

  router.post("/", async (req, res) => {
    const site = req.wlSite.slug;
    if (!plane) {
      return res.status(503).json({ ok: false, error: "Change requests are not configured (PLANE_API_KEY)" });
    }

    // Older site builds still send a separate title; fold it into the details.
    const legacyTitle = String((req.body && req.body.title) || "").trim();
    const details = String((req.body && req.body.description) || "").trim();
    const description = [legacyTitle, details].filter(Boolean).join("\n\n");
    if (!description) {
      return res.status(400).json({ ok: false, error: "Please describe the change" });
    }
    if (description.length > MAX_DESCRIPTION) {
      return res.status(400).json({ ok: false, error: `Description is at most ${MAX_DESCRIPTION} characters` });
    }

    const match = /^Bearer\s+(.+)$/i.exec(String(req.get("x-firebase-auth") || "").trim());
    if (!match) {
      return res.status(401).json({ ok: false, error: "Sign in first" });
    }
    let user;
    try {
      const token = await verifyIdToken(site, match[1]);
      user = { uid: token.uid, email: token.email || "", name: token.name || "" };
    } catch (error) {
      logger.warn("change_request_bad_token", { site, error: error.message });
      return res.status(401).json({ ok: false, error: "Sign in again" });
    }

    try {
      const doc = await req.wlCtx.db.collection(req.wlSite.usersCollection).doc(user.uid).get();
      const permissions = await effectivePermissionsFor(site, user.uid, doc.exists ? doc.data() : null, deps);
      if (!Object.values(permissions).some((v) => v === true)) {
        return res.status(403).json({ ok: false, error: "Only site admins can request changes" });
      }
    } catch (error) {
      logger.error("change_request_permission_error", { site, error: error.message });
      return res.sendStatus(500);
    }

    const now = Date.now();
    const times = (recent.get(user.uid) || []).filter((t) => now - t < 3600 * 1000);
    if (times.length >= LIMIT_PER_HOUR) {
      return res.status(429).json({ ok: false, error: "Too many requests; try again later" });
    }

    try {
      const pageUrl = validPageUrl(req.body.pageUrl);
      const ticket = await plane.createWorkItem({
        name: ticketName(description, site),
        descriptionHtml: describe({ description, pageUrl, user, site }),
        label: site,
      });
      if (user.email) await saveThread(req.wlCtx.db, { ticket, site, description, user, pageUrl });
      // Email the client (Joe CC'd); doesn't hold up (or fail) the response.
      notify({ ticket, site, description, user, pageUrl });
      recent.set(user.uid, [...times, now]);
      logger.info("change_request_created", { site, ticket: ticket.identifier, uid: user.uid });
      return res.status(201).json({ ok: true, ticket });
    } catch (error) {
      logger.error("change_request_plane_error", { site, error: error.message });
      return res.status(502).json({ ok: false, error: "Couldn't create the ticket; please try again" });
    }
  });

  return router;
}

module.exports = { createChangeRequestsRouter, describe, ticketName, REQUESTS_COLLECTION };
