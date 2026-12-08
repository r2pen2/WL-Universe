const fs = require("fs");
const path = require("path");
const logger = require("./logger");

// Stripe is the record of which customer pays for which site.
//
// Convention: a Stripe customer carries metadata `wl_site` = a comma-separated list of catalog site ids
// it pays for ("nicole-levin", or "boston-mixtape,talk-about-dreams"). One key, readable in the Stripe
// Dashboard, editable by hand. Optional `wl_starts_at` (ISO date) on the same customer = no charge until
// then (the catalog's subscriptionStartsAt; join links and "Send invoice" turn it into a trial end).
// Sites billedWith another site are never tagged: they ride on their parent's customer.
//
// The directory below is a cache of that metadata plus each tagged customer's current subscription. It is
// refreshed on reconcile, on customer / subscription webhooks and after every admin action, and kept in
// <SITE_BILLING_STATE_DIR>/stripe-directory.json so a restart has it before the first refresh.
// lib/catalog.js overlays it on the catalog: Stripe wins; the catalog's stripeCustomerId (merged in from
// the SITE_BILLING_CLIENTS_JSON secret at deploy) is only the fallback for sites no customer is tagged with.

const SITE_KEY = "wl_site";
const STARTS_KEY = "wl_starts_at";
const ENDED_STATUSES = new Set(["canceled", "incomplete_expired"]);

let cache = null;
let inflight = null;

function directoryPath() {
  const dir = process.env.SITE_BILLING_STATE_DIR || "/opt/services/data/app-assets/site-billing";
  return path.join(dir, "stripe-directory.json");
}

function empty() {
  return { refreshedAt: null, customers: {}, subscriptions: {}, bySite: {} };
}

function load() {
  if (cache) return cache;
  try {
    const file = directoryPath();
    cache = fs.existsSync(file) ? { ...empty(), ...JSON.parse(fs.readFileSync(file, "utf8")) } : empty();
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

/** Site ids in a customer's metadata. */
function parseSites(metadata) {
  return [...new Set(String((metadata && metadata[SITE_KEY]) || "").split(",").map((s) => s.trim()).filter(Boolean))];
}

/** The metadata value for a list of site ids ("" deletes the key in Stripe). */
function formatSites(ids) {
  return [...new Set(ids)].sort().join(",");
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

/** Higher is better: a live, continuing subscription beats one that's ending, which beats an ended one. */
function subscriptionRank(sub) {
  if (ENDED_STATUSES.has(sub.status)) return 1;
  return sub.cancelAtPeriodEnd ? 2 : 3;
}

function summarizeSubscription(sub) {
  return {
    id: sub.id,
    status: sub.status,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    currentPeriodEnd: sub.current_period_end || null,
    trialEnd: sub.trial_end || null,
    collectionMethod: sub.collection_method || null,
    created: sub.created || 0,
    priceIds: (sub.items?.data || []).map((i) => i.price?.id).filter(Boolean),
  };
}

/**
 * Rebuild the directory from Stripe: every customer tagged with wl_site (plus the catalog's fallback
 * customers, so the admin page can show their email), and each one's best subscription on the shared
 * price (any price when none is configured).
 */
async function refresh({ stripe, priceId, catalogCustomerIds = [] } = {}) {
  if (inflight) return inflight;
  inflight = (async () => {
    const wanted = new Set(catalogCustomerIds.filter(Boolean));
    const customers = {};
    for (const c of await listAll((p) => stripe.customers.list(p), {})) {
      if (c.deleted) continue;
      const sites = parseSites(c.metadata);
      if (!sites.length && !wanted.has(c.id)) continue;
      customers[c.id] = {
        id: c.id,
        email: c.email || null,
        name: c.name || null,
        sites,
        startsAt: (c.metadata && c.metadata[STARTS_KEY]) || null,
        created: c.created || 0,
      };
    }

    const subscriptions = {};
    const subs = await listAll((p) => stripe.subscriptions.list(p), { status: "all", ...(priceId ? { price: priceId } : {}) });
    for (const raw of subs) {
      const customerId = idOf(raw.customer);
      if (!customers[customerId]) continue;
      const sub = summarizeSubscription(raw);
      const prev = subscriptions[customerId];
      const better =
        !prev ||
        subscriptionRank(sub) > subscriptionRank(prev) ||
        (subscriptionRank(sub) === subscriptionRank(prev) && sub.created > prev.created);
      if (better) subscriptions[customerId] = sub;
    }

    // A site tagged on more than one customer: the one with a live subscription wins, then the newest.
    const claims = {};
    for (const c of Object.values(customers)) for (const site of c.sites) (claims[site] ||= []).push(c);
    const bySite = {};
    for (const [site, list] of Object.entries(claims)) {
      list.sort((a, b) => {
        const ra = subscriptions[a.id] ? subscriptionRank(subscriptions[a.id]) : 0;
        const rb = subscriptions[b.id] ? subscriptionRank(subscriptions[b.id]) : 0;
        return rb - ra || b.created - a.created;
      });
      bySite[site] = { customerId: list[0].id, conflicts: list.slice(1).map((c) => c.id) };
      if (list.length > 1) logger.warn("stripe_site_tag_conflict", { site, customers: list.map((c) => c.id) });
    }

    const next = save({ refreshedAt: new Date().toISOString(), priceId: priceId || null, customers, subscriptions, bySite });
    logger.info("stripe_directory_refreshed", { customers: Object.keys(customers).length, sites: Object.keys(bySite).length });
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
 * "stripe" (a tagged customer), "catalog" (fallback id from the private secret) or null.
 */
function overlay(sites) {
  const dir = load();
  return sites.map((site) => {
    if (site.billedWith) return site;
    const entry = dir.bySite[site.id];
    if (entry) {
      const customer = dir.customers[entry.customerId] || {};
      const sub = dir.subscriptions[entry.customerId];
      const sameCustomer = site.stripeCustomerId === entry.customerId;
      return {
        ...site,
        stripeCustomerId: entry.customerId,
        stripeSubscriptionId:
          sub && !ENDED_STATUSES.has(sub.status) ? sub.id : sameCustomer ? site.stripeSubscriptionId || null : null,
        subscriptionStartsAt: customer.startsAt || site.subscriptionStartsAt,
        billingSource: "stripe",
      };
    }
    if (site.stripeCustomerId) {
      const sub = dir.subscriptions[site.stripeCustomerId];
      return {
        ...site,
        stripeSubscriptionId: site.stripeSubscriptionId || (sub && !ENDED_STATUSES.has(sub.status) ? sub.id : null),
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
  SITE_KEY,
  STARTS_KEY,
  ENDED_STATUSES,
  parseSites,
  formatSites,
  listAll,
  refresh,
  overlay,
  snapshot,
  directoryPath,
  resetForTests,
};
