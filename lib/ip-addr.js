"use strict";
// IP-literal helpers shared by lib/client-ip.js (what every per-IP limiter keys on) and
// lib/safe-fetch.js (what a server-side fetch may connect to). Pure, no network.
//
// One parser, because both callers need the same answer to the same question — "what 128 bits is
// this IPv6 text?" — and string tests get it wrong: the URL parser rewrites [::ffff:127.0.0.1] to
// [::ffff:7f00:1], "::" can stand anywhere, groups carry leading zeros, case varies, a trailing
// dotted quad is legal. Comparing text let a hex-form mapped address past the SSRF guard and let one
// IPv6 subscriber mint a fresh limiter bucket per address.

const net = require("net");

// "[2001:db8::1]:443", "2001:db8::1%eth0", "1.2.3.4:5678" -> the bare address text. Zone ids are
// returned separately: they only ever appear on scoped (link-local) addresses.
function bareAddress(raw) {
  let s = String(raw == null ? "" : raw).trim();
  let m;
  if ((m = s.match(/^\[([^\]]+)\](?::\d{1,5})?$/))) s = m[1];
  else if ((m = s.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/))) s = m[1];
  let zone = "";
  const pct = s.indexOf("%");
  if (pct > 0 && s.indexOf(":") >= 0) { zone = s.slice(pct + 1); s = s.slice(0, pct); }
  return { addr: s, zone };
}

// IPv6 text -> 16 bytes, or null when it is not a valid IPv6 literal.
function v6Bytes(text) {
  let s = String(text || "").toLowerCase();
  if (net.isIP(s) !== 6) return null;
  const dotted = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const o = dotted.slice(2).map(Number);
    if (o.some((n) => n > 255)) return null;
    s = dotted[1] + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - left.length - right.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...left, ...new Array(halves.length === 2 ? fill : 0).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const b = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const v = parseInt(groups[i], 16);
    b[2 * i] = v >> 8; b[2 * i + 1] = v & 255;
  }
  return b;
}

const allZero = (b, from, to) => { for (let i = from; i < to; i++) if (b[i] !== 0) return false; return true; };
const v4At = (b, i) => `${b[i]}.${b[i + 1]}.${b[i + 2]}.${b[i + 3]}`;

// ::ffff:a.b.c.d — what a dual-stack socket reports for an IPv4 peer. -> "a.b.c.d" or null.
function mappedV4(b) {
  return b && allZero(b, 0, 10) && b[10] === 0xff && b[11] === 0xff ? v4At(b, 12) : null;
}

// The first 64 bits as four groups — the /64 a provider hands one subscriber.
function v6Prefix64(b) {
  const g = [];
  for (let i = 0; i < 8; i += 2) g.push(((b[i] << 8) | b[i + 1]).toString(16));
  return g.join(":");
}

// The first `bits` bits (1..128) as a key "g0:g1:…::/bits" — every bit past the prefix zeroed, the
// groups the prefix touches written out. Idempotent: the key's own address parses back to itself.
// lib/client-ip.js fairKey uses it for the aggregate a provider delegates to one customer (/56).
function v6PrefixKey(b, bits) {
  const n = Math.max(1, Math.min(128, Math.floor(Number(bits) || 64)));
  const m = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const keep = Math.max(0, Math.min(8, n - 8 * i));
    m[i] = keep === 8 ? b[i] : keep === 0 ? 0 : b[i] & ((0xff << (8 - keep)) & 0xff);
  }
  const g = [];
  for (let i = 0; i < Math.ceil(n / 16) * 2; i += 2) g.push(((m[i] << 8) | m[i + 1]).toString(16));
  return g.join(":") + (g.length < 8 ? "::" : "") + "/" + n;
}

module.exports = { bareAddress, v6Bytes, mappedV4, v6Prefix64, v6PrefixKey, allZero, v4At };
