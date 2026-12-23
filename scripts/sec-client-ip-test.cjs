#!/usr/bin/env node
"use strict";
// SECURITY_SCAN_2026-12-22 G09 (P1-009 / P1-014 / P1-017 / P1-019): every per-IP limiter keyed on
// CF-Connecting-IP UNCONDITIONALLY. The origin lockdown lets direct-to-Railway requests through on
// the game and CUNA staking hosts (they are wired straight to Railway, no Cloudflare in front), and
// on those a fresh forged CF-Connecting-IP per request bought a fresh bucket in every limiter — the
// 90/min Helius proxy cap, the global /api cap, the CUNA draw caps.
//
// The fix (lib/client-ip.js) trusts CF-Connecting-IP only on edge-VERIFIED requests and keys a
// direct request on the last X-Forwarded-For hop, the one Railway's edge appends. Two failure modes
// are pinned here, because the second is as bad as the first:
//   1. a forged header must not mint a fresh bucket (the bug);
//   2. distinct real clients on a direct host must NOT collapse into one bucket — the socket
//      address on Railway is Railway's own proxy, so keying on it (what normie-quest/routes.js did)
//      would rate-limit the whole game as one visitor.
// Part 1 drives the pure function; part 2 boots the real server with CF_ORIGIN_SECRET set and
// sends both header shapes over HTTP. No network, no keys, nothing reaches a chain.
//
// Usage: node scripts/sec-client-ip-test.cjs      (SEC_CLIENT_IP_PORT to move the port)
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const clientIpLib = require("../lib/client-ip");
const { clientIpFrom, clientKey } = clientIpLib;

let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };

// ---- part 1: the derivation itself -------------------------------------------------------------
const mk = (verified, headers, { ip = "", socket = "10.0.0.1" } = {}) => ({ cluckEdgeVerified: verified, headers, ip, socket: { remoteAddress: socket } });
console.log("\nclientIpFrom (pure)\n");
ok("edge-verified: CF-Connecting-IP is the visitor",
  clientIpFrom(mk(true, { "cf-connecting-ip": "203.0.113.5", "x-forwarded-for": "6.6.6.6, 172.70.1.1" })) === "203.0.113.5");
ok("edge-verified with no CF header falls back to the last hop, never the client-written first one",
  clientIpFrom(mk(true, { "x-forwarded-for": "6.6.6.6, 172.70.1.1" }, { ip: "6.6.6.6" })) === "172.70.1.1");
ok("DIRECT: a forged CF-Connecting-IP is ignored",
  clientIpFrom(mk(false, { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "198.51.100.7" })) === "198.51.100.7");
ok("DIRECT: forged hops prepended to X-Forwarded-For are ignored — only Railway's appended last hop counts",
  clientIpFrom(mk(false, { "x-forwarded-for": "9.9.9.9, 8.8.8.8, 198.51.100.7" }, { ip: "9.9.9.9" })) === "198.51.100.7");
ok("DIRECT: two real clients stay two buckets (never the shared socket/proxy address)",
  clientIpFrom(mk(false, { "x-forwarded-for": "198.51.100.7" })) !== clientIpFrom(mk(false, { "x-forwarded-for": "198.51.100.8" })));
ok("DIRECT: with no forwarded header at all (a local probe) it is the socket address",
  clientIpFrom(mk(false, {}, { socket: "127.0.0.1" })) === "127.0.0.1");
ok("DIRECT: never req.ip (trust proxy makes that the client-written left-most entry)",
  clientIpFrom(mk(false, { "x-forwarded-for": "6.6.6.6, 198.51.100.7" }, { ip: "6.6.6.6" })) === "198.51.100.7");
ok("no CF_ORIGIN_SECRET (null): the pre-lockdown order is unchanged — CF header, last hop, req.ip",
  clientIpFrom(mk(null, { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "6.6.6.6, 7.7.7.7" })) === "203.0.113.9"
  && clientIpFrom(mk(null, { "x-forwarded-for": "6.6.6.6, 7.7.7.7" })) === "7.7.7.7"
  && clientIpFrom(mk(null, {}, { ip: "5.5.5.5" })) === "5.5.5.5");
ok("an absurd header value is bounded (it becomes a map key)",
  clientIpFrom(mk(true, { "cf-connecting-ip": "x".repeat(5000) })).length <= 64);

// IPv6 is keyed by /64 for EVERY limiter (SECURITY_SCAN_2026-12-22 G10 review): one subscriber holds
// at least a /64, so keying on the /128 handed a single connection a fresh bucket per address.
console.log("\nclient keys: IPv6 by /64, IPv4 per address\n");
const v6a = clientIpFrom(mk(true, { "cf-connecting-ip": "2001:db8:1:2::1" }));
ok("edge-verified: two addresses inside one IPv6 /64 are ONE key",
  v6a === clientIpFrom(mk(true, { "cf-connecting-ip": "2001:db8:1:2:abcd:ef01:2345:6789" })) && v6a === "2001:db8:1:2::/64", v6a);
ok("DIRECT: the Railway-appended last hop is grouped the same way",
  clientIpFrom(mk(false, { "x-forwarded-for": "6.6.6.6, 2001:db8:1:2::99" })) === v6a);
ok("no CF_ORIGIN_SECRET: the same grouping", clientIpFrom(mk(null, { "cf-connecting-ip": "2001:db8:1:2:0:0:0:7" })) === v6a);
ok("the next /64 is a different key", clientIpFrom(mk(true, { "cf-connecting-ip": "2001:db8:1:3::1" })) !== v6a);
ok("any spelling of one address is one key (case, leading zeros, brackets, port, zone id)",
  new Set(["2001:DB8:1:2::5", "2001:0db8:0001:0002:0000:0000:0000:0005", "[2001:db8:1:2::5]", "[2001:db8:1:2::5]:443", "2001:db8:1:2::5%en0"].map(clientKey)).size === 1);
ok("IPv4 stays per address", clientIpFrom(mk(true, { "cf-connecting-ip": "203.0.113.5" })) === "203.0.113.5"
  && clientKey("203.0.113.5") !== clientKey("203.0.113.6"));
ok("IPv4-mapped IPv6 is the IPv4 address, dotted or hex (a dual-stack socket reports ::ffff:a.b.c.d)",
  clientIpFrom(mk(false, {}, { socket: "::ffff:127.0.0.1" })) === "127.0.0.1" && clientKey("::ffff:cb00:7105") === "203.0.113.5");
ok("a key passed back in is itself (idempotent)", clientKey(v6a) === v6a);
ok("a non-address stays as given", clientKey("unknown") === "unknown" && clientIpFrom(null) === "unknown");

// The FAIR key (SECURITY_SCAN_2026-12-22 G10, R3-PX-03 c): one delegation is one client where a per-/64
// key let 80 /64s of one /56 take 80 fair shares of the Helius proxy's shared rates. Only the proxy's fair
// share and floor use it; every per-client cap keeps clientKey (above).
console.log("\nfair keys: IPv6 by /56 (a knob), IPv4 per address\n");
const fk = (x, bits) => { try { return typeof clientIpLib.fairKey === "function" ? clientIpLib.fairKey(x, bits) : clientKey(x); } catch (e) { return "threw " + e.message; } };
ok("two /64s inside one /56 are ONE fair key", fk("2001:db8:aa00:100::1") === fk("2001:db8:aa00:1ff:ffff::2") && fk("2001:db8:aa00:100::1") === "2001:db8:aa00:100::/56", fk("2001:db8:aa00:100::1"));
ok("the next /56 is a different fair key", fk("2001:db8:aa00:100::1") !== fk("2001:db8:aa00:200::1"));
ok("a /64 client key passed in groups the same as the address", fk(clientKey("2001:db8:aa00:1ab::5")) === fk("2001:db8:aa00:1ab::5"));
ok("idempotent", fk(fk("2001:db8:aa00:1ab::5")) === fk("2001:db8:aa00:1ab::5"));
ok("the prefix is a knob (/48 groups the whole /48), clamped so it never splits a /64", fk("2001:db8:aa00:100::1", 48) === fk("2001:db8:aa00:200::1", 48) && fk("2001:db8:aa00:100::1", 128) === clientKey("2001:db8:aa00:100::1"));
ok("IPv4 stays per address, IPv4-mapped IPv6 is the IPv4 address", fk("203.0.113.5") === "203.0.113.5" && fk("203.0.113.6") !== fk("203.0.113.5") && fk("::ffff:203.0.113.5") === "203.0.113.5");
ok("a non-address stays as given", fk("unknown") === "unknown");
ok("clientKey itself is unchanged: still /64 (the per-client caps)", clientKey("2001:db8:aa00:100::1") === "2001:db8:aa00:100::/64");

// ---- part 2: the real server, both header shapes -----------------------------------------------
const PORT = Number(process.env.SEC_CLIENT_IP_PORT || 3296);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "sec-client-ip-test-edge-secret";
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-client-ip-"));
const ADDR = "4Gccq9pESbfNeKiW7M7qi587pYYiaQ4T4zLv3LcriGPs";

// node:http, not fetch: fetch drops a caller-set Host header, and the Host is the whole point here.
function hit(method, p, headers) {
  return new Promise((resolve, reject) => {
    const body = method === "POST" ? "{}" : null;
    const h = { "content-type": "application/json", ...headers };
    if (body) h["content-length"] = Buffer.byteLength(body);
    const rq = http.request({ host: "127.0.0.1", port: PORT, path: p, method, headers: h }, (res) => {
      res.resume(); res.on("end", () => resolve(res.statusCode));
    });
    rq.on("error", reject);
    if (body) rq.write(body);
    rq.end();
  });
}
async function burst(n, method, p, headersFor) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await hit(method, p, headersFor(i)));
  return { n429: out.filter((s) => s === 429).length, n403: out.filter((s) => s === 403).length, statuses: out };
}
const summary = (b) => `429s=${b.n429} 403s=${b.n403} first=${b.statuses.slice(0, 3).join(",")}`;

(async () => {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, CF_ORIGIN_SECRET: SECRET,
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", ANTHROPIC_API_KEY: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9" };
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { up = true; break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!up) { console.error("  server did not come up"); done(); process.exit(1); }

  const STAKE = "staking.cunatoken.com", GAME = "normiequest.app";
  const CHECK = `/api/cuna-draw/check?address=${ADDR}`;   // cuna-draw-check: 60/min per IP, a kv read

  console.log("\nCUNA staking host, DIRECT to origin (no edge header) — the G09 bypass\n");
  const forged = await burst(70, "GET", CHECK, (i) => ({ host: STAKE, "cf-connecting-ip": `100.64.${i >> 8}.${i & 255}`, "x-forwarded-for": "198.51.100.7" }));
  ok("a fresh forged CF-Connecting-IP per request no longer buys a fresh bucket (one client, 70 calls, 60/min cap)",
    forged.n429 >= 10 && forged.n403 === 0, summary(forged));
  const prepended = await burst(70, "GET", CHECK, (i) => ({ host: STAKE, "x-forwarded-for": `9.9.${i >> 8}.${i & 255}, 198.51.100.9` }));
  ok("nor do forged hops prepended to X-Forwarded-For", prepended.n429 >= 10, summary(prepended));
  const realClients = await burst(70, "GET", CHECK, (i) => ({ host: STAKE, "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": `203.0.113.${i + 1}` }));
  ok("70 DIFFERENT real clients (distinct Railway-appended hops) are 70 buckets, not one — even sharing a forged header",
    realClients.n429 === 0 && realClients.n403 === 0, summary(realClients));

  console.log("\nEdge-verified traffic (the main site through Cloudflare)\n");
  const visitors = await burst(70, "GET", CHECK, (i) => ({ "x-cluck-edge-auth": SECRET, "cf-connecting-ip": `203.0.114.${i + 1}`, "x-forwarded-for": "172.70.1.1" }));
  ok("distinct visitors behind ONE Cloudflare edge address stay distinct buckets (keyed on CF-Connecting-IP)",
    visitors.n429 === 0 && visitors.n403 === 0, summary(visitors));
  const oneVisitor = await burst(70, "GET", CHECK, () => ({ "x-cluck-edge-auth": SECRET, "cf-connecting-ip": "203.0.115.1", "x-forwarded-for": "172.70.1.2" }));
  ok("and one visitor is still limited", oneVisitor.n429 >= 10, summary(oneVisitor));
  const v6Rotator = await burst(70, "GET", CHECK, (i) => ({ "x-cluck-edge-auth": SECRET, "cf-connecting-ip": `2001:db8:77:1::${(i + 1).toString(16)}`, "x-forwarded-for": "172.70.1.3" }));
  ok("one IPv6 visitor rotating addresses inside its /64 is ONE bucket", v6Rotator.n429 >= 10, summary(v6Rotator));
  const v6Neighbours = await burst(70, "GET", CHECK, (i) => ({ "x-cluck-edge-auth": SECRET, "cf-connecting-ip": `2001:db8:78:${(i + 1).toString(16)}::1`, "x-forwarded-for": "172.70.1.4" }));
  ok("70 different IPv6 /64s are 70 buckets", v6Neighbours.n429 === 0 && v6Neighbours.n403 === 0, summary(v6Neighbours));
  const noSecret = await hit("GET", CHECK, { "cf-connecting-ip": "203.0.116.1" });
  ok("a direct request off the exempt hosts is still refused by the lockdown", noSecret === 403, "status " + noSecret);

  console.log("\nGame host, DIRECT to origin (normiequest.app is wired straight to Railway)\n");
  const PAIR = "/api/nq/pair/new";   // the game's own throttle: 12/min per IP
  const players = await burst(15, "POST", PAIR, (i) => ({ host: GAME, "x-forwarded-for": `203.0.117.${i + 1}` }));
  ok("15 different players are not one bucket (the old socket-address key put every player in one)",
    players.n429 === 0 && players.n403 === 0, summary(players));
  const spoofer = await burst(15, "POST", PAIR, (i) => ({ host: GAME, "cf-connecting-ip": `100.65.0.${i + 1}`, "x-forwarded-for": "198.51.100.20" }));
  ok("and one player rotating a forged CF-Connecting-IP is still one bucket", spoofer.n429 >= 3, summary(spoofer));

  done();
  console.log("\n" + (failures ? failures + " FAILED" : "all passed") + "\n");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("\nharness error: " + ((e && e.stack) || e)); process.exit(1); });
