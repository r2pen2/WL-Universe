// Rate limits count each visitor separately, behind Cloudflare → cloudflared → Traefik.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { useEnv } from "./helpers/setup.mjs";
import { listen } from "./helpers/http.mjs";
const require = createRequire(import.meta.url);

useEnv({ WL_EVENTS_CHECKOUT_RATE_LIMIT: "3" });
const app = require("../server.js");
const { addressKey } = require("../lib/visitor.js");

const CLOUDFLARED = "172.18.0.5";
let srv;
before(async () => {
  srv = await listen(app);
});
after(() => srv.close());

/** One checkout request (an empty body, so a 400) as it arrives here; `forwarded` is what the visitor sent. */
async function checkout(ip, { forwarded = "" } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (ip) {
    headers["CF-Connecting-IP"] = ip;
    headers["X-Forwarded-For"] = [forwarded, ip, CLOUDFLARED].filter(Boolean).join(", ");
  }
  const res = await fetch(`${srv.url}/v1/checkout`, { method: "POST", headers, body: "{}" });
  await res.arrayBuffer();
  return { status: res.status, remaining: Number(res.headers.get("ratelimit-remaining")) };
}

test("two visitors have separate checkout counters, and one visitor is still limited", async () => {
  for (const remaining of [2, 1, 0]) assert.deepEqual(await checkout("203.0.113.1"), { status: 400, remaining });
  assert.equal((await checkout("203.0.113.1")).status, 429);
  assert.deepEqual(await checkout("203.0.113.2"), { status: 400, remaining: 2 });
});

test("a spoofed X-Forwarded-For doesn't get a fresh counter", async () => {
  for (const [i, remaining] of [2, 1, 0].entries()) {
    assert.equal((await checkout("203.0.113.3", { forwarded: `198.51.100.${i}` })).remaining, remaining);
  }
  assert.equal((await checkout("203.0.113.3", { forwarded: "198.51.100.99" })).status, 429);
});

test("IPv6 addresses in one /64 share a counter; another /64 has its own", async () => {
  assert.equal((await checkout("2001:db8:1:2::1")).remaining, 2);
  assert.equal((await checkout("2001:DB8:1:2:aaaa:bbbb:cccc:dddd")).remaining, 1);
  assert.equal((await checkout("2001:db8:1:3::1")).remaining, 2);
});

test("without Cloudflare's header, requests are still served and limited by address", async () => {
  for (const remaining of [2, 1, 0]) assert.deepEqual(await checkout(null), { status: 400, remaining });
  assert.equal((await checkout(null)).status, 429);
});

test("addressKey: one key per IPv4 address or IPv6 /64, and nothing for a non-address", () => {
  assert.equal(addressKey("203.0.113.7"), "203.0.113.7");
  assert.equal(addressKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(addressKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(addressKey("2001:db8:0:0:1:2:3:4"), "2001:db8:0:0::/64");
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey("fe80::1%eth0"), "fe80:0:0:0::/64");
  for (const bad of ["", undefined, "not-an-ip", "203.0.113.1, 203.0.113.2"]) assert.equal(addressKey(bad), "");
});
