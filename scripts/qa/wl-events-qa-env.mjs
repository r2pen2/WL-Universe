#!/usr/bin/env node
/**
 * Stripe test-mode settings for a PR's wl-events preview (WL-33 task 6), from GitHub secrets, never by
 * hand on the host. Runs on the glados runner in qa-preview.yml (ensure) and qa-preview-cleanup.yml
 * (remove, sweep).
 *
 *   WL_EVENTS_STRIPE_SECRET_KEY=sk_test_... node scripts/qa/wl-events-qa-env.mjs ensure --pr 135 --apps room01890
 *   WL_EVENTS_STRIPE_SECRET_KEY=sk_test_... node scripts/qa/wl-events-qa-env.mjs remove --pr 135
 *   WL_EVENTS_STRIPE_SECRET_KEY=sk_test_... node scripts/qa/wl-events-qa-env.mjs sweep --open 135,140
 *
 * ensure:
 *  - finds or creates the sdet test connected account (tests/integration/lib/stripe.mjs);
 *  - creates the PR's Connect webhook endpoint https://pr-<n>-wl-events.joed.dev/v1/webhooks/stripe,
 *    or keeps it if this PR's env file already has its signing secret;
 *  - writes /opt/services/data/app-env/qa/pr-<n>/wl-events.env (root only), which the preview loads
 *    after the shared qa/wl-events.env (generate-compose). One file per PR, so previews of two PRs
 *    never share a webhook secret.
 * Nothing secret is printed. A live key is refused.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_BY_NAME, qaContainerName } from "./apps.mjs";
import {
  assertTestKey,
  createQaWebhookEndpoint,
  deleteWebhookEndpoint,
  ensureTestConnectedAccount,
  listQaWebhookEndpoints,
  qaWebhookUrl,
  stripeClient,
} from "../../tests/integration/lib/stripe.mjs";
import { parseEnvFile, qaEventsEnvPath, readHostFile } from "../../tests/integration/lib/target.mjs";

export const QA_PR_ENV_ROOT = "/opt/services/data/app-env/qa";
/** The site-mail QA preview's key (deploy/qa/env/site-mail.env.example); it never really sends. */
const QA_MAIL_KEY = "qa-not-for-production";

/** Whether this PR's preview includes wl-events (it changed, or a site that sells tickets did). */
export function needsWlEvents(apps) {
  return apps.some((a) => a === "wl-events" || APP_BY_NAME[a]?.events);
}

/** The per-PR env file's contents. */
export function envFileText({ pr, key, webhookSecret, endpointId, account }) {
  const lines = [
    `# Written by scripts/qa/wl-events-qa-env.mjs for PR #${pr}. Don't edit; the next deploy rewrites it.`,
    `WL_EVENTS_STRIPE_SECRET_KEY=${key || ""}`,
    `WL_EVENTS_STRIPE_WEBHOOK_SECRET=${webhookSecret || ""}`,
    `WL_EVENTS_STRIPE_WEBHOOK_ENDPOINT=${endpointId || ""}`,
    `WL_EVENTS_ACCOUNTS_JSON=${account ? JSON.stringify({ room01890: account }) : ""}`,
    // The PR's own site-mail preview, container to container on the proxy network.
    `SITE_MAIL_URL=http://${qaContainerName(pr, "site-mail")}:${APP_BY_NAME["site-mail"].port}`,
    `SITE_MAIL_API_KEY=${QA_MAIL_KEY}`,
  ];
  return `${lines.join("\n")}\n`;
}

function readExisting(pr) {
  try {
    return parseEnvFile(readHostFile(qaEventsEnvPath(pr)));
  } catch {
    return {};
  }
}

function writeRootFile(file, text) {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wl-events-qa-")), "env");
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    execFileSync("sudo", ["mkdir", "-p", path.dirname(file)]);
    execFileSync("sudo", ["chmod", "700", path.dirname(file)]);
    execFileSync("sudo", ["sh", "-c", 'umask 077; cat "$1" > "$2.new" && mv "$2.new" "$2"', "sh", tmp, file]);
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

export async function ensure({ pr, apps, key = process.env.WL_EVENTS_STRIPE_SECRET_KEY, log = console.log }) {
  if (!needsWlEvents(apps)) {
    log(`PR #${pr}: no wl-events in this preview; nothing to do`);
    return null;
  }
  const file = qaEventsEnvPath(pr);
  if (!key) {
    log("::warning::WL_EVENTS_STRIPE_SECRET_KEY is not set; the wl-events preview runs without Stripe (checkout answers 503)");
    writeRootFile(file, envFileText({ pr }));
    return { file, stripe: false };
  }
  assertTestKey(key); // a live key never reaches a preview
  const stripe = stripeClient(key);
  const account = await ensureTestConnectedAccount(stripe, "qa");
  log(`test connected account: ${account}`);

  const existing = readExisting(pr);
  const url = qaWebhookUrl(pr);
  const endpoints = (await listQaWebhookEndpoints(stripe)).filter((e) => e.url === url);
  let endpoint = endpoints.find((e) => e.id === existing.WL_EVENTS_STRIPE_WEBHOOK_ENDPOINT);
  let webhookSecret = endpoint && existing.WL_EVENTS_STRIPE_WEBHOOK_SECRET?.startsWith("whsec_") ? existing.WL_EVENTS_STRIPE_WEBHOOK_SECRET : null;
  // Stripe shows a signing secret only when the endpoint is created: without ours, start over.
  for (const e of endpoints) {
    if (webhookSecret && e.id === endpoint.id) continue;
    await deleteWebhookEndpoint(stripe, e.id);
    log(`deleted webhook endpoint ${e.id} (no stored secret)`);
  }
  if (!webhookSecret) {
    endpoint = await createQaWebhookEndpoint(stripe, pr);
    webhookSecret = endpoint.secret;
    log(`created webhook endpoint ${endpoint.id} → ${url}`);
  } else {
    log(`kept webhook endpoint ${endpoint.id} → ${url}`);
  }
  writeRootFile(file, envFileText({ pr, key, webhookSecret, endpointId: endpoint.id, account }));
  log(`wrote ${file} (Stripe test key, webhook secret, accounts map, site-mail preview)`);
  return { file, stripe: true, account, endpointId: endpoint.id };
}

/** Deletes the PR's webhook endpoints and env folder. Without a key, only the folder. */
export async function remove({ pr, key = process.env.WL_EVENTS_STRIPE_SECRET_KEY, log = console.log }) {
  if (key && assertTestKey(key)) {
    const stripe = stripeClient(key);
    for (const e of (await listQaWebhookEndpoints(stripe)).filter((x) => x.url === qaWebhookUrl(pr))) {
      await deleteWebhookEndpoint(stripe, e.id);
      log(`deleted webhook endpoint ${e.id} (PR #${pr})`);
    }
  } else {
    log("::warning::WL_EVENTS_STRIPE_SECRET_KEY is not set; the PR's Stripe webhook endpoint (if any) is left");
  }
  execFileSync("sudo", ["rm", "-rf", path.join(QA_PR_ENV_ROOT, `pr-${pr}`)]);
}

/** Removes endpoints and env folders of PRs that aren't open any more. */
export async function sweep({ open, key = process.env.WL_EVENTS_STRIPE_SECRET_KEY, log = console.log }) {
  const keep = new Set(open.map(String));
  if (key && assertTestKey(key)) {
    const stripe = stripeClient(key);
    for (const e of await listQaWebhookEndpoints(stripe)) {
      const n = /^https:\/\/pr-(\d+)-/.exec(e.url)[1];
      if (keep.has(n)) continue;
      await deleteWebhookEndpoint(stripe, e.id);
      log(`deleted stale webhook endpoint ${e.id} (PR #${n})`);
    }
  }
  execFileSync("bash", [
    "-c",
    `for d in ${QA_PR_ENV_ROOT}/pr-*; do [ -d "$d" ] || continue; n="\${d##*/pr-}"; ` +
      `case ",${[...keep].join(",")}," in *",$n,"*) ;; *) echo "removing stale $d"; sudo rm -rf "$d";; esac; done`,
  ], { stdio: "inherit" });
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
      // (A live key is still refused outright: assertTestKey throws before anything is written.)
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
