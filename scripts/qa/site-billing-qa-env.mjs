#!/usr/bin/env node
/**
 * Stripe test-mode settings for a PR's site-billing preview, so billing.joed.dev/admin can be tried
 * for real on pr-<n>-site-billing.joed.dev without touching live billing. Runs on the QA runner in
 * qa-preview.yml; the PR's env folder is removed on close by wl-events-qa-env.mjs remove/sweep.
 *
 *   SITE_BILLING_QA_STRIPE_KEY=sk_test_... node scripts/qa/site-billing-qa-env.mjs ensure --pr 157 --apps site-billing
 *
 * ensure (only for previews that include site-billing):
 *  - finds the test-mode hosting price by lookup key (wl-qa-standard-hosting-monthly), or creates
 *    it ($20/month, product "Standard web hosting (QA)");
 *  - writes /opt/services/data/app-env/qa/pr-<n>/site-billing.env (root only): the test key, that
 *    price as SITE_BILLING_PRICE_ID, and the preview's public URL for join links.
 * No webhook: the preview re-reads Stripe after every admin action and on "Reconcile now".
 * Nothing secret is printed. A live key is refused.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QA_PR_ENV_ROOT, assertTestKey, stripeClient, writeRootFile } from "./wl-events-qa-env.mjs";

export const QA_PRICE_LOOKUP_KEY = "wl-qa-standard-hosting-monthly";
export const qaBillingEnvPath = (pr) => path.posix.join(QA_PR_ENV_ROOT, `pr-${pr}`, "site-billing.env");
export const qaBillingUrl = (pr) => `https://pr-${pr}-site-billing.joed.dev`;

export function envFileText({ pr, key, priceId }) {
  return [
    `# Written by scripts/qa/site-billing-qa-env.mjs for PR #${pr}. Don't edit; the next deploy rewrites it.`,
    `STRIPE_SECRET_KEY=${key || ""}`,
    `SITE_BILLING_PRICE_ID=${priceId || ""}`,
    `SITE_BILLING_PUBLIC_URL=${qaBillingUrl(pr)}`,
    "",
  ].join("\n");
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

export async function ensure({ pr, apps, key = process.env.SITE_BILLING_QA_STRIPE_KEY, log = console.log, write = writeRootFile }) {
  if (!apps.includes("site-billing")) {
    log(`PR #${pr}: no site-billing in this preview; nothing to do`);
    return null;
  }
  const file = qaBillingEnvPath(pr);
  if (!key) {
    log("::warning::SITE_BILLING_QA_STRIPE_KEY is not set; the site-billing preview runs without Stripe");
    write(file, envFileText({ pr }));
    return { file, stripe: false };
  }
  assertTestKey(key); // a live key never reaches a preview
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
