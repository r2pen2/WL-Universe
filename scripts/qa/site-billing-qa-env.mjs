#!/usr/bin/env node
/**
 * Stripe settings for a PR's site-billing preview, so billing.joed.dev/admin can be tried on
 * pr-<n>-site-billing.joed.dev (behind the SSO) without touching live billing. Runs on the QA runner in
 * qa-preview.yml; the PR's env folder is removed on close by wl-events-qa-env.mjs remove/sweep.
 *
 *   SITE_BILLING_QA_STRIPE_READ_KEY=rk_live_... SITE_BILLING_CLIENTS_JSON='{...}' \
 *   SITE_BILLING_QA_STRIPE_KEY=sk_test_... node scripts/qa/site-billing-qa-env.mjs ensure --pr 157 --apps site-billing
 *
 * ensure (only for previews that include site-billing) picks one of two modes:
 *
 *  Read-only LIVE (SITE_BILLING_QA_STRIPE_READ_KEY set): real customers and subscriptions, nothing writable.
 *  - The key must be a restricted live key (rk_live_...) and must PROVE it can't write: a harmless write
 *    (POST /v1/customers/cus_doesnotexist with a metadata param) has to come back 403 (permission error).
 *    Anything else (404 resource_missing means it could write) and the key isn't used: a ::warning:: and
 *    the test-mode setup below.
 *  - The preview's catalog = this PR's deploy/billing/sites.json + SITE_BILLING_CLIENTS_JSON (merged with
 *    scripts/billing/merge-private-clients.mjs) + the live price/product ids from the prod catalog on this
 *    host (/opt/services/apps/site-billing/catalog/sites.json, read with sudo, never printed; no price if it's
 *    missing). Written root-only into the PR's state volume (mounted at /opt/services/data/app-assets/site-billing).
 *  - The env file sets SITE_BILLING_READ_ONLY=true: the app refuses every admin write and /join, sends no tax
 *    email and writes no Traefik blocks (packages/site-billing/lib/read-only.js).
 *
 *  Test mode (otherwise, SITE_BILLING_QA_STRIPE_KEY):
 *  - finds the test-mode hosting price by lookup key (wl-qa-standard-hosting-monthly), or creates it
 *    ($20/month, product "Standard web hosting (QA)");
 *  - writes the test key, that price as SITE_BILLING_PRICE_ID and the preview's public URL. A live key is
 *    refused.
 *
 * The env file is /opt/services/data/app-env/qa/pr-<n>/site-billing.env (root only). No webhook: the preview
 * re-reads Stripe after every admin action and on "Reconcile now". Nothing secret is printed.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QA_PR_ENV_ROOT, assertTestKey, stripeClient, writeRootFile } from "./wl-events-qa-env.mjs";
import { mergeClients } from "../billing/merge-private-clients.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const QA_PRICE_LOOKUP_KEY = "wl-qa-standard-hosting-monthly";
export const PROD_CATALOG = "/opt/services/apps/site-billing/catalog/sites.json";
/** Where the preview's state volume is mounted in the container (scripts/qa/generate-compose.mjs). */
export const CONTAINER_CATALOG = "/opt/services/data/app-assets/site-billing/sites.json";
export const qaBillingEnvPath = (pr) => path.posix.join(QA_PR_ENV_ROOT, `pr-${pr}`, "site-billing.env");
export const qaBillingStateDir = (pr) => `/opt/services/data/app-assets/qa/pr-${pr}/site-billing`;
export const qaBillingUrl = (pr) => `https://pr-${pr}-site-billing.joed.dev`;
const PROBE_URL = "https://api.stripe.com/v1/customers/cus_doesnotexist";

export function envFileText({ pr, key, priceId, readOnly = false, catalogPath }) {
  return [
    `# Written by scripts/qa/site-billing-qa-env.mjs for PR #${pr}. Don't edit; the next deploy rewrites it.`,
    `STRIPE_SECRET_KEY=${key || ""}`,
    `SITE_BILLING_PRICE_ID=${priceId || ""}`,
    `SITE_BILLING_PUBLIC_URL=${qaBillingUrl(pr)}`,
    `SITE_BILLING_READ_ONLY=${readOnly ? "true" : "false"}`,
    `SITE_BILLING_CATALOG_PATH=${catalogPath || ""}`,
    "",
  ].join("\n");
}

/**
 * Whether `key` is a restricted live key that can't write: a harmless write must fail with 403. Returns
 * { ok, reason }. Never includes the key or Stripe's message (which echoes part of it).
 */
export async function checkReadOnlyKey(key, { fetchImpl = fetch } = {}) {
  if (!/^rk_live_[A-Za-z0-9]+$/.test(String(key || ""))) {
    return { ok: false, reason: "it isn't a restricted live key (rk_live_...)" };
  }
  let res;
  try {
    res = await fetchImpl(PROBE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "metadata[wl_qa_read_only_probe]=1",
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    return { ok: false, reason: `the write probe didn't reach Stripe (${error.name || "error"})` };
  }
  const body = await res.json().catch(() => ({}));
  const type = body?.error?.type || "none";
  const code = body?.error?.code || "none";
  if (res.status === 403) return { ok: true, reason: `a write was refused (HTTP 403, ${type})` };
  if (res.status === 404 || code === "resource_missing") {
    return { ok: false, reason: "it CAN write customers (the write probe got 404 resource_missing, not 403)" };
  }
  if (res.status === 401) return { ok: false, reason: "Stripe rejected the key (HTTP 401)" };
  return { ok: false, reason: `the write probe got HTTP ${res.status} (${type}/${code}), not 403` };
}

/** The prod live catalog on this host, or null. Read with sudo; never printed. */
export function readProdCatalog() {
  try {
    const text = execFileSync("sudo", ["-n", "cat", PROD_CATALOG], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Write a root-only file into the PR's state volume (its folder keeps its permissions). */
export function writeStateFile(pr, name, text) {
  const file = path.posix.join(qaBillingStateDir(pr), name);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-billing-qa-"));
  const tmp = path.join(dir, "file");
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    execFileSync("sudo", ["mkdir", "-p", path.posix.dirname(file)]);
    execFileSync("sudo", ["sh", "-c", 'umask 077; cat "$1" > "$2.new" && mv "$2.new" "$2"', "sh", tmp, file]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return file;
}

/**
 * The preview's real catalog: the PR's public catalog, the private client details and the prod price.
 * Logs only what was set, never values.
 */
export function buildPreviewCatalog({ publicCatalog, clientsJson, prodCatalog, log = console.log }) {
  const catalog = structuredClone(publicCatalog);
  if (String(clientsJson || "").trim()) {
    let clients = null;
    try {
      clients = JSON.parse(clientsJson);
    } catch {
      log("::warning::SITE_BILLING_CLIENTS_JSON isn't valid JSON; the preview catalog has no client customer ids");
    }
    if (clients) {
      try {
        log(`merged client billing details for: ${mergeClients(catalog, clients).join("; ") || "nothing"}`);
      } catch (error) {
        // mergeClients' messages name site ids and fields, never values.
        log(`::warning::SITE_BILLING_CLIENTS_JSON wasn't merged (${error.message}); the preview catalog has no client customer ids`);
      }
    }
  } else {
    log("SITE_BILLING_CLIENTS_JSON not given; sites without a linked subscription show no customer");
  }
  const product = prodCatalog?.product || {};
  catalog.product = { ...catalog.product };
  if (product.stripePriceId) {
    catalog.product.stripePriceId = product.stripePriceId;
    catalog.product.stripeProductId = product.stripeProductId || catalog.product.stripeProductId || null;
    log("took the live hosting price and product ids from the prod catalog");
  } else {
    log(`::warning::no live price in ${PROD_CATALOG}; the preview's shared price is left unset`);
  }
  return catalog;
}

/** The read-only live setup, or null (with a ::warning::) when the key can't be trusted. */
export async function ensureReadOnly({
  pr,
  readKey,
  clientsJson,
  log = console.log,
  write = writeRootFile,
  fetchImpl = fetch,
  prodCatalog = readProdCatalog,
  writeState = writeStateFile,
  publicCatalog = () => JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy/billing/sites.json"), "utf8")),
}) {
  const check = await checkReadOnlyKey(readKey, { fetchImpl });
  if (!check.ok) {
    log(`::warning::SITE_BILLING_QA_STRIPE_READ_KEY not used: ${check.reason}. The preview falls back to Stripe test mode.`);
    return null;
  }
  log(`read-only key checked: ${check.reason}`);
  const catalog = buildPreviewCatalog({ publicCatalog: publicCatalog(), clientsJson, prodCatalog: prodCatalog(), log });
  const catalogFile = writeState(pr, "sites.json", `${JSON.stringify(catalog, null, 2)}\n`);
  const file = qaBillingEnvPath(pr);
  write(file, envFileText({ pr, key: readKey, readOnly: true, catalogPath: CONTAINER_CATALOG }));
  log(`wrote ${file} (read-only live key, SITE_BILLING_READ_ONLY=true) and ${catalogFile}`);
  return { file, stripe: true, readOnly: true, catalogFile, priceSet: Boolean(catalog.product.stripePriceId) };
}

/** The shared test-mode hosting price, created once and reused by every PR. */
export async function ensureQaPrice(stripe, log = console.log) {
  const found = await stripe("GET", "/prices", { "lookup_keys[]": QA_PRICE_LOOKUP_KEY, active: "true", limit: 1 });
  if (found.data?.length) return found.data[0].id;
  const product = await stripe("POST", "/products", {
    name: "Standard web hosting (QA)",
    metadata: { wl_qa: "site-billing" },
  });
  const price = await stripe("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: 2000,
    "recurring[interval]": "month",
    lookup_key: QA_PRICE_LOOKUP_KEY,
  });
  log(`created test-mode price ${price.id} (${QA_PRICE_LOOKUP_KEY})`);
  return price.id;
}

export async function ensure({
  pr,
  apps,
  key = process.env.SITE_BILLING_QA_STRIPE_KEY,
  readKey = process.env.SITE_BILLING_QA_STRIPE_READ_KEY,
  clientsJson = process.env.SITE_BILLING_CLIENTS_JSON,
  log = console.log,
  write = writeRootFile,
  ...readOnlyDeps
}) {
  if (!apps.includes("site-billing")) {
    log(`PR #${pr}: no site-billing in this preview; nothing to do`);
    return null;
  }
  const file = qaBillingEnvPath(pr);
  if (readKey) {
    try {
      const live = await ensureReadOnly({ pr, readKey, clientsJson, log, write, ...readOnlyDeps });
      if (live) return live;
    } catch (error) {
      log(`::warning::read-only live setup failed (${error.message}); the preview falls back to Stripe test mode`);
    }
  }
  if (!key) {
    log("::warning::SITE_BILLING_QA_STRIPE_KEY is not set; the site-billing preview runs without Stripe");
    write(file, envFileText({ pr }));
    return { file, stripe: false };
  }
  assertTestKey(key); // a live secret key never reaches a writable preview
  const priceId = await ensureQaPrice(stripeClient(key), log);
  write(file, envFileText({ pr, key, priceId }));
  log(`wrote ${file} (Stripe test key, test price, public URL)`);
  return { file, stripe: true, priceId };
}

function parseArgs(argv) {
  const args = { cmd: argv[0], pr: null, apps: [] };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--pr") args.pr = String(argv[++i] || "");
    else if (argv[i] === "--apps") args.apps = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd !== "ensure" || !/^\d+$/.test(args.pr || "")) throw new Error("usage: ensure --pr N --apps a,b");
  try {
    return await ensure(args);
  } catch (error) {
    // A Stripe outage mustn't block the preview: run it without Stripe and say so. A live key is
    // still refused outright, before anything is written.
    if (/isn't test mode/.test(error.message)) throw error;
    console.log(`::warning::site-billing Stripe setup failed, the preview runs without Stripe: ${error.message}`);
    writeRootFile(qaBillingEnvPath(args.pr), envFileText({ pr: args.pr }));
    return null;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
