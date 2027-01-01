// Who a request comes from, for the rate limits in server.js.
//
// The path is visitor → Cloudflare's edge → cloudflared → Traefik → here. `req.ip` (trust proxy 1) is the
// last X-Forwarded-For entry, which Traefik adds: cloudflared's address, the same for every visitor. So the
// key is CF-Connecting-IP, which Cloudflare's edge sets to the address that connected to it. A visitor can't
// choose it: Cloudflare refuses a request that already has the header (403, error 1000). X-Forwarded-For isn't
// used when it's there, because Cloudflare keeps whatever entries the visitor sent in it.
// Without the header (local stack, container to container) the key is req.ip, as before.
//
// This is for rate limits only, never for deciding who may do something: a caller that reaches Traefik
// without Cloudflare (the home network, another container) can send any CF-Connecting-IP.
const net = require("node:net");

/**
 * An address as a rate-limit key: IPv4 as it is, IPv6 as its /64, since one visitor usually has a whole
 * /64 to pick addresses from. (express-rate-limit has this built in from version 8; we're on 7.)
 * "" for anything that isn't an address.
 */
function addressKey(address) {
  const ip = String(address || "").trim().replace(/%.*$/, "");
  const version = net.isIP(ip);
  if (version !== 6) return version === 4 ? ip : "";
  // The URL parser writes every IPv6 address one way: lowercase hex, "::" for the longest run of zeros.
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    // An IPv4 address written as IPv6 (::ffff:203.0.113.7).
    return groups.slice(6).flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/** The rate-limit key for a request. */
function visitorKey(req) {
  return addressKey(req.get("cf-connecting-ip")) || addressKey(req.ip) || "unknown";
}

module.exports = { addressKey, visitorKey };
