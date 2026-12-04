/**
 * What an integration run tests (WL-33): read from the SDET_* env that r2pen2/sdet's integration.yml
 * sets, plus a cleanup stack that always runs.
 *
 *   SDET_TARGET   pr | prod
 *   SDET_PR       the PR number (pr only)
 *   SDET_URLS     {app: url} (an array of {app, url} is accepted too)
 *   SDET_RUN_ID   sdet-<run_id>-<attempt>; unique per run, used in titles, emails and metadata
 *
 * On `pr`, every Firestore write goes to the PR's qa-pr-<n>- collections (R3.1).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { randomBytes } from "node:crypto";

const QA_DOMAIN = "joed.dev";

/** Parses SDET_URLS into {app: url}. */
export function parseUrls(raw) {
  if (!raw || !String(raw).trim()) return {};
  const parsed = JSON.parse(raw);
  const out = {};
  if (Array.isArray(parsed)) {
    for (const d of parsed) if (d && d.app && d.url) out[d.app] = String(d.url).replace(/\/$/, "");
  } else if (parsed && typeof parsed === "object") {
    for (const [app, url] of Object.entries(parsed)) if (url) out[app] = String(url).replace(/\/$/, "");
  }
  return out;
}

/**
 * { kind, pr, urls, runId, prefix, configured }. `configured` is false when SDET_TARGET is unset
 * (a plain local `node --test`), so suites can skip instead of failing.
 */
export function target(env = process.env) {
  const raw = String(env.SDET_TARGET || "").trim();
  if (!raw) {
    return { kind: null, pr: null, urls: {}, runId: localRunId(), prefix: "", configured: false };
  }
  if (raw !== "pr" && raw !== "prod") throw new Error(`SDET_TARGET must be "pr" or "prod", not "${raw}"`);
  let pr = null;
  if (raw === "pr") {
    pr = String(env.SDET_PR || "").trim();
    if (!/^\d+$/.test(pr)) throw new Error("SDET_TARGET=pr needs SDET_PR, a PR number");
  }
  const urls = parseUrls(env.SDET_URLS);
  return {
    kind: raw,
    pr,
    urls,
    runId: String(env.SDET_RUN_ID || "").trim() || localRunId(),
    prefix: raw === "pr" ? `qa-pr-${pr}-` : "",
    configured: true,
  };
}

function localRunId() {
  return `local-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

/** The deployed URL of `app`: from SDET_URLS, else the PR's preview host, else prod. */
export function appUrl(t, app) {
  if (t.urls[app]) return t.urls[app];
  if (t.kind === "pr") return `https://pr-${t.pr}-${app}.${QA_DOMAIN}`;
  return `https://${app}.${QA_DOMAIN}`;
}

// --- cleanup -----------------------------------------------------------------------------------

const stack = [];

/** Registers cleanup work. It runs in reverse order in runDeferred(), even when a test failed. */
export function defer(label, fn) {
  if (typeof label === "function") [label, fn] = ["cleanup", label];
  stack.push({ label, fn });
}

/** Runs every deferred function (last first). Never throws; returns the failures. */
export async function runDeferred(log = console.error) {
  const failures = [];
  while (stack.length) {
    const { label, fn } = stack.pop();
    try {
      await fn();
    } catch (error) {
      failures.push({ label, error });
      log(`cleanup "${label}" failed: ${error.message}`);
    }
  }
  return failures;
}

// --- values that only exist on the runner host ------------------------------------------------

/** The per-PR wl-events QA env file the QA deploy writes (scripts/qa/wl-events-qa-env.mjs). */
export function qaEventsEnvPath(pr) {
  return `/opt/services/data/app-env/qa/pr-${pr}/wl-events.env`;
}

/** Reads a root-only file on the runner (directly, else `sudo -n cat`). Never logs its content. */
export function readHostFile(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
  }
  return execFileSync("sudo", ["-n", "cat", file], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/** KEY=value lines → object (no quoting rules; our env files don't quote). */
export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/**
 * A setting the suite needs (a Stripe key, the webhook secret): from the process env if the caller
 * set it, else, on `pr`, from the PR's wl-events QA env file on the runner. Returns "" if neither.
 * The sdet contract passes no secrets as env, so on the glados runner the file is the source.
 */
export function setting(t, name, env = process.env) {
  if (env[name]) return env[name];
  if (t.kind !== "pr") return "";
  try {
    return parseEnvFile(readHostFile(qaEventsEnvPath(t.pr)))[name] || "";
  } catch {
    return "";
  }
}
