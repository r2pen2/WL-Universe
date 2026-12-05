// Bookings (WL-39): visitors book an offering (WL-40) at an open time. One room and one Heidi, so no
// two bookings, and no booking and event, may overlap. A booking's transaction reads and writes its
// day's lock (roomDays-<siteKey>/<YYYY-MM-DD>) and reads the site's events, so two overlapping
// bookings can never both commit: the same idea as WL-28's per-event counter (lib/holds.js).
// The slot rules live in web-legos (api/booking.js) so the site and this service agree.
const shared = require("../../web-legos/api/booking.js");
const { eventsCollection, offeringsCollection, bookingsCollection, roomDaysCollection } = require("./collections");
const { readSettings } = require("./settings");
const { HOLD_MS, SWEEP_GRACE_MS } = require("./holds");
const { EMAIL, httpError, createCheckoutSession } = require("./checkout");
const { keyProblem } = require("./stripe-client");
const { returnOrigin } = require("./sites");
const { sendBookingConfirmationOnce, formatBookingWhen } = require("./confirm");
const logger = require("./logger");

/** At most this many open (held or upcoming confirmed) bookings per email (design, "Risks"). */
const MAX_OPEN_BOOKINGS_PER_EMAIL = 2;
const MAX_MESSAGE = 2000;

const SLOT_MESSAGES = {
  taken: "That time was just taken. Please pick another.",
  hours: "That time is outside our opening hours. Please pick another.",
  "too-soon": "That time is too soon to book online. Please pick a later one.",
  "too-far": "That time is too far ahead to book yet. Please pick an earlier one.",
  grid: "Bookings start on the hour or half hour.",
  invalid: "Please pick a date and time.",
};

class SlotTakenError extends Error {
  constructor(problem) {
    super(SLOT_MESSAGES[problem] || SLOT_MESSAGES.taken);
    this.statusCode = problem === "grid" || problem === "invalid" ? 400 : 409;
    this.reason = problem;
  }
}

/** The stored offering (offerings-<siteKey>/<id>) with its id, or null. */
async function readOffering(db, site, offeringId) {
  if (!offeringId || typeof offeringId !== "string" || offeringId.includes("/")) return null;
  const snap = await db.collection(offeringsCollection(site)).doc(offeringId).get();
  return snap.exists ? { ...snap.data(), id: snap.id } : null;
}

async function readEvents(db, site) {
  const snap = await db.collection(eventsCollection(site)).get();
  return snap.docs.map((d) => ({ ...d.data(), id: d.id }));
}

/** A day lock's intervals, without holds whose checkout ran out (the sweep marks their bookings expired). */
function liveIntervals(data, now) {
  return (Array.isArray(data?.intervals) ? data.intervals : []).filter(
    (i) => !(i.holdExpiresAt && Number(i.holdExpiresAt) + SWEEP_GRACE_MS < now),
  );
}

/** Open start times for an offering on a date (R1.1): { slots, minutes }. */
async function openSlots(db, site, offering, date, { now = Date.now(), minutes } = {}) {
  const length = lengthFor(offering, minutes);
  const settings = await readSettings(db, site);
  const [events, daySnap] = await Promise.all([readEvents(db, site), db.collection(roomDaysCollection(site)).doc(date).get()]);
  const busy = shared.busyFrom(events, liveIntervals(daySnap.exists ? daySnap.data() : null, now), offering);
  return { slots: shared.slotsForDay(settings, offering, date, busy, { now, minutes: length }), minutes: length };
}

/**
 * The booking's length in minutes, from the stored offering (R2.3, A1): its default, or for space
 * rental (priced per hour) the visitor's pick in 30-minute steps. Throws 400 for a bad pick.
 */
function lengthFor(offering, requested) {
  if (!shared.visitorPicksLength(offering)) return shared.defaultMinutes(offering);
  if (requested === undefined || requested === null || requested === "") return shared.defaultMinutes(offering);
  const n = Number(requested);
  if (!Number.isInteger(n) || n < shared.SLOT_STEP_MINUTES || n > 24 * 60 || n % shared.SLOT_STEP_MINUTES !== 0) {
    throw httpError(400, "Pick a length in half-hour steps.");
  }
  return n;
}

/** The visitor's input. Only these come from the browser; price, length rules and hours never do (R2.3). */
function validateBookingInput(body) {
  const b = body || {};
  const offeringId = typeof b.offeringId === "string" ? b.offeringId.trim() : "";
  if (!offeringId || offeringId.length > 200 || offeringId.includes("/")) throw httpError(400, "Please pick what you'd like to book.");
  const start = typeof b.start === "string" ? b.start.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start)) throw httpError(400, SLOT_MESSAGES.invalid);
  const name = typeof b.name === "string" ? b.name.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > 100) throw httpError(400, "Please enter your name.");
  const email = typeof b.email === "string" ? b.email.trim() : "";
  if (!EMAIL.test(email) || email.length > 254) throw httpError(400, "Please enter a valid email address.");
  const message = typeof b.message === "string" ? b.message.trim() : "";
  if (message.length > MAX_MESSAGE) throw httpError(400, `Please keep your message under ${MAX_MESSAGE} characters.`);
  return { offeringId, start, minutes: b.minutes, name, email, message };
}

/** How many open bookings this email has: unexpired holds and confirmed bookings that haven't ended. */
async function openBookingsFor(db, site, email, { now = Date.now() } = {}) {
  const snap = await db.collection(bookingsCollection(site)).where("emailLower", "==", String(email).trim().toLowerCase()).get();
  return snap.docs
    .map((d) => d.data())
    .filter((b) => {
      if (b.status === "held") return Number(b.holdExpiresAt) > now;
      if (b.status !== "confirmed") return false;
      const end = Date.parse(`${b.endsAtUtc || ""}`);
      return !Number.isFinite(end) || end > now;
    }).length;
}

/**
 * Holds the time and creates the booking in one transaction (R2.1). A free booking is confirmed at
 * once (A2); a paid one is "held" until checkout settles it, like WL-28's holds (R2.2).
 * Throws SlotTakenError (409) when the time is no longer open (R2.4). Returns the booking.
 */
async function holdBooking(db, site, { offering, start, minutes, name, email, message, amount }, { now = Date.now(), settings } = {}) {
  const date = start.slice(0, 10);
  const end = shared.bookingEnd(start, minutes);
  const dayRef = db.collection(roomDaysCollection(site)).doc(date);
  const bookingRef = db.collection(bookingsCollection(site)).doc();
  const paid = amount > 0;
  const holdExpiresAt = paid ? now + HOLD_MS : null;
  const at = new Date(now).toISOString();
  const booking = {
    id: bookingRef.id,
    offeringId: offering.id,
    offeringName: String(offering.name || "Booking").slice(0, 200),
    start,
    end,
    minutes,
    endsAtUtc: new Date(shared.instantOf(end)).toISOString(),
    usesRoom: offering.usesRoom === true,
    status: paid ? "held" : "confirmed",
    name,
    email,
    emailLower: email.toLowerCase(),
    message,
    amount,
    amountTotal: null,
    currency: null,
    sessionId: null,
    paymentIntentId: null,
    stripeAccount: paid ? site.stripeAccount || null : null,
    holdExpiresAt,
    createdAt: at,
    confirmedAt: paid ? null : at,
    confirmationSentAt: null,
  };
  await db.runTransaction(async (tx) => {
    const daySnap = await tx.get(dayRef);
    const eventsSnap = await tx.get(db.collection(eventsCollection(site)));
    const intervals = liveIntervals(daySnap.exists ? daySnap.data() : null, now);
    const events = eventsSnap.docs.map((d) => ({ ...d.data(), id: d.id }));
    const problem = shared.slotProblem(settings, start, minutes, shared.busyFrom(events, intervals, offering), { now });
    if (problem) throw new SlotTakenError(problem);
    tx.set(dayRef, { date, intervals: [...intervals, { start, end, bookingId: bookingRef.id, usesRoom: booking.usesRoom, holdExpiresAt }] });
    tx.set(bookingRef, booking);
  });
  return booking;
}

/**
 * Moves a booking inside a caller's transaction, and its day lock with it. Reads before writes.
 *   held → confirmed (paid): the interval stays, no longer expiring
 *   expired → confirmed (a late payment): the interval comes back; logged, since it may now overlap
 *   held → expired, held/confirmed → cancelled: the interval goes, so the time is open again (R4.2)
 *   anything else: no change
 * Returns { found, changed, from, to, booking }.
 */
async function settleBookingInTransaction(tx, db, site, bookingId, to, fields = {}) {
  const ref = db.collection(bookingsCollection(site)).doc(bookingId);
  const snap = await tx.get(ref);
  if (!snap.exists) return { found: false, changed: false };
  const booking = snap.data();
  const dayRef = db.collection(roomDaysCollection(site)).doc(String(booking.start).slice(0, 10));
  const daySnap = await tx.get(dayRef);
  const from = booking.status;
  const allowed =
    (to === "confirmed" && (from === "held" || from === "expired")) ||
    (to === "expired" && from === "held") ||
    (to === "cancelled" && (from === "held" || from === "confirmed"));
  if (!allowed) return { found: true, changed: false, from, to: from, booking };

  const intervals = (daySnap.exists && Array.isArray(daySnap.data().intervals) ? daySnap.data().intervals : []).filter(
    (i) => i.bookingId !== bookingId,
  );
  if (to === "confirmed") {
    if (from === "expired" || !(daySnap.data()?.intervals || []).some((i) => i.bookingId === bookingId)) {
      logger.warn("late_booking_payment", { site: site.slug, bookingId, start: booking.start });
    }
    intervals.push({ start: booking.start, end: booking.end, bookingId, usesRoom: booking.usesRoom === true, holdExpiresAt: null });
  }
  const updated = { ...booking, ...fields, status: to, ...(to === "confirmed" ? { holdExpiresAt: null } : {}) };
  tx.set(dayRef, { date: String(booking.start).slice(0, 10), intervals });
  tx.set(ref, updated);
  return { found: true, changed: true, from, to, booking: updated };
}

/** Settles a booking in its own transaction. */
function settleBooking(db, site, bookingId, to, fields = {}) {
  return db.runTransaction((tx) => settleBookingInTransaction(tx, db, site, bookingId, to, fields));
}

/** Expires paid holds whose checkout ran out (in case Stripe's expiry webhook is late or lost). */
async function sweepStaleBookings(db, site, { now = Date.now() } = {}) {
  const snap = await db.collection(bookingsCollection(site)).where("status", "==", "held").get();
  let released = 0;
  for (const doc of snap.docs) {
    const b = doc.data();
    if (!(Number(b.holdExpiresAt) + SWEEP_GRACE_MS < now)) continue;
    const r = await settleBooking(db, site, doc.id, "expired", { releasedAt: new Date(now).toISOString(), releaseReason: "swept" });
    if (r.changed) released += 1;
  }
  if (released) logger.info("stale_bookings_released", { site: site.slug, released });
  return released;
}

/** Upcoming held and confirmed bookings, soonest first, for the admin list (R4.1). */
async function upcomingBookings(db, site, { now = Date.now() } = {}) {
  const lists = await Promise.all(
    ["held", "confirmed"].map((status) => db.collection(bookingsCollection(site)).where("status", "==", status).get()),
  );
  return lists
    .flatMap((snap) => snap.docs.map((d) => ({ ...d.data(), id: d.id })))
    .filter((b) => (b.status === "held" ? Number(b.holdExpiresAt) > now : true))
    .filter((b) => !(Date.parse(b.endsAtUtc) <= now))
    .sort((a, b) => String(a.start).localeCompare(String(b.start)))
    .map((b) => ({
      id: b.id,
      offeringName: b.offeringName,
      start: b.start,
      end: b.end,
      status: b.status,
      name: b.name,
      email: b.email,
      message: b.message || "",
      amount: b.amount || 0,
      amountTotal: b.amountTotal ?? null,
      paid: b.status === "confirmed" && Number(b.amountTotal) > 0,
    }));
}

/**
 * POST /v1/bookings (R2): validates, holds the time, then confirms a free booking at once (and emails
 * the visitor and Heidi) or starts Stripe Checkout on the site's connected account for a paid one.
 * Returns { confirmed: true, bookingId } or { url, bookingId }. Throws errors with statusCode:
 * 400 bad input, 404 no such offering, 409 not offered / time no longer open, 429 too many open
 * bookings, 503 Stripe not configured or failed.
 */
async function createBooking({ site, db, body, stripe, now = Date.now(), env = process.env, fetchImpl }) {
  const input = validateBookingInput(body);
  const offering = await readOffering(db, site, input.offeringId);
  if (!offering) throw httpError(404, "We couldn't find that offering.");
  if (!shared.isBookable(offering)) throw httpError(409, "That isn't offered right now.", { reason: "inactive" });
  const minutes = lengthFor(offering, input.minutes);
  const amount = shared.bookingPrice(offering, minutes);

  if (amount > 0) {
    const problem = keyProblem(env);
    if (problem) {
      logger.warn("booking_checkout_unavailable", { site: site.slug, problem });
      throw httpError(503, "Online booking isn't available right now.", { reason: "stripe-not-configured" });
    }
    if (!site.stripeAccount) throw httpError(409, "Online booking isn't set up for this site yet.", { reason: "not-connected" });
    if (amount < 50) throw httpError(409, "That can't be booked online. Please get in touch instead.", { reason: "no-price" });
  }

  await sweepStaleBookings(db, site, { now });
  if ((await openBookingsFor(db, site, input.email, { now })) >= MAX_OPEN_BOOKINGS_PER_EMAIL) {
    throw httpError(429, "You already have bookings coming up. Get in touch if you need another.");
  }

  const settings = await readSettings(db, site);
  const booking = await holdBooking(db, site, { ...input, offering, minutes, amount }, { now, settings }); // throws SlotTakenError

  if (amount === 0) {
    logger.info("booking_confirmed", { site: site.slug, bookingId: booking.id, start: booking.start, free: true });
    // The booking stands even if the email fails; the failure is logged on the booking.
    await sendBookingConfirmationOnce(db, site, booking.id, { env, fetchImpl, now }).catch(() => {});
    return { confirmed: true, bookingId: booking.id };
  }

  const origin = returnOrigin(site, body && body.returnOrigin, env);
  const when = formatBookingWhen(booking);
  let session;
  try {
    session = await createCheckoutSession({
      site,
      stripe,
      now,
      item: { name: booking.offeringName, description: when, unitAmount: amount, quantity: 1 },
      email: input.email,
      referenceId: booking.id,
      metadata: { kind: "booking", site: site.slug, bookingId: booking.id, offeringId: offering.id, start: booking.start },
      paymentDescription: `${booking.offeringName}, ${when}`,
      successUrl: `${origin}/book?booked={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}/book?offering=${encodeURIComponent(offering.id)}`,
      idempotencyKey: `wl-events-booking-${booking.id}`,
    });
  } catch (error) {
    logger.error("booking_session_failed", { site: site.slug, bookingId: booking.id, error: error.message });
    await settleBooking(db, site, booking.id, "expired", { releasedAt: new Date(now).toISOString(), releaseReason: "stripe-error" }).catch((e) =>
      logger.error("booking_release_failed", { bookingId: booking.id, error: e.message }),
    );
    throw httpError(503, "We couldn't start checkout. Please try again.", { reason: "stripe-error" });
  }
  try {
    const patch = { sessionId: session.id };
    if (session.expires_at) patch.holdExpiresAt = session.expires_at * 1000;
    await db.collection(bookingsCollection(site)).doc(booking.id).update(patch);
  } catch (error) {
    // The hold stands either way; the webhook finds it by metadata.bookingId.
    logger.error("booking_attach_session_failed", { bookingId: booking.id, error: error.message });
  }
  logger.info("booking_checkout_created", { site: site.slug, bookingId: booking.id, sessionId: session.id });
  return { url: session.url, bookingId: booking.id };
}

module.exports = {
  MAX_OPEN_BOOKINGS_PER_EMAIL,
  createBooking,
  SLOT_MESSAGES,
  SlotTakenError,
  readOffering,
  openSlots,
  lengthFor,
  validateBookingInput,
  openBookingsFor,
  holdBooking,
  settleBookingInTransaction,
  settleBooking,
  sweepStaleBookings,
  upcomingBookings,
};
