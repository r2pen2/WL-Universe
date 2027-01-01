const fs = require("fs");
const path = require("path");
const express = require("express");
const catalog = require("./catalog");
const directory = require("./stripe-directory");
const { readState } = require("./entitlement");
const { startSubscription } = require("./start-subscription");
const { createPortalSession } = require("./portal");
const { reconcileFromStripe } = require("./reconcile");
const { getStripe } = require("./stripe-client");
const { requireAdmin, requireSameOrigin } = require("./admin-auth");
const { isReadOnly, assertWritable } = require("./read-only");
const logger = require("./logger");

// billing.joed.dev/admin: which Stripe subscription pays for each site, and the few actions Joe needs
// (lib/admin-auth.js gates it). The link between a site and a subscription is the subscription's metadata
// site_ids / wlSiteId (lib/stripe-directory.js). Every action that writes to Stripe is two calls: without
// { confirm: true } it only returns the plan (a sentence for the confirm dialog); with it, it does it.
// SITE_BILLING_READ_ONLY=true (the PR preview on a read-only live key) refuses every write with a 409.

function fail(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function publicUrl() {
  return (process.env.SITE_BILLING_PUBLIC_URL || "https://billing.joed.dev").replace(/\/$/, "");
}

function money(sub) {
  if (!sub || sub.amount == null) return null;
  const value = (sub.amount / 100).toFixed(sub.amount % 100 ? 2 : 0);
  const unit = (sub.currency || "usd").toUpperCase() === "USD" ? `$${value}` : `${value} ${String(sub.currency).toUpperCase()}`;
  if (!sub.interval) return unit;
  return `${unit}/${sub.intervalCount > 1 ? `${sub.intervalCount} ${sub.interval}s` : sub.interval}`;
}

function stripeMode() {
  const key = process.env.STRIPE_SECRET_KEY || "";
  if (/^(sk|rk)_live_/.test(key)) return key.startsWith("rk_") ? "live (restricted key)" : "live";
  if (/^(sk|rk)_test_/.test(key)) return "test";
  return key ? "unknown" : null;
}

const riderIds = (siteId) => catalog.listSites().filter((s) => s.billedWith === siteId).map((s) => s.id);
const isRider = (siteId) => Boolean(catalog.getSite(siteId)?.billedWith);

/** A site that has its own payment (not billedWith another). */
function ownSite(siteId) {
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

/** A subscription from the directory as the page shows it. */
function describeSubscription(dir, sub) {
  if (!sub) return null;
  const customer = dir.customers[sub.customerId] || { id: sub.customerId, email: null, name: null };
  return {
    id: sub.id,
    status: sub.status,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    currentPeriodEnd: sub.currentPeriodEnd,
    trialEnd: sub.trialEnd,
    created: sub.created,
    amount: money(sub),
    sites: sub.sites,
    linkedSites: Object.entries(dir.bySite).filter(([, e]) => e.subscriptionId === sub.id).map(([site]) => site),
    customer,
  };
}

const subLabel = (s) => `${s.id} (${s.customer.name ? `${s.customer.name} ` : ""}${s.customer.email ? `<${s.customer.email}>` : s.customer.id}, ${s.status}${s.amount ? `, ${s.amount}` : ""})`;

/**
 * The admin table: catalog + Stripe directory + entitlement state. Reads caches only. `state` says what
 * the row is: "linked" (a subscription's site_ids names it), "exempt", "rider" (billed with another site),
 * "fallback" (only a customer id from SITE_BILLING_CLIENTS_JSON) or "not_signed_up". `canStart`: the
 * "Start subscription" action applies (own, not exempt, no live linked subscription).
 */
function siteRows() {
  const dir = directory.snapshot();
  const state = readState();
  return catalog.listSites().map((site) => {
    const payer = site.billedWith || site.id;
    const linkedId = site.billingSource === "subscription" ? dir.bySite[payer]?.subscriptionId : null;
    const fallbackId = site.billingSource === "catalog" ? dir.byCustomer[site.stripeCustomerId] : null;
    const subscription = describeSubscription(dir, dir.subscriptions[linkedId || fallbackId]);
    const customerId = site.stripeCustomerId || null;
    const entry = site.billedWith ? null : dir.bySite[site.id];
    const st = state.sites[site.id] || {};
    let rowState;
    if (site.billedWith) rowState = "rider";
    else if (site.exempt) rowState = "exempt";
    else if (linkedId) rowState = "linked";
    else if (customerId) rowState = "fallback";
    else rowState = "not_signed_up";
    return {
      id: site.id,
      label: site.label || site.id,
      hosts: site.hosts || [],
      state: rowState,
      billedWith: site.billedWith || null,
      riders: site.billedWith ? [] : riderIds(site.id),
      billingRequired: Boolean(site.billingRequired),
      exempt: Boolean(site.exempt),
      billingSource: site.billingSource || null,
      linked: Boolean(linkedId),
      canStart: !site.billedWith && !site.exempt && !(linkedId && site.stripeSubscriptionId),
      customer: customerId ? dir.customers[customerId] || { id: customerId, email: null, name: null } : null,
      subscription,
      conflicts: (entry?.conflicts || []).map((id) => describeSubscription(dir, dir.subscriptions[id])).filter(Boolean),
      monthlyUsd: catalog.monthlyUsdFor(site),
      startsAt: site.subscriptionStartsAt || null,
      entitlement: st.entitlement || null,
      stripeStatus: st.stripeStatus || null,
      softBlocked: Boolean(st.softBlocked),
      composeDesired: st.composeDesired || null,
      pastDueSince: st.pastDueSince || null,
    };
  });
}

/** Every subscription in the directory for the "Link subscription" picker: live first, then newest. */
function subscriptionChoices() {
  const dir = directory.snapshot();
  return Object.values(dir.subscriptions)
    .sort((a, b) => Number(directory.isEnded(a)) - Number(directory.isEnded(b)) || b.created - a.created)
    .map((sub) => describeSubscription(dir, sub));
}

function overview(adminEmail) {
  const dir = directory.snapshot();
  return {
    ok: true,
    admin: adminEmail || null,
    readOnly: isReadOnly(),
    stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
    stripeMode: stripeMode(),
    mailConfigured: Boolean(process.env.SITE_MAIL_API_KEY),
    priceConfigured: Boolean(catalog.sharedPriceId()),
    product: catalog.loadCatalog().product,
    directoryRefreshedAt: dir.refreshedAt,
    sites: siteRows(),
    subscriptions: subscriptionChoices(),
  };
}

// ---------------------------------------------------------------------------------------------------
// Metadata edits

/** Write `sites` into a subscription's metadata, merged with what Stripe has now or with them removed. */
async function editSubscriptionSites(stripe, subscriptionId, { add = [], remove = [] }) {
  const fresh = await stripe.subscriptions.retrieve(subscriptionId);
  const current = directory.parseSites(fresh.metadata);
  const next = [...current.filter((s) => !remove.includes(s)), ...add];
  const metadata = directory.metadataFor(next, fresh.metadata?.[directory.PRIMARY_KEY], isRider);
  await stripe.subscriptions.update(subscriptionId, { metadata });
  return metadata;
}

/**
 * Other live subscriptions that claim any of `group`. Ended ones keep their metadata: Stripe doesn't let
 * a cancelled subscription be edited, and a live one always wins over them (lib/stripe-directory.js).
 */
function claimants(dir, group, exceptId) {
  return Object.values(dir.subscriptions)
    .filter((s) => s.id !== exceptId && !directory.isEnded(s) && s.sites.some((x) => group.includes(x)))
    .map((s) => describeSubscription(dir, s));
}

function stillBillingWarning(sub, group) {
  if (directory.isEnded(sub) || sub.cancelAtPeriodEnd) return null;
  if (!sub.sites.every((x) => group.includes(x))) return null;
  return `${sub.id} (${sub.customer.email || sub.customer.id}) pays for no other site afterwards but isn't cancelled: cancel it in Stripe if they shouldn't keep paying.`;
}

// ---------------------------------------------------------------------------------------------------
// Link subscription

async function planLink({ site: siteId, subscription: subscriptionId } = {}, { stripe }) {
  assertWritable();
  const site = ownSite(siteId);
  const label = site.label || site.id;
  if (site.exempt) throw fail(409, `${label} is billing exempt; it isn't linked to a subscription.`);
  if (!/^sub_[A-Za-z0-9]+$/.test(String(subscriptionId || ""))) throw fail(400, "Pick a Stripe subscription (sub_...).");

  await refresh(stripe);
  const dir = directory.snapshot();
  let raw;
  try {
    raw = await stripe.subscriptions.retrieve(subscriptionId, { expand: ["customer"] });
  } catch (error) {
    if (error.statusCode === 404 || error.code === "resource_missing") throw fail(404, `No Stripe subscription ${subscriptionId}.`);
    throw error;
  }
  if (directory.isEnded(raw)) throw fail(409, `${subscriptionId} has ended (${raw.status}); link a live subscription.`);

  const target = directory.summarizeSubscription(raw);
  const customer = raw.customer && typeof raw.customer === "object" ? raw.customer : { id: target.customerId };
  const group = [site.id, ...riderIds(site.id)];
  const metadata = directory.metadataFor([...target.sites, ...group], target.primary, isRider);
  const removeFrom = claimants(dir, group, target.id);
  const unchanged = group.every((s) => target.sites.includes(s)) && metadata[directory.PRIMARY_KEY] === target.primary && !removeFrom.length;

  const warnings = removeFrom.map((s) => stillBillingWarning(s, group)).filter(Boolean);
  const others = target.sites.filter((s) => !group.includes(s));
  const who = `${customer.name ? `${customer.name} ` : ""}${customer.email ? `<${customer.email}>` : customer.id}`;
  let summary;
  if (unchanged) summary = `${label} is already linked to ${target.id} (${who}). Nothing to change.`;
  else {
    summary = `Link ${group.join(" + ")} to ${who}'s subscription ${target.id} (${target.status}${money(target) ? `, ${money(target)}` : ""})`;
    summary += others.length ? `, alongside ${others.join(", ")}.` : ".";
    summary += ` Its site_ids becomes "${metadata[directory.SITE_IDS_KEY]}".`;
    if (removeFrom.length) summary += ` Remove ${label} from ${removeFrom.map((s) => `${s.id} (${s.customer.email || s.customer.id})`).join(", ")}.`;
  }
  return {
    site: site.id,
    sites: group,
    subscription: { id: target.id, status: target.status, customer: { id: customer.id, email: customer.email || null, name: customer.name || null } },
    metadata,
    removeFrom: removeFrom.map((s) => ({ id: s.id, email: s.customer.email })),
    unchanged,
    warnings,
    summary,
  };
}

async function linkSubscription(input = {}, { stripe }) {
  const plan = await planLink(input, { stripe });
  if (input.confirm !== true || plan.unchanged) return { ok: true, needsConfirm: !plan.unchanged, plan };
  await editSubscriptionSites(stripe, plan.subscription.id, { add: plan.sites });
  for (const old of plan.removeFrom) await editSubscriptionSites(stripe, old.id, { remove: plan.sites });
  await refresh(stripe);
  logger.info("admin_link_subscription", { site: plan.site, subscription: plan.subscription.id, removedFrom: plan.removeFrom.map((s) => s.id) });
  return { ok: true, site: plan.site, subscription: plan.subscription, removedFrom: plan.removeFrom, warnings: plan.warnings };
}

// ---------------------------------------------------------------------------------------------------
// Unlink

async function planUnlink({ site: siteId } = {}, { stripe }) {
  assertWritable();
  const site = ownSite(siteId); // exempt sites can be unlinked too, in case one got linked
  const label = site.label || site.id;
  await refresh(stripe);
  const dir = directory.snapshot();
  const group = [site.id, ...riderIds(site.id)];
  const from = claimants(dir, group, null);
  const warnings = from.map((s) => stillBillingWarning(s, group)).filter(Boolean);
  const summary = from.length
    ? `Unlink ${group.join(" + ")} from ${from.map(subLabel).join(", ")}. The subscription itself isn't changed or cancelled.`
    : `${label} isn't linked to any live subscription. Nothing to change.`;
  return { site: site.id, sites: group, from: from.map((s) => ({ id: s.id, email: s.customer.email })), unchanged: !from.length, warnings, summary };
}

async function unlinkSubscription(input = {}, { stripe }) {
  const plan = await planUnlink(input, { stripe });
  if (input.confirm !== true || plan.unchanged) return { ok: true, needsConfirm: !plan.unchanged, plan };
  for (const sub of plan.from) await editSubscriptionSites(stripe, sub.id, { remove: plan.sites });
  await refresh(stripe);
  logger.info("admin_unlink_subscription", { site: plan.site, from: plan.from.map((s) => s.id) });
  return { ok: true, site: plan.site, from: plan.from, warnings: plan.warnings };
}

// ---------------------------------------------------------------------------------------------------
// Backfill: link each site the private catalog (SITE_BILLING_CLIENTS_JSON) names a customer for, when that
// customer has exactly one live subscription and it isn't linked to any site yet.

async function planBackfill({ stripe }) {
  assertWritable();
  await refresh(stripe);
  const dir = directory.snapshot();
  const bySub = new Map();
  const skipped = [];
  for (const s of catalog.loadCatalog({ overlay: false }).sites) {
    if (s.billedWith || !s.stripeCustomerId || dir.bySite[s.id]) continue;
    if (s.exempt) {
      skipped.push({ site: s.id, reason: "billing exempt" });
      continue;
    }
    const live = Object.values(dir.subscriptions).filter((x) => x.customerId === s.stripeCustomerId && !directory.isEnded(x));
    const email = dir.customers[s.stripeCustomerId]?.email || s.stripeCustomerId;
    if (live.length !== 1) {
      skipped.push({
        site: s.id,
        reason: live.length ? `${email} has ${live.length} live subscriptions; link the right one by hand` : `${email} has no live subscription (send the join link)`,
      });
      continue;
    }
    const [sub] = live;
    if (sub.sites.length) {
      skipped.push({ site: s.id, reason: `${email}'s subscription ${sub.id} is already linked to ${sub.sites.join(", ")}; link by hand` });
      continue;
    }
    const item = bySub.get(sub.id) || { subscriptionId: sub.id, email: dir.customers[sub.customerId]?.email || null, sites: [] };
    item.sites.push(s.id, ...riderIds(s.id));
    bySub.set(sub.id, item);
  }
  const todo = [...bySub.values()];
  let summary = todo.length
    ? `Link ${todo.length} subscription(s): ${todo.map((t) => `${t.sites.join(" + ")} → ${t.subscriptionId} (${t.email || "no email"})`).join("; ")}.`
    : "No catalog customer has a single live, unlinked subscription. Nothing to do.";
  if (skipped.length) summary += `\nSkipped: ${skipped.map((k) => `${k.site}: ${k.reason}`).join("; ")}.`;
  return { todo, skipped, summary };
}

async function backfill(input = {}, { stripe }) {
  const plan = await planBackfill({ stripe });
  if (input.confirm !== true || !plan.todo.length) return { ok: true, needsConfirm: plan.todo.length > 0, plan };
  const results = [];
  for (const t of plan.todo) {
    try {
      await editSubscriptionSites(stripe, t.subscriptionId, { add: t.sites });
      results.push({ sites: t.sites, subscriptionId: t.subscriptionId, ok: true });
    } catch (error) {
      results.push({ sites: t.sites, subscriptionId: t.subscriptionId, ok: false, error: error.message });
    }
  }
  await refresh(stripe);
  logger.info("admin_backfill", { linked: results.filter((r) => r.ok).map((r) => r.subscriptionId) });
  return { ok: true, results, skipped: plan.skipped };
}

// ---------------------------------------------------------------------------------------------------
// Routes

/** Refuse writes on a read-only preview before anything else runs. */
function writable(_req, res, next) {
  try {
    assertWritable();
    next();
  } catch (error) {
    res.status(error.statusCode).json({ ok: false, readOnly: true, error: error.message });
  }
}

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
    return { stripe, now: deps.now ? deps.now() : Date.now(), ...(deps.env ? { env: deps.env } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) };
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
  router.post("/api/start", requireSameOrigin, writable, run((req) => startSubscription(req.body, ctx())));
  router.post("/api/link", requireSameOrigin, writable, run((req) => linkSubscription(req.body, ctx())));
  router.post("/api/unlink", requireSameOrigin, writable, run((req) => unlinkSubscription(req.body, ctx())));
  router.post("/api/backfill", requireSameOrigin, writable, run((req) => backfill(req.body, ctx())));
  router.post(
    "/api/portal-session",
    requireSameOrigin,
    writable,
    run(async (req) => createPortalSession(String((req.body || {}).site || ""), `${publicUrl()}/admin`, { stripe: ctx().stripe })),
  );
  // Reconcile only reads Stripe (and updates this service's own state), so it works on a read-only preview.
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
  subscriptionChoices,
  overview,
  planLink,
  linkSubscription,
  planUnlink,
  unlinkSubscription,
  planBackfill,
  backfill,
  attachAdminRoutes,
};
