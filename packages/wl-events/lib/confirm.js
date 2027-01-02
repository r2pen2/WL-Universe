// Ticket and booking emails (R4.3): sent through site-mail /v1/send from the site's own sender, once
// each. A ticket sale emails the buyer their record of the purchase, and the site's owner a notice. sendEmail is a copy of site-billing/lib/taxReport.js sendEmail (WL-28 design, copy).
const { registrationsCollection, bookingsCollection, contactsCollection } = require("./collections");
const { bookingIcsAttachment } = require("./ics");
const { readEvent, formatEventWhen, EVENT_TIME_ZONE } = require("./events");
const { readSettings, policyText } = require("./settings");
const { spotsFor } = require("./holds");
const logger = require("./logger");

/** A send claimed this long ago without finishing is treated as abandoned and may be retried. */
const CLAIM_TIMEOUT_MS = 10 * 60 * 1000;

async function sendEmail(mail, { env = process.env, fetchImpl = fetch } = {}) {
  const apiKey = env.SITE_MAIL_API_KEY;
  if (!apiKey) throw new Error("SITE_MAIL_API_KEY is not configured");
  const url = `${(env.SITE_MAIL_URL || "https://site-mail.joed.dev").replace(/\/$/, "")}/v1/send`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(mail),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`site-mail ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return true;
}

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const usd = (cents, currency = "usd") =>
  (Number(cents) / 100).toLocaleString("en-US", { style: "currency", currency: String(currency || "usd").toUpperCase() });

/** "January 2, 2027, 3:05 PM", where the event is. */
const formatPaidAt = (iso) =>
  new Date(iso).toLocaleString("en-US", { timeZone: EVENT_TIME_ZONE, dateStyle: "long", timeStyle: "short" });

/** Label/value rows as a plain two-column HTML table. */
const rowsTable = (rows) =>
  `<table cellpadding="6" style="border-collapse:collapse">${rows
    .map(([k, v]) => `<tr><td style="color:#555">${escapeHtml(k)}</td><td><b>${escapeHtml(v)}</b></td></tr>`)
    .join("")}</table>`;

const spotsLabel = (n) => `${n} ${Number(n) === 1 ? "spot" : "spots"}`;

/** What both sides' emails say about the purchase. The place is the event's, else the site's address. */
function purchaseRows(event, reg, contacts = {}) {
  const where = String(event?.location || "").trim() || (contacts.address || "").replace(/\n/g, ", ");
  return [
    ["Event", event?.title || "Event"],
    ["When", formatEventWhen(event || {})],
    ...(where ? [["Where", where]] : []),
    ["Spots", String(reg.quantity)],
    ...(reg.amountTotal != null ? [["Total paid", usd(reg.amountTotal, reg.currency)]] : []),
    ...(reg.paidAt ? [["Paid on", formatPaidAt(reg.paidAt)]] : []),
    ["Name", reg.name],
    ...(reg.id ? [["Order reference", reg.id]] : []),
  ];
}

/**
 * The buyer's record of a paid registration: { site, to, subject, text, html }. `settings` is the site's
 * storefront settings (WL-40): their cancellation policy is added as a last paragraph only when it's set.
 * The order reference is the registration's id, which Stripe has too (the payment's metadata).
 */
function buildConfirmationEmail(site, event, reg, settings = null, contacts = {}) {
  const policy = policyText(settings);
  const title = event?.title || "your event";
  const spots = spotsLabel(reg.quantity);
  const rows = purchaseRows(event, reg, contacts);
  const keep = "Keep this email as your record of the purchase.";
  const subject = `You're in: ${title}`;
  const text = [
    `Hi ${reg.name},`,
    "",
    `You have ${spots} at ${title}. See you there! ${keep}`,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    ...(policy ? [policy, ""] : []),
    `${site.displayName}`,
  ].join("\n");
  const html =
    `<p>Hi ${escapeHtml(reg.name)},</p>` +
    `<p>You have <b>${escapeHtml(spots)}</b> at <b>${escapeHtml(title)}</b>. See you there! ${keep}</p>` +
    rowsTable(rows) +
    (policy ? `<p style="white-space:pre-line">${escapeHtml(policy)}</p>` : "") +
    `<p>${escapeHtml(site.displayName)}</p>`;
  return { site: site.mailSite, to: reg.email, subject, text, html };
}

/**
 * The owner's notice of a ticket sale; replying to it writes to the buyer. `spots` is holds.spotsFor():
 * its `paid` is every spot sold so far, this sale's included. Null without an owner address.
 */
function buildSaleEmail(site, event, reg, contacts = {}, spots = null) {
  if (!contacts.ownerEmail) return null;
  const title = event?.title || "an event";
  const rows = [
    ...purchaseRows(event, reg, contacts),
    ["Email", reg.email],
    ...(spots ? [["Spots sold so far", spots.capacity === null ? String(spots.paid) : `${spots.paid} of ${spots.capacity}`]] : []),
  ];
  const rosterUrl = `${site.origins[0]}/admin/events/${encodeURIComponent(reg.eventId)}/roster`;
  return {
    site: site.mailSite,
    to: contacts.ownerEmail,
    replyTo: reg.email,
    subject: `Ticket sale: ${title}, ${spotsLabel(reg.quantity)} (${reg.name})`,
    text: [`New ticket sale on ${site.displayName}.`, "", ...rows.map(([k, v]) => `${k}: ${v}`), "", `Roster: ${rosterUrl}`].join("\n"),
    html: `<p>New ticket sale on ${escapeHtml(site.displayName)}.</p>${rowsTable(rows)}<p><a href="${escapeHtml(rosterUrl)}">Open the roster</a></p>`,
  };
}

/**
 * Sends a paid registration's emails, each once: the buyer's (confirmationSentAt) and the owner's
 * (ownerNotifiedAt). The claim is a transaction, so a webhook retried in parallel can't send twice.
 * One failing doesn't stop the other, and a retry sends only what's missing. Throws when site-mail fails
 * (the webhook then answers 500 and Stripe retries); a missing SITE_MAIL_API_KEY is logged and skipped
 * instead, since retrying wouldn't help. So is a missing owner address.
 *
 * The claim writes ownerNotifiedAt: null, meaning "owed". A registration confirmed before owners were
 * emailed has no such field, so a redelivery of its old event doesn't send the owner a late notice.
 */
async function sendConfirmationOnce(db, site, registrationId, { env = process.env, fetchImpl, now = Date.now() } = {}) {
  if (!env.SITE_MAIL_API_KEY) {
    logger.warn("confirmation_skipped", { site: site.slug, registrationId, reason: "SITE_MAIL_API_KEY is not configured" });
    return { sent: false, skipped: "mail-not-configured" };
  }
  const ref = db.collection(registrationsCollection(site)).doc(registrationId);
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { skipped: "missing" };
    const reg = { ...snap.data(), id: snap.id };
    if (reg.status !== "paid") return { skipped: "not-paid" };
    if (reg.confirmationSentAt && reg.ownerNotifiedAt !== null) return { skipped: "already-sent" };
    if (reg.confirmationClaimedAt && now - Date.parse(reg.confirmationClaimedAt) < CLAIM_TIMEOUT_MS) {
      return { skipped: "in-progress" };
    }
    tx.update(ref, { confirmationClaimedAt: new Date(now).toISOString(), ownerNotifiedAt: reg.ownerNotifiedAt ?? null });
    return { reg };
  });
  if (!claim.reg) return { sent: false, skipped: claim.skipped };

  const reg = claim.reg;
  const at = new Date(now).toISOString();
  const errors = [];
  /** Sends one email and records it at once, so a crash before the other one can't repeat it. */
  const sendAndRecord = async (field, mail) => {
    try {
      if (mail) await sendEmail(mail, { env, fetchImpl });
      await ref.update({ [field]: at });
    } catch (error) {
      errors.push(error);
    }
  };
  try {
    const event = await readEvent(db, site, reg.eventId);
    const [settings, contacts, spots] = await Promise.all([
      readSettings(db, site),
      readContacts(db, site),
      event ? spotsFor(db, site, event) : null,
    ]);
    if (!reg.confirmationSentAt) await sendAndRecord("confirmationSentAt", buildConfirmationEmail(site, event, reg, settings, contacts));
    if (!reg.ownerNotifiedAt) {
      const sale = buildSaleEmail(site, event, reg, contacts, spots);
      if (!sale) logger.warn("sale_owner_email_missing", { site: site.slug, registrationId });
      await sendAndRecord("ownerNotifiedAt", sale);
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) {
    const message = errors.map((e) => e.message).join("; ");
    await ref.update({ confirmationClaimedAt: null, confirmationError: message.slice(0, 300) }).catch(() => {});
    logger.error("confirmation_failed", { site: site.slug, registrationId, error: message });
    throw errors[0];
  }
  await ref.update({ confirmationClaimedAt: null, confirmationError: null });
  logger.info("confirmation_sent", { site: site.slug, registrationId });
  return { sent: true };
}

// ---------------------------------------------------------------------------------------------
// Bookings (WL-39, R3.1, R3.2): the visitor and Heidi each get an email with the calendar invite.

/**
 * From the site's contact info (wl-cms siteContacts-<siteKey>): where Heidi's copy goes (the first
 * "contact form messages go to" address, else the first email) and the room's address.
 */
async function readContacts(db, site) {
  const snap = await db.collection(contactsCollection(site)).get();
  const contacts = snap.docs
    .map((d) => d.data())
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  const first = (type) => contacts.find((c) => c.type === type && String(c.value || "").trim())?.value.trim() || "";
  return { ownerEmail: first("formRecipient") || first("email"), address: first("address") };
}

/** "Wednesday, January 6, 2027, 10:00 AM – 11:00 AM" from the booking's wall-clock times. */
function formatBookingWhen(booking) {
  const wall = (v) => {
    const [d, t] = String(v).split("T");
    const [y, m, day] = d.split("-").map(Number);
    const [h, mi] = t.split(":").map(Number);
    return new Date(Date.UTC(y, m - 1, day, h, mi));
  };
  const date = (v) => wall(v).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const time = (v) => wall(v).toLocaleTimeString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" });
  return `${date(booking.start)}, ${time(booking.start)} – ${time(booking.end)}`;
}

/**
 * { visitor, owner } emails for a confirmed booking, each with the .ics attached. The cancellation
 * policy (WL-40) is in the visitor's only when it's set (R3.2). `owner` is null without an address.
 */
function buildBookingEmails(site, booking, settings = null, contacts = {}, { now = Date.now() } = {}) {
  const policy = policyText(settings);
  const what = booking.offeringName || "your booking";
  const when = formatBookingWhen(booking);
  const attachments = [bookingIcsAttachment(booking, { location: (contacts.address || "").replace(/\n/g, ", "), now })];
  const rows = [
    ["What", what],
    ["When", when],
    ...(contacts.address ? [["Where", contacts.address.replace(/\n/g, ", ")]] : []),
    ...(booking.amountTotal != null && Number(booking.amountTotal) > 0 ? [["Paid", usd(booking.amountTotal, booking.currency)]] : []),
    ["Name", booking.name],
    ...(booking.message ? [["Message", booking.message]] : []),
  ];
  const table = `<table cellpadding="6" style="border-collapse:collapse">${rows
    .map(([k, v]) => `<tr><td style="color:#555">${escapeHtml(k)}</td><td style="white-space:pre-line"><b>${escapeHtml(v)}</b></td></tr>`)
    .join("")}</table>`;

  const visitor = {
    site: site.mailSite,
    to: booking.email,
    subject: `Booked: ${what}, ${when}`,
    text: [
      `Hi ${booking.name},`,
      "",
      `You're booked for ${what} on ${when}. The calendar invite is attached.`,
      "",
      ...rows.map(([k, v]) => `${k}: ${v}`),
      "",
      ...(policy ? [policy, ""] : []),
      site.displayName,
    ].join("\n"),
    html:
      `<p>Hi ${escapeHtml(booking.name)},</p>` +
      `<p>You're booked for <b>${escapeHtml(what)}</b> on <b>${escapeHtml(when)}</b>. The calendar invite is attached.</p>` +
      table +
      (policy ? `<p style="white-space:pre-line">${escapeHtml(policy)}</p>` : "") +
      `<p>${escapeHtml(site.displayName)}</p>`,
    attachments,
  };
  const owner = contacts.ownerEmail
    ? {
        site: site.mailSite,
        to: contacts.ownerEmail,
        replyTo: booking.email,
        subject: `New booking: ${what}, ${when} (${booking.name})`,
        text: [`New booking on ${site.displayName}.`, "", ...rows.map(([k, v]) => `${k}: ${v}`), `Email: ${booking.email}`].join("\n"),
        html: `<p>New booking on ${escapeHtml(site.displayName)}.</p>${table}<p>Email: ${escapeHtml(booking.email)}</p>`,
        attachments,
      }
    : null;
  return { visitor, owner };
}

/**
 * Sends a confirmed booking's emails, each once (R3.1): the visitor's (confirmationSentAt) and
 * Heidi's (ownerNotifiedAt). Claimed in a transaction like sendConfirmationOnce, so parallel webhook
 * retries can't send twice; a retry after a failure only sends what's still missing. Throws when
 * site-mail fails; a missing SITE_MAIL_API_KEY is logged and skipped.
 */
async function sendBookingConfirmationOnce(db, site, bookingId, { env = process.env, fetchImpl, now = Date.now() } = {}) {
  if (!env.SITE_MAIL_API_KEY) {
    logger.warn("booking_confirmation_skipped", { site: site.slug, bookingId, reason: "SITE_MAIL_API_KEY is not configured" });
    return { sent: false, skipped: "mail-not-configured" };
  }
  const ref = db.collection(bookingsCollection(site)).doc(bookingId);
  const claim = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { skipped: "missing" };
    const booking = snap.data();
    if (booking.status !== "confirmed") return { skipped: "not-confirmed" };
    if (booking.confirmationSentAt && booking.ownerNotifiedAt) return { skipped: "already-sent" };
    if (booking.confirmationClaimedAt && now - Date.parse(booking.confirmationClaimedAt) < CLAIM_TIMEOUT_MS) {
      return { skipped: "in-progress" };
    }
    tx.update(ref, { confirmationClaimedAt: new Date(now).toISOString() });
    return { booking };
  });
  if (!claim.booking) return { sent: false, skipped: claim.skipped };

  const booking = claim.booking;
  const patch = {};
  try {
    const [settings, contacts] = await Promise.all([readSettings(db, site), readContacts(db, site)]);
    const { visitor, owner } = buildBookingEmails(site, booking, settings, contacts, { now });
    if (!booking.confirmationSentAt) {
      await sendEmail(visitor, { env, fetchImpl });
      patch.confirmationSentAt = new Date(now).toISOString();
    }
    if (!booking.ownerNotifiedAt) {
      if (owner) await sendEmail(owner, { env, fetchImpl });
      else logger.warn("booking_owner_email_missing", { site: site.slug, bookingId });
      patch.ownerNotifiedAt = new Date(now).toISOString();
    }
  } catch (error) {
    await ref.update({ ...patch, confirmationClaimedAt: null, confirmationError: error.message.slice(0, 300) }).catch(() => {});
    logger.error("booking_confirmation_failed", { site: site.slug, bookingId, error: error.message });
    throw error;
  }
  await ref.update({ ...patch, confirmationClaimedAt: null, confirmationError: null });
  logger.info("booking_confirmation_sent", { site: site.slug, bookingId });
  return { sent: true };
}

module.exports = {
  sendEmail,
  buildConfirmationEmail,
  buildSaleEmail,
  sendConfirmationOnce,
  readContacts,
  formatBookingWhen,
  buildBookingEmails,
  sendBookingConfirmationOnce,
};
