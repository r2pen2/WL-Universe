#!/usr/bin/env node
/**
 * Stripe test-mode settings for a PR's wl-events preview, from GitHub secrets and variables, never
 * by hand on the host. Runs on the glados runner in qa-preview.yml (ensure) and
 * qa-preview-cleanup.yml (remove, sweep).
 *
 *   WL_EVENTS_STRIPE_SECRET_KEY=sk_test_... WL_EVENTS_ACCOUNTS_JSON='{"room01890":"acct_..."}' \
 *     node scripts/qa/wl-events-qa-env.mjs ensure --pr 135 --apps room01890
 *   WL_EVENTS_STRIPE_SECRET_KEY=sk_test_... node scripts/qa/wl-events-qa-env.mjs remove --pr 135
 *   WL_EVENTS_STRIPE_SECRET_KEY=sk_test_... node scripts/qa/wl-events-qa-env.mjs sweep --open 135,140
 *
 * ensure (only for previews that include wl-events):
 *  - creates the PR's Connect webhook endpoint https://pr-<n>-wl-events.joed.dev/v1/webhooks/stripe
 *    (the four checkout.session events), or keeps it if this PR's env file has its signing secret;
 *  - writes /opt/services/data/app-env/qa/pr-<n>/wl-events.env (root only): the test key, that
 *    endpoint's signing secret and the accounts map. The preview loads it after the shared
 *    qa/wl-events.env (generate-compose), so two PRs' previews never share a webhook secret.
 * Nothing secret is printed. A live key is refused.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_BY_NAME } from "./apps.mjs";

export const QA_PR_ENV_ROOT = "/opt/services/data/app-env/qa";
/** Same version wl-events pins (packages/wl-events/lib/stripe-client.js). */
const STRIPE_API_VERSION = "2024-06-20";
const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
];
const QA_WEBHOOK_URL = /^https:\/\/pr-(\d+)-wl-events\.joed\.dev\/v1\/webhooks\/stripe$/;

export const qaEventsEnvPath = (pr) => path.posix.join(QA_PR_ENV_ROOT, `pr-${pr}`, "wl-events.env");
export const qaWebhookUrl = (pr) => `https://pr-${pr}-wl-events.joed.dev/v1/webhooks/stripe`;

/** Throws unless `key` is a Stripe test-mode key. The message never contains the key. */
export function assertTestKey(key) {
  if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(String(key || ""))) {
    throw new Error("Refusing to use a Stripe key that isn't test mode (sk_test_ / rk_test_ only)");
  }
  return key;
}

/** Whether this PR's preview includes wl-events (it changed, or a site that sells tickets did). */
export function needsWlEvents(apps) {
  return apps.some((a) => a === "wl-events" || APP_BY_NAME[a]?.events);
}

/** The accounts map as one line of valid JSON, or "" (like the prod publish step). */
export function accountsLine(raw, log = console.log) {
  if (!raw || !String(raw).trim()) return "";
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    log("::warning::WL_EVENTS_ACCOUNTS_JSON is not valid JSON; no site can sell tickets on the preview");
    return "";
  }
}

/** The per-PR env file's contents. */
export function envFileText({ pr, key, webhookSecret, endpointId, accounts }) {
  return [
    `# Written by scripts/qa/wl-events-qa-env.mjs for PR #${pr}. Don't edit; the next deploy rewrites it.`,
    `WL_EVENTS_STRIPE_SECRET_KEY=${key || ""}`,
    `WL_EVENTS_STRIPE_WEBHOOK_SECRET=${webhookSecret || ""}`,
    `WL_EVENTS_STRIPE_WEBHOOK_ENDPOINT=${endpointId || ""}`,
    `WL_EVENTS_ACCOUNTS_JSON=${accounts || ""}`,
    "",
  ].join("\n");
}

/** A minimal Stripe client (form-encoded, test keys only). Also used by site-billing-qa-env.mjs. */
export function stripeClient(key) {
  assertTestKey(key);
  return async function request(method, apiPath, params = {}) {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach((x, i) => form.append(`${k}[${i}]`, String(x)));
      else if (v && typeof v === "object") for (const [k2, v2] of Object.entries(v)) form.append(`${k}[${k2}]`, String(v2));
      else if (v !== undefined) form.append(k, String(v));
    }
    const get = method === "GET" || method === "DELETE";
    const res = await fetch(`https://api.stripe.com/v1${apiPath}${get && form.size ? `?${form}` : ""}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_API_VERSION, ...(get ? {} : { "Content-Type": "application/x-www-form-urlencoded" }) },
      body: get ? undefined : form.toString(),
      signal: AbortSignal.timeout(30000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Stripe ${res.status}: ${json?.error?.message || "request failed"}`);
    return json;
  };
}

/** The Connect webhook endpoints QA deploys created (any PR). */
async function qaEndpoints(stripe) {
  const out = [];
  let starting_after;
  for (;;) {
    const page = await stripe("GET", "/webhook_endpoints", { limit: 100, starting_after });
    out.push(...page.data.filter((e) => QA_WEBHOOK_URL.test(e.url)));
    if (!page.has_more || !page.data.length) return out;
    starting_after = page.data[page.data.length - 1].id;
  }
}

/** This PR's env file on the host (root only), or {}. Values never leave this process. */
function readExisting(pr) {
  try {
    const text = execFileSync("sudo", ["-n", "cat", qaEventsEnvPath(pr)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return Object.fromEntries(text.split("\n").map((l) => /^([A-Z_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
  } catch {
    return {};
  }
}

export function writeRootFile(file, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wl-events-qa-"));
  const tmp = path.join(dir, "env");
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    execFileSync("sudo", ["mkdir", "-p", path.posix.dirname(file)]);
    execFileSync("sudo", ["chmod", "700", path.posix.dirname(file)]);
    execFileSync("sudo", ["sh", "-c", 'umask 077; cat "$1" > "$2.new" && mv "$2.new" "$2"', "sh", tmp, file]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function ensure({ pr, apps, key = process.env.WL_EVENTS_STRIPE_SECRET_KEY, accountsJson = process.env.WL_EVENTS_ACCOUNTS_JSON, log = console.log }) {
  if (!needsWlEvents(apps)) {
    log(`PR #${pr}: no wl-events in this preview; nothing to do`);
    return null;
  }
  const file = qaEventsEnvPath(pr);
  const accounts = accountsLine(accountsJson, log);
  if (!key) {
    log("::warning::WL_EVENTS_STRIPE_SECRET_KEY is not set; the wl-events preview runs without Stripe (checkout answers 503)");
    writeRootFile(file, envFileText({ pr, accounts }));
    return { file, stripe: false };
  }
  const stripe = stripeClient(key); // a live key never reaches a preview
  const existing = readExisting(pr);
  const url = qaWebhookUrl(pr);
  const endpoints = (await qaEndpoints(stripe)).filter((e) => e.url === url);
  let endpoint = endpoints.find((e) => e.id === existing.WL_EVENTS_STRIPE_WEBHOOK_ENDPOINT);
  let webhookSecret = endpoint && existing.WL_EVENTS_STRIPE_WEBHOOK_SECRET?.startsWith("whsec_") ? existing.WL_EVENTS_STRIPE_WEBHOOK_SECRET : null;
  // Stripe shows a signing secret only when the endpoint is created: without ours, start over.
  for (const e of endpoints) {
    if (webhookSecret && e.id === endpoint.id) continue;
    await stripe("DELETE", `/webhook_endpoints/${e.id}`);
    log(`deleted webhook endpoint ${e.id} (no stored secret)`);
  }
  if (!webhookSecret) {
    endpoint = await stripe("POST", "/webhook_endpoints", {
      url,
      enabled_events: WEBHOOK_EVENTS,
      connect: true,
      api_version: STRIPE_API_VERSION,
      description: `wl-events QA preview, PR #${pr} (deleted when the PR closes)`,
      metadata: { pr: String(pr) },
    });
    webhookSecret = endpoint.secret;
    log(`created webhook endpoint ${endpoint.id} → ${url}`);
  } else {
    log(`kept webhook endpoint ${endpoint.id} → ${url}`);
  }
  writeRootFile(file, envFileText({ pr, key, webhookSecret, endpointId: endpoint.id, accounts }));
  log(`wrote ${file} (Stripe test key, webhook secret, accounts map)`);
  return { file, stripe: true, endpointId: endpoint.id };
}

/** Deletes the PR's webhook endpoints and env folder. Without a key, only the folder. */
export async function remove({ pr, key = process.env.WL_EVENTS_STRIPE_SECRET_KEY, log = console.log }) {
  if (key) {
    const stripe = stripeClient(key);
    for (const e of (await qaEndpoints(stripe)).filter((x) => x.url === qaWebhookUrl(pr))) {
      await stripe("DELETE", `/webhook_endpoints/${e.id}`);
      log(`deleted webhook endpoint ${e.id} (PR #${pr})`);
    }
  } else {
    log("::warning::WL_EVENTS_STRIPE_SECRET_KEY is not set; the PR's Stripe webhook endpoint (if any) is left");
  }
  execFileSync("sudo", ["rm", "-rf", path.posix.join(QA_PR_ENV_ROOT, `pr-${pr}`)]);
}

/** Removes endpoints and env folders of PRs that aren't open any more. */
export async function sweep({ open, key = process.env.WL_EVENTS_STRIPE_SECRET_KEY, log = console.log }) {
  const keep = new Set(open.map(String));
  if (key) {
    const stripe = stripeClient(key);
    for (const e of await qaEndpoints(stripe)) {
      const n = QA_WEBHOOK_URL.exec(e.url)[1];
      if (keep.has(n)) continue;
      await stripe("DELETE", `/webhook_endpoints/${e.id}`);
      log(`deleted stale webhook endpoint ${e.id} (PR #${n})`);
    }
  }
  execFileSync(
    "bash",
    [
      "-c",
      `for d in ${QA_PR_ENV_ROOT}/pr-*; do [ -d "$d" ] || continue; n="\${d##*/pr-}"; ` +
        `case ",${[...keep].join(",")}," in *",$n,"*) ;; *) echo "removing stale $d"; sudo rm -rf "$d";; esac; done`,
    ],
    { stdio: "inherit" },
  );
}

function parseArgs(argv) {
  const args = { cmd: argv[0], pr: null, apps: [], open: null };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--pr") args.pr = String(argv[++i] || "");
    else if (argv[i] === "--apps") args.apps = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (argv[i] === "--open") args.open = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.cmd === "ensure" && /^\d+$/.test(args.pr || "")) {
    try {
      return await ensure(args);
    } catch (error) {
      // A Stripe outage mustn't block every room01890 preview: run it without Stripe and say so.
      // A live key is still refused outright, before anything is written.
      if (/isn't test mode/.test(error.message)) throw error;
      console.log(`::warning::wl-events Stripe setup failed, the preview runs without Stripe: ${error.message}`);
      writeRootFile(qaEventsEnvPath(args.pr), envFileText({ pr: args.pr }));
      return null;
    }
  }
  if (args.cmd === "remove" && /^\d+$/.test(args.pr || "")) return remove(args);
  if (args.cmd === "sweep" && args.open) return sweep(args);
  throw new Error("usage: ensure --pr N --apps a,b | remove --pr N | sweep --open N,M");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((error) => {
    // Stripe errors carry no key; print the message only.
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
