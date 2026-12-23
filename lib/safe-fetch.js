"use strict";
// Server-side fetches of URLs a stranger can influence.
//
// The token tools read a token's metadata JSON, and the URL comes either from the chain or from
// the caller (a working gateway, when the one on-chain is throttled). Either way it is not ours,
// and a server fetching an arbitrary URL is a door into whatever the server can reach that the
// internet cannot: the Railway private network, cloud metadata at 169.254.169.254, localhost.
//
// Two things make this harder than a hostname blocklist:
//   1. DNS. "evil.example.com" is a public name that can resolve to 127.0.0.1. So the ADDRESSES
//      have to be checked, not the name — and every address it resolves to, not just the first.
//   2. Redirects. A public URL that 302s to http://169.254.169.254/ passes a check done only on
//      the original URL. So redirects are followed MANUALLY, re-validating every hop.
//
// There is a residual DNS-rebinding window between the lookup and the connection. Closing it
// needs a custom agent that pins the resolved address; that is worth doing if this ever fetches
// something sensitive, but the payload here is a public token's metadata and the practical
// exposure is a blind request, so the cost/benefit doesn't justify it yet.

const dns = require("dns").promises;
const net = require("net");
const { bareAddress, v6Bytes, mappedV4, allZero, v4At } = require("./ip-addr");

const MAX_REDIRECTS = 4;

// v4 ranges that must never be reachable, as [firstOctet, test] pairs kept explicit rather than
// clever — a CIDR one-liner here would be harder to audit than the list it replaces.
function isPrivateV4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;  // unparseable → refuse
  const [a, b] = p;
  if (a === 0) return true;                        // "this network"
  if (a === 10) return true;                       // RFC1918
  if (a === 127) return true;                      // loopback
  if (a === 169 && b === 254) return true;         // link-local — cloud metadata lives here
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true;         // RFC1918
  if (a === 192 && b === 0) return true;           // IETF protocol assignments (incl. 192.0.0.0/24)
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true;                       // multicast + reserved + broadcast
  return false;
}

// Pure-IPv6 ranges that are never the public internet. A BlockList, not string prefixes: "fe80"
// as a prefix missed fe90::–febf:: (all link-local), and text tests miss every non-canonical form.
const V6_NON_PUBLIC = new net.BlockList();
for (const [net6, bits] of [
  ["fe80::", 10],        // link-local
  ["fec0::", 10],        // site-local (deprecated)
  ["fc00::", 7],         // unique-local
  ["ff00::", 8],         // multicast
  ["100::", 64],         // discard-only
  ["2001:db8::", 32],    // documentation
  ["2001::", 32],        // Teredo — carries an obfuscated IPv4 server/client inside; refused outright
  ["64:ff9b:1::", 48],   // local-use NAT64 (RFC 8215) — translates into the operator's own v4 space
  ["::ffff:0:0:0", 96],  // IPv4-translated (RFC 2765)
]) V6_NON_PUBLIC.addSubnet(net6, bits, "ipv6");

// Classify IPv6 by its BYTES (lib/ip-addr.js), never its text: the URL parser rewrites
// [::ffff:127.0.0.1] to [::ffff:7f00:1], so a dotted-quad regex let the hex form of a mapped
// loopback or metadata address straight through. Every form that embeds an IPv4 address is
// classified by the address inside it (SECURITY_SCAN_2026-12-22 review: mapped, compatible, NAT64
// and 6to4 literals reached 127.0.0.1 / 169.254.169.254 / RFC1918).
function isPrivateV6(ip) {
  const { addr, zone } = bareAddress(ip);
  if (zone) return true;                                     // a zone id only ever scopes a link-local address
  const b = v6Bytes(addr);
  if (!b) return true;                                       // unparseable → refuse rather than guess
  const mapped = mappedV4(b);                                // ::ffff:0:0/96 IPv4-mapped
  if (mapped) return isPrivateV4(mapped);
  if (allZero(b, 0, 12)) return true;                        // ::/96 — unspecified, loopback, and the deprecated
                                                             // IPv4-compatible form: nothing public lives here
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && allZero(b, 4, 12))
    return isPrivateV4(v4At(b, 12));                         // 64:ff9b::/96 NAT64 well-known prefix
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateV4(v4At(b, 2));   // 2002::/16 6to4
  return V6_NON_PUBLIC.check(addr, "ipv6");
}

function isPrivateAddress(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateV4(ip);
  if (v === 6) return isPrivateV6(ip);
  return true;   // not an IP at all → refuse rather than guess
}

// Names that never belong to the public internet, whatever DNS happens to say today.
function isBlockedHostname(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".home.arpa")) return true;
  if (h.endsWith(".localdomain")) return true;
  return false;
}

async function assertPublicHttpsUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch (_) { throw new Error("not a valid URL"); }
  // https only. Plain http would also expose the fetch to network-level tampering, and every
  // gateway worth reading serves https.
  if (u.protocol !== "https:") throw new Error(`refusing a non-https URL (${u.protocol}//…)`);
  if (u.username || u.password) throw new Error("refusing a URL with embedded credentials");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isBlockedHostname(host)) throw new Error(`refusing a non-public hostname (${host})`);

  // An IP literal skips DNS entirely — check it directly.
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error(`refusing a private address (${host})`);
    return u;
  }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true, verbatim: true }); }
  catch (_) { throw new Error(`could not resolve ${host}`); }
  if (!addrs.length) throw new Error(`${host} resolved to nothing`);
  // EVERY address, not just the first: a name that resolves to one public and one private address
  // would otherwise pass and then connect to whichever the stack picks.
  for (const a of addrs) {
    if (isPrivateAddress(a.address)) throw new Error(`${host} resolves to a private address (${a.address})`);
  }
  return u;
}

// fetch() with the guard applied to the original URL and to every redirect hop.
async function safeFetch(rawUrl, opts = {}) {
  let url = String(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHttpsUrl(url);
    const r = await fetch(url, { ...opts, redirect: "manual" });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      if (!loc) return r;                       // a redirect with nowhere to go — hand it back as-is
      url = new URL(loc, url).toString();       // relative Location is legal
      continue;
    }
    return r;
  }
  throw new Error(`too many redirects (>${MAX_REDIRECTS})`);
}

module.exports = { assertPublicHttpsUrl, safeFetch, isPrivateAddress, isBlockedHostname, MAX_REDIRECTS };
