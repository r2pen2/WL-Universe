// Spot holds (R3): a checkout holds its spots in a Firestore transaction on the event's counter
// document, so paid + held never exceeds capacity even when two buyers race for the last spot.
// A hold ends as "paid" (webhook) or "expired" (webhook, the sweep below, or a failed Stripe call).
const { registrationsCollection, countersCollection } = require("./collections");
const { eventCapacity } = require("./events");
const logger = require("./logger");

/** A checkout session lives 31 minutes: Stripe's minimum is 30 after it creates the session (A3). */
const HOLD_MS = 31 * 60 * 1000;
/** The sweep leaves a hold alone until this long after its session expired, so a payment made in
 * the last second still finds its hold. */
const SWEEP_GRACE_MS = 2 * 60 * 1000;
/** At most this many unexpired holds per email per event (abuse limit from the design's risks). */
const MAX_OPEN_HOLDS_PER_EMAIL = 2;

class SoldOutError extends Error {
  constructor(left) {
    super(left > 0 ? `Only ${left} ${left === 1 ? "spot is" : "spots are"} left.` : "This event is sold out.");
    this.statusCode = 409;
    this.reason = "sold-out";
    this.left = left;
  }
}

const counts = (data) => ({ held: Math.max(0, Number(data?.held) || 0), paid: Math.max(0, Number(data?.paid) || 0) });

/** { capacity, taken, left } for an event; left is null with no capacity (R3.4, R3.5). */
async function spotsFor(db, site, event) {
  const snap = await db.collection(countersCollection(site)).doc(event.id).get();
  const { held, paid } = counts(snap.exists ? snap.data() : null);
  const capacity = eventCapacity(event);
  const taken = held + paid;
  return { capacity, taken, held, paid, left: capacity === null ? null : Math.max(0, capacity - taken) };
}

/**
 * Holds `quantity` spots and creates the registration (status "held") in one transaction (R3.1, R3.2).
 * Throws SoldOutError when they don't fit. Returns { registrationId, holdExpiresAt }.
 */
async function holdSpots(db, site, event, { quantity, name, email }, { now = Date.now() } = {}) {
  const counterRef = db.collection(countersCollection(site)).doc(event.id);
  const regRef = db.collection(registrationsCollection(site)).doc();
  const capacity = eventCapacity(event);
  const holdExpiresAt = now + HOLD_MS;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(counterRef);
    const { held, paid } = counts(snap.exists ? snap.data() : null);
    if (capacity !== null && held + paid + quantity > capacity) {
      throw new SoldOutError(Math.max(0, capacity - held - paid));
    }
    tx.set(counterRef, { eventId: event.id, held: held + quantity, paid }, { merge: true });
    tx.set(regRef, {
      id: regRef.id,
      eventId: event.id,
      status: "held",
      quantity,
      name,
      email,
      sessionId: null,
      holdExpiresAt,
      stripeAccount: site.stripeAccount || null,
      amountTotal: null,
      currency: null,
      paymentIntentId: null,
      createdAt: new Date(now).toISOString(),
      paidAt: null,
      checkedIn: false,
    });
  });
  return { registrationId: regRef.id, holdExpiresAt };
}

/** Records the Checkout Session on the hold, and its real expiry. */
async function attachSession(db, site, registrationId, session) {
  const patch = { sessionId: session.id };
  if (session.expires_at) patch.holdExpiresAt = session.expires_at * 1000;
  await db.collection(registrationsCollection(site)).doc(registrationId).update(patch);
}

/**
 * Moves a registration to "paid" or "expired" inside a caller's transaction and adjusts the counter.
 * Does all its reads before its writes (Firestore's rule), so the caller may write after it returns.
 *   held → paid: held -= q, paid += q      held → expired: held -= q
 *   expired → paid (a late completion):     paid += q, logged if that oversells
 *   paid → refunded / cancelled (WL-30):    paid -= q (the spots are free again)
 *   cancelled → refunded (refunded later):  no counter change
 *   held / expired → refunded (Stripe's charge.refunded arrived before the "completed" event):
 *                                           held -= q / no change; the later "paid" then does nothing
 *   anything else: no change
 * Returns { found, changed, from, to, registration }.
 */
async function settleInTransaction(tx, db, site, registrationId, to, fields = {}) {
  const regRef = db.collection(registrationsCollection(site)).doc(registrationId);
  const regSnap = await tx.get(regRef);
  if (!regSnap.exists) return { found: false, changed: false };
  const reg = regSnap.data();
  const counterRef = db.collection(countersCollection(site)).doc(reg.eventId);
  const counterSnap = await tx.get(counterRef);
  const { held, paid } = counts(counterSnap.exists ? counterSnap.data() : null);
  const q = Number(reg.quantity) || 0;
  const from = reg.status;

  let next = null;
  if (to === "paid" && from === "held") next = { held: Math.max(0, held - q), paid: paid + q };
  else if (to === "paid" && from === "expired") next = { held, paid: paid + q };
  else if (to === "expired" && from === "held") next = { held: Math.max(0, held - q), paid };
  else if ((to === "refunded" || to === "cancelled") && from === "paid") next = { held, paid: Math.max(0, paid - q) };
  else if (to === "refunded" && from === "held") next = { held: Math.max(0, held - q), paid };
  else if (to === "refunded" && (from === "cancelled" || from === "expired")) next = { held, paid };
  if (!next) return { found: true, changed: false, from, to: from, registration: reg };

  if (to === "paid" && from === "expired") {
    logger.warn("late_payment_after_expiry", { site: site.slug, registrationId, eventId: reg.eventId, quantity: q });
  }
  const updated = { ...reg, ...fields, status: to };
  tx.set(counterRef, { eventId: reg.eventId, ...next }, { merge: true });
  tx.set(regRef, updated);
  return { found: true, changed: true, from, to, registration: updated };
}

/** Releases a hold in its own transaction (Stripe failed, or the hold went stale). */
async function releaseHold(db, site, registrationId, { reason = "expired", now = Date.now() } = {}) {
  return db.runTransaction((tx) =>
    settleInTransaction(tx, db, site, registrationId, "expired", {
      releasedAt: new Date(now).toISOString(),
      releaseReason: reason,
    }),
  );
}

/** Holds still "held" (one query on status, filtered here, so no composite index is needed). */
async function heldRegistrations(db, site) {
  const snap = await db.collection(registrationsCollection(site)).where("status", "==", "held").get();
  return snap.docs.map((d) => ({ ...d.data(), id: d.id }));
}

/**
 * Expires holds whose checkout ran out more than SWEEP_GRACE_MS ago, in case Stripe's
 * checkout.session.expired webhook is late or lost (R3.3). Optionally just one event's.
 */
async function sweepStaleHolds(db, site, { now = Date.now(), eventId = null } = {}) {
  let released = 0;
  for (const reg of await heldRegistrations(db, site)) {
    if (eventId && reg.eventId !== eventId) continue;
    if (!(Number(reg.holdExpiresAt) + SWEEP_GRACE_MS < now)) continue;
    const result = await releaseHold(db, site, reg.id, { reason: "swept", now });
    if (result.changed) released += 1;
  }
  if (released) logger.info("stale_holds_released", { site: site.slug, eventId, released });
  return released;
}

/** Unexpired holds this email has open for the event. */
async function openHoldsFor(db, site, eventId, email, { now = Date.now() } = {}) {
  const wanted = String(email).trim().toLowerCase();
  return (await heldRegistrations(db, site)).filter(
    (r) => r.eventId === eventId && String(r.email).toLowerCase() === wanted && Number(r.holdExpiresAt) > now,
  ).length;
}

module.exports = {
  HOLD_MS,
  SWEEP_GRACE_MS,
  MAX_OPEN_HOLDS_PER_EMAIL,
  SoldOutError,
  spotsFor,
  holdSpots,
  attachSession,
  settleInTransaction,
  releaseHold,
  sweepStaleHolds,
  openHoldsFor,
};
