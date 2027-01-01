const catalog = require("./catalog");
const directory = require("./stripe-directory");
const { trialEnd } = require("./join");
const { sendEmail } = require("./taxReport");
const { assertWritable } = require("./read-only");
const invoiceEmails = require("./invoice-emails");
const logger = require("./logger");

// The admin's "Start subscription": Joe types the client's email, confirms, and this
//  1. finds the Stripe customer with that email (or creates one named after the site),
//  2. starts a send_invoice subscription on the site's price, due in 7 days, with metadata
//     site_ids / wlSiteId so the site is linked at once (lib/stripe-directory.js),
//  3. finalizes the first invoice and emails the client OUR message through site-mail (the billing
//     sender), Cc Joe and billing@, with the Stripe hosted invoice link to pay.
// Paying that invoice saves the card (payment_settings.save_default_payment_method), and lib/autopay.js
// switches the subscription to charge_automatically on invoice.paid, so later months charge the card.
// lib/autopay.js also emails a trial subscription's invoice when it's finalized; invoice ids are claimed
// in lib/invoice-emails.js so one invoice is never emailed twice.
// It never calls stripe.invoices.sendInvoice, so Stripe doesn't send its own email as well (unless
// "Email finalized invoices to customers" is on in the Stripe settings).

const DAYS_UNTIL_DUE = 7;
const CC = ["joe@joed.dev", "billing@joed.dev"];
const REPLY_TO = "joe@joed.dev";
const MAIL_SITE = "billing"; // site-mail sender profile: billing@joed.dev
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const HOSTED_URL_PLACEHOLDER = "[the Stripe payment link, created when you confirm]";

function fail(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const usd = (n) => Number(n).toLocaleString("en-US", { style: "currency", currency: "USD" });
const dateLabel = (unix) =>
  new Date(unix * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" });

/** Is this a test-mode key (or object)? Then Dashboard links need the /test/ segment. */
function isTestMode(obj, env = process.env) {
  if (obj && typeof obj.livemode === "boolean") return !obj.livemode;
  return /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || "");
}

function dashboardUrl(kind, id, obj, env = process.env) {
  return `https://dashboard.stripe.com/${isTestMode(obj, env) ? "test/" : ""}${kind}/${id}`;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const AUTOPAY_LINE =
  "Paying it saves your card, and each month after that is charged to it automatically. To change the card or cancel, use the Stripe billing portal or just reply to this email.";

/**
 * The email the client gets. `hostedUrl` is the Stripe page to pay; `trialEnd` = no charge until then
 * (a "starts on" email instead). `first: false` for an invoice after the first one (lib/autopay.js).
 */
function buildMail({ to, label, host, amountUsd, dueDate, hostedUrl, trialEnd: trialAt, first = true }) {
  const where = host ? `${label} (${host})` : label;
  let subject;
  let lines;
  if (trialAt) {
    subject = `Hosting for ${label} starts ${dateLabel(trialAt)}`;
    lines = [
      "Hi,",
      "",
      `Your hosting subscription for ${where} is set up: ${usd(amountUsd)} a month, starting ${dateLabel(trialAt)}. Nothing is due before then.`,
      "",
      `On ${dateLabel(trialAt)} I'll email you the first invoice, due ${DAYS_UNTIL_DUE} days later. Paying it saves your card for automatic monthly payments.`,
      "",
      "Questions? Just reply to this email.",
      "",
      "Thanks,",
      "Joe",
    ];
  } else {
    subject = `Hosting for ${label}: invoice for ${usd(amountUsd)}`;
    lines = [
      "Hi,",
      "",
      `Here's ${first ? "the first" : "the"} invoice for hosting ${where}: ${usd(amountUsd)} a month, due ${dueDate ? dateLabel(dueDate) : `in ${DAYS_UNTIL_DUE} days`}.`,
      "",
      `Pay it here: ${hostedUrl}`,
      "",
      AUTOPAY_LINE,
      "",
      "Thanks,",
      "Joe",
    ];
  }
  const text = lines.join("\n");
  const html = lines
    .join("\n")
    .split("\n\n")
    .map((p) => {
      const safe = escapeHtml(p).replace(/\n/g, "<br>");
      return `<p>${hostedUrl && !trialAt ? safe.replace(escapeHtml(hostedUrl), `<a href="${escapeHtml(hostedUrl)}">${escapeHtml(hostedUrl)}</a>`) : safe}</p>`;
    })
    .join("");
  return { site: MAIL_SITE, to, cc: CC.join(","), replyTo: REPLY_TO, subject, text, html };
}

/** The Stripe customer to bill: the catalog's fallback customer if its email matches, else the newest with that email. */
async function findCustomer(stripe, email, preferId) {
  const found = [];
  const typed = String(email).trim();
  const lower = typed.toLowerCase();
  // Stripe's email filter is case-sensitive; try what was typed and the lower-case form.
  for (const e of new Set([typed, lower])) found.push(...(await directory.listAll((p) => stripe.customers.list(p), { email: e })));
  const live = [...new Map(found.filter((c) => !c.deleted).map((c) => [c.id, c])).values()];
  live.sort((a, b) => Number(b.id === preferId) - Number(a.id === preferId) || (b.created || 0) - (a.created || 0));
  return live[0] || null;
}

async function planStart({ site: siteId, email } = {}, { stripe, now = Date.now(), env = process.env }) {
  assertWritable(env);
  const raw = catalog.getSite(siteId);
  if (!raw) throw fail(404, `Unknown site '${siteId}'.`);
  const label = raw.label || raw.id;
  if (raw.billedWith) throw fail(409, `${label} is billed with ${raw.billedWith}: start ${raw.billedWith}'s subscription instead.`);
  if (raw.exempt) throw fail(409, `${label} is billing exempt; it doesn't get a subscription.`);
  const to = String(email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(to)) throw fail(400, "Enter the client's email address.");
  if (!env.SITE_MAIL_API_KEY) {
    throw fail(503, "site-mail isn't configured here (SITE_MAIL_API_KEY), so the invoice email couldn't go out. Not starting a subscription.");
  }
  const price = catalog.priceIdFor(raw);
  if (!price) throw fail(503, `The hosting price for ${label} isn't configured yet (catalog stripePriceId, written by bootstrap-stripe.mjs).`);

  await catalog.refreshFromStripe(stripe);
  const site = catalog.getSite(siteId);
  if (site.billingSource === "subscription" && site.stripeSubscriptionId) {
    throw fail(409, `${label} already has a live subscription (${site.stripeSubscriptionId}). Unlink it first if this is a new one.`);
  }

  const customer = await findCustomer(stripe, to, site.stripeCustomerId);
  const product = catalog.loadCatalog().product;
  const monthlyUsd = catalog.monthlyUsdFor(site);
  const riders = catalog.listSites().filter((s) => s.billedWith === site.id).map((s) => s.id);
  const end = trialEnd(site, now);
  const host = (site.hosts || []).find((h) => !h.startsWith("www.")) || null;
  const params = {
    items: [{ price }],
    collection_method: "send_invoice",
    days_until_due: DAYS_UNTIL_DUE,
    metadata: { [directory.PRIMARY_KEY]: site.id, [directory.SITE_IDS_KEY]: [site.id, ...riders].join(",") },
    // Paying the first invoice saves the card as the subscription's default (lib/autopay.js then
    // switches it to charge_automatically).
    payment_settings: { save_default_payment_method: "on_subscription" },
    ...(end ? { trial_end: end } : {}),
    expand: ["latest_invoice"],
  };
  const window = Math.floor(now / 600000); // a double click within ten minutes is the same request
  const mail = buildMail({
    to,
    label,
    host,
    amountUsd: monthlyUsd,
    dueDate: end ? null : Math.floor(now / 1000) + DAYS_UNTIL_DUE * 86400,
    hostedUrl: HOSTED_URL_PLACEHOLDER,
    trialEnd: end,
  });
  const who = customer ? `the existing Stripe customer ${customer.name ? `${customer.name} ` : ""}<${customer.email}> (${customer.id})` : `a new Stripe customer "${label}" <${to}>`;
  const summary = end
    ? `Start ${product.name} (${usd(monthlyUsd)}/month) for ${[site.id, ...riders].join(" + ")} on ${who}. No charge until ${dateLabel(end)}; the first invoice is due ${DAYS_UNTIL_DUE} days after that. Email the client that it starts then.`
    : `Start ${product.name} (${usd(monthlyUsd)}/month) for ${[site.id, ...riders].join(" + ")} on ${who}, and email the client the first invoice now, due in ${DAYS_UNTIL_DUE} days.`;
  return {
    site: site.id,
    sites: [site.id, ...riders],
    email: to,
    customer: customer ? { id: customer.id, email: customer.email, name: customer.name || null } : { create: true, name: label, email: to },
    price: { id: price, name: product.name, monthlyUsd },
    daysUntilDue: DAYS_UNTIL_DUE,
    trialEnd: end,
    params,
    idempotencyKeys: {
      customer: `wl-admin-start-customer:${site.id}:${to}:${window}`,
      subscription: `wl-admin-start:${site.id}:${to}:${window}`,
    },
    mail: { to: mail.to, cc: mail.cc, replyTo: mail.replyTo, subject: mail.subject, text: mail.text },
    summary,
  };
}

async function startSubscription(input = {}, { stripe, now = Date.now(), env = process.env, fetchImpl } = {}) {
  const plan = await planStart(input, { stripe, now, env });
  if (input.confirm !== true) return { ok: true, needsConfirm: true, plan: { ...plan, params: undefined, idempotencyKeys: undefined } };

  let customerId = plan.customer.id;
  if (!customerId) {
    const created = await stripe.customers.create(
      { email: plan.email, name: plan.customer.name, metadata: { wlSiteId: plan.site } },
      { idempotencyKey: plan.idempotencyKeys.customer },
    );
    customerId = created.id;
  }
  const subscription = await stripe.subscriptions.create(
    { customer: customerId, ...plan.params },
    { idempotencyKey: plan.idempotencyKeys.subscription },
  );

  let invoice = subscription.latest_invoice && typeof subscription.latest_invoice === "object" ? subscription.latest_invoice : null;
  // Claim the first invoice before finalizing it, so the invoice.finalized webhook (lib/autopay.js)
  // doesn't email it as well.
  if (invoice) invoiceEmails.claim(invoice.id, "start");
  if (!plan.trialEnd && invoice && invoice.status === "draft") invoice = await stripe.invoices.finalizeInvoice(invoice.id);
  const hostedUrl = invoice?.hosted_invoice_url || null;

  const site = catalog.getSite(plan.site);
  const mail = buildMail({
    to: plan.email,
    label: site.label || site.id,
    host: (site.hosts || []).find((h) => !h.startsWith("www.")) || null,
    amountUsd: plan.price.monthlyUsd,
    dueDate: invoice?.due_date || null,
    hostedUrl,
    trialEnd: plan.trialEnd,
  });
  let mailed = false;
  let mailError = null;
  if (!plan.trialEnd && !hostedUrl) {
    mailError = "Stripe returned no payment link for the first invoice, so no email went out. Open the invoice in the Dashboard.";
  } else {
    try {
      await sendEmail(mail, { env, ...(fetchImpl ? { fetchImpl } : {}) });
      mailed = true;
    } catch (error) {
      mailError = `The subscription exists, but the email to ${plan.email} failed (${error.message}).${hostedUrl ? ` Forward them the payment link: ${hostedUrl}` : ""}`;
    }
  }

  await catalog.refreshFromStripe(stripe).catch((error) => logger.error("stripe_directory_refresh_failed", { error: error.message }));
  logger.info("admin_start_subscription", { site: plan.site, customer: customerId, subscription: subscription.id, mailed });
  return {
    ok: true,
    site: plan.site,
    customer: { id: customerId, email: plan.email, created: !plan.customer.id, dashboardUrl: dashboardUrl("customers", customerId, subscription, env) },
    subscription: { id: subscription.id, status: subscription.status, dashboardUrl: dashboardUrl("subscriptions", subscription.id, subscription, env) },
    invoice: invoice
      ? { id: invoice.id, status: invoice.status, hostedUrl, dashboardUrl: dashboardUrl("invoices", invoice.id, invoice.livemode === undefined ? subscription : invoice, env) }
      : null,
    trialEnd: plan.trialEnd,
    mailed,
    mailError,
    mail: { to: mail.to, cc: mail.cc, subject: mail.subject },
  };
}

module.exports = { CC, REPLY_TO, MAIL_SITE, DAYS_UNTIL_DUE, buildMail, dashboardUrl, isTestMode, planStart, startSubscription };
