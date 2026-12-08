const catalog = require("./catalog");
const directory = require("./stripe-directory");
const invoiceEmails = require("./invoice-emails");
const { buildMail, dashboardUrl, CC, REPLY_TO, MAIL_SITE } = require("./start-subscription");
const { sendEmail } = require("./taxReport");
const { isReadOnly } = require("./read-only");
const { getStripe } = require("./stripe-client");
const logger = require("./logger");

// "Save card, then autopay" for the subscriptions the admin's Start subscription creates (send_invoice,
// metadata wlSiteId / site_ids; lib/start-subscription.js). Only their first invoice is emailed, by us:
//
//  invoice.paid       on a send_invoice subscription of ours: make sure it has a default_payment_method
//                     (Stripe sets it when payment_settings.save_default_payment_method=on_subscription;
//                     otherwise take the reusable card the invoice was paid with), then switch it to
//                     collection_method=charge_automatically, so later months charge the card. Paid without
//                     a reusable card (bank transfer, marked paid, ...): it stays send_invoice and Joe gets a
//                     "[Billing] ... no card saved" email.
//  invoice.finalized  on a send_invoice subscription of ours with an amount due (the first real invoice after
//                     a trial, or any invoice while it's still send_invoice): email the client the hosted
//                     invoice link with the same Cc as the Start email. Each invoice is claimed in
//                     lib/invoice-emails.js, so Start's own email and this never both go out.
//
// Both are idempotent across webhook retries and do nothing in read-only mode.

const NOTE_TO = "joe@joed.dev";
const REUSABLE_TYPES = new Set(["card", "link", "us_bank_account", "sepa_debit", "bacs_debit", "au_becs_debit", "acss_debit"]);

const idOf = (ref) => (typeof ref === "string" ? ref : ref?.id || null);
/** The invoice's subscription (API 2024-06-20: invoice.subscription; newer: invoice.parent). */
const subscriptionIdOf = (invoice) => idOf(invoice.subscription) || invoice.parent?.subscription_details?.subscription || null;
const ours = (sub) => Boolean(sub?.metadata?.[directory.PRIMARY_KEY] || sub?.metadata?.[directory.SITE_IDS_KEY]);

function siteFor(sub) {
  const id = sub.metadata?.[directory.PRIMARY_KEY] || directory.parseSites(sub.metadata)[0];
  const site = catalog.getSite(id);
  return {
    id,
    label: site?.label || id,
    host: (site?.hosts || []).find((h) => !h.startsWith("www.")) || null,
  };
}

/** The payment method an invoice was paid with, or null. */
async function paymentMethodOf(stripe, invoice) {
  const piRef = invoice.payment_intent || (invoice.payments?.data || []).map((p) => p.payment?.payment_intent).find(Boolean);
  if (piRef) {
    const pi = typeof piRef === "object" ? piRef : await stripe.paymentIntents.retrieve(piRef);
    return idOf(pi.payment_method);
  }
  if (invoice.charge) {
    const charge = typeof invoice.charge === "object" ? invoice.charge : await stripe.charges.retrieve(invoice.charge);
    return idOf(charge.payment_method);
  }
  return null;
}

async function noteJoe(sub, invoice, site, { stripe, env, fetchImpl }) {
  if (!invoiceEmails.claimNote(invoice.id, "autopay")) return false;
  const subject = `[Billing] ${site.label} paid but no card saved; next invoice won't auto-charge`;
  const text = [
    `${site.label} paid invoice ${invoice.id}, but no reusable card was saved, so subscription ${sub.id} stays on "send invoice".`,
    "",
    "Each month's invoice will be emailed to the client by billing.joed.dev instead of charged automatically.",
    "To switch to autopay, ask them to add a card in the Stripe billing portal; it switches on their next card payment.",
    "",
    `Subscription: ${dashboardUrl("subscriptions", sub.id, sub, env)}`,
    `Invoice: ${dashboardUrl("invoices", invoice.id, invoice, env)}`,
  ].join("\n");
  try {
    await sendEmail({ site: MAIL_SITE, to: NOTE_TO, cc: CC.filter((a) => a !== NOTE_TO).join(","), subject, text }, { env, ...(fetchImpl ? { fetchImpl } : {}) });
    return true;
  } catch (error) {
    invoiceEmails.releaseNote(invoice.id);
    logger.error("autopay_note_failed", { invoice: invoice.id, error: error.message });
    return false;
  }
}

async function onInvoicePaid(invoice, deps) {
  const { stripe } = deps;
  const subId = subscriptionIdOf(invoice);
  if (!subId) return { skipped: "no subscription" };
  if (!(invoice.amount_paid > 0)) return { skipped: "nothing paid" }; // e.g. the $0 invoice that starts a trial
  const sub = await stripe.subscriptions.retrieve(subId);
  if (!ours(sub)) return { skipped: "not a site-billing subscription" };
  if (sub.collection_method !== "send_invoice") return { skipped: "already charge_automatically" };
  if (directory.isEnded(sub)) return { skipped: "subscription ended" };

  let pm = idOf(sub.default_payment_method);
  let fromInvoice = false;
  if (!pm) {
    const candidate = await paymentMethodOf(stripe, invoice);
    if (candidate) {
      const method = await stripe.paymentMethods.retrieve(candidate);
      // Only a method saved to the customer can be charged later (a one-off payment isn't attached).
      if (REUSABLE_TYPES.has(method.type) && idOf(method.customer) === idOf(sub.customer)) {
        pm = method.id;
        fromInvoice = true;
      }
    }
  }
  const site = siteFor(sub);
  if (!pm) {
    logger.warn("autopay_no_card", { site: site.id, subscription: sub.id, invoice: invoice.id });
    const noted = await noteJoe(sub, invoice, site, deps);
    return { autopay: false, noted };
  }
  await stripe.subscriptions.update(
    sub.id,
    { collection_method: "charge_automatically", ...(fromInvoice ? { default_payment_method: pm } : {}) },
    { idempotencyKey: `wl-autopay:${sub.id}:${invoice.id}` },
  );
  logger.info("autopay_on", { site: site.id, subscription: sub.id, paymentMethodFrom: fromInvoice ? "invoice" : "subscription" });
  return { autopay: true, paymentMethod: pm };
}

async function onInvoiceFinalized(invoice, deps) {
  const { stripe, env, fetchImpl } = deps;
  const subId = subscriptionIdOf(invoice);
  if (!subId) return { skipped: "no subscription" };
  if (!(invoice.amount_due > 0) || invoice.status !== "open" || !invoice.hosted_invoice_url) return { skipped: "nothing to pay" };
  const sub = await stripe.subscriptions.retrieve(subId);
  if (!ours(sub)) return { skipped: "not a site-billing subscription" };
  if (sub.collection_method !== "send_invoice") return { skipped: "charged automatically" };
  if (!env.SITE_MAIL_API_KEY) {
    logger.error("invoice_email_skipped_no_site_mail", { invoice: invoice.id });
    return { skipped: "site-mail not configured" };
  }
  if (!invoiceEmails.claim(invoice.id, "webhook")) return { skipped: "already emailed" };

  let to = invoice.customer_email;
  if (!to) to = (await stripe.customers.retrieve(idOf(sub.customer)))?.email || null;
  if (!to) {
    invoiceEmails.release(invoice.id);
    logger.error("invoice_email_no_address", { invoice: invoice.id, subscription: sub.id });
    return { skipped: "no customer email" };
  }
  const site = siteFor(sub);
  // The first real invoice after a trial is still "the first invoice" to the client.
  const first = Boolean(sub.trial_end) && (invoice.created || 0) <= sub.trial_end + 2 * 86400;
  const mail = buildMail({
    to,
    label: site.label,
    host: site.host,
    amountUsd: invoice.amount_due / 100,
    dueDate: invoice.due_date || null,
    hostedUrl: invoice.hosted_invoice_url,
    first,
  });
  try {
    await sendEmail(mail, { env, ...(fetchImpl ? { fetchImpl } : {}) });
  } catch (error) {
    invoiceEmails.release(invoice.id); // let Stripe's webhook retry send it
    throw error;
  }
  logger.info("invoice_emailed", { site: site.id, invoice: invoice.id, cc: mail.cc });
  return { emailed: true, to, cc: mail.cc, replyTo: REPLY_TO };
}

/**
 * Webhook entry (lib/webhooks.js). Never throws for invoice.paid (entitlement handling must still run);
 * for invoice.finalized a failed email throws, so the webhook answers 400 and Stripe retries.
 */
async function handleEvent(event, { stripe, env = process.env, fetchImpl } = {}) {
  const handler = { "invoice.paid": onInvoicePaid, "invoice.finalized": onInvoiceFinalized }[event?.type];
  if (!handler) return null;
  if (isReadOnly(env)) return { skipped: "read-only" };
  if (!stripe && !env.STRIPE_SECRET_KEY) return { skipped: "no Stripe key" };
  try {
    return await handler(event.data.object, { stripe: stripe || getStripe(), env, fetchImpl });
  } catch (error) {
    logger.error("autopay_event_failed", { type: event.type, invoice: event.data?.object?.id, error: error.message });
    if (event.type === "invoice.finalized") throw error;
    return { error: error.message };
  }
}

module.exports = { handleEvent, onInvoicePaid, onInvoiceFinalized, REUSABLE_TYPES };
