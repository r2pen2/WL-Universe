const fs = require("fs");
const path = require("path");
const express = require("express");
const catalog = require("./catalog");
const directory = require("./stripe-directory");
const { readState } = require("./entitlement");
const { joinUrl, trialEnd } = require("./join");
const { createPortalSession } = require("./portal");
const { reconcileFromStripe } = require("./reconcile");
const { getStripe } = require("./stripe-client");
const { requireAdmin, requireSameOrigin } = require("./admin-auth");
const logger = require("./logger");

// billing.joed.dev/admin: who pays for each site, and the few actions Joe needs (lib/admin-auth.js gates it).
// Every action that writes to Stripe is two calls: without { confirm: true } it only returns the plan
// (what it would create or change, as a sentence for the confirm dialog); with it, it does it.

const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const DAYS_UNTIL_DUE = 7; // as scripts/billing/bootstrap-stripe.mjs

function fail(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function publicUrl() {
  return (process.env.SITE_BILLING_PUBLIC_URL || "https://billing.joed.dev").replace(/\/$/, "");
}

function safeJoinUrl(siteId) {
  try {
    return joinUrl(siteId);
  } catch {
    return null;
  }
}

const fmtDate = (unix) => new Date(unix * 1000).toISOString().slice(0, 10);

/** A site that has its own payment (not billedWith another). */
function billableSite(siteId) {
  const site = catalog.getSite(siteId);
  if (!site) throw fail(404, `Unknown site '${siteId}'.`);
  if (site.billedWith) {
    throw fail(409, `${site.label || site.id} is billed with ${site.billedWith}: it rides on that site's subscription. Use ${site.billedWith} instead.`);
  }
  return site;
}

async function refresh(stripe) {
  return catalog.refreshFromStripe(stripe);
}

/** The admin table: catalog + Stripe directory + entitlement state. Reads caches only. */
function siteRows() {
  const dir = directory.snapshot();
  const state = readState();
  return catalog.listSites().map((site) => {
    const customerId = site.stripeCustomerId || null;
    const cached = customerId ? dir.customers[customerId] : null;
    const st = state.sites[site.id] || {};
    const entry = site.billedWith ? null : dir.bySite[site.id];
    return {
      id: site.id,
      label: site.label || site.id,
      hosts: site.hosts || [],
      billedWith: site.billedWith || null,
      billingRequired: Boolean(site.billingRequired),
      exempt: Boolean(site.exempt),
      billingSource: site.billingSource || null,
      customer: customerId ? { id: customerId, email: cached?.email || null, name: cached?.name || null } : null,
      conflicts: (entry?.conflicts || []).map((id) => ({ id, email: dir.customers[id]?.email || null })),
      subscription: customerId ? dir.subscriptions[customerId] || null : null,
      startsAt: site.subscriptionStartsAt || null,
      entitlement: st.entitlement || null,
      stripeStatus: st.stripeStatus || null,
      softBlocked: Boolean(st.softBlocked),
      composeDesired: st.composeDesired || null,
      pastDueSince: st.pastDueSince || null,
      joinUrl: site.billedWith ? null : safeJoinUrl(site.id),
    };
  });
}

function overview(adminEmail) {
  const dir = directory.snapshot();
  return {
    ok: true,
    admin: adminEmail || null,
    stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
    priceConfigured: Boolean(catalog.sharedPriceId()),
    product: catalog.loadCatalog().product,
    directoryRefreshedAt: dir.refreshedAt,
    sites: siteRows(),
  };
}

// ---------------------------------------------------------------------------------------------------
// Assign email

function pickCustomer(found, siteId) {
  const live = found.filter((c) => !c.deleted);
  const score = (c) => {
    const sites = directory.parseSites(c.metadata);
    return sites.includes(siteId) ? 2 : sites.length ? 1 : 0;
  };
  live.sort((a, b) => score(b) - score(a) || (b.created || 0) - (a.created || 0));
  return live[0] || null;
}

async function planAssign({ site: siteId, email, startsAt } = {}, { stripe }) {
  billableSite(siteId);
  const wanted = String(email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(wanted)) throw fail(400, "Enter a valid email address.");
  if (startsAt != null && startsAt !== "" && Number.isNaN(Date.parse(startsAt))) {
    throw fail(400, "Billing start must be a date like 2027-01-31.");
  }

  await refresh(stripe);
  const site = catalog.getSite(siteId);
  const dir = directory.snapshot();

  // Stripe's email filter is case-sensitive; try what was typed and the lower-case form.
  const typed = String(email).trim();
  const found = await directory.listAll((p) => stripe.customers.list(p), { email: typed });
  if (typed !== wanted) found.push(...(await directory.listAll((p) => stripe.customers.list(p), { email: wanted })));
  const target = pickCustomer(found, siteId);

  // Every customer now tagged with this site loses the tag (normally just one).
  const taggedNow = Object.values(dir.customers).filter((c) => c.sites.includes(siteId));
  const removeFrom = taggedNow.filter((c) => !target || c.id !== target.id).map((c) => ({ id: c.id, email: c.email }));
  const fromCustomer = site.stripeCustomerId
    ? { id: site.stripeCustomerId, email: dir.customers[site.stripeCustomerId]?.email || null, source: site.billingSource }
    : null;
  const unchanged = Boolean(target && fromCustomer && target.id === fromCustomer.id && site.billingSource === "stripe" && !removeFrom.length);

  // Keep a known "no charge until" date with the site when it moves to a customer that has none.
  let writeStartsAt;
  if (startsAt != null) writeStartsAt = String(startsAt).trim();
  else if (site.subscriptionStartsAt && !(target && target.metadata?.[directory.STARTS_KEY])) writeStartsAt = site.subscriptionStartsAt;

  const warnings = [];
  if (fromCustomer && (!target || fromCustomer.id !== target.id)) {
    const sub = dir.subscriptions[fromCustomer.id];
    if (sub && !directory.ENDED_STATUSES.has(sub.status) && !sub.cancelAtPeriodEnd) {
      warnings.push(
        `${fromCustomer.email || fromCustomer.id} still has subscription ${sub.id} (${sub.status}). It isn't cancelled: do that in Stripe if they shouldn't keep paying.`,
      );
    }
  }
  if (target && writeStartsAt !== undefined && target.metadata?.[directory.STARTS_KEY] && writeStartsAt !== target.metadata[directory.STARTS_KEY]) {
    warnings.push(`This changes the billing start date for every site on ${target.email}.`);
  }

  const label = site.label || site.id;
  let summary;
  if (unchanged && writeStartsAt === undefined) summary = `${label} already bills to ${target.email}. Nothing to change.`;
  else if (target) summary = `Bill ${label} to the existing Stripe customer ${target.name ? `${target.name} ` : ""}<${target.email}> (${target.id}).`;
  else summary = `Create a new Stripe customer "${label}" <${wanted}> and bill ${label} to it.`;
  if (removeFrom.length) summary += ` Remove ${label} from ${removeFrom.map((c) => c.email || c.id).join(", ")}.`;
  if (writeStartsAt) summary += ` No charge before ${writeStartsAt}.`;

  return {
    site: siteId,
    email: wanted,
    target: target
      ? { id: target.id, email: target.email, name: target.name || null, metadata: target.metadata || {} }
      : { create: true, name: label },
    from: fromCustomer,
    removeFrom,
    startsAt: writeStartsAt,
    unchanged: unchanged && writeStartsAt === undefined,
    warnings,
    summary,
  };
}

async function assignEmail(input = {}, { stripe }) {
  const plan = await planAssign(input, { stripe });
  if (input.confirm !== true || plan.unchanged) {
    return { ok: true, needsConfirm: !plan.unchanged, plan: { ...plan, target: { ...plan.target, metadata: undefined } } };
  }
  const startsMeta = plan.startsAt !== undefined ? { [directory.STARTS_KEY]: plan.startsAt } : {};

  let customerId;
  let created = false;
  if (plan.target.create) {
    const customer = await stripe.customers.create({
      email: plan.email,
      name: plan.target.name,
      metadata: { [directory.SITE_KEY]: plan.site, ...startsMeta },
    });
    customerId = customer.id;
    created = true;
  } else {
    customerId = plan.target.id;
    const sites = directory.parseSites(plan.target.metadata);
    await stripe.customers.update(customerId, {
      metadata: { [directory.SITE_KEY]: directory.formatSites([...sites, plan.site]), ...startsMeta },
    });
  }

  for (const old of plan.removeFrom) {
    const fresh = await stripe.customers.retrieve(old.id);
    const rest = directory.parseSites(fresh.metadata).filter((s) => s !== plan.site);
    await stripe.customers.update(old.id, { metadata: { [directory.SITE_KEY]: directory.formatSites(rest) } });
  }

  await refresh(stripe);
  logger.info("admin_assign_email", { site: plan.site, customer: customerId, created, removedFrom: plan.removeFrom.map((c) => c.id) });
  return { ok: true, site: plan.site, customer: { id: customerId, email: plan.email }, created, removedFrom: plan.removeFrom, warnings: plan.warnings };
}

// ---------------------------------------------------------------------------------------------------
// Send invoice

async function planInvoice({ site: siteId } = {}, { stripe, now = Date.now() }) {
  billableSite(siteId);
  await refresh(stripe);
  const site = catalog.getSite(siteId);
  const label = site.label || site.id;
  if (site.exempt) throw fail(409, `${label} is billing exempt; it doesn't get invoiced.`);
  if (!site.stripeCustomerId) throw fail(409, `${label} has no billing customer yet. Assign an email first.`);
  const price = catalog.sharedPriceId();
  if (!price) throw fail(503, "The shared hosting price isn't configured yet (catalog product.stripePriceId).");

  const customer = await stripe.customers.retrieve(site.stripeCustomerId);
  if (!customer || customer.deleted) throw fail(409, `Stripe customer ${site.stripeCustomerId} was deleted. Assign an email again.`);
  if (!customer.email) throw fail(409, `Stripe customer ${customer.id} has no email, so Stripe can't send it an invoice.`);

  const subs = await directory.listAll((p) => stripe.subscriptions.list(p), { customer: customer.id, status: "all" });
  const current = subs.find((s) => !directory.ENDED_STATUSES.has(s.status) && !s.cancel_at_period_end);
  if (current) {
    throw fail(409, `${label} already has a subscription (${current.id}, ${current.status}) on ${customer.email}. Not creating another.`);
  }

  const riders = catalog.listSites().filter((s) => s.billedWith === site.id).map((s) => s.id);
  const siteIds = [site.id, ...riders].join(",");
  const end = trialEnd(site, now);
  const params = {
    customer: customer.id,
    items: [{ price }],
    collection_method: "send_invoice",
    days_until_due: DAYS_UNTIL_DUE,
    metadata: { wlSiteId: site.id, site_ids: siteIds },
    ...(end ? { trial_end: end } : {}),
  };
  const product = catalog.loadCatalog().product;
  const amount = `$${product.monthlyRetainerUsd}/month`;
  const summary = end
    ? `Start ${product.name} (${amount}) for ${label} on ${customer.email}. No charge until ${fmtDate(end)}; Stripe emails the first invoice then, due in ${DAYS_UNTIL_DUE} days.`
    : `Start ${product.name} (${amount}) for ${label} and have Stripe email the first invoice to ${customer.email} now, due in ${DAYS_UNTIL_DUE} days.`;
  return { site: site.id, email: customer.email, params, trialEnd: end, summary };
}

async function sendInvoice(input = {}, { stripe, now = Date.now() }) {
  const plan = await planInvoice(input, { stripe, now });
  if (input.confirm !== true) return { ok: true, needsConfirm: true, plan };

  // Same site within ten minutes = same request (a double click), not a second subscription.
  const subscription = await stripe.subscriptions.create(
    { ...plan.params, expand: ["latest_invoice"] },
    { idempotencyKey: `wl-admin-invoice:${plan.site}:${Math.floor(now / 600000)}` },
  );

  let invoice = subscription.latest_invoice && typeof subscription.latest_invoice === "object" ? subscription.latest_invoice : null;
  let emailed = false;
  if (!plan.trialEnd && invoice && invoice.amount_due > 0) {
    if (invoice.status === "draft") invoice = await stripe.invoices.finalizeInvoice(invoice.id);
    if (invoice.status === "open") {
      invoice = await stripe.invoices.sendInvoice(invoice.id);
      emailed = true;
    }
  }

  await refresh(stripe);
  logger.info("admin_send_invoice", { site: plan.site, subscription: subscription.id, emailed, trialEnd: plan.trialEnd });
  return {
    ok: true,
    site: plan.site,
    subscription: { id: subscription.id, status: subscription.status },
    invoice: invoice ? { id: invoice.id, status: invoice.status, url: invoice.hosted_invoice_url || null } : null,
    emailed,
    trialEnd: plan.trialEnd,
  };
}

// ---------------------------------------------------------------------------------------------------
// Backfill: tag the customers the private catalog (SITE_BILLING_CLIENTS_JSON) names, once.

async function planBackfill({ stripe }) {
  await refresh(stripe);
  const dir = directory.snapshot();
  const todo = catalog
    .loadCatalog({ overlay: false })
    .sites.filter((s) => !s.billedWith && s.stripeCustomerId && !dir.bySite[s.id])
    .map((s) => ({
      site: s.id,
      customerId: s.stripeCustomerId,
      email: dir.customers[s.stripeCustomerId]?.email || null,
      startsAt: s.subscriptionStartsAt || null,
    }));
  const summary = todo.length
    ? `Tag ${todo.length} Stripe customer(s) with wl_site: ${todo.map((t) => `${t.site} → ${t.email || t.customerId}`).join("; ")}.`
    : "Every site in the deployed catalog is already tagged in Stripe. Nothing to do.";
  return { todo, summary };
}

async function backfill(input = {}, { stripe }) {
  const plan = await planBackfill({ stripe });
  if (input.confirm !== true || !plan.todo.length) return { ok: true, needsConfirm: plan.todo.length > 0, plan };
  const byCustomer = new Map();
  for (const t of plan.todo) byCustomer.set(t.customerId, [...(byCustomer.get(t.customerId) || []), t]);
  const results = [];
  for (const [customerId, items] of byCustomer) {
    try {
      const customer = await stripe.customers.retrieve(customerId);
      if (!customer || customer.deleted) throw new Error("customer was deleted");
      const sites = directory.parseSites(customer.metadata);
      const startsAt = items.map((t) => t.startsAt).find(Boolean);
      await stripe.customers.update(customerId, {
        metadata: {
          [directory.SITE_KEY]: directory.formatSites([...sites, ...items.map((t) => t.site)]),
          ...(startsAt && !customer.metadata?.[directory.STARTS_KEY] ? { [directory.STARTS_KEY]: startsAt } : {}),
        },
      });
      for (const t of items) results.push({ site: t.site, customerId, ok: true });
    } catch (error) {
      for (const t of items) results.push({ site: t.site, customerId, ok: false, error: error.message });
    }
  }
  await refresh(stripe);
  logger.info("admin_backfill", { tagged: results.filter((r) => r.ok).map((r) => r.site) });
  return { ok: true, results };
}

// ---------------------------------------------------------------------------------------------------
// Routes

function attachAdminRoutes(app, deps = {}) {
  const router = express.Router();
  const ctx = () => {
    let stripe = deps.stripe;
    if (!stripe) {
      try {
        stripe = getStripe();
      } catch (error) {
        throw fail(503, error.message);
      }
    }
    return { stripe, now: deps.now ? deps.now() : Date.now() };
  };
  const run = (fn) => async (req, res) => {
    try {
      res.status(200).json(await fn(req));
    } catch (error) {
      if (!error.statusCode || error.statusCode >= 500) logger.error("admin_action_failed", { path: req.path, error: error.message });
      res.status(error.statusCode || 502).json({ ok: false, error: error.message });
    }
  };
  const file = (name, type) => (_req, res) => {
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    res.type(type).send(fs.readFileSync(path.join(__dirname, "..", "public", name), "utf8"));
  };

  router.get("/", file("admin.html", "html"));
  router.get("/admin.js", file("admin.js", "js"));

  router.get(
    "/api/sites",
    run(async (req) => {
      if (req.query.refresh === "1") await refresh(ctx().stripe);
      return overview(req.adminEmail);
    }),
  );
  router.post("/api/assign-email", requireSameOrigin, run((req) => assignEmail(req.body, ctx())));
  router.post("/api/send-invoice", requireSameOrigin, run((req) => sendInvoice(req.body, ctx())));
  router.post("/api/backfill", requireSameOrigin, run((req) => backfill(req.body, ctx())));
  router.post(
    "/api/portal-session",
    requireSameOrigin,
    run(async (req) => createPortalSession(String((req.body || {}).site || ""), `${publicUrl()}/admin`, { stripe: ctx().stripe })),
  );
  router.post(
    "/api/reconcile",
    requireSameOrigin,
    run(async () => {
      const result = await reconcileFromStripe({ stripe: ctx().stripe });
      if (!result.ok) throw fail(503, result.error);
      return result;
    }),
  );
  router.use((_req, res) => res.status(404).json({ ok: false, error: "Not found" }));

  app.use("/admin", requireAdmin, router);
}

module.exports = {
  siteRows,
  overview,
  planAssign,
  assignEmail,
  planInvoice,
  sendInvoice,
  planBackfill,
  backfill,
  attachAdminRoutes,
};
