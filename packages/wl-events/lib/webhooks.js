// Connect webhook (R4.1, R4.2, R3.3), modelled on site-billing/lib/webhooks.js. Stripe sends events
// for checkouts on connected accounts here (a "Connected accounts" endpoint); each has `account`.
const { getStripe } = require("./stripe-client");
const { getSite } = require("./sites");
const { getDbForSite } = require("./firebase");
const { stripeEventsCollection } = require("./collections");
const { settleInTransaction } = require("./holds");
const { sendConfirmationOnce, sendBookingConfirmationOnce } = require("./confirm");
const { settleBookingInTransaction } = require("./bookings");
const { handleChargeRefunded } = require("./roster");
const logger = require("./logger");

/** Refunds made in Stripe (WL-30): the registration or booking is marked refunded. */
const REFUND_EVENTS = new Set(["charge.refunded"]);

/** Event types handled, and what each does to the registration. */
const OUTCOMES = {
  "checkout.session.completed": "paid", // only when payment_status is "paid"
  "checkout.session.async_payment_succeeded": "paid",
  "checkout.session.expired": "expired",
  "checkout.session.async_payment_failed": "expired",
};

/** Verifies the signature with WL_EVENTS_STRIPE_WEBHOOK_SECRET (R4.2). Throws on a bad one. */
function constructEvent(rawBody, signature, { env = process.env, stripe } = {}) {
  const secret = env.WL_EVENTS_STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    const error = new Error("WL_EVENTS_STRIPE_WEBHOOK_SECRET is not configured");
    error.statusCode = 503;
    throw error;
  }
  return (stripe || getStripe()).webhooks.constructEvent(rawBody, signature, secret);
}

function paymentIntentId(session) {
  const pi = session.payment_intent;
  return typeof pi === "string" ? pi : pi?.id || null;
}

/**
 * Applies one verified event. Idempotent on event.id: the event's record in stripeEvents-<siteKey>
 * is written in the same transaction as the registration and counter changes (R4.2).
 * Returns a summary; throws only when the confirmation email fails (so Stripe retries it).
 */
async function handleConnectEvent(event, { env = process.env, fetchImpl, now = Date.now(), dbFor = getDbForSite } = {}) {
  if (REFUND_EVENTS.has(event.type)) return handleChargeRefunded(event, { env, now, dbFor });
  const outcome = OUTCOMES[event.type];
  if (!outcome) {
    logger.info("stripe_event_ignored", { type: event.type, id: event.id });
    return { ok: true, ignored: true, type: event.type };
  }
  const session = event.data?.object || {};
  const md = session.metadata || {};
  const site = getSite(md.site, env);
  // Event tickets carry registrationId; bookings (WL-39) carry kind "booking" and bookingId.
  const isBooking = md.kind === "booking";
  const refId = isBooking ? md.bookingId : md.registrationId;
  if (!site || !refId) {
    // Some other checkout on the owner's account (their own payment links, say): not ours.
    logger.info("stripe_event_not_ours", { type: event.type, id: event.id });
    return { ok: true, ignored: true, type: event.type };
  }
  if (!event.account || event.account !== site.stripeAccount) {
    logger.warn("stripe_event_account_mismatch", { type: event.type, id: event.id, site: site.slug });
    return { ok: true, ignored: true, reason: "account-mismatch", type: event.type };
  }
  if (event.type === "checkout.session.completed" && session.payment_status !== "paid") {
    // Card-only checkout is paid on completion; a delayed method would follow with async_payment_*.
    logger.info("checkout_completed_unpaid", { id: event.id, ref: refId });
    return { ok: true, ignored: true, reason: "unpaid", type: event.type };
  }

  const db = dbFor(site.slug);
  const fields =
    outcome === "paid"
      ? {
          paidAt: new Date(now).toISOString(),
          sessionId: session.id || null,
          amountTotal: session.amount_total ?? null,
          currency: session.currency || null,
          paymentIntentId: paymentIntentId(session),
          stripeAccount: event.account,
          stripeEmail: session.customer_details?.email || null,
        }
      : { releasedAt: new Date(now).toISOString(), releaseReason: event.type };

  const eventRef = db.collection(stripeEventsCollection(site)).doc(event.id);
  const result = await db.runTransaction(async (tx) => {
    const seen = await tx.get(eventRef);
    if (seen.exists) return { duplicate: true };
    const settled = isBooking
      ? await settleBookingInTransaction(tx, db, site, refId, outcome === "paid" ? "confirmed" : "expired", {
          ...fields,
          ...(outcome === "paid" ? { confirmedAt: fields.paidAt } : {}),
        })
      : await settleInTransaction(tx, db, site, refId, outcome, fields);
    tx.set(eventRef, {
      type: event.type,
      ...(isBooking ? { bookingId: refId } : { registrationId: refId }),
      account: event.account,
      result: settled.found ? `${settled.from}->${settled.to}` : isBooking ? "booking-missing" : "registration-missing",
      at: new Date(now).toISOString(),
    });
    return { duplicate: false, ...settled };
  });

  if (result.duplicate) logger.info("stripe_event_duplicate", { id: event.id, type: event.type });
  else if (!result.found) logger.warn(isBooking ? "booking_missing" : "registration_missing", { id: event.id, ref: refId });
  else logger.info(isBooking ? "booking_settled" : "registration_settled", { id: event.id, ref: refId, from: result.from, to: result.to });

  // A retried delivery still finishes an email that failed the first time.
  let confirmation = null;
  if (outcome === "paid") {
    confirmation = isBooking
      ? await sendBookingConfirmationOnce(db, site, refId, { env, fetchImpl, now })
      : await sendConfirmationOnce(db, site, refId, { env, fetchImpl, now });
  }

  return {
    ok: true,
    type: event.type,
    site: site.slug,
    ...(isBooking ? { bookingId: refId } : { registrationId: refId }),
    duplicate: Boolean(result.duplicate),
    status: result.duplicate ? undefined : result.to,
    confirmation,
  };
}

module.exports = { OUTCOMES, REFUND_EVENTS, constructEvent, handleConnectEvent };
