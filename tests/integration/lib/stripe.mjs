/**
 * Stripe helpers for integration tests and the QA deploy (WL-33). Plain fetch, no SDK, so the QA
 * deploy step can use them on the runner without `npm ci`.
 *
 * Test-mode keys only (R2.2): every entry point refuses anything but sk_test_ / rk_test_, and no
 * error message ever contains the key.
 */
import { createHmac } from "node:crypto";

/** Same version wl-events pins (packages/wl-events/lib/stripe-client.js). */
export const STRIPE_API_VERSION = "2024-06-20";
const API = "https://api.stripe.com/v1";

export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
];

export function isTestKey(key) {
  return typeof key === "string" && /^(sk|rk)_test_[A-Za-z0-9]+$/.test(key);
}

/** Throws unless `key` is a Stripe test-mode key. */
export function assertTestKey(key) {
  if (!key) throw new Error("No Stripe key: set WL_EVENTS_STRIPE_SECRET_KEY to a test-mode key");
  if (!isTestKey(key)) throw new Error("Refusing to use a Stripe key that isn't test mode (sk_test_ / rk_test_ only)");
  return key;
}

/** Stripe's form encoding: nested objects as a[b][c], arrays as a[0]. */
export function formEncode(obj, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (typeof item === "object" ? formEncode(item, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(item))));
    else if (typeof v === "object") formEncode(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

export class StripeError extends Error {
  constructor(status, body) {
    super(`Stripe ${status}: ${body?.error?.message || "request failed"}`);
    this.status = status;
    this.code = body?.error?.code;
    this.type = body?.error?.type;
  }
}

/**
 * A minimal client: stripe.request(method, path, params, { account }) → parsed JSON.
 * `account` sends Stripe-Account (a call on the connected account).
 */
export function stripeClient(key, { fetchImpl = fetch } = {}) {
  assertTestKey(key);
  async function request(method, path, params = {}, { account, idempotencyKey } = {}) {
    const headers = {
      Authorization: `Bearer ${key}`,
      "Stripe-Version": STRIPE_API_VERSION,
    };
    if (account) headers["Stripe-Account"] = account;
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    let url = `${API}${path}`;
    let body;
    const form = formEncode(params);
    if (method === "GET" || method === "DELETE") {
      const qs = form.toString();
      if (qs) url += `?${qs}`;
    } else {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = form.toString();
    }
    const res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(30000) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new StripeError(res.status, json);
    return json;
  }
  /** Every item of a list endpoint. */
  async function list(path, params = {}, opts = {}) {
    const items = [];
    let starting_after;
    for (;;) {
      const page = await request("GET", path, { limit: 100, ...params, starting_after }, opts);
      items.push(...page.data);
      if (!page.has_more || !page.data.length) return items;
      starting_after = page.data[page.data.length - 1].id;
    }
  }
  return { request, list };
}

// --- the test connected account --------------------------------------------------------------

/**
 * Account parameters for a test connected account that can take charges straight away, with no
 * onboarding. Checked against docs.stripe.com on 2026-12-04:
 * - controller: requirement_collection=application needs losses.payments=application,
 *   fees.payer=application and stripe_dashboard.type=none (connect/migrate-to-controller-properties,
 *   "Unsupported configurations"); capabilities are required with dashboard none (api/accounts/create).
 * - test values (connect/testing, Accounts v1): dob 1901-01-01, address line1 address_full_match,
 *   id_number 222222222 (immediate match), phone 0000000000, url https://accessible.stripe.com,
 *   US bank routing 110000000 / account 000123456789.
 * Only for tests: real site owners (Heidi) stay Standard accounts that Stripe onboards.
 */
export function testAccountParams(envName, { now = Date.now() } = {}) {
  return {
    country: "US",
    email: `integration+${envName}@example.com`,
    business_type: "individual",
    controller: {
      fees: { payer: "application" },
      losses: { payments: "application" },
      requirement_collection: "application",
      stripe_dashboard: { type: "none" },
    },
    capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    business_profile: {
      mcc: "7922", // theatrical producers and ticket agencies
      url: "https://accessible.stripe.com",
      name: "WL integration tests",
      product_description: "Test event tickets (WL integration tests)",
    },
    individual: {
      first_name: "Integration",
      last_name: "Test",
      email: `integration+${envName}@example.com`,
      phone: "0000000000",
      dob: { day: 1, month: 1, year: 1901 },
      address: { line1: "address_full_match", city: "Boston", state: "MA", postal_code: "02110", country: "US" },
      id_number: "222222222",
    },
    external_account: {
      object: "bank_account",
      country: "US",
      currency: "usd",
      account_holder_name: "Integration Test",
      account_holder_type: "individual",
      routing_number: "110000000",
      account_number: "000123456789",
    },
    tos_acceptance: { date: Math.floor(now / 1000), ip: "127.0.0.1" },
    metadata: { sdet: "true", sdet_env: envName, purpose: "WL integration tests (WL-33)" },
  };
}

/**
 * The test connected account for `envName` (one per environment, metadata.sdet=true): found if it
 * exists, created otherwise. Waits until it can take charges. Returns its acct_ id.
 */
export async function ensureTestConnectedAccount(stripe, envName = "qa", { waitMs = 90000, sleep = defaultSleep } = {}) {
  if (!/^[a-z0-9-]+$/.test(envName)) throw new Error("envName: lowercase letters, digits and dashes only");
  const all = await stripe.list("/accounts");
  const mine = all.filter((a) => a.metadata?.sdet === "true" && a.metadata?.sdet_env === envName);
  let account = mine.find((a) => a.charges_enabled) || mine[0];
  if (!account) {
    // No idempotency key: tos_acceptance.date changes every call, and Stripe rejects a reused key
    // with different parameters. Two runs racing here at worst make a spare account, never a wrong one.
    account = await stripe.request("POST", "/accounts", testAccountParams(envName));
  }
  const deadline = Date.now() + waitMs;
  while (!account.charges_enabled) {
    if (Date.now() > deadline) {
      const due = account.requirements?.currently_due || [];
      throw new Error(`Test connected account ${account.id} can't take charges yet (currently due: ${due.join(", ") || "none"}; disabled: ${account.requirements?.disabled_reason || "?"})`);
    }
    await sleep(3000);
    account = await stripe.request("GET", `/accounts/${account.id}`);
  }
  return account.id;
}

// --- checkout sessions and webhooks ------------------------------------------------------------

/** Expires an open Checkout Session on the connected account; Stripe then sends checkout.session.expired. */
export async function expireSession(stripe, sessionId, account) {
  return stripe.request("POST", `/checkout/sessions/${sessionId}/expire`, {}, { account });
}

export async function getSession(stripe, sessionId, account) {
  return stripe.request("GET", `/checkout/sessions/${sessionId}`, {}, { account });
}

/** The real event of `type` for this Checkout Session on the connected account, or null. */
export async function findSessionEvent(stripe, { type, sessionId, account }) {
  const page = await stripe.request("GET", "/events", { type, limit: 100 }, { account });
  return page.data.find((e) => e.data?.object?.id === sessionId) || null;
}

/** A Stripe-Signature header for `payload` (a string), as Stripe signs webhooks (v1 scheme). */
export function signPayload(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {
  if (!secret || !String(secret).startsWith("whsec_")) throw new Error("A webhook signing secret (whsec_) is needed to sign events");
  const sig = createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

/**
 * Re-sends a real event to a webhook URL, signed with the endpoint's secret, as Stripe would
 * redeliver it. Connect deliveries carry `account`; an event read through the API may not, so it's
 * set from `account`. Returns { status, body }.
 */
export async function replayEvent(event, { secret, url, account, fetchImpl = fetch }) {
  const delivered = account && !event.account ? { ...event, account } : event;
  const payload = JSON.stringify(delivered);
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": signPayload(payload, secret) },
    body: payload,
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

/** Fetches event `eventId` from the connected account and replays it (see replayEvent). */
export async function replayEventById(stripe, eventId, { secret, url, account }) {
  const event = await stripe.request("GET", `/events/${eventId}`, {}, { account });
  return replayEvent(event, { secret, url, account });
}

// --- per-PR webhook endpoints (QA deploy and cleanup) ------------------------------------------

export function qaWebhookUrl(pr) {
  return `https://pr-${pr}-wl-events.joed.dev/v1/webhooks/stripe`;
}

/** Connect webhook endpoints the QA deploy created (any PR). */
export async function listQaWebhookEndpoints(stripe) {
  const all = await stripe.list("/webhook_endpoints");
  return all.filter((e) => /^https:\/\/pr-\d+-wl-events\.joed\.dev\/v1\/webhooks\/stripe$/.test(e.url));
}

/** Creates the PR's Connect webhook endpoint. The result's `secret` is only returned here. */
export async function createQaWebhookEndpoint(stripe, pr) {
  return stripe.request("POST", "/webhook_endpoints", {
    url: qaWebhookUrl(pr),
    enabled_events: WEBHOOK_EVENTS,
    connect: true,
    api_version: STRIPE_API_VERSION,
    description: `wl-events QA preview, PR #${pr} (deleted when the PR closes)`,
    metadata: { sdet: "true", pr: String(pr) },
  });
}

export async function deleteWebhookEndpoint(stripe, id) {
  return stripe.request("DELETE", `/webhook_endpoints/${id}`);
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
