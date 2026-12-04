/**
 * What an integration run tests (WL-33): read from the SDET_* env that r2pen2/sdet's integration.yml
 * sets, plus a cleanup stack that always runs.
 *
 *   SDET_TARGET   pr | prod
 *   SDET_PR       the PR number (pr only)
 *   SDET_URLS     {app: url} (an array of {app, url} is accepted too)
 *   SDET_RUN_ID   sdet-<run_id>-<attempt>; unique per run, used in titles, emails and metadata
 *
 * Suites talk to the deployed services over HTTP only: no browser, no host files or secrets. On
 * `pr` the services themselves write to the PR's qa-pr-<n>- collections.
 */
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
