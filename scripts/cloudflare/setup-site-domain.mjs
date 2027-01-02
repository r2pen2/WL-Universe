#!/usr/bin/env node
/**
 * Puts a client's own domain on Cloudflare and routes it to the stack (WL-26). Idempotent: safe to re-run,
 * e.g. once the registrar's nameservers have switched to Cloudflare.
 *
 *   1. Zone: finds <domain> in the account, or creates it (full setup) and prints its nameservers.
 *   2. DNS: <domain> and www.<domain> → <tunnel>.cfargotunnel.com (proxied CNAMEs).
 *   3. Tunnel: ingress rules for both hostnames → http://traefik:80, before the catch-all.
 *   4. Email Routing (optional, when FORWARD_TO is set): enable it, add FORWARD_TO as a destination
 *      (Cloudflare emails it a verification link), and forward <forward_from>@<domain> to it.
 *
 * Runs in GitHub Actions (cloudflare-site-domain.yml) with the repo's CLOUDFLARE_API_TOKEN secret: the token
 * can't be read locally. When a step fails for lack of a permission it says which permission to add.
 *
 * Env: CLOUDFLARE_API_TOKEN (required), DOMAIN (required), FORWARD_FROM (default "info"), FORWARD_TO (optional,
 *      never printed), DRY_RUN=1, CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_TUNNEL_ID (default: the glados tunnel).
 */

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || "17b93accf9a1b21bed639fe9c60a37e4";
const TUNNEL_ID = process.env.CLOUDFLARE_TUNNEL_ID || "8288c8be-e08a-4f20-accb-48730959bb41";
const SERVICE = "http://traefik:80";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const DOMAIN = (process.env.DOMAIN || "").trim().toLowerCase();
const FORWARD_FROM = (process.env.FORWARD_FROM || "info").trim();
const FORWARD_TO = (process.env.FORWARD_TO || "").trim();
const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";

const NEEDS = {
  zoneCreate: "Zone · Zone · Edit (zone resources: all zones in the account)",
  dns: "Zone · DNS · Edit (zone resources must include this zone)",
  tunnel: "Account · Cloudflare Tunnel · Edit",
  routingEnable: "Zone · Zone Settings · Edit",
  routing: "Zone · Email Routing Rules · Edit",
  addresses: "Account · Email Routing Addresses · Edit",
};

async function cf(method, path, body, need) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const msg = (json.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${res.status}`;
    const hint = res.status === 403 || /auth|permission/i.test(msg) ? ` → the token needs: ${need}` : "";
    throw new Error(`${method} ${FORWARD_TO ? path.split(FORWARD_TO).join("<forward-to>") : path} failed (${msg})${hint}`);
  }
  return json.result;
}

function write(label, fn) {
  if (DRY_RUN) {
    console.log(`[dry run] would ${label}`);
    return null;
  }
  return fn();
}

async function ensureZone() {
  const found = await cf("GET", `/zones?name=${DOMAIN}&account.id=${ACCOUNT_ID}`, null, NEEDS.dns);
  let zone = found[0];
  if (!zone) {
    zone = await write(`create zone ${DOMAIN}`, () =>
      cf("POST", "/zones", { name: DOMAIN, account: { id: ACCOUNT_ID }, type: "full", jump_start: false }, NEEDS.zoneCreate),
    );
    if (!zone) return null;
    console.log(`Created zone ${DOMAIN}.`);
  }
  console.log(`Zone ${DOMAIN}: status ${zone.status}.`);
  console.log(`::notice title=Nameservers for ${DOMAIN}::${(zone.name_servers || []).join(", ")} (set these at the registrar)`);
  return zone;
}

async function ensureCname(zoneId, name) {
  const target = `${TUNNEL_ID}.cfargotunnel.com`;
  const existing = await cf("GET", `/zones/${zoneId}/dns_records?name=${name}`, null, NEEDS.dns);
  const same = existing.find((r) => r.type === "CNAME" && r.content === target && r.proxied);
  if (same) return console.log(`DNS ok: ${name} → tunnel`);
  for (const r of existing.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type))) {
    await write(`delete ${r.type} ${name} → ${r.content}`, () => cf("DELETE", `/zones/${zoneId}/dns_records/${r.id}`, null, NEEDS.dns));
    console.log(`Removed ${r.type} ${name} → ${r.content}`);
  }
  await write(`create CNAME ${name} → tunnel`, () =>
    cf("POST", `/zones/${zoneId}/dns_records`, { type: "CNAME", name, content: target, proxied: true, ttl: 1 }, NEEDS.dns),
  );
  console.log(`DNS: ${name} → tunnel`);
}

async function ensureIngress(hostnames) {
  const path = `/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/configurations`;
  const { config = {} } = await cf("GET", path, null, NEEDS.tunnel);
  const ingress = Array.isArray(config.ingress) ? config.ingress.slice() : [];
  let changed = false;
  for (const hostname of hostnames) {
    if (ingress.some((r) => r.hostname === hostname)) {
      console.log(`Tunnel ok: ${hostname}`);
      continue;
    }
    const catchAll = ingress.findIndex((r) => !r.hostname);
    ingress.splice(catchAll === -1 ? ingress.length : catchAll, 0, { hostname, service: SERVICE });
    changed = true;
    console.log(`Tunnel: + ${hostname} → ${SERVICE}`);
  }
  if (changed) await write("update tunnel ingress", () => cf("PUT", path, { config: { ...config, ingress } }, NEEDS.tunnel));
}

async function ensureEmailRouting(zoneId) {
  if (!FORWARD_TO) return console.log("Email Routing: skipped (no FORWARD_TO).");
  const from = `${FORWARD_FROM}@${DOMAIN}`;
  // Adds and locks the MX and SPF records. A failure here is reported after the other steps have run, so
  // one run names every permission the token is missing.
  let enableError = null;
  try {
    await write("enable Email Routing", () => cf("POST", `/zones/${zoneId}/email/routing/dns`, { name: DOMAIN }, NEEDS.routingEnable));
    console.log("Email Routing: enabled (MX and SPF records)");
  } catch (error) {
    enableError = error;
    console.log(`::error::${error.message}`);
  }
  await ensureForwardingRule(zoneId, from);
  if (enableError) throw enableError;
}

async function ensureForwardingRule(zoneId, from) {
  const addresses = await cf("GET", `/accounts/${ACCOUNT_ID}/email/routing/addresses?per_page=50`, null, NEEDS.addresses);
  const dest = addresses.find((a) => a.email.toLowerCase() === FORWARD_TO.toLowerCase());
  if (!dest) {
    await write("add the forwarding destination", () =>
      cf("POST", `/accounts/${ACCOUNT_ID}/email/routing/addresses`, { email: FORWARD_TO }, NEEDS.addresses),
    );
    console.log("::notice title=Email Routing::Destination added. Cloudflare emailed it a verification link; it must be clicked before mail forwards.");
  } else {
    console.log(`Email Routing destination: ${dest.verified ? "verified" : "NOT verified yet (click the link Cloudflare emailed)"}`);
  }
  const rules = await cf("GET", `/zones/${zoneId}/email/routing/rules?per_page=50`, null, NEEDS.routing);
  const has = rules.some((r) => (r.matchers || []).some((m) => m.field === "to" && m.value === from));
  if (has) return console.log(`Email Routing rule ok: ${from}`);
  await write(`forward ${from}`, () =>
    cf("POST", `/zones/${zoneId}/email/routing/rules`, {
      name: `Forward ${from}`,
      enabled: true,
      matchers: [{ type: "literal", field: "to", value: from }],
      actions: [{ type: "forward", value: [FORWARD_TO] }],
    }, NEEDS.routing),
  );
  console.log(`Email Routing: ${from} → destination`);
}

async function main() {
  if (!TOKEN) throw new Error("CLOUDFLARE_API_TOKEN is not set");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(DOMAIN)) throw new Error(`DOMAIN is missing or invalid: "${DOMAIN}"`);
  const zone = await ensureZone();
  const hostnames = [DOMAIN, `www.${DOMAIN}`];
  if (zone) for (const h of hostnames) await ensureCname(zone.id, h);
  await ensureIngress(hostnames);
  if (zone) await ensureEmailRouting(zone.id);
  console.log("Done.");
}

main().catch((error) => {
  console.error(`::error::${error.message}`);
  process.exit(1);
});
