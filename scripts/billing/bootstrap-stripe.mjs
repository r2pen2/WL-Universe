#!/usr/bin/env node
/**
 * Idempotent Stripe go-live.
 *
 * One shared Product ("Standard web hosting") + monthly Price for every
 * client. Per-site Customer + Subscription point at that price. Changing
 * catalog.product.monthlyRetainerUsd and re-running migrates the subs the
 * catalog names (stripeSubscriptionId; the deployed catalog names none).
 *
 * A site with its own monthlyRetainerUsd gets its own Price on the same
 * Product, written to site.stripePriceId. It is never put on the shared one.
 *
 *   node scripts/billing/bootstrap-stripe.mjs \
 *     --env-file /opt/services/data/app-env/site-billing.env \
 *     --write-catalog /opt/services/apps/site-billing/catalog/sites.json
 *
 * Env (file or process):
 *   STRIPE_SECRET_KEY
 *   SITE_BILLING_BOOTSTRAP_SITE   (default beyond-the-bell)
 *   SITE_BILLING_CUSTOMER_EMAIL   (default joe@joed.dev)
 *   SITE_BILLING_RETAINER_USD     (overrides catalog product.monthlyRetainerUsd)
 *   SITE_BILLING_WEBHOOK_URL      (default https://billing.joed.dev/v1/webhooks/stripe)
 *   DRY_RUN=1
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

// customer.subscription.* also keep site-billing's directory of which subscription pays for which site
// current (subscription metadata site_ids; packages/site-billing/lib/stripe-directory.js).
const WEBHOOK_EVENTS = [
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  // packages/site-billing/lib/autopay.js emails send_invoice invoices when they're finalized.
  "invoice.finalized",
];

const PRODUCT_KIND = "standard-web-hosting";
const DEFAULT_PRODUCT_NAME = "Standard web hosting";

function parseArgs(argv) {
  const args = {
    envFile: null,
    writeCatalog: null,
    writeRepo: false,
    writeEnv: false,
    // Per-site customer/subscription creation is opt-in (--site or SITE_BILLING_BOOTSTRAP_SITE). By
    // default every deploy only ensures the shared product, price and webhook: clients sign up through
    // their own link (packages/site-billing/lib/join.js) on their own Stripe customer.
    site: process.env.SITE_BILLING_BOOTSTRAP_SITE || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--env-file" && argv[i + 1]) args.envFile = argv[++i];
    else if (a === "--write-catalog" && argv[i + 1]) args.writeCatalog = argv[++i];
    else if (a === "--write-repo") args.writeRepo = true;
    else if (a === "--write-env") args.writeEnv = true;
    else if (a === "--site" && argv[i + 1]) args.site = argv[++i];
  }
  return args;
}

function loadEnvFile(file) {
  if (!file || !fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq);
    const val = trimmed.slice(eq + 1);
    if (process.env[key] == null || process.env[key] === "") {
      process.env[key] = val;
    }
  }
}

function isConfiguredStripeKey(key) {
  return typeof key === "string" && /^sk_(test|live)_[A-Za-z0-9]{16,}$/.test(key);
}

function isStub(value, prefixes) {
  if (!value) return true;
  if (value.includes("...") || /replace/i.test(value)) return true;
  return prefixes.some((p) => value === p);
}

function upsertEnvKey(file, key, value) {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const lines = raw.length ? raw.split(/\r?\n/) : [];
  let found = false;
  const next = lines.map((line) => {
    if (line.startsWith(`${key}=`)) {
      found = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!found) next.push(`${key}=${value}`);
  const text = `${next.filter((l, i) => !(i === next.length - 1 && l === "")).join("\n")}\n`;
  fs.writeFileSync(file, text);
}

function readCatalog(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeCatalog(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** Sites with their own monthly amount (riders take the paying site's; lib/catalog.js). */
function ownPriceSites(catalog) {
  const sites = catalog.sites.filter((s) => s.monthlyRetainerUsd != null && !s.billedWith);
  for (const s of sites) {
    if (typeof s.monthlyRetainerUsd !== "number" || !(s.monthlyRetainerUsd > 0)) {
      throw new Error(`'${s.id}': monthlyRetainerUsd must be a positive number`);
    }
  }
  return sites;
}

function patchCatalog(catalog, { productId, priceId, siteId, customerId, subscriptionId, sitePrices }) {
  for (const [id, sitePriceId] of sitePrices) catalog.sites.find((s) => s.id === id).stripePriceId = sitePriceId;
  catalog.product = {
    name: catalog.product?.name || DEFAULT_PRODUCT_NAME,
    monthlyRetainerUsd: Number(catalog.product?.monthlyRetainerUsd || catalog.monthlyRetainerUsd) || 20,
    stripeProductId: productId,
    stripePriceId: priceId,
  };
  delete catalog.monthlyRetainerUsd;
  delete catalog.stripePriceId;
  delete catalog.stripeProductId;
  if (siteId) {
    const site = catalog.sites.find((s) => s.id === siteId);
    if (!site) throw new Error(`Site '${siteId}' not in catalog`);
    site.stripeCustomerId = customerId;
    site.stripeSubscriptionId = subscriptionId;
    if (!sitePrices.has(siteId)) delete site.stripePriceId;
    site.billingRequired = true;
  }
  return catalog;
}

async function stripe(method, pathname, params) {
  const key = process.env.STRIPE_SECRET_KEY;
  const url = new URL(`https://api.stripe.com/v1${pathname}`);
  const headers = { Authorization: `Bearer ${key}` };
  let body;
  if (method === "GET") {
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v == null) continue;
        url.searchParams.set(k, String(v));
      }
    }
  } else if (params) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) {
        for (const item of v) form.append(k, item);
      } else if (v != null) {
        form.set(k, String(v));
      }
    }
    body = form.toString();
  }
  const res = await fetch(url, { method, headers, body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || JSON.stringify(json);
    throw new Error(`Stripe ${method} ${pathname} failed (${res.status}): ${msg}`);
  }
  return json;
}

async function listAll(pathname, extra = {}) {
  const out = [];
  let starting_after;
  for (;;) {
    const page = await stripe("GET", pathname, {
      limit: "100",
      ...extra,
      ...(starting_after ? { starting_after } : {}),
    });
    const data = page.data || [];
    out.push(...data);
    if (!page.has_more || !data.length) break;
    starting_after = data[data.length - 1].id;
  }
  return out;
}

async function ensureProduct(catalog) {
  const wantedName = catalog.product?.name || DEFAULT_PRODUCT_NAME;
  const existingId = catalog.product?.stripeProductId;
  if (existingId && process.env.DRY_RUN !== "1") {
    try {
      const current = await stripe("GET", `/products/${existingId}`);
      if (current && !current.deleted) {
        console.log(`Stripe product ok: ${current.id}`);
        return current;
      }
    } catch {
      console.log(`Stripe product ${existingId} missing — creating shared product`);
    }
  }
  const products = await listAll("/products");
  const existing = products.find(
    (p) => p.metadata?.wlKind === PRODUCT_KIND && !p.deleted,
  );
  if (existing) {
    console.log(`Stripe product ok: ${existing.id}`);
    return existing;
  }
  console.log(`Stripe product create: ${wantedName}`);
  if (process.env.DRY_RUN === "1") {
    return { id: "prod_dry_run", name: wantedName };
  }
  return stripe("POST", "/products", {
    name: wantedName,
    "metadata[wlKind]": PRODUCT_KIND,
  });
}

async function ensurePrice(productId, amountUsd) {
  const unitAmount = String(Math.round(Number(amountUsd) * 100));
  const prices = await listAll("/prices", { product: productId, active: "true" });
  const existing = prices.find(
    (p) =>
      String(p.unit_amount) === unitAmount &&
      p.currency === "usd" &&
      p.recurring?.interval === "month",
  );
  if (existing) {
    console.log(`Stripe price ok: ${existing.id}`);
    return existing;
  }
  console.log(`Stripe price create: $${amountUsd}/month`);
  if (process.env.DRY_RUN === "1") return { id: "price_dry_run" };
  return stripe("POST", "/prices", {
    product: productId,
    currency: "usd",
    unit_amount: unitAmount,
    "recurring[interval]": "month",
  });
}

async function migrateSubscriptionsToPrice(catalog, sharedPriceId, sitePrices) {
  const migrated = [];
  if (process.env.DRY_RUN === "1") return migrated;
  for (const site of catalog.sites) {
    if (!site.stripeSubscriptionId) continue;
    const priceId = sitePrices.get(site.id) || sharedPriceId;
    let sub;
    try {
      sub = await stripe("GET", `/subscriptions/${site.stripeSubscriptionId}`);
    } catch (error) {
      console.log(`Stripe subscription skip ${site.id}: ${error.message}`);
      continue;
    }
    const item = sub.items?.data?.[0];
    if (!item) continue;
    if (item.price?.id === priceId) continue;
    console.log(
      `Stripe subscription migrate ${site.id}: ${item.price?.id} → ${priceId}`,
    );
    await stripe("POST", `/subscriptions/${sub.id}`, {
      "items[0][id]": item.id,
      "items[0][price]": priceId,
      proration_behavior: "none",
    });
    migrated.push(site.id);
  }
  return migrated;
}

async function ensureCustomer(site, email) {
  const customers = await listAll("/customers");
  const existing = customers.find((c) => c.metadata?.wlSiteId === site.id);
  if (existing) {
    console.log(`Stripe customer ok: ${existing.id}`);
    return existing;
  }
  if (site.stripeCustomerId) {
    console.log(`Stripe customer from catalog: ${site.stripeCustomerId}`);
    return { id: site.stripeCustomerId };
  }
  console.log(`Stripe customer create: ${email}`);
  if (process.env.DRY_RUN === "1") return { id: "cus_dry_run" };
  return stripe("POST", "/customers", {
    email,
    name: site.label || site.id,
    "metadata[wlSiteId]": site.id,
  });
}

async function ensureSubscription(site, customerId, priceId) {
  const subs = await listAll("/subscriptions", {
    customer: customerId,
    status: "all",
  });
  const existing = (subs || []).find(
    (s) =>
      s.metadata?.wlSiteId === site.id &&
      s.status !== "canceled" &&
      s.status !== "incomplete_expired",
  );
  if (existing) {
    console.log(`Stripe subscription ok: ${existing.id} (${existing.status})`);
    return existing;
  }
  if (site.stripeSubscriptionId) {
    console.log(`Stripe subscription from catalog: ${site.stripeSubscriptionId}`);
    return { id: site.stripeSubscriptionId, status: "unknown" };
  }
  console.log(`Stripe subscription create for ${site.id}`);
  if (process.env.DRY_RUN === "1") {
    return { id: "sub_dry_run", status: "dry_run" };
  }
  return stripe("POST", "/subscriptions", {
    customer: customerId,
    "items[0][price]": priceId,
    "metadata[wlSiteId]": site.id,
    "metadata[site_ids]": site.id,
    collection_method: "send_invoice",
    days_until_due: "7",
  });
}

async function ensureWebhook(url) {
  const endpoints = await listAll("/webhook_endpoints");
  const existing = endpoints.find((e) => e.url === url);
  if (existing) {
    // Endpoints made before an event was added to WEBHOOK_EVENTS: add the missing ones.
    const enabled = existing.enabled_events || [];
    const missing = enabled.includes("*") ? [] : WEBHOOK_EVENTS.filter((e) => !enabled.includes(e));
    if (missing.length && process.env.DRY_RUN !== "1") {
      await stripe("POST", `/webhook_endpoints/${existing.id}`, {
        "enabled_events[]": [...new Set([...enabled, ...WEBHOOK_EVENTS])],
      });
      console.log(`Stripe webhook updated: ${existing.id} (+${missing.join(", ")})`);
    } else {
      console.log(`Stripe webhook ok: ${existing.id}`);
    }
    return { endpoint: existing, secret: null, created: false };
  }
  console.log(`Stripe webhook create: ${url}`);
  if (process.env.DRY_RUN === "1") {
    return {
      endpoint: { id: "we_dry_run", url },
      secret: null,
      created: false,
    };
  }
  const form = new URLSearchParams();
  form.set("url", url);
  for (const event of WEBHOOK_EVENTS) form.append("enabled_events[]", event);
  const res = await fetch("https://api.stripe.com/v1/webhook_endpoints", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || JSON.stringify(json);
    throw new Error(`Stripe webhook create failed (${res.status}): ${msg}`);
  }
  return { endpoint: json, secret: json.secret || null, created: true };
}

function ensureApiKey(envFile, writeEnv) {
  const current = process.env.SITE_BILLING_API_KEY;
  if (!isStub(current, ["replace-with-strong-shared-secret"])) {
    return { action: "unchanged" };
  }
  const next = crypto.randomBytes(32).toString("hex");
  process.env.SITE_BILLING_API_KEY = next;
  if (writeEnv && envFile) {
    upsertEnvKey(envFile, "SITE_BILLING_API_KEY", next);
    console.log("Generated SITE_BILLING_API_KEY (written to env file, not logged)");
    return { action: "generated" };
  }
  console.log("SITE_BILLING_API_KEY is a stub — pass --write-env to replace it");
  return { action: "stub" };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.envFile) loadEnvFile(args.envFile);

  const dryRun = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
  const repoCatalog = path.join(repoRoot, "deploy/billing/sites.json");
  const bakedCatalog = path.join(repoRoot, "packages/site-billing/data/sites.json");
  const catalogPath = args.writeCatalog || repoCatalog;
  const catalog = readCatalog(catalogPath);
  const site = args.site ? catalog.sites.find((s) => s.id === args.site) : null;
  if (args.site && !site) throw new Error(`Unknown site '${args.site}'`);
  if (site && site.billedWith) {
    throw new Error(
      `'${site.id}' is billed with '${site.billedWith}' (billedWith in sites.json); bootstrap '${site.billedWith}' instead and it covers both.`,
    );
  }

  const apiKey = ensureApiKey(args.envFile, args.writeEnv);

  if (!isConfiguredStripeKey(process.env.STRIPE_SECRET_KEY)) {
    console.log(
      JSON.stringify({
        ok: true,
        skipped: "stripe",
        reason:
          "STRIPE_SECRET_KEY is missing or still a stub. Put a real sk_test_/sk_live_ key in the env file and re-run.",
        site: site ? site.id : null,
        apiKey: apiKey.action,
      }),
    );
    process.exit(0);
  }

  const email =
    process.env.SITE_BILLING_CUSTOMER_EMAIL || "joe@joed.dev";
  const amountUsd = Number(
    process.env.SITE_BILLING_RETAINER_USD ||
      catalog.product?.monthlyRetainerUsd ||
      catalog.monthlyRetainerUsd ||
      20,
  );
  const webhookUrl =
    process.env.SITE_BILLING_WEBHOOK_URL ||
    "https://billing.joed.dev/v1/webhooks/stripe";

  const ownPriced = ownPriceSites(catalog);
  const product = await ensureProduct(catalog);
  const price = await ensurePrice(product.id, amountUsd);
  const sitePrices = new Map();
  for (const s of ownPriced) sitePrices.set(s.id, (await ensurePrice(product.id, s.monthlyRetainerUsd)).id);
  const migrated = await migrateSubscriptionsToPrice(catalog, price.id, sitePrices);
  const customer = site ? await ensureCustomer(site, email) : null;
  const subscription = site ? await ensureSubscription(site, customer.id, sitePrices.get(site.id) || price.id) : null;
  const webhook = await ensureWebhook(webhookUrl);

  const ids = {
    stripeProductId: product.id,
    stripePriceId: price.id,
    stripeCustomerId: customer ? customer.id : null,
    stripeSubscriptionId: subscription ? subscription.id : null,
  };

  if (!dryRun) {
    const next = patchCatalog(catalog, {
      productId: product.id,
      priceId: price.id,
      siteId: site ? site.id : null,
      customerId: customer ? customer.id : null,
      subscriptionId: subscription ? subscription.id : null,
      sitePrices,
    });
    writeCatalog(catalogPath, next);
    if (args.writeRepo) {
      writeCatalog(repoCatalog, next);
      writeCatalog(bakedCatalog, next);
    }
    if (
      args.writeEnv &&
      args.envFile &&
      webhook.secret &&
      isStub(process.env.STRIPE_WEBHOOK_SECRET, ["whsec_..."])
    ) {
      upsertEnvKey(args.envFile, "STRIPE_WEBHOOK_SECRET", webhook.secret);
      console.log("Wrote STRIPE_WEBHOOK_SECRET to env file (not logged)");
    } else if (webhook.created && !webhook.secret) {
      console.log(
        "Webhook created but secret was not returned — set STRIPE_WEBHOOK_SECRET from the Stripe Dashboard.",
      );
    } else if (!webhook.created && isStub(process.env.STRIPE_WEBHOOK_SECRET, ["whsec_..."])) {
      console.log(
        "Webhook already exists; Stripe will not re-issue the signing secret. Paste STRIPE_WEBHOOK_SECRET from the Dashboard if the env file still has a stub.",
      );
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        product: product.name || DEFAULT_PRODUCT_NAME,
        amountUsd,
        sitePrices: Object.fromEntries(sitePrices),
        migrated,
        site: site ? site.id : null,
        ...ids,
        subscriptionStatus: subscription ? subscription.status : null,
        webhookId: webhook.endpoint?.id,
        webhookCreated: webhook.created,
        catalog: catalogPath,
        apiKey: apiKey.action,
        dryRun,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
