"use strict";
// The client address every per-IP limiter keys on, decided by HOW the request reached us and never
// by a header the caller chose. One copy, used by server.js `clientIp` (every rateLimit bucket, the
// Helius proxy's usage attribution, the CUNA draw, the listing sweep cap) and by
// normie-quest/routes.js `clientIp` (the game's own throttle). Pure; scripts/sec-client-ip-test.cjs
// drives it directly and through a booted server.
//
// server.js stamps `req.cluckEdgeVerified` on every request BEFORE any limiter runs:
//
//   true   the X-Cluck-Edge-Auth secret matched: Cloudflare proxied this request, and Cloudflare
//          OVERWRITES CF-Connecting-IP with the visitor's address. Use it.
//
//   false  CF_ORIGIN_SECRET is set and the secret did not match: a direct-to-origin request. The
//          lockdown lets those through only on the hosts wired straight to Railway (the game
//          domain, the CUNA staking / lock domains), and on those every forwarded header the
//          client sent is its own choice — CF-Connecting-IP above all (SECURITY_SCAN_2026-12-22
//          G09: a fresh forged value per request bought a fresh bucket in every limiter, including
//          the 90/min Helius proxy cap). The one value the client cannot choose is the hop
//          Railway's edge APPENDS to X-Forwarded-For: the LAST hop, the address that opened the
//          connection to Railway. A client can prepend fake hops; it cannot replace the last one.
//          (History shows Railway appends it: before Cloudflare the last hop was the visitor, and
//          once Cloudflare went in front it became Cloudflare's edge address — the reason this
//          file prefers CF-Connecting-IP for edge traffic at all. docs/HANDOFF_2026-07-27.md.)
//          NOT the socket address: on Railway that is Railway's own proxy, the same for every
//          visitor, so keying on it would put every direct visitor of a host into ONE bucket and
//          rate-limit the whole game / staking page as a single client. It is only the last resort
//          when there is no forwarded header at all (a local boot, a probe).
//          ⚠️ If a partner host is ever put behind a CDN of its own, the last hop becomes that CDN's
//          shared edge address. The fix then is our Cloudflare rule on that host (the edge header
//          makes this request `true`), not a header this branch starts believing.
//
//   null   CF_ORIGIN_SECRET is unset (dev, CI, a staging box with no Cloudflare rule): there is
//          nothing to verify against, so the pre-lockdown behaviour stays exactly as it was.
//
// Never `req.ip`: with `trust proxy: true` that is the LEFT-most X-Forwarded-For entry, which the
// client writes (docs/HANDOFF_2026-07-27.md — every limiter was spoofable that way once).
//
// The address is then turned into a KEY (clientKey), once, here, for every limiter at once:
//   · IPv4 stays per address.
//   · IPv6 is grouped by its /64. One subscriber is normally handed at least a /64 (RFC 6177), so
//     keying on the full /128 gave a single connection 2^64 fresh buckets — one per request, in every
//     limiter, the Helius proxy's per-client shares included (SECURITY_SCAN_2026-12-22 G10 review).
//   · IPv4-mapped IPv6 (::ffff:a.b.c.d, in either the dotted or the hex form) is the IPv4 address.
//   · Anything that is not an IP literal ("unknown", a probe) stays as given, bounded.
// The key is idempotent: a /64 key passed back in maps to itself.
//
// fairKey(raw, v6Bits) is a COARSER key for the few places where one delegation must count as one
// client even though it holds many /64s — the Helius proxy's fair share of its shared rates and its
// per-client floor (lib/helius-proxy-guard.js, R3-PX-03: 80 /64s inside one /56 each took a fair
// share). IPv4 stays per address; IPv6 is grouped by its first `v6Bits` bits (/56 by default — the
// usual residential delegation, RFC 6177); a /64 client key passed in is grouped the same way. Every
// per-client CAP keeps clientKey: aggregating a cap would let one device lock its neighbours out.

const { bareAddress, v6Bytes, mappedV4, v6Prefix64, v6PrefixKey } = require("./ip-addr");
const net = require("net");

const MAX_LEN = 64;   // an IPv6 literal is at most 45 characters; anything longer is not an address

function header(req, name) {
  const v = req && req.headers ? req.headers[name] : undefined;
  return String(Array.isArray(v) ? v.join(",") : (v || "")).trim();
}

// The hop the edge in front of us appended — the last X-Forwarded-For entry.
function lastForwardedHop(req) {
  const hops = header(req, "x-forwarded-for").split(",").map((s) => s.trim()).filter(Boolean);
  return hops.length ? hops[hops.length - 1] : "";
}

function socketAddress(req) {
  const s = (req && (req.socket || req.connection)) || null;
  return String((s && s.remoteAddress) || "");
}

// An address -> the limiter key (see the header). Pure.
function clientKey(raw) {
  const s = String(raw == null ? "" : raw).trim().slice(0, MAX_LEN);
  const { addr } = bareAddress(s);
  const fam = net.isIP(addr);
  if (fam === 4) return addr;
  if (fam === 6) {
    const b = v6Bytes(addr);
    if (!b) return s;
    return mappedV4(b) || v6Prefix64(b) + "::/64";
  }
  return s;
}

// An address (or a clientKey) -> the aggregate key described in the header. Pure, idempotent.
// v6Bits is clamped to 16..64: a /64 client key cannot be split finer than its own /64.
const FAIR_V6_BITS = 56;
function fairKey(raw, v6Bits = FAIR_V6_BITS) {
  const k = clientKey(raw);
  const m = /^([0-9a-f:]+)\/(\d{1,3})$/i.exec(k);
  if (!m) return k;                              // IPv4, mapped IPv4, or not an address
  const b = v6Bytes(m[1]);
  if (!b) return k;
  const want = Math.max(16, Math.min(64, Math.floor(Number(v6Bits) || FAIR_V6_BITS)));
  return v6PrefixKey(b, Math.min(want, Number(m[2])));
}

// The raw address the request came from, by the rules above (no grouping).
function clientAddressFrom(req) {
  const verified = req ? req.cluckEdgeVerified : null;
  let ip;
  if (verified === true) ip = header(req, "cf-connecting-ip") || lastForwardedHop(req) || socketAddress(req);
  else if (verified === false) ip = lastForwardedHop(req) || socketAddress(req);
  else ip = header(req, "cf-connecting-ip") || lastForwardedHop(req) || String((req && req.ip) || "");
  return String(ip || "unknown").slice(0, MAX_LEN);
}

// What every limiter keys on: the request's address, as a client key.
function clientIpFrom(req) {
  return clientKey(clientAddressFrom(req)).slice(0, MAX_LEN) || "unknown";
}

module.exports = { clientIpFrom, clientKey, fairKey, FAIR_V6_BITS, clientAddressFrom, lastForwardedHop, socketAddress };
