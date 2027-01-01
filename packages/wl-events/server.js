// wl-events (WL-28): ticket sales for WL site events through Stripe Checkout on each site owner's
// connected account. Port 3025, wl-events.joed.dev. Layout follows site-billing/server.js.
const path = require("path");
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const rateLimit = require("express-rate-limit");

dotenv.config({ path: path.join(__dirname, ".env") });
dotenv.config({ path: path.join(__dirname, "../../deploy/local/.env") });

const { mountLiveness } = require("../server-legos/siteHealth");
const { requireApiKey } = require("./lib/auth");
const { getSite, listSites, accountMap } = require("./lib/sites");
const { getDbForSite } = require("./lib/firebase");
const { resolveSiteMiddleware } = require("./lib/context");
const { keyProblem } = require("./lib/stripe-client");
const { readEvent, saleStatus, eventStatus, eventCapacity, ticketPriceCents, SALE_MESSAGES } = require("./lib/events");
const { readSettings, policyText } = require("./lib/settings");
const bookingRules = require("../web-legos/api/booking.js");
const { spotsFor, sweepStaleHolds } = require("./lib/holds");
const { MAX_QUANTITY, createCheckout } = require("./lib/checkout");
const { constructEvent, handleConnectEvent } = require("./lib/webhooks");
const { onboardingLink, accountStatus } = require("./lib/connect");
const bookings = require("./lib/bookings");
const { createRequireBookingsAdmin } = require("./lib/adminAuth");
const roster = require("./lib/roster");
const { visitorKey } = require("./lib/visitor");
const logger = require("./lib/logger");

const PORT = Number(process.env.PORT) || 3025;
const SWEEP_MS = Number(process.env.WL_EVENTS_SWEEP_MS) || 5 * 60 * 1000;

const app = express();
app.set("trust proxy", 1);
app.use(cors());

// Stripe webhooks need the raw body for signature verification (R4.2).
app.post("/v1/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  const signature = req.get("stripe-signature");
  if (!signature) return res.status(400).json({ ok: false, error: "Missing stripe-signature" });
  let event;
  try {
    event = constructEvent(req.body, signature);
  } catch (error) {
    logger.warn("webhook_rejected", { error: error.message });
    return res.status(error.statusCode || 400).json({ ok: false, error: error.statusCode ? error.message : "Invalid signature" });
  }
  try {
    return res.status(200).json(await handleConnectEvent(event));
  } catch (error) {
    // Stripe retries; the event's work is idempotent, so a retry only finishes what failed.
    logger.error("webhook_failed", { id: event.id, type: event.type, error: error.message });
    return res.status(500).json({ ok: false, error: "Webhook handling failed" });
  }
});

app.use(express.json({ limit: "100kb" }));

mountLiveness(app, "wl-events");

app.get("/health", (_req, res) => {
  const problem = keyProblem();
  const accounts = accountMap();
  res.status(200).json({
    ok: true,
    service: "wl-events",
    stripe: {
      configured: !problem,
      ...(problem ? { problem } : {}),
      webhookSecret: Boolean(process.env.WL_EVENTS_STRIPE_WEBHOOK_SECRET),
    },
    mail: Boolean(process.env.SITE_MAIL_API_KEY),
    sites: listSites().map((slug) => ({
      site: slug,
      connected: Boolean(accounts[slug]),
      firestore: Boolean(getSite(slug).serviceAccountPath),
    })),
  });
});

/** At most `max` requests per visitor per window (lib/visitor.js says who a visitor is). */
const limiter = (name, max, windowMs = 15 * 60 * 1000) =>
  rateLimit({
    windowMs,
    max: Number(process.env[name]) || max,
    keyGenerator: visitorKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: "Too many requests. Please try again in a few minutes." },
  });
const checkoutLimiter = limiter("WL_EVENTS_CHECKOUT_RATE_LIMIT", 20);
const publicLimiter = limiter("WL_EVENTS_PUBLIC_RATE_LIMIT", 600);
const opsLimiter = limiter("WL_EVENTS_OPS_RATE_LIMIT", 60);
// Checking someone in at the door is two requests (the check-in, then the roster again), and every phone
// on the room's Wi-Fi can count as one visitor: a full room has to fit well inside this.
const rosterLimiter = limiter("WL_EVENTS_ROSTER_RATE_LIMIT", 600);
const bookingLimiter = limiter("WL_EVENTS_BOOKING_RATE_LIMIT", 20);
const requireBookingsAdmin = createRequireBookingsAdmin();

/** Availability for the event page (R3.5): { onSale, reason, ticketPrice, capacity, taken, left, maxQuantity }. */
app.get("/v1/events/:site/:eventId/availability", publicLimiter, resolveSiteMiddleware, async (req, res) => {
  const site = req.wlSite;
  const db = req.wlDb;
  try {
    const event = await readEvent(db, site, req.params.eventId);
    if (!event) return res.status(404).json({ ok: false, error: "We couldn't find that event." });
    const now = Date.now();
    await sweepStaleHolds(db, site, { now, eventId: event.id });
    const spots = await spotsFor(db, site, event);
    let { onSale, reason } = saleStatus(event, new Date(now));
    if (onSale && keyProblem()) [onSale, reason] = [false, "not-connected"];
    if (onSale && !site.stripeAccount) [onSale, reason] = [false, "not-connected"];
    if (onSale && spots.left === 0) [onSale, reason] = [false, "sold-out"];
    const cents = ticketPriceCents(event);
    return res.status(200).json({
      ok: true,
      onSale,
      reason,
      message: reason ? SALE_MESSAGES[reason] : null,
      ticketPrice: cents === null ? null : cents / 100,
      capacity: eventCapacity(event),
      taken: spots.taken,
      left: spots.left,
      maxQuantity: onSale ? Math.min(MAX_QUANTITY, spots.left ?? MAX_QUANTITY) : 0,
    });
  } catch (error) {
    logger.error("availability_failed", { site: site.slug, error: error.message });
    return res.status(500).json({ ok: false, error: "Couldn't check availability." });
  }
});

/**
 * The site's storefront settings as wl-events reads them (WL-40): { ok, policy }, the cancellation
 * policy only ("" when none), which the site shows publicly anyway. Hours stay internal until WL-39.
 */
app.get("/v1/settings/:site", publicLimiter, resolveSiteMiddleware, async (req, res) => {
  try {
    const settings = await readSettings(req.wlDb, req.wlSite);
    return res.status(200).json({ ok: true, policy: policyText(settings) });
  } catch (error) {
    logger.error("settings_failed", { site: req.wlSite.slug, error: error.message });
    return res.status(500).json({ ok: false, error: "Couldn't read the storefront settings." });
  }
});

/** Without Stripe keys the service still runs; checkout answers a clear 503 before touching anything. */
function requireStripe(_req, res, next) {
  if (!keyProblem()) return next();
  return res.status(503).json({ ok: false, reason: "stripe-not-configured", error: "Online ticket sales aren't available right now." });
}

/** Start a checkout (R2.2): body { site, eventId, quantity, name, email, returnOrigin? } → { url }. */
app.post("/v1/checkout", checkoutLimiter, requireStripe, resolveSiteMiddleware, async (req, res) => {
  try {
    const result = await createCheckout({ site: req.wlSite, db: req.wlDb, body: req.body });
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status >= 500 && status !== 503) logger.error("checkout_failed", { error: error.message });
    return res.status(status).json({
      ok: false,
      error: status === 500 ? "Something went wrong. Please try again." : error.message,
      ...(error.reason ? { reason: error.reason } : {}),
      ...(error.left !== undefined ? { left: error.left } : {}),
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Bookings (WL-39): open times and booking are public; the list and cancel are for the site's admins.

/** Sends a thrown booking error as JSON, with the same shape as /v1/checkout's. */
function bookingError(res, error, what) {
  const status = error.statusCode || 500;
  if (status >= 500 && status !== 503) logger.error(what, { error: error.message });
  return res.status(status).json({
    ok: false,
    error: status === 500 ? "Something went wrong. Please try again." : error.message,
    ...(error.reason ? { reason: error.reason } : {}),
  });
}

/**
 * Open start times (R1.1): ?offering=<id>&date=YYYY-MM-DD[&minutes=<n>, space rental only] →
 * { ok, slots: ["YYYY-MM-DDTHH:MM"], minutes, price (USD, for that length) }.
 */
app.get("/v1/bookings/:site/slots", publicLimiter, resolveSiteMiddleware, async (req, res) => {
  try {
    const date = String(req.query.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: "Pick a date." });
    const offering = await bookings.readOffering(req.wlDb, req.wlSite, String(req.query.offering || ""));
    if (!offering) return res.status(404).json({ ok: false, error: "We couldn't find that offering." });
    if (!bookingRules.isBookable(offering)) return res.status(409).json({ ok: false, reason: "inactive", error: "That isn't offered right now." });
    const { slots, minutes } = await bookings.openSlots(req.wlDb, req.wlSite, offering, date, { minutes: req.query.minutes });
    return res.status(200).json({ ok: true, slots, minutes, price: bookingRules.bookingPrice(offering, minutes) / 100 });
  } catch (error) {
    return bookingError(res, error, "slots_failed");
  }
});

/**
 * Book (R2): body { site, offeringId, start, minutes?, name, email, message?, returnOrigin? } →
 * { ok, confirmed: true, bookingId } for a free offering, or { ok, url, bookingId } (Stripe Checkout).
 */
app.post("/v1/bookings", bookingLimiter, resolveSiteMiddleware, async (req, res) => {
  try {
    const result = await bookings.createBooking({ site: req.wlSite, db: req.wlDb, body: req.body });
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    return bookingError(res, error, "booking_failed");
  }
});

/** Upcoming bookings for the site's admins (R4.1): { ok, bookings: [...] }. */
app.get("/v1/bookings/:site", opsLimiter, resolveSiteMiddleware, requireBookingsAdmin, async (req, res) => {
  try {
    await bookings.sweepStaleBookings(req.wlDb, req.wlSite);
    return res.status(200).json({ ok: true, bookings: await bookings.upcomingBookings(req.wlDb, req.wlSite) });
  } catch (error) {
    return bookingError(res, error, "bookings_list_failed");
  }
});

/** Cancel a booking (R4.2), which frees its time. Refunds stay in Stripe (WL-30). → { ok, status }. */
app.post("/v1/bookings/:site/:id/cancel", opsLimiter, resolveSiteMiddleware, requireBookingsAdmin, async (req, res) => {
  try {
    const id = String(req.params.id || "");
    if (!id || id.includes("/")) return res.status(400).json({ ok: false, error: "Missing booking" });
    const result = await bookings.settleBooking(req.wlDb, req.wlSite, id, "cancelled", {
      cancelledAt: new Date().toISOString(),
      cancelledBy: req.wlAdmin.email || req.wlAdmin.uid || "operator",
    });
    if (!result.found) return res.status(404).json({ ok: false, error: "We couldn't find that booking." });
    if (!result.changed && result.from !== "cancelled") {
      return res.status(409).json({ ok: false, error: `That booking is ${result.from}, so it can't be cancelled.` });
    }
    logger.info("booking_cancelled", { site: req.wlSite.slug, bookingId: id, from: result.from });
    return res.status(200).json({ ok: true, status: "cancelled" });
  } catch (error) {
    return bookingError(res, error, "booking_cancel_failed");
  }
});

// ---------------------------------------------------------------------------------------------
// Roster and check-in (WL-29), refunds and cancellations (WL-30): the site's admins only.

/** Who did it, for the registration's record. */
const adminName = (req) => req.wlAdmin.email || req.wlAdmin.uid || "operator";

/** Reads :eventId into req.wlEvent (404 when there's no such event). */
async function eventParam(req, res, next) {
  try {
    const event = await readEvent(req.wlDb, req.wlSite, req.params.eventId);
    if (!event) return res.status(404).json({ ok: false, error: "We couldn't find that event." });
    req.wlEvent = event;
    return next();
  } catch (error) {
    return bookingError(res, error, "event_read_failed");
  }
}

const eventAdmin = [rosterLimiter, resolveSiteMiddleware, requireBookingsAdmin, eventParam];

/**
 * The event's roster: { ok, event: { id, title, startsAt, status, capacity }, registrations: [...],
 * counts: { capacity, paid, held, left, checkedIn, refunded, cancelled } (in spots), policy }.
 */
app.get("/v1/events/:site/:eventId/roster", ...eventAdmin, async (req, res) => {
  try {
    const e = req.wlEvent;
    const [result, settings] = await Promise.all([roster.eventRoster(req.wlDb, req.wlSite, e), readSettings(req.wlDb, req.wlSite)]);
    return res.status(200).json({
      ok: true,
      event: { id: e.id, title: e.title || "", startsAt: e.startsAt || "", status: e.status || "open", capacity: eventCapacity(e) },
      ...result,
      policy: policyText(settings),
    });
  } catch (error) {
    return bookingError(res, error, "roster_failed");
  }
});

/** Check in (or undo): body { checkedIn: boolean } → { ok, registration }. Paid registrations only (409). */
app.post("/v1/events/:site/:eventId/registrations/:id/check-in", ...eventAdmin, async (req, res) => {
  try {
    if (typeof req.body?.checkedIn !== "boolean") return res.status(400).json({ ok: false, error: "checkedIn must be true or false" });
    const registration = await roster.setCheckedIn(req.wlDb, req.wlSite, req.wlEvent.id, String(req.params.id), req.body.checkedIn, { by: adminName(req) });
    return res.status(200).json({ ok: true, registration });
  } catch (error) {
    return bookingError(res, error, "check_in_failed");
  }
});

/**
 * Cancel a registration and free its spots: body { refund: boolean }. With refund, the payment is
 * refunded in full on the site's connected account first. → { ok, registration, refundId }.
 * 404, 409 (a checkout still open, or nothing to refund), 503 (Stripe refused or isn't set up).
 */
app.post("/v1/events/:site/:eventId/registrations/:id/cancel", ...eventAdmin, async (req, res) => {
  try {
    const refund = req.body?.refund === true;
    if (refund && keyProblem()) return res.status(503).json({ ok: false, reason: "stripe-not-configured", error: "Refunds aren't available right now." });
    const result = await roster.cancelRegistration(req.wlDb, req.wlSite, req.wlEvent.id, String(req.params.id), { refund, by: adminName(req) });
    return res.status(200).json({ ok: true, registration: result.row, refundId: result.refundId });
  } catch (error) {
    return bookingError(res, error, "registration_cancel_failed");
  }
});

/** Refund everyone on a cancelled event (409 unless its status is "cancelled") → { ok, refunded, failed }. */
app.post("/v1/events/:site/:eventId/refund-all", ...eventAdmin, async (req, res) => {
  try {
    if (eventStatus(req.wlEvent) !== "cancelled") {
      return res.status(409).json({ ok: false, reason: "not-cancelled", error: "Set the event to cancelled first; then everyone can be refunded." });
    }
    if (keyProblem()) return res.status(503).json({ ok: false, reason: "stripe-not-configured", error: "Refunds aren't available right now." });
    const result = await roster.refundEveryone(req.wlDb, req.wlSite, req.wlEvent, { by: adminName(req) });
    logger.info("event_refunded", { site: req.wlSite.slug, eventId: req.wlEvent.id, refunded: result.refunded, failed: result.failed.length });
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    return bookingError(res, error, "refund_all_failed");
  }
});

// Connect onboarding (R5): operator key only.
function siteParam(req, res, next) {
  const site = getSite(req.params.site);
  if (!site) return res.status(404).json({ ok: false, error: `Unknown site '${req.params.site}'` });
  req.wlSite = site;
  return next();
}

app.post("/v1/connect/:site/onboarding-link", opsLimiter, requireApiKey, siteParam, async (req, res) => {
  try {
    return res.status(200).json(await onboardingLink(req.wlSite, { createAccount: req.body?.createAccount === true }));
  } catch (error) {
    return res.status(error.statusCode || 502).json({ ok: false, error: error.message });
  }
});

app.get("/v1/connect/:site/status", opsLimiter, requireApiKey, siteParam, async (req, res) => {
  try {
    return res.status(200).json(await accountStatus(req.wlSite));
  } catch (error) {
    return res.status(error.statusCode || 502).json({ ok: false, error: error.message });
  }
});

// Where Stripe's onboarding sends the site owner back to. Public, plain pages; no account details.
const page = (title, body) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.4rem">${title}</h1><p>${body}</p></body></html>`;

app.get("/v1/connect/:site/return", siteParam, (req, res) => {
  res
    .status(200)
    .type("html")
    .send(page("Thanks!", `You're done with Stripe for now. If Stripe still needs anything for ${req.wlSite.displayName}, Joe will send you a new link. You can close this tab.`));
});

app.get("/v1/connect/:site/refresh", siteParam, (_req, res) => {
  res.status(200).type("html").send(page("This link has expired", "Stripe setup links only work once and expire after a few minutes. Ask Joe for a new one."));
});

app.use((_req, res) => {
  res.status(404).json({ ok: false, error: "Not found" });
});

app.use((err, _req, res, _next) => {
  logger.error("unhandled_error", { error: err.message });
  res.status(err.status === 400 ? 400 : 500).json({ ok: false, error: err.status === 400 ? "Bad request" : "Internal server error" });
});

/** Every few minutes, expire stale holds on every connected site (R3.3, in case a webhook is late). */
async function sweepAll() {
  const accounts = accountMap();
  for (const slug of listSites()) {
    if (!accounts[slug] || !getSite(slug).serviceAccountPath) continue;
    try {
      await sweepStaleHolds(getDbForSite(slug), getSite(slug));
      await bookings.sweepStaleBookings(getDbForSite(slug), getSite(slug));
    } catch (error) {
      logger.error("sweep_failed", { site: slug, error: error.message });
    }
  }
}

if (require.main === module) {
  app.listen(PORT, () => {
    const problem = keyProblem();
    logger.info("wl_events_listening", { port: PORT, stripe: problem ? `off: ${problem}` : "on", sites: Object.keys(accountMap()) });
    setInterval(sweepAll, SWEEP_MS).unref?.();
  });
}

module.exports = app;
module.exports.sweepAll = sweepAll;
