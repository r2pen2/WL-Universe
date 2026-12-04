// Modelled on wl-forms/lib/sites.js (WL-28 design, "Copy or extract?": copy), plus each site's
// connected Stripe account, its CMS siteKey and the origins Checkout may send visitors back to.
const path = require("path");
const fs = require("fs");
const logger = require("./logger");

const REPO_ROOT = path.resolve(__dirname, "../../..");

/**
 * Sites that sell event tickets. siteKey is the wl-cms v2 key, so events live in `events-<siteKey>`
 * (wl-cms/routes/models.js modelCollectionName). mailSite is the site-mail sender profile.
 */
const SITE_REGISTRY = {
  room01890: {
    slug: "room01890",
    siteKey: "R01",
    mailSite: "room01890",
    displayName: "Room 01890",
    origins: ["https://room01890.joed.dev", "https://room01890.com", "https://www.room01890.com"],
  },
};

const ACCOUNT_ID = /^acct_[A-Za-z0-9]+$/;

/**
 * WL_EVENTS_ACCOUNTS_JSON, e.g. {"room01890":"acct_123"} (GitHub variable, merged into wl-events.env
 * on deploy). Only account ids are kept: never a site owner's keys (R5.3). Bad entries are skipped.
 */
function accountMap(env = process.env) {
  const raw = env.WL_EVENTS_ACCOUNTS_JSON;
  if (!raw || !String(raw).trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn("accounts_json_invalid", { error: "WL_EVENTS_ACCOUNTS_JSON is not valid JSON" });
    return {};
  }
  const out = {};
  for (const [slug, id] of Object.entries(parsed || {})) {
    if (SITE_REGISTRY[slug] && typeof id === "string" && ACCOUNT_ID.test(id)) out[slug] = id;
    else logger.warn("accounts_json_entry_skipped", { site: slug });
  }
  return out;
}

function envSaKey(slug) {
  return `WL_EVENTS_SA_${slug.replace(/-/g, "_").toUpperCase()}`;
}

function resolveServiceAccountPath(slug) {
  const fromEnv = process.env[envSaKey(slug)];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const cmsEnv = process.env[`WL_CMS_SA_${slug.replace(/-/g, "_").toUpperCase()}`];
  if (cmsEnv && fs.existsSync(cmsEnv)) return cmsEnv;
  const defaultPath = path.join(REPO_ROOT, "packages", slug, "config", "serviceAccountKey.json");
  if (fs.existsSync(defaultPath)) return defaultPath;
  const hostPath = path.join("/opt/services/data/app-env", `${slug}-serviceAccountKey.json`);
  if (fs.existsSync(hostPath)) return hostPath;
  return null;
}

function getSite(slug, env = process.env) {
  if (!slug || typeof slug !== "string") return null;
  const normalized = slug.trim().toLowerCase();
  const base = SITE_REGISTRY[normalized];
  if (!base) return null;
  return {
    ...base,
    serviceAccountPath: resolveServiceAccountPath(normalized),
    stripeAccount: accountMap(env)[normalized] || null,
  };
}

/** The site whose connected account is `accountId`, or null. */
function siteForAccount(accountId, env = process.env) {
  const map = accountMap(env);
  const slug = Object.keys(map).find((s) => map[s] === accountId);
  return slug ? getSite(slug, env) : null;
}

function listSites() {
  return Object.keys(SITE_REGISTRY);
}

/**
 * Where Checkout sends the visitor back to: the origin the page was opened on, if it's one of the
 * site's own (or its QA preview, pr-<n>-<slug>.joed.dev, or localhost outside production);
 * otherwise the site's main address. Never an arbitrary origin from the browser.
 */
function returnOrigin(site, requested, env = process.env) {
  const fallback = site.origins[0];
  if (!requested || typeof requested !== "string") return fallback;
  let origin;
  try {
    origin = new URL(requested).origin;
  } catch {
    return fallback;
  }
  if (site.origins.includes(origin)) return origin;
  const qa = new RegExp(`^https://pr-\\d+-${site.slug}\\.joed\\.dev$`);
  if (qa.test(origin)) return origin;
  if (env.NODE_ENV !== "production" && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return fallback;
}

module.exports = {
  SITE_REGISTRY,
  REPO_ROOT,
  accountMap,
  getSite,
  siteForAccount,
  listSites,
  resolveServiceAccountPath,
  returnOrigin,
};
