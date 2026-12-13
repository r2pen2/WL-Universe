const fs = require("fs");
const path = require("path");
const { listSites, policy } = require("./catalog");

const ENTITLEMENTS = Object.freeze({
  ACTIVE: "active",
  GRACE: "grace",
  SOFT_BLOCKED: "soft_blocked",
  SUSPENDED: "suspended",
});

const PAID_STATUSES = new Set(["active", "trialing"]);
const UNPAID_STATUSES = new Set([
  "past_due",
  "unpaid",
  "canceled",
  "incomplete_expired",
  "paused",
]);
// Statuses that never START a late-payment incident (grace → pause), though they don't end one either:
// - incomplete / incomplete_expired: the first payment never went through, so the client never signed up.
// - canceled: the subscription ended (the client cancelled, or an old one was replaced). Like a site with no
//   subscription at all, that leaves the site up; Joe sees it on the admin page. A subscription Stripe
//   cancels after failed retries is already in an incident, so its timers keep running.
const NEVER_STARTED_STATUSES = new Set(["incomplete", "incomplete_expired", "canceled"]);

function stateDir() {
  return (
    process.env.SITE_BILLING_STATE_DIR ||
    "/opt/services/data/app-assets/site-billing"
  );
}

function statePath() {
  return path.join(stateDir(), "state.json");
}

function defaultSiteState(site) {
  const exempt = site.exempt || !site.billingRequired;
  const configured = Boolean(site.stripeSubscriptionId);
  return {
    id: site.id,
    composeApp: site.composeApp || site.id,
    hosts: site.hosts || [],
    label: site.label || site.id,
    billingRequired: Boolean(site.billingRequired) && !site.exempt,
    exempt: Boolean(exempt),
    configured,
    stripeCustomerId: site.stripeCustomerId || null,
    stripeSubscriptionId: site.stripeSubscriptionId || null,
    takedownAt: site.takedownAt || null,
    stripeStatus: configured ? "unknown" : null,
    entitlement: ENTITLEMENTS.ACTIVE,
    pastDueSince: null,
    softBlocked: false,
    composeDesired: "running",
    updatedAt: null,
    lastEvent: null,
  };
}

function emptyState() {
  const sites = {};
  for (const site of listSites()) {
    sites[site.id] = defaultSiteState(site);
  }
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    sites,
  };
}

function readState() {
  const file = statePath();
  try {
    if (!fs.existsSync(file)) {
      const state = emptyState();
      writeState(state);
      return state;
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return mergeCatalogIntoState(parsed);
  } catch {
    const state = emptyState();
    writeState(state);
    return state;
  }
}

function writeState(state) {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  const next = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${statePath()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, statePath());
  return next;
}

function mergeCatalogIntoState(state) {
  const sites = { ...(state.sites || {}) };
  for (const site of listSites()) {
    const prev = sites[site.id] || {};
    const base = defaultSiteState(site);
    sites[site.id] = {
      ...base,
      ...prev,
      id: site.id,
      composeApp: site.composeApp || site.id,
      hosts: site.hosts || [],
      label: site.label || site.id,
      billingRequired: base.billingRequired,
      exempt: base.exempt,
      configured: base.configured,
      stripeCustomerId: site.stripeCustomerId || prev.stripeCustomerId || null,
      stripeSubscriptionId:
        site.stripeSubscriptionId || prev.stripeSubscriptionId || null,
      // Always the catalog's: removing it from the catalog lifts the deadline.
      takedownAt: base.takedownAt,
    };
  }
  return { ...state, sites };
}

const DAY_MS = 24 * 60 * 60 * 1000;
// A client always gets at least this long between an email and what it warns about.
const WARNING_DAYS = 7;

/**
 * When a late-payment incident (one pastDueSince) pauses and stops the site, in ms. The client must be
 * warned first: the site is paused no earlier than graceDays after the payment failed AND WARNING_DAYS
 * after the "payment failed" email was sent (siteState.notices.warnedAt), and stopped no earlier than
 * hardStopAfterDays after the failure AND WARNING_DAYS after the "paused" email (pausedNoticeAt).
 * pauseAt / stopAt are null while that email hasn't been sent (Joe approves every client email), so
 * an unwarned site is never paused.
 */
function pauseSchedule(siteState, pastDueSinceIso, pol = policy()) {
  const start = Date.parse(pastDueSinceIso);
  const n = siteState?.notices?.incident === pastDueSinceIso ? siteState.notices : null;
  const normalPauseAt = start + pol.graceDays * DAY_MS;
  const normalStopAt = start + pol.hardStopAfterDays * DAY_MS;
  const pauseAt = n?.warnedAt ? Math.max(normalPauseAt, Date.parse(n.warnedAt) + WARNING_DAYS * DAY_MS) : null;
  const stopAt =
    pauseAt != null && n?.pausedNoticeAt
      ? Math.max(normalStopAt, pauseAt, Date.parse(n.pausedNoticeAt) + WARNING_DAYS * DAY_MS)
      : null;
  return { normalPauseAt, normalStopAt, pauseAt, stopAt };
}

/**
 * Compute entitlement from Stripe subscription status + grace timers.
 * @param {object} siteState
 * @param {string|null} stripeStatus
 * @param {Date} [now]
 */
function computeEntitlement(siteState, stripeStatus, now = new Date()) {
  if (siteState.exempt || !siteState.billingRequired) {
    return {
      entitlement: ENTITLEMENTS.ACTIVE,
      pastDueSince: null,
      softBlocked: false,
      composeDesired: "running",
      stripeStatus: stripeStatus || siteState.stripeStatus,
    };
  }

  const status = stripeStatus || siteState.stripeStatus || "unknown";

  // A manual takedown deadline (catalog takedownAt, set by Joe): unless the site is paid up by then, it is
  // paused and stopped at that time, whether or not it has a subscription and with no 7-day warning
  // window (Joe warns the client himself). Paying (an active/trialing subscription) lifts it; so does
  // removing takedownAt from the catalog. It sets no pastDueSince, so lib/notices.js sends nothing.
  const takedownAt = siteState.takedownAt ? Date.parse(siteState.takedownAt) : NaN;
  if (!Number.isNaN(takedownAt) && !PAID_STATUSES.has(status) && now.getTime() >= takedownAt) {
    return {
      entitlement: ENTITLEMENTS.SUSPENDED,
      pastDueSince: siteState.pastDueSince || null,
      softBlocked: true,
      composeDesired: "stopped",
      stripeStatus: stripeStatus || siteState.stripeStatus || null,
    };
  }

  const wired =
    siteState.configured ||
    Boolean(siteState.stripeSubscriptionId) ||
    PAID_STATUSES.has(status) ||
    UNPAID_STATUSES.has(status) ||
    status === "incomplete";

  // Not wired to Stripe yet — leave online so deploy does not brick sites.
  if (!wired) {
    return {
      entitlement: ENTITLEMENTS.ACTIVE,
      pastDueSince: null,
      softBlocked: false,
      composeDesired: "running",
      stripeStatus: null,
    };
  }

  if (PAID_STATUSES.has(status) || (NEVER_STARTED_STATUSES.has(status) && !siteState.pastDueSince)) {
    return {
      entitlement: ENTITLEMENTS.ACTIVE,
      pastDueSince: null,
      softBlocked: false,
      composeDesired: "running",
      stripeStatus: status,
    };
  }

  if (!UNPAID_STATUSES.has(status) && status !== "incomplete") {
    // unknown / incomplete — keep current timers if any, else active
    if (!siteState.pastDueSince) {
      return {
        entitlement: ENTITLEMENTS.ACTIVE,
        pastDueSince: null,
        softBlocked: false,
        composeDesired: "running",
        stripeStatus: status,
      };
    }
  }

  const pastDueSince = siteState.pastDueSince
    ? new Date(siteState.pastDueSince)
    : now;
  const { pauseAt, stopAt } = pauseSchedule(siteState, pastDueSince.toISOString());
  const t = now.getTime();

  // Never paused before the client's warning email went out (lib/notices.js), never stopped before
  // the paused email did.
  if (pauseAt == null || t < pauseAt) {
    return {
      entitlement: ENTITLEMENTS.GRACE,
      pastDueSince: pastDueSince.toISOString(),
      softBlocked: false,
      composeDesired: "running",
      stripeStatus: status,
    };
  }

  if (stopAt == null || t < stopAt) {
    return {
      entitlement: ENTITLEMENTS.SOFT_BLOCKED,
      pastDueSince: pastDueSince.toISOString(),
      softBlocked: true,
      composeDesired: "running",
      stripeStatus: status,
    };
  }

  return {
    entitlement: ENTITLEMENTS.SUSPENDED,
    pastDueSince: pastDueSince.toISOString(),
    softBlocked: true,
    composeDesired: "stopped",
    stripeStatus: status,
  };
}

function applyStripeStatus(siteId, stripeStatus, eventType, now = new Date()) {
  const state = readState();
  const site = state.sites[siteId];
  if (!site) {
    throw new Error(`Unknown site id '${siteId}'`);
  }

  const computed = computeEntitlement(site, stripeStatus, now);
  state.sites[siteId] = {
    ...site,
    ...computed,
    configured:
      site.configured ||
      Boolean(site.stripeSubscriptionId) ||
      PAID_STATUSES.has(computed.stripeStatus) ||
      UNPAID_STATUSES.has(computed.stripeStatus),
    updatedAt: now.toISOString(),
    lastEvent: eventType || site.lastEvent,
  };
  return writeState(state);
}

/**
 * Read-modify-write one site's entry in the state file, synchronously, so nothing else writes in between.
 * `fn` gets the entry and returns the new one (or mutates it). Returns the written entry.
 */
function updateSiteState(siteId, fn) {
  const state = readState();
  const entry = state.sites[siteId];
  if (!entry) throw new Error(`Unknown site id '${siteId}'`);
  state.sites[siteId] = fn(entry) || entry;
  writeState(state);
  return state.sites[siteId];
}

function statusSummary() {
  const state = readState();
  const { graceDays, hardStopAfterDays, contactEmail } = policy();
  return {
    ok: true,
    service: "site-billing",
    policy: { graceDays, hardStopAfterDays, contactEmail },
    updatedAt: state.updatedAt,
    sites: Object.values(state.sites).map((s) => ({
      id: s.id,
      label: s.label,
      entitlement: s.entitlement,
      stripeStatus: s.stripeStatus,
      softBlocked: s.softBlocked,
      composeDesired: s.composeDesired,
      pastDueSince: s.pastDueSince,
      billingRequired: s.billingRequired,
      configured: s.configured,
      updatedAt: s.updatedAt,
    })),
  };
}

function softBlockedSites() {
  const state = readState();
  return Object.values(state.sites).filter(
    (s) => s.softBlocked || s.entitlement === ENTITLEMENTS.SOFT_BLOCKED || s.entitlement === ENTITLEMENTS.SUSPENDED,
  );
}

module.exports = {
  ENTITLEMENTS,
  PAID_STATUSES,
  UNPAID_STATUSES,
  NEVER_STARTED_STATUSES,
  WARNING_DAYS,
  pauseSchedule,
  stateDir,
  statePath,
  defaultSiteState,
  emptyState,
  readState,
  writeState,
  computeEntitlement,
  applyStripeStatus,
  updateSiteState,
  statusSummary,
  softBlockedSites,
};
