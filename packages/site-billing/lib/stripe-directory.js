const fs = require("fs");
const path = require("path");
const logger = require("./logger");

// Stripe is the record of which subscription pays for which site.
//
// Convention: a Stripe SUBSCRIPTION carries metadata
//   site_ids  = comma-separated catalog site ids it pays for: the paying site plus the sites billedWith it
//               ("a-new-day-coaching,a-new-day-coaching-crm", or "boston-mixtape,talk-about-dreams")
//   wlSiteId  = the paying site (one of site_ids)
// Join links (lib/join.js) create subscriptions with both; the admin's "Link subscription" / "Unlink" and the
// backfill edit them. A site is linked to the subscription whose site_ids contains it; the customer and its
// email come from that subscription. An older subscription with only wlSiteId counts as site_ids=wlSiteId.
//
// The directory below is a cache of every subscription that isn't long over (any price: older manual
// subscriptions may be on other prices), with its customer's name and email, mapped site -> subscription.
// It is refreshed at startup, on reconcile, on customer.subscription.* webhooks and after every admin action,
// and kept in <SITE_BILLING_STATE_DIR>/stripe-directory.json so a restart has it before the first refresh.
// lib/catalog.js overlays it on the catalog: a linked subscription wins; the catalog's stripeCustomerId (merged
// in from the SITE_BILLING_CLIENTS_JSON secret at deploy) is only the fallback for sites with none.

const SITE_IDS_KEY = "site_ids";
const PRIMARY_KEY = "wlSiteId";
const ENDED_STATUSES = new Set(["canceled", "incomplete_expired"]);
/** Ended subscriptions that ended longer ago than this drop out of the directory. */
const LONG_ENDED_DAYS = 90;

let cache = null;
let inflight = null;

function directoryPath() {
  const dir = process.env.SITE_BILLING_STATE_DIR || "/opt/services/data/app-assets/site-billing";
  return path.join(dir, "stripe-directory.json");
}

function empty() {
  return { refreshedAt: null, customers: {}, subscriptions: {}, bySite: {}, byCustomer: {} };
}

function load() {
  if (cache) return cache;
  try {
    const file = directoryPath();
    const parsed = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    // A file from before subscriptions were the record (customer tags) has no byCustomer: start over.
    cache = parsed && parsed.byCustomer ? { ...empty(), ...parsed } : empty();
  } catch (error) {
    logger.warn("stripe_directory_unreadable", { error: error.message });
    cache = empty();
  }
  return cache;
}

function save(next) {
  cache = next;
  try {
    const file = directoryPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    logger.warn("stripe_directory_unwritable", { error: error.message });
  }
  return next;
}

const splitIds = (value) => String(value || "").split(",").map((s) => s.trim()).filter(Boolean);

/** Site ids a subscription's metadata pays for: site_ids, else the lone wlSiteId of an older subscription. */
function parseSites(metadata) {
  const listed = splitIds(metadata && metadata[SITE_IDS_KEY]);
  if (listed.length) return [...new Set(listed)];
  const primary = metadata ? String(metadata[PRIMARY_KEY] || "").trim() : "";
  return primary ? [primary] : [];
}

/** The comma list for metadata ("" deletes the key in Stripe). */
function formatSites(ids) {
  return [...new Set(ids)].sort().join(",");
}

/**
 * The metadata to write for a subscription that should pay for `sites`. Keeps the current wlSiteId when
 * it's still among them, else the first non-rider site; "" for both when nothing's left (Stripe deletes them).
 */
function metadataFor(sites, currentPrimary, isRider = () => false) {
  const list = [...new Set(sites)];
  const primary = list.includes(currentPrimary) ? currentPrimary : list.find((s) => !isRider(s)) || list[0] || "";
  return { [SITE_IDS_KEY]: formatSites(list), [PRIMARY_KEY]: primary };
}

const idOf = (ref) => (typeof ref === "string" ? ref : ref?.id || null);

/** Every page of a Stripe list call (works on real and fake clients alike). */
async function listAll(list, params) {
  const out = [];
  let startingAfter;
  for (;;) {
    const page = await list({ limit: 100, ...params, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    const data = page?.data || [];
    out.push(...data);
    if (!page?.has_more || !data.length) return out;
    startingAfter = data[data.length - 1].id;
  }
}

const isEnded = (sub) => ENDED_STATUSES.has(sub.status);

/** Higher is better: a live, continuing subscription beats one that's ending, which beats an ended one. */
function subscriptionRank(sub) {
  if (isEnded(sub)) return 1;
  return sub.cancelAtPeriodEnd ? 2 : 3;
}

function summarizeSubscription(sub) {
  const items = sub.items?.data || [];
  const first = items[0] || {};
  const prices = items.map((i) => i.price).filter(Boolean);
  const amount = items.reduce((t, i) => t + (Number(i.price?.unit_amount) || 0) * (Number(i.quantity) || 1), 0);
  return {
    id: sub.id,
    customerId: idOf(sub.customer),
    status: sub.status,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    // Newer Stripe API versions keep the period on the items.
    currentPeriodEnd: sub.current_period_end || first.current_period_end || null,
    trialEnd: sub.trial_end || null,
    endedAt: sub.ended_at || null,
    collectionMethod: sub.collection_method || null,
    created: sub.created || 0,
    priceIds: prices.map((p) => p.id).filter(Boolean),
    amount: prices.some((p) => p.unit_amount != null) ? amount : null,
    currency: prices[0]?.currency || null,
    interval: prices[0]?.recurring?.interval || null,
    intervalCount: prices[0]?.recurring?.interval_count || 1,
    sites: parseSites(sub.metadata),
    primary: (sub.metadata && sub.metadata[PRIMARY_KEY]) || null,
  };
}

function summarizeCustomer(c) {
  return { id: c.id, email: c.email || null, name: c.name || null };
}

/** An ended subscription that ended (or was made) more than LONG_ENDED_DAYS ago. */
function longEnded(raw, now) {
  if (!ENDED_STATUSES.has(raw.status)) return false;
  const at = raw.ended_at || raw.canceled_at || raw.created || 0;
  return at * 1000 < now - LONG_ENDED_DAYS * 24 * 3600 * 1000;
}

/** Best first: rank, then on the given price, then newest. */
function compareSubs(priceId) {
  const onPrice = (s) => (priceId && s.priceIds.includes(priceId) ? 1 : 0);
  return (a, b) => subscriptionRank(b) - subscriptionRank(a) || onPrice(b) - onPrice(a) || b.created - a.created;
}

/**
 * Rebuild the directory from Stripe: every subscription that isn't long over, any price, with its customer.
 * Also looks up the catalog's fallback customers (SITE_BILLING_CLIENTS_JSON) that have no subscription, so
 * the admin page can show their email. sitePriceIds: each site's own sign-up price, for conflicting claims.
 */
async function refresh({ stripe, priceId, sitePriceIds = {}, catalogCustomerIds = [], now = Date.now() } = {}) {
  if (inflight) return inflight;
  inflight = (async () => {
    const customers = {};
    const subscriptions = {};
    const raws = await listAll((p) => stripe.subscriptions.list(p), { status: "all", expand: ["data.customer"] });
    for (const raw of raws) {
      if (longEnded(raw, now)) continue;
      const sub = summarizeSubscription(raw);
      subscriptions[sub.id] = sub;
      if (raw.customer && typeof raw.customer === "object" && !raw.customer.deleted) {
        customers[raw.customer.id] = summarizeCustomer(raw.customer);
      }
    }

    for (const id of new Set(catalogCustomerIds.filter(Boolean))) {
      if (customers[id]) continue;
      try {
        const c = await stripe.customers.retrieve(id);
        if (c && !c.deleted) customers[id] = summarizeCustomer(c);
      } catch (error) {
        logger.warn("stripe_directory_customer_unreadable", { customer: id, error: error.message });
      }
    }

    const best = compareSubs(priceId);

    // For the catalog fallback: each customer's best subscription.
    const perCustomer = {};
    for (const sub of Object.values(subscriptions)) (perCustomer[sub.customerId] ||= []).push(sub);
    const byCustomer = {};
    for (const [customerId, list] of Object.entries(perCustomer)) byCustomer[customerId] = list.sort(best)[0].id;

    // A site claimed by more than one subscription: the live one wins, then the newest; the other live
    // ones are conflicts for the admin page.
    const claims = {};
    for (const sub of Object.values(subscriptions)) for (const site of sub.sites) (claims[site] ||= []).push(sub);
    const bySite = {};
    for (const [site, list] of Object.entries(claims)) {
      list.sort(compareSubs(sitePriceIds[site] || priceId));
      const conflicts = list.slice(1).filter((s) => !isEnded(s)).map((s) => s.id);
      bySite[site] = { subscriptionId: list[0].id, conflicts };
      if (conflicts.length) logger.warn("stripe_site_subscription_conflict", { site, subscriptions: list.map((s) => s.id) });
    }

    const next = save({ refreshedAt: new Date(now).toISOString(), priceId: priceId || null, customers, subscriptions, bySite, byCustomer });
    logger.info("stripe_directory_refreshed", { subscriptions: Object.keys(subscriptions).length, sites: Object.keys(bySite).length });
    return next;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

/**
 * Overlay the directory on raw catalog sites (before billedWith is resolved). Adds billingSource:
 * "subscription" (a subscription's site_ids names the site), "catalog" (fallback customer id from the
 * private secret) or null.
 */
function overlay(sites) {
  const dir = load();
  return sites.map((site) => {
    if (site.billedWith) return site;
    const entry = dir.bySite[site.id];
    const linked = entry && dir.subscriptions[entry.subscriptionId];
    if (linked) {
      return {
        ...site,
        stripeCustomerId: linked.customerId,
        stripeSubscriptionId: isEnded(linked) ? null : linked.id,
        billingSource: "subscription",
      };
    }
    if (site.stripeCustomerId) {
      const sub = dir.subscriptions[dir.byCustomer[site.stripeCustomerId]];
      return {
        ...site,
        stripeSubscriptionId: site.stripeSubscriptionId || (sub && !isEnded(sub) ? sub.id : null),
        billingSource: "catalog",
      };
    }
    return { ...site, billingSource: null };
  });
}

function snapshot() {
  return load();
}

function resetForTests() {
  cache = null;
  inflight = null;
}

module.exports = {
  SITE_IDS_KEY,
  PRIMARY_KEY,
  ENDED_STATUSES,
  LONG_ENDED_DAYS,
  isEnded,
  parseSites,
  formatSites,
  metadataFor,
  listAll,
  summarizeSubscription,
  refresh,
  overlay,
  snapshot,
  directoryPath,
  resetForTests,
};
