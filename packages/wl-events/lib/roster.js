// Event roster, check-in (WL-29) and refunds / cancellations (WL-30).
//
// A registration's status: held → paid / expired (WL-28), then paid → refunded or cancelled here.
// Both free the spots (holds.settleInTransaction keeps eventCounters in step). "cancelled" means the
// admin let the spot go without refunding; it can still be refunded later (cancelled → refunded).
//
// Refunds are direct-charge refunds on the site's connected account (the Stripe-Account header,
// { stripeAccount } in the SDK). A refund made in Heidi's own Stripe dashboard comes back as a
// charge.refunded webhook, which marks the registration (or booking) the same way.
const { getStripe } = require("./stripe-client");
const { getSite, siteForAccount } = require("./sites");
const { registrationsCollection, bookingsCollection, stripeEventsCollection } = require("./collections");
const { settleInTransaction, sweepStaleHolds, spotsFor } = require("./holds");
const { settleBookingInTransaction } = require("./bookings");
const { eventCapacity } = require("./events");
const logger = require("./logger");

function httpError(statusCode, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

/** What the roster shows for one registration (no Stripe ids beyond what an admin needs). */
function rosterRow(reg) {
  return {
    id: reg.id,
    name: reg.name || "",
    email: reg.email || "",
    quantity: Number(reg.quantity) || 0,
    status: reg.status,
    createdAt: reg.createdAt || null,
    paidAt: reg.paidAt || null,
    amountTotal: reg.amountTotal ?? null,
    currency: reg.currency || null,
    amountRefunded: reg.amountRefunded ?? null,
    refundedAt: reg.refundedAt || null,
    refundSource: reg.refundSource || null,
    cancelledAt: reg.cancelledAt || null,
    checkedIn: reg.checkedIn === true,
    checkedInAt: reg.checkedInAt || null,
  };
}

/** Statuses the roster lists. Expired holds are checkouts nobody finished, so they're left out. */
const ROSTER_STATUSES = ["paid", "held", "cancelled", "refunded"];

/**
 * The event's roster (R WL-29): every registration but expired holds, paid first then by name, with
 * counts in spots: { registrations, counts: { capacity, paid, held, left, checkedIn, refunded, cancelled } }.
 */
async function eventRoster(db, site, event, { now = Date.now() } = {}) {
  await sweepStaleHolds(db, site, { now, eventId: event.id });
  const snap = await db.collection(registrationsCollection(site)).where("eventId", "==", event.id).get();
  const order = (s) => ROSTER_STATUSES.indexOf(s);
  const rows = snap.docs
    .map((d) => ({ ...d.data(), id: d.id }))
    .filter((r) => ROSTER_STATUSES.includes(r.status))
    .map(rosterRow)
    .sort((a, b) => order(a.status) - order(b.status) || a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  const spots = await spotsFor(db, site, event);
  const sum = (pred) => rows.filter(pred).reduce((n, r) => n + r.quantity, 0);
  return {
    registrations: rows,
    counts: {
      capacity: eventCapacity(event),
      paid: sum((r) => r.status === "paid"),
      held: sum((r) => r.status === "held"),
      left: spots.left,
      checkedIn: sum((r) => r.status === "paid" && r.checkedIn),
      refunded: sum((r) => r.status === "refunded"),
      cancelled: sum((r) => r.status === "cancelled"),
    },
  };
}

/** The registration, if it belongs to this event; else a 404. */
async function readRegistration(db, site, eventId, registrationId) {
  if (!registrationId || String(registrationId).includes("/")) throw httpError(404, "We couldn't find that registration.");
  const snap = await db.collection(registrationsCollection(site)).doc(registrationId).get();
  if (!snap.exists || snap.data().eventId !== eventId) throw httpError(404, "We couldn't find that registration.");
  return { ...snap.data(), id: snap.id };
}

/** Checks a paid registration in or out (WL-29). Returns the roster row. */
async function setCheckedIn(db, site, eventId, registrationId, checkedIn, { by = "", now = Date.now() } = {}) {
  const ref = db.collection(registrationsCollection(site)).doc(registrationId);
  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.data().eventId !== eventId) throw httpError(404, "We couldn't find that registration.");
    const reg = snap.data();
    if (reg.status !== "paid") throw httpError(409, `That registration is ${reg.status}, so it can't be checked in.`, { reason: reg.status });
    const next = {
      ...reg,
      checkedIn: Boolean(checkedIn),
      checkedInAt: checkedIn ? new Date(now).toISOString() : null,
      checkedInBy: checkedIn ? by || null : null,
    };
    tx.set(ref, next);
    return { ...next, id: snap.id };
  });
  return rosterRow(updated);
}

/**
 * Cancels a registration (WL-30) and, with `refund`, refunds its payment in full on the connected
 * account first. Idempotent: Stripe's idempotency key is per registration, and a registration that's
 * already refunded answers as it is. Returns { row, refundId, changed }.
 *   paid → refunded (refund) or cancelled (no refund); cancelled → refunded (refund later)
 */
async function cancelRegistration(db, site, eventId, registrationId, { refund, by = "", now = Date.now(), stripe } = {}) {
  const reg = await readRegistration(db, site, eventId, registrationId);
  if (reg.status === "refunded") return { row: rosterRow(reg), refundId: reg.refundId || null, changed: false };
  if (reg.status === "cancelled" && !refund) return { row: rosterRow(reg), refundId: null, changed: false };
  if (reg.status !== "paid" && reg.status !== "cancelled") {
    throw httpError(409, `That registration is ${reg.status}, so it can't be cancelled.`, { reason: reg.status });
  }

  const at = new Date(now).toISOString();
  let fields = { cancelledAt: reg.cancelledAt || at, cancelledBy: reg.cancelledBy || by || null };
  let refundId = null;
  if (refund) {
    if (!reg.paymentIntentId || !(Number(reg.amountTotal) > 0)) {
      throw httpError(409, "That registration has no card payment to refund.", { reason: "no-payment" });
    }
    let result;
    try {
      result = await (stripe || getStripe()).refunds.create(
        {
          payment_intent: reg.paymentIntentId,
          reason: "requested_by_customer",
          metadata: { site: site.slug, eventId, registrationId },
        },
        { stripeAccount: reg.stripeAccount || site.stripeAccount, idempotencyKey: `wl-events-refund-${registrationId}` },
      );
    } catch (error) {
      if (error.statusCode === 503 && !error.type) throw error; // Stripe isn't configured here
      // Already refunded in the dashboard: the charge.refunded webhook marks it; do the same now.
      if (error.code === "charge_already_refunded") {
        result = { id: null, amount: Number(reg.amountTotal) };
      } else {
        logger.error("refund_failed", { site: site.slug, registrationId, error: error.message, code: error.code });
        throw httpError(503, "Stripe didn't take the refund. Try again, or refund it in Stripe.", { reason: "stripe-error" });
      }
    }
    refundId = result.id || null;
    fields = { ...fields, refundId, amountRefunded: result.amount ?? Number(reg.amountTotal), refundedAt: at, refundedBy: by || null, refundSource: "admin" };
  }

  const settled = await db.runTransaction((tx) => settleInTransaction(tx, db, site, registrationId, refund ? "refunded" : "cancelled", fields));
  logger.info(refund ? "registration_refunded" : "registration_cancelled", { site: site.slug, eventId, registrationId, from: settled.from, to: settled.to });
  return { row: rosterRow({ ...settled.registration, id: registrationId }), refundId, changed: settled.changed };
}

/**
 * Refunds everyone still holding spots on a cancelled event (the WL-30 decision: cancelling an event
 * doesn't refund anyone by itself; the admin presses "Refund everyone" on the roster). Each refund is
 * its own call, so one failure doesn't stop the rest. Returns { refunded, failed: [{ id, error }] }.
 */
async function refundEveryone(db, site, event, { by = "", now = Date.now(), stripe } = {}) {
  const snap = await db.collection(registrationsCollection(site)).where("eventId", "==", event.id).get();
  const due = snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((r) => (r.status === "paid" || r.status === "cancelled") && r.paymentIntentId && Number(r.amountTotal) > 0);
  let refunded = 0;
  const failed = [];
  for (const reg of due) {
    try {
      const { changed } = await cancelRegistration(db, site, event.id, reg.id, { refund: true, by, now, stripe });
      if (changed) refunded += 1;
    } catch (error) {
      failed.push({ id: reg.id, name: reg.name || "", error: error.message });
    }
  }
  return { refunded, failed };
}

/** The site whose connected account sent an event, from metadata.site or the account map. */
function siteForEvent(event, object, env = process.env) {
  const fromMetadata = getSite(object?.metadata?.site, env);
  if (fromMetadata) return fromMetadata;
  return event.account ? siteForAccount(event.account, env) || null : null;
}

/** The first registration (or booking, with `bookings`) whose paymentIntentId matches, or null. */
async function findByPaymentIntent(db, site, paymentIntentId, { bookings = false } = {}) {
  const snap = await (bookings ? db.collection(bookingsCollection(site)) : db.collection(registrationsCollection(site))).where("paymentIntentId", "==", paymentIntentId).get();
  const doc = snap.docs[0];
  return doc ? { ...doc.data(), id: doc.id } : null;
}

/**
 * charge.refunded on a connected account (WL-30): a full refund marks the registration refunded and
 * frees its spots (or cancels the booking and frees its time); a partial one only records the amount.
 * Idempotent on event.id like the checkout events. Charges that aren't ours are ignored.
 */
async function handleChargeRefunded(event, { env = process.env, now = Date.now(), dbFor } = {}) {
  const charge = event.data?.object || {};
  const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id || null;
  const site = siteForEvent(event, charge, env);
  if (!site || !paymentIntentId) {
    logger.info("stripe_event_not_ours", { type: event.type, id: event.id });
    return { ok: true, ignored: true, type: event.type };
  }
  if (!event.account || event.account !== site.stripeAccount) {
    logger.warn("stripe_event_account_mismatch", { type: event.type, id: event.id, site: site.slug });
    return { ok: true, ignored: true, reason: "account-mismatch", type: event.type };
  }
  const db = dbFor(site.slug);
  const md = charge.metadata || {};
  // Charges from our checkouts usually carry the PaymentIntent's metadata; look the id up otherwise.
  let kind = md.kind === "booking" ? "booking" : md.registrationId ? "registration" : null;
  let refId = kind === "booking" ? md.bookingId : md.registrationId || null;
  if (!refId) {
    const reg = await findByPaymentIntent(db, site, paymentIntentId);
    if (reg) [kind, refId] = ["registration", reg.id];
    else {
      const booking = await findByPaymentIntent(db, site, paymentIntentId, { bookings: true });
      if (booking) [kind, refId] = ["booking", booking.id];
    }
  }
  if (!refId) {
    logger.info("stripe_event_not_ours", { type: event.type, id: event.id, site: site.slug });
    return { ok: true, ignored: true, type: event.type };
  }

  const full = charge.refunded === true;
  const at = new Date(now).toISOString();
  const fields = { amountRefunded: Number(charge.amount_refunded) || 0, refundSource: "stripe" };
  const eventRef = db.collection(stripeEventsCollection(site)).doc(event.id);
  const result = await db.runTransaction(async (tx) => {
    const seen = await tx.get(eventRef);
    if (seen.exists) return { duplicate: true };
    let settled;
    if (kind === "booking") {
      settled = full
        ? await settleBookingInTransaction(tx, db, site, refId, "cancelled", { ...fields, refundedAt: at, cancelledAt: at, cancelledBy: "stripe-refund" })
        : await patchInTransaction(tx, db.collection(bookingsCollection(site)).doc(refId), fields);
    } else {
      settled = full
        ? await settleInTransaction(tx, db, site, refId, "refunded", { ...fields, refundedAt: at })
        : await patchInTransaction(tx, db.collection(registrationsCollection(site)).doc(refId), fields);
    }
    tx.set(eventRef, {
      type: event.type,
      ...(kind === "booking" ? { bookingId: refId } : { registrationId: refId }),
      account: event.account,
      result: settled.found ? `${settled.from}->${settled.to}${full ? "" : " (partial refund)"}` : `${kind}-missing`,
      at,
    });
    return { duplicate: false, ...settled };
  });
  if (result.duplicate) logger.info("stripe_event_duplicate", { id: event.id, type: event.type });
  else logger.info("charge_refunded", { id: event.id, site: site.slug, kind, ref: refId, full, from: result.from, to: result.to });
  return {
    ok: true,
    type: event.type,
    site: site.slug,
    ...(kind === "booking" ? { bookingId: refId } : { registrationId: refId }),
    duplicate: Boolean(result.duplicate),
    partial: !full,
    status: result.duplicate ? undefined : result.to,
  };
}

/** Merges `fields` into a document inside a transaction (reads first). Same shape as a settle result. */
async function patchInTransaction(tx, ref, fields) {
  const snap = await tx.get(ref);
  if (!snap.exists) return { found: false, changed: false };
  const data = snap.data();
  tx.set(ref, { ...data, ...fields });
  return { found: true, changed: true, from: data.status, to: data.status };
}

module.exports = {
  ROSTER_STATUSES,
  rosterRow,
  eventRoster,
  setCheckedIn,
  cancelRegistration,
  refundEveryone,
  handleChargeRefunded,
};
