// Confirmation email (R4.3): sent through site-mail /v1/send from the site's own sender, once per
// registration. sendEmail is a copy of site-billing/lib/taxReport.js sendEmail (WL-28 design, copy).
const { registrationsCollection } = require("./collections");
const { readEvent, formatEventWhen } = require("./events");
const { readSettings, policyText } = require("./settings");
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

/**
 * { site, to, subject, text, html } for a paid registration. `settings` is the site's storefront
 * settings (WL-40): their cancellation policy is added as a last paragraph only when it's set.
 */
function buildConfirmationEmail(site, event, reg, settings = null) {
  const policy = policyText(settings);
  const title = event?.title || "your event";
  const spots = `${reg.quantity} ${Number(reg.quantity) === 1 ? "spot" : "spots"}`;
  const rows = [
    ["Event", title],
    ["When", formatEventWhen(event || {})],
    ...(event?.location ? [["Where", event.location]] : []),
    ["Spots", String(reg.quantity)],
    ...(reg.amountTotal != null ? [["Paid", usd(reg.amountTotal, reg.currency)]] : []),
    ["Name", reg.name],
  ];
  const subject = `You're in: ${title}`;
  const text = [
    `Hi ${reg.name},`,
    "",
    `You have ${spots} at ${title}. See you there!`,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    ...(policy ? [policy, ""] : []),
    `${site.displayName}`,
  ].join("\n");
  const html =
    `<p>Hi ${escapeHtml(reg.name)},</p>` +
    `<p>You have <b>${escapeHtml(spots)}</b> at <b>${escapeHtml(title)}</b>. See you there!</p>` +
    `<table cellpadding="6" style="border-collapse:collapse">${rows
      .map(([k, v]) => `<tr><td style="color:#555">${escapeHtml(k)}</td><td><b>${escapeHtml(v)}</b></td></tr>`)
      .join("")}</table>` +
    (policy ? `<p style="white-space:pre-line">${escapeHtml(policy)}</p>` : "") +
    `<p>${escapeHtml(site.displayName)}</p>`;
  return { site: site.mailSite, to: reg.email, subject, text, html };
}

/**
 * Sends the confirmation for a paid registration unless it was already sent (or another send is in
 * flight). The claim is a transaction, so a webhook retried in parallel can't send twice.
 * Throws when site-mail fails (the webhook then answers 500 and Stripe retries); a missing
 * SITE_MAIL_API_KEY is logged and skipped instead, since retrying wouldn't help.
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
    const reg = snap.data();
    if (reg.status !== "paid") return { skipped: "not-paid" };
    if (reg.confirmationSentAt) return { skipped: "already-sent" };
    if (reg.confirmationClaimedAt && now - Date.parse(reg.confirmationClaimedAt) < CLAIM_TIMEOUT_MS) {
      return { skipped: "in-progress" };
    }
    tx.update(ref, { confirmationClaimedAt: new Date(now).toISOString() });
    return { reg };
  });
  if (!claim.reg) return { sent: false, skipped: claim.skipped };

  try {
    const event = await readEvent(db, site, claim.reg.eventId);
    const settings = await readSettings(db, site);
    await sendEmail(buildConfirmationEmail(site, event, claim.reg, settings), { env, fetchImpl });
  } catch (error) {
    await ref.update({ confirmationClaimedAt: null, confirmationError: error.message.slice(0, 300) }).catch(() => {});
    logger.error("confirmation_failed", { site: site.slug, registrationId, error: error.message });
    throw error;
  }
  await ref.update({ confirmationSentAt: new Date(now).toISOString(), confirmationError: null });
  logger.info("confirmation_sent", { site: site.slug, registrationId });
  return { sent: true };
}

module.exports = { sendEmail, buildConfirmationEmail, sendConfirmationOnce };
