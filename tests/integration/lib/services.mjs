/**
 * HTTP helpers for integration suites: plain requests to the deployed services, nothing else.
 */

/** { status, body } for a JSON (or empty) response. Never throws on an HTTP error status. */
export async function http(method, url, { body, headers = {}, raw } = {}) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined && !raw ? { "Content-Type": "application/json", ...headers } : headers,
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

/**
 * A site's client config for one service from its public /wl-config.js, e.g.
 * window.__WL_CMS__={url:"…",apiKey:"…",site:"…"}; → { url, apiKey, site }. The CMS key is public
 * by design (every visitor's browser gets it), so a test may use it like the site does.
 */
export function parseWlConfig(js, name) {
  const m = new RegExp(`__${name}__\\s*=\\s*\\{([^}]*)\\}`).exec(String(js));
  if (!m) return null;
  const out = {};
  for (const [, k, v] of m[1].matchAll(/["']?(\w+)["']?\s*:\s*["']([^"']*)["']/g)) out[k] = v;
  return out;
}

export async function fetchWlConfig(siteUrl, name) {
  const res = await http("GET", `${siteUrl}/wl-config.js`);
  if (res.status !== 200) throw new Error(`GET ${siteUrl}/wl-config.js answered ${res.status}`);
  const cfg = parseWlConfig(res.text, name);
  if (!cfg?.url) throw new Error(`${siteUrl}/wl-config.js has no __${name}__ config`);
  return cfg;
}
