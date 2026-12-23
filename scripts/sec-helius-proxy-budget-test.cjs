#!/usr/bin/env node
"use strict";
// SECURITY_SCAN_2026-12-22 G10 (P1-010): /api/helius-rpc had only a per-IP REQUEST limiter (90/min,
// each request a batch of up to 25 calls, DAS and history included, params forwarded verbatim) and
// no global budget, so a handful of clients could take the whole Helius plan. lib/helius-proxy-guard.js
// now admits each request in front of the forward.
//
// The first cut of that guard put blockhash, send and status polling in ONE shared bucket whose size
// equalled one client's share, with a single hourly ceiling for everything and IPv6 keyed per /128.
// Two reviewers reproduced the result: three 20-call getLatestBlockhash batches from one address and
// every OTHER visitor's sendTransaction and getSignatureStatuses answered 503 — a credit drain turned
// into a site-wide outage of every lock, burn, stake and payment, never forwarded to the fallback.
// What this pins, so it cannot come back:
//   · a flood from any number of clients cannot get a DIFFERENT client's sendTransaction or
//     getSignatureStatuses refused (the transaction lane is limited per client only);
//   · every per-client share is a small fraction of each shared bucket (≤25% of a window, ≤10% of an hour);
//   · reads and the lane have separate hourly ceilings (the lane's is per client: no shared lane bucket);
//   · IPv6 clients are grouped by /64, IPv4-mapped IPv6 is the IPv4 address;
//   · a spent shared READ budget spills to the configured fallback instead of answering 503, and a
//     sendTransaction or a status poll is never sent there (a status read from a lagging node next to
//     a current block height makes a landed transaction look dropped);
//   · a refused request that carried sendTransaction is 429 with data.notForwarded, so the page
//     knows the transaction never left.
//
// Round 3 (review of round 2, ids R2-*) pins, each with a case that fails on the round-2 guard:
//   · R2-AV-1  admit() costs O(buckets), not O(clients × requests): timed with 100k+ prior requests
//              across 1,200 keys; idle keys are evicted and the key map is bounded;
//   · R2-AV-2  there is a shared lane RATE and a shared read RATE (token buckets, small bursts) that
//              keep what reaches Helius under the plan with room for the server's own callers, and a
//              client under its fair share is never the one refused;
//   · R2-AV-3  the public node is off the spill by default, the spill has its own budget, and the
//              spill list is computed by one testable function;
//   · R2-LEGIT-03  getLatestBlockhash / getBlockHeight / isBlockhashValid are lane calls and never
//              spill;
//   · R2-AV-4 / R2-LEGIT-04  no per-client hourly lane cap: a /64 neighbour waits at most one lane
//              window, a 5,000-row fresh-token Airdropper run is never refused, a repeated status poll
//              inside 1 s is answered from the last answer;
//   · R2-LEGIT-02  a 12-batch Seeker reclaim's sends (paced) are admitted; 16 sends per 20 s.
// Round 4 (review of round 3, ids R3-PX-*) pins, each with a case that fails on 2091441:
//   · R3-PX-03 (b)  fair-share admissions are bounded by the window's capacity, whatever the arrival
//              order (80 identities arriving one after another took 348 lane units, ~4× the doc);
//   · R3-PX-03 (a)  every fair identity has a floor no other client can refuse: a fresh visitor's whole
//              transaction flow (IPv4, and IPv6 from another /56) is admitted through the reviewer's
//              harmonic and sustained floods; a Sybil keeps N × the floor and the bounds say so;
//   · R3-PX-03 (c)  IPv6 fair identity is the /56 (a knob); per-client caps stay /64;
//   · R3-PX-04  a shared sendTransaction rate under the plan (a floor send bypasses it), and the
//              failover policy (admitFailover: reads only, inside the spill budget);
//   · R3-PX-01  forwardedStatus / forwardedBody / ambiguousSend (the route side is
//              scripts/sec-helius-proxy-upstream-test.cjs, against a stubbed Helius);
//   · R3-PX-06  the repeat cache never serves a status older than a slot the client was given.
// Round 5 (review of round 4) pins, each with a case that fails on 11a97f0:
//   · no shared sendTransaction rate by default (HELIUS_PROXY_SEND_RATE unset or 0): Helius's own 1/s
//              governs sends. Round 4's 0.7/s rate let a few junk IPv4s push every other identity to its
//              floor (junksend.cjs: 8 of 12 refused; reclaim-vs-junk.cjs: 4 of 12 batches in time). The
//              knob still works when the owner sets it, and its round-4 cases run with it set.
// Some round-2/3 cases now run with a knob set (the send rate set or opened to test one limit alone,
// the floor off to test a shared bound alone) — each says so.
// Part 1 drives the policy with an injected clock; part 2 boots the real server twice (no keys: an
// admitted Helius-bound request ends at "Missing HELIUS_API_KEY", so a 500 proves it got past the
// guard) with a local stub standing in for FALLBACK_RPC_URL. No outbound network.
//
// Usage: node scripts/sec-helius-proxy-budget-test.cjs   (SEC_PROXY_BUDGET_PORT moves the ports:
//        server A on PORT, server B on PORT+1, the fallback stub on PORT+2; default 4640)
const { spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const G = require("../lib/helius-free-plan-guards");
const guardLib = require("../lib/helius-proxy-guard");
const clientIpLib = require("../lib/client-ip");
const { createProxyGuard, assess, config } = guardLib;

let failures = 0;
// Every check runs inside try/catch so the file also runs (and reports) against an older guard.
const ok = (name, fn, detail) => {
  let pass = false, why = "";
  try { pass = !!(typeof fn === "function" ? fn() : fn); } catch (e) { why = "threw: " + e.message; }
  if (pass) console.log("  ✓ " + name);
  else { failures++; const d = typeof detail === "function" ? (() => { try { return detail(); } catch (_) { return ""; } })() : detail; console.log("  ✗ " + name + ((d || why) ? "\n      " + [why, d].filter(Boolean).join(" | ") : "")); }
};
const W = "4Gccq9pESbfNeKiW7M7qi587pYYiaQ4T4zLv3LcriGPs";
const SIG = "5".repeat(87);
const das = (limit = 10) => ({ jsonrpc: "2.0", id: 1, method: "getAssetsByOwner", params: { ownerAddress: W, page: 1, limit } });
const bal = () => ({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [W] });
const sigs = (limit) => ({ jsonrpc: "2.0", id: 1, method: "getSignaturesForAddress", params: [W, limit == null ? {} : { limit }] });
const bh = () => ({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] });
const sendTx = () => ({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: ["AQ==", { encoding: "base64", skipPreflight: true }] });
const status = () => ({ jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [[SIG], { searchTransactionHistory: true }] });
const height = () => ({ jsonrpc: "2.0", id: 1, method: "getBlockHeight", params: [{ commitment: "confirmed" }] });
const validity = () => ({ jsonrpc: "2.0", id: 1, method: "isBlockhashValid", params: ["5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", { commitment: "confirmed" }] });
const multi = () => ({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[W], { encoding: "base64" }] });
const many = (n, f) => Array.from({ length: n }, f);
const notForwarded = (r) => !!(r && r.body && r.body.error && r.body.error.data && r.body.error.data.notForwarded === true);

console.log("\nweighted upstream budget (lib/helius-free-plan-guards)\n");
{
  let clock = 0;
  const b = G.createUpstreamBudget({ perKey: 10, global: 25, windowMs: 10000, now: () => clock });
  ok("a weighted take spends its weight", () => b.take("a", 6) && b.used("a").key === 6);
  ok("the per-key cap counts units, not requests", () => b.take("a", 4) && !b.take("a", 1));
  ok("check() reports the per-key scope and when it frees", () => { const c = b.check("a", 1); return !c.ok && c.scope === "key" && c.retryAfterMs === 10000; });
  ok("the global cap holds across keys", () => b.take("b", 10) && !b.take("c", 6) && b.check("c", 6).scope === "global");
  clock = 10001;
  ok("units age out of the window", () => b.take("a", 10) && b.take("c", 6));
  ok("a weight bigger than the cap can never fit", () => G.createUpstreamBudget({ perKey: 5, global: 100, now: () => 0 }).check("x", 6).retryAfterMs > 0);
  const legacy = G.createUpstreamBudget({ perKey: 100, global: 2, now: () => 0 });
  ok("take(key) with no weight behaves as before", () => legacy.take("a") && legacy.take("b") && !legacy.take("c"));
  // R2-AV-1: state follows ACTIVE keys, and a one-sided bucket keeps nothing for the side it lacks.
  {
    let t = 0;
    const idle = G.createUpstreamBudget({ perKey: 5, global: Infinity, windowMs: 1000, now: () => t });
    for (let i = 0; i < 1000; i++) idle.commit("k" + i, 1);
    t = 1001; idle.commit("fresh", 1);
    ok("R2-AV-1: keys idle for a whole window are evicted (1,000 idle keys → 1 key held)", () => idle.keyCount === 1, () => "keyCount " + idle.keyCount);
    const capped = G.createUpstreamBudget({ perKey: 5, global: Infinity, windowMs: 1e9, maxKeys: 100, now: () => 0 });
    for (let i = 0; i < 1000; i++) capped.commit("k" + i, 1);
    ok("R2-AV-1: the key map is bounded by maxKeys", () => capped.keyCount === 100, () => "keyCount " + capped.keyCount);
    const globalOnly = G.createUpstreamBudget({ perKey: Infinity, global: 1e9, windowMs: 1e9, now: () => 0 });
    for (let i = 0; i < 1000; i++) globalOnly.commit("k" + i, 1);
    ok("R2-AV-1: a global-only bucket keeps no per-key state", () => globalOnly.keyCount === 0 && globalOnly.used().global === 1000, () => JSON.stringify({ n: globalOnly.keyCount, u: globalOnly.used() }));
    const keyOnly = G.createUpstreamBudget({ perKey: 10, global: Infinity, windowMs: 1e9, now: () => 0 });
    keyOnly.commit("a", 3);
    ok("…and a per-key-only bucket keeps no global series", () => keyOnly.used("a").global === null && keyOnly.usage("a") === 3 && keyOnly.activeKeys() === 1, () => JSON.stringify(keyOnly.used("a")));
  }
  {
    let t = 0;
    const tb = G.createTokenBucket && G.createTokenBucket({ rate: 2, burst: 4, now: () => t });
    ok("token bucket: a full bucket takes its burst, then refills at its rate", () => tb.has(4) && (tb.take(4), !tb.has(1)) && tb.waitMs(1) === 500 && ((t = 500), tb.has(1)));
    ok("token bucket: debt is bounded at −burst", () => { tb.take(100); return tb.level === -4; }, () => "level " + (tb && tb.level));
    ok("token bucket: a full bucket admits a weight heavier than its burst (never refused forever)", () => { const b2 = G.createTokenBucket({ rate: 1, burst: 5, now: () => 0 }); return b2.has(25); });
    ok("token bucket: rate 0 is unlimited", () => G.createTokenBucket({ rate: 0, burst: 0, now: () => 0 }).has(1e9));
  }
}

console.log("\nIPv6 client keys (lib/client-ip clientKey)\n");
{
  const key = clientIpLib.clientKey || ((s) => s);
  ok("two addresses inside one IPv6 /64 are ONE client key", () => key("2001:db8:aa:1::1") === key("2001:db8:aa:1:ffff:ffff:ffff:fffe"), () => key("2001:db8:aa:1::1") + " vs " + key("2001:db8:aa:1:ffff:ffff:ffff:fffe"));
  ok("…written in any form (leading zeros, :: placement, case, brackets, zone id)",
    () => new Set(["2001:db8:aa:1::1", "2001:0DB8:00aa:0001:0:0:0:2", "[2001:db8:aa:1::3]", "2001:db8:aa:1::4%eth0"].map(key)).size === 1);
  ok("different /64s stay different clients", () => key("2001:db8:aa:1::1") !== key("2001:db8:aa:2::1"));
  ok("IPv4 stays per address", () => key("198.51.100.7") === "198.51.100.7" && key("198.51.100.7") !== key("198.51.100.8"));
  ok("IPv4-mapped IPv6 is the IPv4 address (dotted and hex forms)", () => key("::ffff:198.51.100.7") === "198.51.100.7" && key("::ffff:c633:6407") === "198.51.100.7");
  ok("a key is idempotent (an already-grouped key maps to itself)", () => key(key("2001:db8:aa:1::1")) === key("2001:db8:aa:1::1"));
  ok("a non-address stays as given (bounded upstream)", () => key("unknown") === "unknown");
  const mk = (headers) => ({ cluckEdgeVerified: true, headers, socket: { remoteAddress: "10.0.0.1" } });
  ok("clientIpFrom groups an edge-verified IPv6 visitor by /64",
    () => clientIpLib.clientIpFrom(mk({ "cf-connecting-ip": "2001:db8:bb:7::1" })) === clientIpLib.clientIpFrom(mk({ "cf-connecting-ip": "2001:db8:bb:7:1234::99" })));
}

console.log("\nproxy policy (lib/helius-proxy-guard)\n");
{
  const cfg = config({});
  ok("R2-AV-2: a shared lane RATE and a shared read RATE exist (token buckets, bursts well under a window's sum)",
    () => cfg.laneRate > 0 && cfg.laneBurst > 0 && cfg.readRate > 0 && cfg.readBurst > 0 && cfg.readBurst < cfg.readRate * (cfg.windowMs / 1000), () => JSON.stringify(cfg));
  ok("R2-AV-2: the proxy's shared rates leave the server's own callers ≥30% of the plan (10 RPC/s, 2 DAS/s)",
    () => cfg.laneRate + cfg.readRate <= 0.7 * 10 && cfg.readRate / cfg.weightDas <= 0.7 * 2, () => JSON.stringify({ lane: cfg.laneRate, read: cfg.readRate, das: cfg.weightDas }));
  ok("…and a knob that eats the internal share is warned about at boot",
    () => config({ HELIUS_PROXY_LANE_RATE: "8" }).warnings.some((w) => /internal|server's own/i.test(w)), () => JSON.stringify(config({ HELIUS_PROXY_LANE_RATE: "8" }).warnings));
  ok("per-client hourly read share is at most 10% of the shared read hour",
    () => cfg.ipHourUnits > 0 && cfg.ipHourUnits <= 0.1 * cfg.readHourUnits, () => JSON.stringify({ ipHourUnits: cfg.ipHourUnits, readHourUnits: cfg.readHourUnits }));
  ok("R2-AV-4: there is NO per-client hourly lane cap (it locked a whole /64 out of sends for ~50 min)",
    () => !("txIpHourUnits" in cfg) && cfg.txIpUnits > 0 && cfg.txWindowMs <= 60000, () => JSON.stringify(cfg));
  ok("R2-LEGIT-02: the default send allowance covers a 12-batch reclaim with margin (≥16 per 20 s)", () => cfg.txIpSends >= 16 && cfg.txWindowMs <= 20000, () => cfg.txIpSends + " per " + cfg.txWindowMs);
  ok("the defaults raise no sizing warning", () => Array.isArray(cfg.warnings) && cfg.warnings.length === 0, () => JSON.stringify(cfg.warnings));
  ok("a knob that gives one client more than the shared rate delivers is warned about at boot",
    () => config({ HELIUS_PROXY_IP_UNITS: "300" }).warnings.some((w) => /HELIUS_PROXY_IP_UNITS/.test(w)));
  ok("a retired knob (the round-2 hourly lane cap) is named at boot as ignored",
    () => config({ HELIUS_PROXY_TX_IP_HOUR_UNITS: "1200" }).warnings.some((w) => /TX_IP_HOUR_UNITS.*retired/.test(w)));
  ok("sendTransaction and status polling are the transaction lane",
    () => guardLib.classOf("sendTransaction") === "tx" && guardLib.classOf("getSignatureStatuses") === "tx" && guardLib.classOf("getSignatureStatus") === "tx");
  ok("R2-LEGIT-03: getLatestBlockhash, getBlockHeight and isBlockhashValid are transaction-lane calls too (one node for the expiry decision)",
    () => ["getLatestBlockhash", "getBlockHeight", "isBlockhashValid"].every((m) => guardLib.classOf(m) === "tx"), () => ["getLatestBlockhash", "getBlockHeight", "isBlockhashValid"].map((m) => m + "=" + guardLib.classOf(m)).join(" "));
  ok("no 25-call batch the route accepts exceeds one client's window at the default weights (2 DAS + 23 history)",
    () => { const a = assess([das(), das(), ...many(23, () => sigs(25))], cfg); return a.ok && a.read <= cfg.ipUnits; });
  ok("a batch counts its members: 3 balance reads = 3 units", () => assess([bal(), bal(), bal()], cfg).read === 3);
  ok("DAS and history weigh more", () => assess([das()], cfg).read === 5 && assess([sigs(25)], cfg).read === 2);
  ok("lane members are counted apart from reads", () => { const a = assess([sendTx(), status(), bal()], cfg); return a.tx === 2 && a.sends === 1 && a.read === 1; });
  const r400 = (calls) => { const a = assess(calls, cfg); return !a.ok && a.status === 400; };
  ok("at most 2 DAS calls per batch", () => r400([das(), das(), das()]) && assess([das(), das()], cfg).ok);
  ok("getSignaturesForAddress needs an explicit limit (the node default is 1,000)", () => r400([sigs(null)]) && r400([sigs(1000)]) && assess([sigs(100)], cfg).ok);
  ok("DAS list calls need a bounded limit and page, as a params object", () => r400([das(1000)]) && r400([{ ...das(), params: [W] }])
    && r400([{ ...das(), params: { ownerAddress: W, page: 50, limit: 10 } }]) && r400([{ ...das(), params: { ownerAddress: W } }]));
  ok("an over-large limit is REFUSED, never clamped (a clamped page reads as the end of the list)",
    () => /limit/.test(JSON.stringify(assess([sigs(500)], cfg).body)));

  // ---- the finding: one client (or many) must not be able to refuse someone else's transaction ----
  let clock = 0;
  const now = () => clock;
  {
    const g = createProxyGuard({ env: {}, now });
    const flood = [];
    for (let i = 0; i < 3; i++) flood.push(g.admit(many(20, bh), "203.0.113.66"));
    const s = g.admit([sendTx()], "198.51.100.20"), st = g.admit([status()], "198.51.100.20");
    ok("REPRO: three 20-call getLatestBlockhash batches from one client, then a DIFFERENT client's sendTransaction is admitted",
      () => s.ok, () => "send " + (s.status || 200) + " " + JSON.stringify(s.body || {}));
    ok("REPRO: …and its getSignatureStatuses is admitted", () => st.ok, () => "status " + (st.status || 200) + " " + JSON.stringify(st.body || {}));
    clock += 3600 * 1000 + 1;
  }
  {
    const g = createProxyGuard({ env: {}, now });
    const cfgG = g.config;
    // A rotating-address read flood until the shared read rate is spent (no fallback configured).
    let busy = null;
    for (let i = 0; i < 400 && !busy; i++) { const r = g.admit(many(20, bal), "100.64." + (i >> 8) + "." + (i & 255)); if (!r.ok) busy = r; }
    ok("a rotating-address read flood spends the shared read rate: 503 + Retry-After (no fallback configured)",
      () => busy && busy.status === 503 && busy.retryAfterSec >= 1 && busy.retryAfterSec <= cfgG.windowMs / 1000, () => JSON.stringify(busy));
    ok("…JSON-RPC shaped, tagged notForwarded, with retryAfterSec in error.data", () => busy.body.error.message && busy.body.error.data.notForwarded === true && busy.body.error.data.retryAfterSec >= 1);
    ok("while reads are spent, a different client's sendTransaction is still admitted (to Helius)", () => { const r = g.admit([sendTx()], "198.51.100.21"); return r.ok && r.route === "helius"; });
    ok("…and its status polls are still admitted", () => { const r = g.admit([status()], "198.51.100.21"); return r.ok; });
    ok("…and its blockhash read too (a lane call, not a read)", () => { const r = g.admit([bh()], "198.51.100.21"); return r.ok && r.route === "helius"; });
    // A few heavy clients flooding the lane at their own caps: a light client is never the one refused.
    for (let i = 0; i < 3; i++) { const ip = "100.65.0." + i; for (let k = 0; k < cfgG.txIpSends; k++) g.admit([sendTx()], ip); g.admit(many(Math.max(1, cfgG.txIpUnits - cfgG.txIpSends), status), ip); }
    const s2 = g.admit([sendTx()], "198.51.100.22"), st2 = g.admit([status()], "198.51.100.22"), bh2 = g.admit([bh()], "198.51.100.22");
    ok("3 clients each sending and polling at their own cap cannot get another client's sendTransaction refused (fair share)", () => s2.ok, () => JSON.stringify(s2));
    ok("…nor its getSignatureStatuses, nor its getLatestBlockhash", () => st2.ok && bh2.ok, () => JSON.stringify([st2, bh2]));
    clock += 3600 * 1000 + 1;
  }
  {
    // The per-client caps, in isolation (the send rate pinned open: an owner-set one would refuse a burst
    // of sends long before one client's own 16).
    const g = createProxyGuard({ env: { HELIUS_PROXY_SEND_RATE: "0" }, now });
    const c = g.config;
    const one = []; for (let i = 0; i <= c.ipUnits; i++) { one.push(g.admit([bal()], "10.9.9.9")); clock += 300; }   // paced inside the shared read rate
    ok(`one client is held to its ${c.ipUnits}-unit read share (429), the rest of the budget stays open`,
      () => one.filter((r) => !r.ok).length === 1 && one[c.ipUnits].status === 429 && g.admit([bal()], "10.9.9.8").ok, () => one.slice(-2).map((r) => r.status || 200).join(","));
    clock += 3600 * 1000 + 1;
    const sends = []; for (let i = 0; i <= c.txIpSends; i++) sends.push(g.admit([sendTx()], "10.9.9.7"));
    const over = sends[c.txIpSends];
    ok(`one client is held to ${c.txIpSends} sendTransaction per ${c.txWindowMs / 1000} s: the next is 429`, () => sends.slice(0, c.txIpSends).every((r) => r.ok) && over.status === 429, () => sends.map((r) => r.status || 200).join(","));
    ok("…tagged data.notForwarded and saying it was not sent", () => notForwarded(over) && /not sent/i.test(over.body.error.message), () => JSON.stringify(over.body));
    ok("…and that client's own cap leaves everyone else's sends open", () => g.admit([sendTx()], "10.9.9.6").ok);
    clock += 3600 * 1000 + 1;
    const polls = []; for (let i = 0; i <= c.txIpUnits; i++) { polls.push(g.admit([status()], "10.9.9.5")); clock += 50; }
    ok(`one client's lane calls are held to ${c.txIpUnits} per ${c.txWindowMs / 1000} s (a 1/s poller uses ${c.txWindowMs / 1000})`,
      () => polls.slice(0, c.txIpUnits).every((r) => r.ok) && polls[c.txIpUnits].status === 429 && notForwarded(polls[c.txIpUnits]), () => polls.map((r) => r.status || 200).join(","));
    clock += 3600 * 1000 + 1;
  }
  {
    // IPv6: rotating addresses inside one /64 are one client (for the per-client caps; the shared send
    // rate is opened so the cap is what binds).
    const g = createProxyGuard({ env: { HELIUS_PROXY_SEND_RATE: "0" }, now });
    const c = g.config;
    const v6 = []; for (let i = 0; i <= c.txIpSends; i++) v6.push(g.admit([sendTx()], "2001:db8:cc:1::" + (i + 1).toString(16)));
    ok("rotating sendTransaction across addresses in one IPv6 /64 is held to one client's cap", () => v6.filter((r) => !r.ok).length === 1 && !v6[c.txIpSends].ok);
    ok("…and the neighbouring /64 is a different client for the per-client caps", () => g.admit([sendTx()], "2001:db8:cc:2::1").ok);
    clock += 3600 * 1000 + 1;
  }
  {
    // Fallback forwarding: the shared read rate spent → a read over its fair share spills, never refused.
    const g = createProxyGuard({ env: {}, now, canOverflow: true });
    let spill = null;
    for (let i = 0; i < 400 && !spill; i++) { const r = g.admit(many(20, bal), "100.66." + (i >> 8) + "." + (i & 255)); if (!r.ok || r.route !== "helius") spill = r; }
    ok("with a spill endpoint configured, a spent read rate ROUTES the read to the spill instead of 503", () => spill && spill.ok && spill.route === "fallback", () => JSON.stringify(spill));
    ok("…a DAS read cannot go there (Helius-only): from a client over its fair share it is 503", () => { const r = g.admit([das(), das()], "100.66.0.0"); return !r.ok && r.status === 503; }, () => JSON.stringify(g.admit([das(), das()], "100.66.0.0")));
    ok("…a batch that mixes sendTransaction with reads is refused 429 notForwarded (a send never goes to the spill)",
      () => { const r = g.admit([sendTx(), ...many(20, bal)], "100.66.200.2"); return !r.ok && r.status === 429 && notForwarded(r); });
    ok("…a sendTransaction on its own still goes to Helius", () => { const r = g.admit([sendTx()], "100.67.0.3"); return r.ok && r.route === "helius"; });
    ok("R2-LEGIT-03: …and so do getLatestBlockhash, getBlockHeight and isBlockhashValid — never the spill",
      () => [bh, height, validity].every((f, i) => { const r = g.admit([f()], "100.67.0." + (10 + i)); return r.ok && r.route === "helius"; }));
    ok("R2-LEGIT-03: …even a 20-call getLatestBlockhash batch from a busy client (the round-1 flood vector) never spills",
      () => { const r = g.admit(many(20, bh), "100.67.0.20"); return (r.ok && r.route === "helius") || (!r.ok && r.status === 429 && notForwarded(r)); });
    clock += 3600 * 1000 + 1;
  }
  {
    // A status poll is never routed to the spill; one batched WITH reads, reads spent, is refused whole.
    const g = createProxyGuard({ env: {}, now, canOverflow: true });
    for (let i = 0; i < 60; i++) g.admit(many(20, bal), "100.71.0." + i);
    ok("a status poll is never routed to the spill, even with the read rate spent", () => { const r = g.admit([status()], "100.68.202.1"); return r.ok && r.route === "helius"; });
    ok("…but a status poll batched WITH a heavy read, reads spent, is refused 429 notForwarded (never half-sent to the spill)",
      () => { const r = g.admit([status(), ...many(20, bal)], "100.68.202.2"); return !r.ok && r.status === 429 && notForwarded(r); }, () => JSON.stringify(g.admit([status(), ...many(20, bal)], "100.68.202.3")));
    // The read hour on its own (the floor off — round 4's floor deliberately rides through it, below).
    const readHour = createProxyGuard({ env: { HELIUS_PROXY_READ_HOUR_UNITS: "100", HELIUS_PROXY_IP_HOUR_UNITS: "10", HELIUS_PROXY_FLOOR_READ_UNITS: "0" }, now });
    const hs = []; for (let i = 0; i < 12; i++) { hs.push(readHour.admit(many(10, bal), "100.70.0." + i).status || 200); clock += 61000; }
    ok("the shared read hour holds even when every short window is quiet (503, no fallback; floor off)", () => hs.slice(0, 10).every((s) => s === 200) && hs.slice(10).every((s) => s === 503), () => hs.join(","));
    ok("…and it is not the lane's: sends and polls still pass", () => readHour.admit([sendTx()], "100.70.1.1").ok && readHour.admit([status()], "100.70.1.1").ok);
    const hourFloor = createProxyGuard({ env: { HELIUS_PROXY_READ_HOUR_UNITS: "100", HELIUS_PROXY_IP_HOUR_UNITS: "10" }, now });
    for (let i = 0; i < 10; i++) { hourFloor.admit(many(10, bal), "100.70.2." + i); clock += 61000; }
    const lightRead = hourFloor.admit(many(3, bal), "198.51.100.71");
    ok("R3-PX-03: with the shared read hour spent by strangers, a fresh visitor's few reads still go to Helius on its floor", () => lightRead.ok && lightRead.route === "helius", () => JSON.stringify(lightRead));
    clock += 3600 * 1000 + 1;
  }
  ok("a batch heavier than a client may spend per window is 413, not an endless retry",
    () => { const small = createProxyGuard({ env: { HELIUS_PROXY_IP_UNITS: "10" }, now }); return small.admit(many(6, () => sigs(25)), "10.8.8.8").status === 413 && small.admit(many(5, () => sigs(25)), "10.8.8.8").ok; });
  ok("…and a batch of more sendTransaction than one client's window allows is 413 notForwarded",
    () => { const r = createProxyGuard({ env: {}, now }).admit(many(25, sendTx), "10.8.8.9"); return r.status === 413 && notForwarded(r); });
  ok("a sequential payment-recovery search (30 history calls back to back from one client) is not cut off",
    () => { const g = createProxyGuard({ env: {}, now }); const out = []; for (let i = 0; i < 30; i++) out.push(g.admit([sigs(100)], "10.6.6.6").ok); return out.every(Boolean); });
  ok("an upstream 503 on a request that carried sendTransaction is passed on as 502 (a 503 from this route always means not sent)",
    () => guardLib.forwardedStatus(503, true) === 502 && guardLib.forwardedStatus(503, false) === 503 && guardLib.forwardedStatus(200, true) === 200 && guardLib.forwardedStatus(429, true) === 429);
  ok("HELIUS_PROXY_BUDGET_OFF=1 turns the budget off", () => createProxyGuard({ env: { HELIUS_PROXY_BUDGET_OFF: "1" } }).admit([das(), das(), das()], "x").ok);

  // ════════════════════════════ round 3 (review of round 2) ════════════════════════════
  console.log("\nR2-AV-1 — admit() cost does not grow with clients × requests\n");
  {
    // 1,200 IPv4 keys, each one call a round (alternating a status poll and a balance read), 15 s of
    // clock between rounds, 90 rounds: 108,000 admitted requests inside one hour, with every shared
    // rate opened wide so each one is committed (the round-2 guard kept one array entry per request,
    // per bucket, and every admission filtered them). The knobs named for the round-2 guard open it
    // the same way, so the same run measures it. A round whose mean admit() exceeds LIMIT_MS stops
    // the run (the round-2 guard would otherwise take minutes to finish it).
    let t = 1e12;
    const wide = { HELIUS_PROXY_LANE_RATE: "0", HELIUS_PROXY_READ_RATE: "0", HELIUS_PROXY_READ_HOUR_UNITS: "1000000000", HELIUS_PROXY_IP_HOUR_UNITS: "1000000",
      HELIUS_PROXY_READ_UNITS: "1000000000", HELIUS_PROXY_TX_IP_HOUR_UNITS: "1000000" };   // the last two: round-2 knob names (ignored now)
    const g = createProxyGuard({ env: wide, now: () => t, canOverflow: true });
    const KEYS = 1200, ROUNDS = 90, LIMIT_MS = 0.15;
    const ips = Array.from({ length: KEYS }, (_, i) => "100.80." + (i >> 8) + "." + (i & 255));
    const st1 = [status()], b1 = [bal()];
    const means = [];
    let admitted = 0, stoppedAt = null;
    for (let r = 0; r < ROUNDS; r++) {
      const call = (r & 1) ? b1 : st1;
      const t0 = process.hrtime.bigint();
      for (let k = 0; k < KEYS; k++) { if (g.admit(call, ips[k]).ok) admitted++; }
      const mean = Number(process.hrtime.bigint() - t0) / 1e6 / KEYS;
      means.push(mean);
      t += 15000;
      if (mean > LIMIT_MS) { stoppedAt = r; break; }
    }
    const fmt = (x) => x.toFixed(4) + " ms";
    ok(`R2-AV-1: ${ROUNDS * KEYS} admissions across ${KEYS} keys inside one hour: every round's mean admit() stays under ${LIMIT_MS} ms`,
      () => stoppedAt === null && means.length === ROUNDS, () => `stopped at round ${stoppedAt} (${admitted} admitted before it), means: ${means.slice(0, 6).map(fmt).join(", ")} … ${means.slice(-3).map(fmt).join(", ")}`);
    ok("R2-AV-1: …every one of them was admitted and committed (the state really holds 100k+ requests)", () => admitted === ROUNDS * KEYS, () => admitted + " admitted");
    ok("R2-AV-1: …and the cost does not grow: the last round costs at most 4× the second", () => stoppedAt === null && means[ROUNDS - 1] <= Math.max(4 * means[1], 0.02),
      () => `round 2 ${fmt(means[1] || 0)}, last ${fmt(means[means.length - 1] || 0)}`);
    // A refused request (over its own share) must not pay a scan either.
    const t1 = process.hrtime.bigint();
    let refused = 0;
    for (let i = 0; i < 2000; i++) { const r = g.admit(many(25, status), ips[0]); if (!r.ok) refused++; }
    const refusedMean = Number(process.hrtime.bigint() - t1) / 1e6 / 2000;
    ok(`R2-AV-1: …a request refused for its own share costs under ${LIMIT_MS} ms too`, () => refused > 1900 && refusedMean < LIMIT_MS, () => `${refused} refused, mean ${fmt(refusedMean)}`);
  }

  console.log("\nR2-AV-2 — a shared lane rate and a shared read rate, with fair-share shedding\n");
  {
    // 30 clients, each pacing lane calls just inside its OWN per-client share (~2.9/s), for 60 s. Round 4
    // gives every fair identity a floor that no shared rate can refuse (R3-PX-03 a), so what reaches
    // Helius is the shared rate PLUS each identity's floor: run it with the floor off (the shared bound
    // itself), as /64s of ONE /56 (one identity, one floor) and as 30 IPv4 addresses (30 floors — the
    // owner's trade-off, documented in lib/helius-proxy-guard.js).
    let t = 2e12;
    let lightRefused = 0, lightAsked = 0;
    const c = config({});
    const laneFlood = (env, ipOf) => {
      t = 2e12;
      const g = createProxyGuard({ env, now: () => t });
      let units = 0;
      for (let ms = 0; ms < 60000; ms += 100) {
        t = 2e12 + ms;
        for (let k = 0; k < 30; k++) if (((ms / 100) + k) % 3 === 0) { const r = g.admit([status()], ipOf(k)); if (r.ok) units++; }
      }
      return units;
    };
    const bound = c.laneRate * 60 + c.laneBurst + 5;
    const offUnits = laneFlood({ HELIUS_PROXY_FLOOR_LANE_UNITS: "0" }, (k) => "100.90.0." + k);
    ok(`R2-AV-2: 30 clients inside their own lane shares for 60 s, floor off: what reaches Helius stays at the shared lane rate (${offUnits} ≤ ${bound}; round 2 admitted all 3,600)`,
      () => offUnits <= bound, () => offUnits + " lane calls admitted in 60 s");
    const oneUnits = laneFlood({}, (k) => "2001:db8:90:" + k.toString(16) + "::1");
    ok(`R3-PX-03: …the same 30 as /64s of ONE /56 (one fair identity): the shared rate plus one floor (${oneUnits} ≤ ${bound + c.floorLaneUnits})`,
      () => oneUnits <= bound + c.floorLaneUnits, () => oneUnits + " lane calls admitted in 60 s");
    const manyUnits = laneFlood({}, (k) => "100.90.1." + k);
    ok(`R3-PX-03: …as 30 IPv4 addresses (30 identities): at most the shared rate plus 30 floors (${manyUnits} ≤ ${bound + 30 * c.floorLaneUnits}) — N × the floor is what a Sybil keeps`,
      () => manyUnits <= bound + 30 * c.floorLaneUnits, () => manyUnits + " lane calls admitted in 60 s");
    // A few heavy clients (3) at their own caps, and one light client: it is never refused.
    t = 3e12;
    const g2 = createProxyGuard({ env: {}, now: () => t });
    let heavyAdmitted = 0;
    for (let ms = 0; ms < 60000; ms += 100) {
      t = 3e12 + ms;
      for (let k = 0; k < 3; k++) if (g2.admit([status()], "100.91.0." + k).ok) heavyAdmitted++;
      if (ms % 5000 === 0) { lightAsked++; const f = (ms / 5000) % 3 === 0 ? bh : (ms / 5000) % 3 === 1 ? sendTx : status; if (!g2.admit([f()], "198.51.100.99").ok) lightRefused++; }
    }
    ok(`R2-AV-2: …3 heavy clients flooding the lane for 60 s, and a light client's blockhash / send / poll every 5 s is never refused (${lightAsked} asked)`,
      () => lightRefused === 0 && lightAsked >= 12, () => lightRefused + " of " + lightAsked + " refused");
    ok("R2-AV-2: …while the heavy clients are held to the shared rate between them", () => heavyAdmitted <= c.laneRate * 60 + c.laneBurst + 5, () => heavyAdmitted + " heavy calls admitted");
    // The same for reads: 40 clients each reading inside their own share (1 unit/s each) for 2 minutes —
    // with the floor off (the shared bound), and on (each identity's floor rides through: 12 a minute).
    const readFlood = (env) => {
      t = 3.5e12;
      const gr = createProxyGuard({ env, now: () => t, canOverflow: true });
      let n = 0;
      for (let ms = 0; ms < 120000; ms += 100) { t = 3.5e12 + ms; for (let k = 0; k < 40; k++) if (((ms / 100) + k) % 10 === 0) { const r = gr.admit([bal()], "100.96.0." + k); if (r.ok && r.route === "helius") n++; } }
      return n;
    };
    const rBound = c.readRate * 120 + c.readBurst + 5;
    const heliusReads = readFlood({ HELIUS_PROXY_FLOOR_READ_UNITS: "0" });
    ok(`R2-AV-2: 40 readers inside their own shares for 2 min, floor off: reads reaching Helius stay at the shared read rate (${heliusReads} ≤ ${rBound}; the rest spill)`,
      () => heliusReads <= rBound, () => heliusReads + " Helius reads");
    const floorReads = readFlood({});
    ok(`R3-PX-03: …floor on: at most the shared rate plus 40 identities' floors for 2 minutes (${floorReads} ≤ ${rBound + 40 * c.floorReadUnits * 2})`,
      () => floorReads <= rBound + 40 * c.floorReadUnits * 2, () => floorReads + " Helius reads");
    // The read share is a RATE: 30 clients firing heavy read batches inside one second.
    t = 4e12;
    const g3 = createProxyGuard({ env: {}, now: () => t, canOverflow: true });
    let readUnits = 0, laneUnits2 = 0, spilled = 0;
    for (let k = 0; k < 30; k++) {
      t += 30;
      const lr = g3.admit(many(25, status), "100.92.0." + k); if (lr.ok) laneUnits2 += 25;
      const rr = g3.admit(many(25, bal), "100.92.0." + k); if (rr.ok && rr.route === "helius") readUnits += 25; else if (rr.ok) spilled++;
    }
    const c3 = g3.config;
    ok(`R2-AV-2: 30 clients inside ONE second: lane calls reaching Helius ≤ burst + one fair-share window (${laneUnits2} ≤ ${c3.laneBurst + c3.laneRate * c3.fairWindowMs / 1000 + 25})`,
      () => laneUnits2 <= c3.laneBurst + c3.laneRate * (c3.fairWindowMs / 1000) + 25, () => laneUnits2 + " lane units (round 2 admitted 750 here)");
    ok(`R2-AV-2: …and read units reaching Helius ≤ burst + one fair-share window (${readUnits} ≤ ${c3.readBurst + c3.readRate * c3.fairWindowMs / 1000 + 25})`,
      () => readUnits <= c3.readBurst + c3.readRate * (c3.fairWindowMs / 1000) + 25, () => readUnits + " read units (round 2 admitted 300 here)");
    // A light reader during a heavy read flood stays on Helius (fair share), the heavy ones spill.
    t = 5e12;
    const g4 = createProxyGuard({ env: {}, now: () => t, canOverflow: true });
    let lightOff = 0, heavySpilled = 0;
    for (let ms = 0; ms < 30000; ms += 200) {
      t = 5e12 + ms;
      for (let k = 0; k < 5; k++) { const r = g4.admit(many(5, bal), "100.93.0." + k); if (r.ok && r.route === "fallback") heavySpilled++; }
      if (ms % 3000 === 0) { const r = g4.admit([bal()], "198.51.100.98"); if (!(r.ok && r.route === "helius")) lightOff++; }
    }
    ok("R2-AV-2: a light reader stays on Helius through a heavy read flood (fair share); the heavy readers are the ones spilled", () => lightOff === 0 && heavySpilled > 0, () => JSON.stringify({ lightOff, heavySpilled }));
  }

  console.log("\nR2-AV-3 — the spill: public node off by default, its own budget\n");
  {
    const fakeRpc = { PUBLIC_FALLBACK: "https://api.mainnet-beta.solana.com", isHeliusHost: (u) => /helius-rpc\.com/.test(u),
      overflowEndpoints: ({ includePublic }) => ["https://paid.example/rpc", ...(includePublic ? ["https://api.mainnet-beta.solana.com"] : [])] };
    const se = guardLib.spillEndpoints;
    ok("R2-AV-3: by default the public node is NOT a spill target (FALLBACK_RPC_URL only)", () => typeof se === "function" && JSON.stringify(se({}, fakeRpc)) === JSON.stringify(["https://paid.example/rpc"]), () => se && JSON.stringify(se({}, fakeRpc)));
    ok("…HELIUS_PROXY_OVERFLOW_PUBLIC=1 opts it in", () => se({ HELIUS_PROXY_OVERFLOW_PUBLIC: "1" }, fakeRpc).includes("https://api.mainnet-beta.solana.com"));
    ok("…HELIUS_PROXY_SPILL_URL replaces FALLBACK_RPC_URL as the spill target (keeps the server's own failover off it); Helius and junk URLs are dropped",
      () => JSON.stringify(se({ HELIUS_PROXY_SPILL_URL: "https://spill.example/rpc, https://mainnet.helius-rpc.com/?api-key=x, not a url" }, fakeRpc)) === JSON.stringify(["https://spill.example/rpc"]));
    // The spill's own budget: heavy readers over their fair share spill at most the spill rate.
    let t = 6e12;
    const g = createProxyGuard({ env: {}, now: () => t, canOverflow: true });
    const c = g.config;
    let spilledUnits = 0, refused503 = 0;
    for (let ms = 0; ms < 60000; ms += 250) {
      t = 6e12 + ms;
      for (let k = 0; k < 20; k++) { const r = g.admit(many(10, bal), "100.94." + (ms % 7) + "." + k); if (r.ok && r.route === "fallback") spilledUnits += 10; else if (!r.ok && r.status === 503) refused503++; }
    }
    const sbound = c.spillRate * 60 + c.spillBurst + 10;
    ok(`R2-AV-3: a read flood spills at most the spill's own shared rate (${spilledUnits} ≤ ${sbound} units in 60 s), the rest is 503`, () => spilledUnits <= sbound && refused503 > 0, () => JSON.stringify({ spilledUnits, refused503 }));
    let t2 = 7e12;
    const g2 = createProxyGuard({ env: { HELIUS_PROXY_SPILL_BURST: "2000" }, now: () => t2, canOverflow: true });   // a deep shared spill, so the per-client share is what binds
    for (let i = 0; i < 40; i++) g2.admit(many(20, bal), "100.95.0." + i);   // spend the shared read rate
    const mine = []; for (let i = 0; i < 6; i++) mine.push(g2.admit(many(10, bal), "100.95.1.1"));
    ok(`R2-AV-3: one client's spill is held to its own spill share (${c.spillIpUnits} units per ${c.windowMs / 1000} s): 429`,
      () => mine.some((r) => !r.ok && r.status === 429 && notForwarded(r)) && mine.filter((r) => r.ok && r.route === "fallback").length * 10 <= c.spillIpUnits, () => mine.map((r) => (r.status || 200) + ":" + (r.route || "-")).join(","));
  }

  console.log("\nR2-AV-4 / R2-LEGIT-04 — no hourly lane lock-out; the Airdropper's heaviest legitimate run\n");
  {
    // A Seeker-style client: a status + height check every 3 s and a blockhash every 30 s, for two hours.
    let t = 8e12;
    const g = createProxyGuard({ env: {}, now: () => t });
    let refused = 0, asked = 0;
    for (let s2 = 0; s2 < 7200; s2 += 3) {
      t = 8e12 + s2 * 1000;
      asked += 2; if (!g.admit([status()], "198.51.100.77").ok) refused++; if (!g.admit([height()], "198.51.100.77").ok) refused++;
      if (s2 % 30 === 0) { asked++; if (!g.admit([bh()], "198.51.100.77").ok) refused++; }
    }
    ok(`R2-AV-4: a client polling every 3 s for TWO HOURS (${asked} lane calls) is never refused`, () => refused === 0, () => refused + " refused");
    // A device on a /64 runs at its lane cap for 15 minutes; a different device on the same /64 waits at most one lane window.
    let t3 = 9e12;
    const g3 = createProxyGuard({ env: {}, now: () => t3 });
    const c3 = g3.config;
    for (let s3 = 0; s3 < 900; s3 += 1) { t3 = 9e12 + s3 * 1000; g3.admit(many(3, status), "2a02:1234:5678:9abc::1111"); }
    const nb = g3.admit([sendTx()], "2a02:1234:5678:9abc::2222");
    ok(`R2-AV-4: after a neighbour on the same /64 ran 15 min at its lane cap, a refused send says come back within one lane window (≤ ${c3.txWindowMs / 1000} s), not ~50 minutes`,
      () => nb.ok || (nb.status === 429 && nb.retryAfterSec <= c3.txWindowMs / 1000), () => JSON.stringify(nb));
    t3 += c3.txWindowMs + 1;
    ok("…and once that window has passed, its send is admitted", () => g3.admit([sendTx()], "2a02:1234:5678:9abc::2222").ok);

    // R2-LEGIT-04: a 5,000-row drop of a FRESH token (every recipient needs an ATA: 8 per transaction, 625
    // transactions). Parse (sender account + 50 getMultipleAccounts), a 3-minute review, a send-time
    // re-check of the ATAs, then per transaction: a blockhash, a 3 s wallet approval (the wallet sends it),
    // three 1 s status polls, the page's 500 ms pause.
    let t4 = 1e13;
    const g4 = createProxyGuard({ env: {}, now: () => t4 });
    const ip = "198.51.100.55";
    let dropRefused = 0, dropCalls = 0;
    const call = (batch) => { dropCalls += batch.length; const r = g4.admit(batch, ip); if (!r.ok) dropRefused++; t4 += 120; };
    call([{ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [W, { mint: W }, { encoding: "jsonParsed" }] }]);
    for (let i = 0; i < 50; i++) call([multi()]);
    call([bal()]);
    t4 += 180000;
    call([{ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [W, { mint: W }, { encoding: "jsonParsed" }] }]);
    for (let i = 0; i < 50; i++) call([multi()]);
    for (let b2 = 0; b2 < 625; b2++) {
      call([bh()]);
      t4 += 3000;
      for (let p2 = 0; p2 < 3; p2++) { t4 += 1000; call([status()]); }
      t4 += 500;
    }
    ok(`R2-LEGIT-04: a 5,000-row fresh-token Airdropper run (${dropCalls} calls over ~${Math.round((t4 - 1e13) / 60000)} min) is never refused`, () => dropRefused === 0, () => dropRefused + " refused");

    // A repeated single status poll inside 1 s is answered from the last answer: not forwarded, not counted.
    const RC = guardLib.createRepeatCache;
    ok("R2-AV-4: the repeat cache exists", () => typeof RC === "function");
    if (typeof RC === "function") {
      let tc = 0;
      const rc = RC({ ttlMs: 1000, now: () => tc });
      const body = status();
      const id = rc.idFor("198.51.100.1", body);
      rc.put(id, { context: { slot: 9 }, value: [null] });
      tc = 999;
      ok("…a repeat of the same single status poll from the same client within 1 s is answered from the last answer", () => id && rc.get(id) && rc.get(id).context.slot === 9);
      ok("…another client, or another signature, is not", () => rc.get(rc.idFor("198.51.100.2", body)) === undefined && rc.get(rc.idFor("198.51.100.1", { ...body, params: [["6".repeat(87)]] })) === undefined);
      ok("…a batch, or any other method, is never cached (a batch counts member by member)", () => rc.idFor("198.51.100.1", [body]) === null && rc.idFor("198.51.100.1", bal()) === null && rc.idFor("198.51.100.1", sendTx()) === null);
      tc = 1000;
      ok("…after 1 s it is forwarded again", () => rc.get(id) === undefined);
      ok("…a malformed status answer is never kept", () => { const i2 = rc.idFor("k", body); rc.put(i2, { value: "x" }); return rc.get(i2) === undefined; });
      const big = RC({ ttlMs: 1e9, max: 50, now: () => 0 });
      for (let i = 0; i < 500; i++) big.put(big.idFor("k" + i, body), { value: [null] });
      ok("…and it is bounded", () => big.size === 50);
    }
  }

  console.log("\nR2-LEGIT-02 — a 12-batch Seeker Rent Reclaim run\n");
  {
    // Round 5: there is no shared send rate by default — Helius's own 1/s governs sends, and its 429 is
    // relayed as notAccepted (the route; scripts/sec-helius-proxy-upstream-test.cjs). Whatever the GUARD
    // refuses on the way is 429 "NOT sent" with Retry-After — which src/seeker/sign.js submitSigned waits
    // out and resends with the SAME bytes (up to 30 s a send). `submit` is that client loop.
    let t = 1.1e13;
    const g = createProxyGuard({ env: {}, now: () => t });
    const ip = "198.51.100.66";
    const seen = [];
    const submit = (budgetMs = 30000) => {
      let waited = 0;
      for (;;) {
        const r = g.admit([sendTx()], ip);
        if (r.ok) return { ok: true, waited };
        seen.push(r);
        const nf = r.status === 429 && notForwarded(r) && r.retryAfterSec >= 1;
        const wait = Math.min(15000, Math.max(250, (r.retryAfterSec || 2) * 1000));
        if (!nf || r.scope === "client" || waited + wait > budgetMs) return { ok: false, waited, r };
        waited += wait; t += wait;
      }
    };
    const out = [g.admit([bh()], ip).ok];
    const sends = [];
    for (let i = 0; i < 12; i++) { t += 250; sends.push(submit()); }
    ok("R2-LEGIT-02: a blockhash and 12 signed batches submitted back to back by one client all go out, each within the 30 s a send waits (round 2 refused batches 9-12)",
      () => out[0] && sends.every((x) => x.ok), () => sends.map((x) => (x.ok ? "ok+" + x.waited : JSON.stringify(x.r))).join(" "));
    ok(`…every refusal on the way (${seen.length}) was 429 NOT sent with a Retry-After (resendable), never the client's own cap`,
      () => seen.every((r) => r.status === 429 && notForwarded(r) && /NOT sent/.test(r.body.error.message) && r.retryAfterSec >= 1 && r.scope !== "client"),
      () => JSON.stringify(seen.slice(0, 2)));
    ok(`…and with no shared send rate the guard refused none of them (${seen.length} refusals; round 4's 0.7/s rate made the run wait ~21 s) — Helius's own 1/s governs the pace`,
      () => seen.length === 0 && sends.every((x) => x.ok && x.waited === 0), () => seen.length + " refusals: " + JSON.stringify(seen.slice(0, 2)));
    for (let i = 0; i < 12; i++) { t += 1000; g.admit([status()], ip); }
    const singles = []; for (let i = 0; i < 3; i++) { t += 500; singles.push(submit()); }
    ok("…and a few single-account retries right after still go out", () => singles.every((x) => x.ok), () => singles.map((x) => (x.ok ? "ok+" + x.waited : JSON.stringify(x.r))).join(" "));
  }
  // ════════════════════════════ round 4 (review of round 3, R3-PX-*) ════════════════════════════
  console.log("\nR3-PX-03 — arrival order cannot add fair shares past the capacity; every identity keeps a floor\n");
  {
    const c = config({});
    const laneCap = c.laneRate * c.fairWindowMs / 1000, readCap = c.readRate * c.fairWindowMs / 1000;
    // The reviewer's arrivals: identity j sends floor(cap / j) calls (≤ 25 a batch) right after j − 1, so
    // each one's share measured on arrival is cap / j and round 3 admitted cap × H(K) between them.
    const harmonic = (g, ipOf, K, clk, f = status, cap = laneCap, per = c.txIpUnits) => {
      let units = 0;
      for (let j = 1; j <= K; j++) {
        let want = Math.min(per, Math.floor(cap / j));
        while (want > 0) { const n = Math.min(25, want); clk.t += 1; const r = g.admit(many(n, f), ipOf(j)); if (!r.ok || r.route !== "helius") break; units += n; want -= n; }
      }
      return units;
    };
    // A visitor's minimal transaction flow: blockhash, send, ten 1 s status polls, height, validity.
    const flow = (g, ip, clk) => {
      const refused = [];
      const one = (f) => { const r = g.admit([f()], ip); if (!r.ok) refused.push(r.status + "/" + r.scope); };
      one(bh); clk.t += 500; one(sendTx);
      for (let i = 0; i < 10; i++) { clk.t += 1000; one(status); }
      one(height); one(validity);
      return refused;
    };
    const v6ipOf = (j) => "2001:db8:aa00:" + j.toString(16) + "::1";      // distinct /64s inside 2001:db8:aa00::/56
    {
      const clk = { t: 1.2e13 };
      const g = createProxyGuard({ env: { HELIUS_PROXY_FLOOR_LANE_UNITS: "0" }, now: () => clk.t });
      const u = harmonic(g, (j) => "100.100.0." + j, 80, clk);
      // (+ one batch: a FULL bucket admits a batch heavier than its burst, so it is never refused forever)
      ok(`R3-PX-03 (b): 80 IPv4 identities arriving one after another (floor off): ${u} lane units admitted ≤ burst + one batch + one fair-share total (${c.laneBurst + 25 + laneCap}); round 3 admitted 348`,
        () => u <= c.laneBurst + 25 + laneCap, () => u + " lane units");
      const gr = createProxyGuard({ env: { HELIUS_PROXY_FLOOR_READ_UNITS: "0" }, now: () => clk.t });
      const ur = harmonic(gr, (j) => "100.100.1." + j, 80, clk, bal, readCap, c.ipUnits);
      ok(`R3-PX-03 (b): …the same for reads: ${ur} read units ≤ burst + one batch + one fair-share total (${c.readBurst + 25 + readCap}); round 3 admitted 261`,
        () => ur <= c.readBurst + 25 + readCap, () => ur + " read units");
    }
    {
      const clk = { t: 1.3e13 };
      const g = createProxyGuard({ env: {}, now: () => clk.t });
      const u = harmonic(g, v6ipOf, 80, clk);
      ok(`R3-PX-03 (c): 80 /64s inside ONE /56 are one fair identity: ${u} lane units ≤ ${c.laneBurst + 25 + laneCap} (round 3: 348, every newcomer then refused for ~20 s)`,
        () => u <= c.laneBurst + 25 + laneCap, () => u + " lane units");
      clk.t += 1000;
      const v4 = flow(g, "198.51.100.150", clk), v6 = flow(g, "2001:db8:bbbb:100::1", clk);
      ok("R3-PX-03 (a): …and right after it a fresh IPv4 visitor's whole transaction flow is admitted", () => v4.length === 0, () => v4.join(","));
      ok("R3-PX-03 (a): …and a fresh IPv6 visitor's from a different /56", () => v6.length === 0, () => v6.join(","));
    }
    {
      // The same arrivals as 80 SEPARATE identities, floor on: the Sybil keeps N × its floor (the owner's
      // trade-off) and the visitors are still never refused.
      const clk = { t: 1.4e13 };
      const g = createProxyGuard({ env: {}, now: () => clk.t });
      const u = harmonic(g, (j) => "100.101.0." + j, 80, clk);
      ok(`R3-PX-03 (a): 80 IPv4 identities with the floor: ${u} lane units ≤ burst + one batch + one fair-share total + 80 floors (${c.laneBurst + 25 + laneCap + 80 * c.floorLaneUnits})`,
        () => u <= c.laneBurst + 25 + laneCap + 80 * c.floorLaneUnits, () => u + " lane units");
      for (const at of [1000, 10000]) {
        clk.t += at === 1000 ? 1000 : 9000;
        const v4 = flow(g, "198.51.100." + (160 + at / 1000), clk), v6 = flow(g, "2001:db8:bbbb:" + (at / 1000).toString(16) + "00::1", clk);
        ok(`R3-PX-03 (a): …a fresh IPv4 and a fresh IPv6 visitor starting +${at / 1000} s after it each get their whole flow admitted`, () => v4.length === 0 && v6.length === 0, () => v4.concat(v6).join(","));
      }
    }
    // The reviewer's sustained run (sustained.cjs), inline: harmonic bursts of lane AND read calls every
    // 21 s from 3 rotating sets of 80 keys, for 5 minutes; two visitors (IPv4, IPv6 in a different /56)
    // each run a flow every 30 s and read every 5 s. Once as /64s of one /56, once as 240 IPv4 identities.
    const sustained = (ipOf, base) => {
      const clk = { t: base };
      const g = createProxyGuard({ env: {}, now: () => clk.t });
      let lane = 0, read = 0;
      const vis = { flows: 0, refused: [], reads: 0, readsRefused: 0 };
      const T0 = clk.t, DUR = 300000;
      let nextBurst = T0, round = 0, nextFlow = T0 + 3000;
      const flows = {};
      while (clk.t < T0 + DUR) {
        if (clk.t >= nextBurst) {
          const set = (round++ % 3) * 80;
          for (let j = 1; j <= 80; j++) {
            for (const [f, cap, per, isLane] of [[status, laneCap, c.txIpUnits, true], [bal, readCap, c.ipUnits, false]]) {
              let want = Math.min(per, Math.floor(cap / j));
              while (want > 0) { const n = Math.min(25, want); clk.t += 1; const r = g.admit(many(n, f), ipOf(set + j)); if (!r.ok || r.route !== "helius") break; want -= n; if (isLane) lane += n; else read += n; }
            }
          }
          nextBurst += 21000;
        }
        if (clk.t >= nextFlow) { for (const ip of ["198.51.100.77", "2001:db8:cccc:100::77"]) flows[ip] = { stage: 0, polls: 0 }; vis.flows += 2; nextFlow += 30000; }
        for (const ip of Object.keys(flows)) {
          const fl = flows[ip];
          const f = fl.stage === 0 ? bh : fl.stage === 1 ? sendTx : status;
          const r = g.admit([f()], ip);
          if (!r.ok) vis.refused.push(ip + ":" + r.status);
          else if (fl.stage < 2) fl.stage++;
          else if (++fl.polls >= 5) delete flows[ip];
        }
        if (Math.floor(clk.t / 1000) % 5 === 0) for (const ip of ["198.51.100.78", "2001:db8:cccc:200::78"]) { vis.reads++; if (!g.admit([bal()], ip).ok) vis.readsRefused++; }
        clk.t = Math.floor(clk.t / 1000) * 1000 + 1000;
      }
      return { lanePerSec: lane / 300, readPerSec: read / 300, vis };
    };
    const one56 = sustained((k) => "2001:db8:aa00:" + k.toString(16) + "::1", 1.5e13);
    ok(`R3-PX-03: sustained, 240 /64s of ONE /56 for 5 min: the attacker's lane ${one56.lanePerSec.toFixed(1)}/s and read ${one56.readPerSec.toFixed(1)}/s stay at the shared rates (${c.laneRate} + ${c.readRate}/s, + one floor); round 3: 17.4 + 13.1/s`,
      () => one56.lanePerSec <= c.laneRate + (c.laneBurst + c.floorLaneUnits * 5) / 300 + 0.2 && one56.readPerSec <= c.readRate + (c.readBurst + c.floorReadUnits * 5) / 300 + 0.2, () => JSON.stringify(one56));
    ok(`R3-PX-03 (a): …while both visitors' ${one56.vis.flows} flows (blockhash, send, polls) and ${one56.vis.reads} reads are never refused (round 3: 283 of 283 blockhashes, 57 of 57 reads)`,
      () => one56.vis.refused.length === 0 && one56.vis.readsRefused === 0 && one56.vis.flows >= 18, () => JSON.stringify(one56.vis).slice(0, 300));
    const sybil = sustained((k) => "100.103." + (k >> 8) + "." + (k & 255), 1.6e13);
    const sybilLaneBound = c.laneRate + (c.laneBurst + laneCap) / 300 + 240 * c.floorLaneUnits / 60;
    ok(`R3-PX-03: sustained as 240 IPv4 identities: lane ${sybil.lanePerSec.toFixed(1)}/s ≤ the shared rate + 240 floors (${sybilLaneBound.toFixed(1)}/s) — what a Sybil keeps`,
      () => sybil.lanePerSec <= sybilLaneBound, () => JSON.stringify(sybil));
    ok("R3-PX-03 (a): …and the visitors are still never refused", () => sybil.vis.refused.length === 0 && sybil.vis.readsRefused === 0, () => JSON.stringify(sybil.vis).slice(0, 300));
    {
      // What the floor is and is not.
      const clk = { t: 1.7e13 };
      const spend = (g) => { for (let j = 1; j <= 80; j++) { clk.t += 1; g.admit(many(Math.max(1, Math.floor(laneCap / j)), status), "100.104.0." + j); } };
      const g = createProxyGuard({ env: {}, now: () => clk.t });
      spend(g);
      const fresh = []; for (let i = 0; i < c.floorLaneUnits + 1; i++) { clk.t += 100; fresh.push(g.admit([status()], "2001:db8:dddd:1::1")); }
      const nb = g.admit([status()], "2001:db8:dddd:2::1");
      ok(`R3-PX-03 (a): the floor is ${c.floorLaneUnits} lane units a ${c.floorWindowMs / 1000} s window per identity: the next one under a spent lane is 429 "busy", Retry-After ≤ ${c.floorWindowMs / 1000} s`,
        () => fresh.slice(0, c.floorLaneUnits).every((r) => r.ok) && !fresh[c.floorLaneUnits].ok && fresh[c.floorLaneUnits].scope === "lane" && fresh[c.floorLaneUnits].retryAfterSec <= c.floorWindowMs / 1000,
        () => fresh.map((r) => (r.ok ? 200 : r.status + "/" + r.scope)).join(","));
      ok("R3-PX-03 (c): …a different /64 of the SAME /56 shares that floor (one delegation, one floor) — refused as busy, not for its own per-client cap",
        () => !nb.ok && nb.scope === "lane", () => JSON.stringify(nb));
      const own = createProxyGuard({ env: { HELIUS_PROXY_TX_IP_SENDS: "1" }, now: () => clk.t });
      spend(own);
      const s1 = own.admit([sendTx()], "198.51.100.170"), s2 = own.admit([sendTx()], "198.51.100.170");
      ok("R3-PX-03 (a): the floor never bypasses the client's OWN share (16 sends per 20 s by default; 1 here): the next send is 429 for that client",
        () => s1.ok && !s2.ok && s2.scope === "client", () => JSON.stringify([s1, s2]));
      const gd = createProxyGuard({ env: {}, now: () => clk.t });
      harmonic(gd, (j) => "100.105.0." + j, 80, clk, bal, readCap, c.ipUnits);     // the read rate AND its fair-share total spent
      const dasR = gd.admit([das()], "198.51.100.171"), balR = gd.admit([bal()], "198.51.100.171");
      ok("R3-PX-03 (a): …and never carries DAS (the plan's scarcest limit): with the shared reads spent a fresh visitor's DAS call is 503, its balance read goes on its floor",
        () => !dasR.ok && dasR.status === 503 && balR.ok && balR.route === "helius" && balR.via.read === "floor", () => JSON.stringify([dasR, balR]));
      const off = createProxyGuard({ env: { HELIUS_PROXY_FLOOR_LANE_UNITS: "0", HELIUS_PROXY_FLOOR_SENDS: "0", HELIUS_PROXY_FLOOR_READ_UNITS: "0" }, now: () => clk.t });
      harmonic(off, (j) => "100.106.0." + j, 80, clk);
      clk.t += 1000;
      ok("R3-PX-03: the floor knobs at 0 turn it off (a flood spread over enough identities then refuses newcomers again — the owner's switch)",
        () => !off.admit([bh()], "198.51.100.172").ok);
      ok("R3-PX-03 (c): IPv6 fair identity is the /56 by default, HELIUS_PROXY_V6_FAIR_PREFIX moves it (clamped to /16../64)",
        () => g.fairKeyOf("2001:db8:aa00:1ff::1") === g.fairKeyOf("2001:db8:aa00:100::9") && g.fairKeyOf("2001:db8:aa00:100::1") !== g.fairKeyOf("2001:db8:aa00:200::1")
          && createProxyGuard({ env: { HELIUS_PROXY_V6_FAIR_PREFIX: "48" } }).fairKeyOf("2001:db8:aa00:100::1") === createProxyGuard({ env: { HELIUS_PROXY_V6_FAIR_PREFIX: "48" } }).fairKeyOf("2001:db8:aa00:200::1")
          && config({ HELIUS_PROXY_V6_FAIR_PREFIX: "128" }).fairV6Bits === 64 && g.fairKeyOf("198.51.100.7") === "198.51.100.7",
        () => [g.fairKeyOf("2001:db8:aa00:1ff::1"), g.fairKeyOf("2001:db8:aa00:200::1")].join(" "));
    }
  }

  console.log("\nRound 5 — no shared sendTransaction rate by default: Helius's own 1/s governs sends\n");
  {
    // Round 4 added a shared send rate (0.7/s, burst 1, no fair share). A few junk IPv4s, each inside its
    // own per-client caps, won most of its tokens and pushed every other identity down to its floor of
    // 2 sends a minute: the review's junksend.cjs refused 8 of a visitor's 12 sends, and a 12-batch
    // Seeker Rent Reclaim got 4 of 12 out inside the blockhash's life (r4ver/sims/reclaim-vs-junk.cjs).
    // Round 3 had removed a shared send sub-limit for exactly this reason. The knob stays for the owner.
    const c = config({});
    ok(`no shared send rate unless the owner sets one (HELIUS_PROXY_SEND_RATE unset → ${c.sendRate}; round 4 defaulted to 0.7/s)`,
      () => c.sendRate === 0 && createProxyGuard({ env: {} })._buckets.send.unlimited === true, () => JSON.stringify({ sendRate: c.sendRate }));
    ok("…HELIUS_PROXY_SEND_RATE=0 is the same as unset, and the default boots with no SEND_RATE warning",
      () => config({ HELIUS_PROXY_SEND_RATE: "0" }).sendRate === 0 && !c.warnings.some((w) => /SEND_RATE/.test(w)), () => JSON.stringify(c.warnings));
    ok("…the knob still works when set (a 0.7/s bucket) and is warned about when it eats the server's own share",
      () => config({ HELIUS_PROXY_SEND_RATE: "0.7" }).sendRate === 0.7 && createProxyGuard({ env: { HELIUS_PROXY_SEND_RATE: "0.7" } })._buckets.send.unlimited === false
        && config({ HELIUS_PROXY_SEND_RATE: "1" }).warnings.some((w) => /SEND_RATE/.test(w)) && !config({ HELIUS_PROXY_SEND_RATE: "0.7" }).warnings.some((w) => /SEND_RATE/.test(w)));
    // The review's junksend.cjs, unchanged: K junk addresses each asking a send every 1.25 s (inside its own
    // 16 per 20 s), a legit identity asking one every 10 s for 120 s.
    const junksend = (K, env) => {
      let tt = 1.7e13;
      const gg = createProxyGuard({ env: env || {}, now: () => tt });
      let junk = 0, asked = 0, refused = 0;
      for (let ms = 0; ms < 120000; ms += 250) {
        tt = 1.7e13 + ms;
        for (let k = 0; k < K; k++) if ((ms / 250 + k) % 5 === 0) { if (gg.admit([sendTx()], "203.0.113." + k).ok) junk++; }
        if (ms % 10000 === 0) { asked++; if (!gg.admit([sendTx()], "198.51.100.5").ok) refused++; }
      }
      return { junk, asked, refused };
    };
    const js = [1, 2, 5, 8].map((K) => ({ K, ...junksend(K) }));
    ok(`junksend.cjs: with 1, 2, 5 or 8 junk senders the visitor's sends are never refused by the guard (${js.map((x) => x.K + ":" + x.refused + "/" + x.asked).join(" ")}; round 4: 8 of 12 each)`,
      () => js.every((x) => x.asked === 12 && x.refused === 0), () => JSON.stringify(js));
    // What reaches Helius is still bounded — by the per-client caps, the lane rate, the bounded fair
    // share and the floors — and Helius's own 1/s refuses the rest with 429 (relayed as notAccepted).
    const laneBound = (K) => c.laneRate * 120 + c.laneBurst + c.laneRate * c.fairWindowMs / 1000 * (120000 / c.fairWindowMs) + K * c.floorLaneUnits * 2 + 1;
    ok(`…what the junk gets past the guard stays inside the lane bound (${js.map((x) => x.K + ":" + (x.junk / 120).toFixed(2) + "/s").join(" ")}): Helius 429s whatever passes its own 1/s`,
      () => js.every((x) => x.junk <= laneBound(x.K) && x.junk / 120 <= c.txIpSends / (c.txWindowMs / 1000) * x.K + 1e-9), () => JSON.stringify(js.map((x) => [x.K, x.junk, laneBound(x.K)])));
    const knob = junksend(5, { HELIUS_PROXY_SEND_RATE: "0.7" });
    ok(`…and the owner's knob restores round 4's bound when set (HELIUS_PROXY_SEND_RATE=0.7: ${(knob.junk / 120).toFixed(2)} junk sends/s)`,
      () => knob.junk <= 0.7 * 120 + 1 + 5 * c.floorSends * 2 + 1, () => JSON.stringify(knob));
    // reclaim-vs-junk.cjs: J junk IPs each asking a send every 0.67 s; a Seeker reclaim from another
    // identity submits 12 signed batches 1 s apart, resending after Retry-After for up to 30 s a batch.
    const reclaimVsJunk = (J) => {
      let tt = 1.75e13; const T0 = tt;
      const gg = createProxyGuard({ env: {}, now: () => tt });
      const next = Array.from({ length: J }, (_, k) => T0 + k * 97);
      const run = { sent: 0, notSent: 0, late: 0, doneMs: null };
      let batch = 0, nextTry = T0 + 5000, waited = 0;
      for (tt = T0; tt < T0 + 600000 && batch < 12; tt += 1) {
        for (let k = 0; k < J; k++) if (tt >= next[k]) { gg.admit([sendTx()], "203.0.113." + (10 + k)); next[k] += 667; }
        if (tt >= nextTry) {
          const r = gg.admit([sendTx()], "198.51.100.33");
          if (r.ok) { if (tt - (T0 + 5000) > 60000) run.late++; else run.sent++; batch++; waited = 0; nextTry = tt + 1000; }
          else { const w = Math.min(15000, Math.max(250, (r.retryAfterSec || 2) * 1000)); if (waited + w <= 30000) { waited += w; nextTry = tt + w; } else { run.notSent++; batch++; waited = 0; nextTry = tt + 1000; } }
          if (batch === 12) run.doneMs = tt - T0 - 5000;
        }
      }
      return run;
    };
    const rv = [0, 1, 3, 6, 10].map((J) => ({ J, ...reclaimVsJunk(J) }));
    ok(`reclaim-vs-junk.cjs: a 12-batch reclaim gets all 12 past the guard inside the blockhash's life with 0-10 junk IPs (${rv.map((x) => x.J + ":" + x.sent + "/12 in " + Math.round(x.doneMs / 1000) + "s").join(" ")}; round 4 with 6 junk IPs: 4 sent, 2 not sent, 6 too late)`,
      () => rv.every((x) => x.sent === 12 && x.notSent === 0 && x.late === 0 && x.doneMs <= 30000), () => JSON.stringify(rv));
  }

  console.log("\nR3-PX-04 — a floor send still bypasses an owner-set send rate; Helius refusals fail over only inside the spill budget\n");
  {
    const c = config({ HELIUS_PROXY_SEND_RATE: "0.7" });
    // The reviewer's junksend.cjs with the owner's knob set: five addresses sending junk inside their own
    // 16-per-20 s allowance against a 0.7/s shared send rate.
    let t = 1.8e13;
    const g = createProxyGuard({ env: { HELIUS_PROXY_SEND_RATE: "0.7" }, now: () => t });
    let junk = 0, firstTwo = 0, firstTwoOk = 0;
    const vSends = {};
    for (let ms = 0; ms < 120000; ms += 250) {
      t = 1.8e13 + ms;
      for (let k = 0; k < 5; k++) if ((ms / 250 + k) % 5 === 0) { if (g.admit([sendTx()], "203.0.113." + k).ok) junk++; }
      if (ms % 10000 === 0) {
        // a fresh visitor every 10 s, sending its one or two transactions
        const ip = "198.51.100." + (180 + ms / 10000);
        for (let i = 0; i < 2; i++) { firstTwo++; if (g.admit([sendTx()], ip).ok) firstTwoOk++; }
        vSends[ip] = true;
      }
    }
    const junkBound = c.sendRate * 120 + c.sendBurst + 5 * c.floorSends * 2 + 1;
    ok(`R3-PX-04 (knob set to 0.7/s): 5 junk senders for 120 s get ${(junk / 120).toFixed(2)} sends/s through (≤ ${(junkBound / 120).toFixed(2)}: the send rate + their floors)`,
      () => junk <= junkBound, () => junk + " junk sends admitted");
    ok(`R3-PX-04 (knob set): …and every visitor's first two sends are admitted (${firstTwoOk} of ${firstTwo}): a floor send bypasses the send rate`, () => firstTwoOk === firstTwo, () => firstTwoOk + "/" + firstTwo);
    // admitFailover: the policy behind the route's no-budget-failover fix.
    const fo = createProxyGuard({ env: {}, now: () => t, canOverflow: true });
    ok("R3-PX-04: admitFailover never lets a send or any lane call fail over (one node; a send is never replayed)",
      () => ["sendTransaction", "getSignatureStatuses", "getLatestBlockhash", "getBlockHeight", "isBlockhashValid"].every((m) => !fo.admitFailover([{ jsonrpc: "2.0", id: 1, method: m, params: m === "getSignatureStatuses" ? [[SIG]] : [] }], "198.51.100.190").ok)
        && !fo.admitFailover([bal(), sendTx()], "198.51.100.190").ok);
    ok("…nor DAS (only Helius serves it)", () => !fo.admitFailover([das()], "198.51.100.190").ok);
    const foOut = []; for (let i = 0; i < 10; i++) foOut.push(!!(typeof fo.admitFailover === "function" && fo.admitFailover(many(10, bal), "198.51.100.191").ok));
    ok(`…a read fails over only inside the client's spill share (${c.spillIpUnits} units / ${c.windowMs / 1000} s) and the shared spill rate`,
      () => foOut.filter(Boolean).length * 10 <= c.spillIpUnits && foOut[0] === true && foOut[foOut.length - 1] === false, () => foOut.join(","));
    ok("…and the spill budget it spends is the guard's own spill budget (a spilled read and a failed-over read share it)",
      () => fo._buckets.spillIp.usage("198.51.100.191") === foOut.filter(Boolean).length * 10);
    ok("…with no spill endpoint there is no failover at all", () => !createProxyGuard({ env: {}, now: () => t, canOverflow: false }).admitFailover([bal()], "198.51.100.192").ok);
    ok("…HELIUS_PROXY_BUDGET_OFF=1 drops the budget, not the rule (lane calls still never fail over)",
      () => { const o = createProxyGuard({ env: { HELIUS_PROXY_BUDGET_OFF: "1" }, canOverflow: true }); return o.admitFailover([bal()], "x").ok && !o.admitFailover([sendTx()], "x").ok; });
  }

  console.log("\nR3-PX-01 — a forwarded send whose outcome is unknown is 502 + error.data.ambiguous; notForwarded is only ever ours\n");
  {
    ok("R3-PX-01: every upstream 5xx on a request that carried sendTransaction is passed on as 502 (500 and 504 too, not only 503)",
      () => [500, 502, 503, 504].every((s) => guardLib.forwardedStatus(s, true) === 502) && guardLib.forwardedStatus(500, false) === 500 && guardLib.forwardedStatus(429, true) === 429 && guardLib.forwardedStatus(200, true) === 200);
    const amb = guardLib.ambiguousSend && guardLib.ambiguousSend(9, "fetch failed");
    ok("R3-PX-01: ambiguousSend is a JSON-RPC error carrying data.ambiguous and never notForwarded",
      () => amb.jsonrpc === "2.0" && amb.id === 9 && amb.error.data.ambiguous === true && !("notForwarded" in amb.error.data) && /may be on chain/.test(amb.error.message), () => JSON.stringify(amb));
    const fb = guardLib.forwardedBody;
    ok("R3-PX-01: forwardedBody strips an upstream's notForwarded (single and batch) and keeps the rest of its error",
      () => { const a = fb({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "x", data: { notForwarded: true, logs: [1] } } }, {}); const b = fb([{ error: { data: { notForwarded: true } } }, { result: 1 }], {});
        return !("notForwarded" in a.error.data) && a.error.data.logs[0] === 1 && !("notForwarded" in b[0].error.data) && b[1].result === 1; });
    ok("R3-PX-01: …and turns a send answered 5xx into the ambiguous answer with the upstream's message",
      () => { const r = fb({ jsonrpc: "2.0", id: 3, error: { code: -32603, message: "upstream unavailable" } }, { hasSend: true, status: 503, id: 3 }); return r.error.data.ambiguous === true && /upstream unavailable/.test(r.error.message) && r.id === 3; });
  }

  console.log("\nR3-PX-06 — a cached status poll is never older than a slot the client was already given\n");
  {
    let tc = 0;
    const rc = guardLib.createRepeatCache({ ttlMs: 1000, now: () => tc });
    const id = rc.idFor("198.51.100.1", status());
    rc.put(id, { context: { slot: 100 }, value: [null] }, "198.51.100.1");
    rc.noteSlots && rc.noteSlots("198.51.100.1", { jsonrpc: "2.0", id: 1, result: { context: { slot: 100 }, value: [null] } });
    tc = 100;
    ok("R3-PX-06: control — a repeat with nothing newer seen is served from the cache", () => rc.get(id) && rc.get(id).context.slot === 100);
    rc.noteSlots && rc.noteSlots("198.51.100.2", { result: { context: { slot: 105 }, value: false } });
    ok("…another client's newer slot does not touch it", () => rc.get(id) && rc.get(id).context.slot === 100);
    tc = 200;
    rc.noteSlots && rc.noteSlots("198.51.100.1", { jsonrpc: "2.0", id: 1, result: { context: { slot: 105 }, value: false } });
    ok("R3-PX-06: after isBlockhashValid gave this client slot 105, the cached slot-100 status is NOT served (the proof's re-read is forwarded)", () => rc.get(id) === undefined);
    rc.put(id, { context: { slot: 106 }, value: [null] }, "198.51.100.1");
    ok("…and the fresh answer at slot 106 is cached again", () => rc.get(id) && rc.get(id).context.slot === 106);
    rc.noteSlots && rc.noteSlots("198.51.100.1", [{ result: { context: { slot: 101 } } }, { result: 5 }]);
    ok("…an OLDER slot never lowers what the client has seen (a batch, non-slot results ignored)", () => rc.get(id) && rc.newestSlot("198.51.100.1") === 105, () => String(rc.newestSlot("198.51.100.1")));
    const big = guardLib.createRepeatCache({ ttlMs: 1e9, max: 50, now: () => 0 });
    for (let i = 0; i < 500; i++) big.noteSlots && big.noteSlots("k" + i, { result: { context: { slot: i } } });
    ok("…and the per-client slots are bounded", () => big.slotKeys === 50, () => String(big.slotKeys));
  }

}

// ---- part 2: the real route --------------------------------------------------------------------
const PORT = Number(process.env.SEC_PROXY_BUDGET_PORT || 4640);   // and 4641, 4642 — a block no other test uses
const PORT_B = PORT + 1, STUB_PORT = PORT + 2;
const dirs = [];
const procs = [];
function cleanup() {
  for (const p of procs) { try { p.kill("SIGKILL"); } catch (_) {} }
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}
process.on("exit", cleanup);

async function boot(port, extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec-proxy-budget-"));
  dirs.push(dir);
  const env = { ...process.env, PORT: String(port), DATA_DIR: dir, CF_ORIGIN_SECRET: "",
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", HELIUS_API_KEY_2: "", ANTHROPIC_API_KEY: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "",
    HELIUS_PROXY_OVERFLOW_PUBLIC: "0" };   // never spill to the real public node from a test
  for (const k of Object.keys(env)) if (k.startsWith("HELIUS_PROXY_") && k !== "HELIUS_PROXY_OVERFLOW_PUBLIC") delete env[k];
  Object.assign(env, extra || {});
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  procs.push(srv);
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) return `http://127.0.0.1:${port}`; } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server on " + port + " did not come up");
}
async function rpc(base, body, ip) {
  const r = await fetch(base + "/api/helius-rpc", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { status: r.status, retryAfter: r.headers.get("retry-after"), body: j };
}
const reachedForward = (r) => r.status === 500 && r.body && /HELIUS_API_KEY/.test(JSON.stringify(r.body));

(async () => {
  // The stand-in for FALLBACK_RPC_URL: records every method it is sent and answers a marker.
  const stubSeen = [];
  const stub = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
      let j = null; try { j = JSON.parse(b); } catch (_) {}
      const list = Array.isArray(j) ? j : [j];
      for (const c of list) stubSeen.push(c && c.method);
      const answer = (c) => ({ jsonrpc: "2.0", id: c && c.id, result: c && c.method === "getSignatureStatuses" ? { context: { slot: 1 }, value: [null] } : { context: { slot: 1 }, value: "from-fallback" } });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(j) ? list.map(answer) : answer(j)));
    });
  });
  await new Promise((r) => stub.listen(STUB_PORT, "127.0.0.1", r));

  console.log("\n/api/helius-rpc — server A: no fallback configured\n");
  const A = await boot(PORT, {});
  const page = []; for (let i = 0; i < 12; i++) page.push(await rpc(A, bal(), "192.0.2.10"));
  ok("a page's ordinary single reads pass the guard (reach the forward: 500 'Missing HELIUS_API_KEY' here)", () => page.every(reachedForward), () => page.map((r) => r.status).join(","));
  const noLimit = await rpc(A, sigs(null), "192.0.2.11");
  ok("getSignaturesForAddress with no limit is refused before the forward (400)", () => noLimit.status === 400 && /limit/.test(JSON.stringify(noLimit.body)), () => JSON.stringify(noLimit));
  // The reviewers' reproduction, over HTTP.
  const repro = []; for (let i = 0; i < 3; i++) repro.push(await rpc(A, many(20, bh), "203.0.113.66"));
  const otherSend = await rpc(A, sendTx(), "198.51.100.30"), otherStatus = await rpc(A, status(), "198.51.100.30");
  ok("REPRO over HTTP: after three 20-call getLatestBlockhash batches from one client, another client's sendTransaction reaches the forward",
    () => reachedForward(otherSend), () => "flood " + repro.map((r) => r.status).join(",") + " → send " + otherSend.status + " " + JSON.stringify(otherSend.body));
  ok("REPRO over HTTP: …and its getSignatureStatuses reaches the forward", () => reachedForward(otherStatus), () => otherStatus.status + " " + JSON.stringify(otherStatus.body));
  // A rotating-address read flood until the shared read rate is spent.
  let busy = null;
  for (let i = 0; i < 60 && !busy; i++) { const r = await rpc(A, many(20, bal), "198.51.100." + (100 + i)); if (r.status !== 500) busy = r; }
  ok("a rotating-address read flood hits the shared read rate: 503 + Retry-After, JSON-RPC shaped, notForwarded",
    () => busy && busy.status === 503 && Number(busy.retryAfter) >= 1 && /busy/.test(busy.body.error.message) && notForwarded(busy), () => JSON.stringify(busy));
  const s2 = await rpc(A, sendTx(), "198.51.100.31"), st2 = await rpc(A, status(), "198.51.100.31");
  ok("with reads spent, a different client's sendTransaction still reaches the forward", () => reachedForward(s2), () => s2.status + " " + JSON.stringify(s2.body));
  ok("…and its status poll", () => reachedForward(st2), () => st2.status + " " + JSON.stringify(st2.body));
  const bh2 = await rpc(A, bh(), "198.51.100.31");
  ok("R2-LEGIT-03: …and its getLatestBlockhash (a lane call now: reads being spent never blocks a send's blockhash)", () => reachedForward(bh2), () => bh2.status + " " + JSON.stringify(bh2.body));
  // One client over its send share.
  const mine = []; for (let i = 0; i < 20; i++) mine.push(await rpc(A, sendTx(), "198.51.100.40"));
  const refused = mine.find((r) => r.status !== 500);
  ok("one client over its sendTransaction share is 429 + Retry-After with data.notForwarded",
    () => refused && refused.status === 429 && Number(refused.retryAfter) >= 1 && notForwarded(refused) && /not sent/i.test(refused.body.error.message), () => JSON.stringify(refused));
  // IPv6 /64 on the route (the limiters key on lib/client-ip).
  const v6 = []; for (let i = 0; i < 20; i++) v6.push(await rpc(A, sendTx(), "2001:db8:dd:1::" + (i + 1).toString(16)));
  ok("rotating sendTransaction across one IPv6 /64 is one client on the route", () => v6.some((r) => r.status === 429), () => v6.map((r) => r.status).join(","));
  // A different client is a different /56 now for the shared rates and the floor (R3-PX-03 c); a /64 in
  // the same /56 keeps its own per-client caps but shares the /56's floor (pinned in part 1).
  const v6b = await rpc(A, sendTx(), "2001:db8:dd:100::1");
  ok("…and a /64 in a different /56 is a different client: its send still reaches the forward", () => reachedForward(v6b), () => v6b.status + " " + JSON.stringify(v6b.body));

  console.log("\n/api/helius-rpc — server B: FALLBACK_RPC_URL set (a local stub)\n");
  const B = await boot(PORT_B, { FALLBACK_RPC_URL: `http://127.0.0.1:${STUB_PORT}` });
  let spilled = null;
  for (let i = 0; i < 60 && !spilled; i++) { const r = await rpc(B, many(20, bal), "198.51.101." + (100 + i)); if (r.status !== 500) spilled = r; }
  ok("a spent shared read rate is FORWARDED to the fallback (200 from the stub), not answered 503",
    () => spilled && spilled.status === 200 && Array.isArray(spilled.body) && spilled.body[0].result.value === "from-fallback", () => JSON.stringify(spilled && { status: spilled.status, body: spilled.body && JSON.stringify(spilled.body).slice(0, 200) }));
  ok("…the stub saw the reads", () => stubSeen.includes("getBalance"));
  // R2-AV-3: the spill has its own shared budget — the next heavy spill inside a few seconds is 503, not forwarded.
  const seenBefore = stubSeen.length;
  const spill2 = []; for (let i = 0; i < 6; i++) spill2.push(await rpc(B, many(20, bal), "198.51.103." + (10 + i)));
  ok("R2-AV-3: the spill has its own shared rate: a burst of heavy reads from new addresses spills at most its burst, the rest is 503 notForwarded",
    () => spill2.some((r) => r.status === 503 && notForwarded(r)) && stubSeen.length - seenBefore <= 40, () => spill2.map((r) => r.status).join(",") + " · stub got " + (stubSeen.length - seenBefore));
  // R2-LEGIT-03: with reads spilling, the expiry-decision calls still go to Helius, never the stub.
  const bhB = await rpc(B, bh(), "198.51.102.210"), hB = await rpc(B, height(), "198.51.102.210"), vB = await rpc(B, validity(), "198.51.102.210");
  const bhFlood = await rpc(B, many(20, bh), "198.51.102.211");
  ok("R2-LEGIT-03: with reads spilling, getLatestBlockhash / getBlockHeight / isBlockhashValid still go to Helius (reach the Helius forward)",
    () => [bhB, hB, vB].every(reachedForward), () => [bhB, hB, vB].map((r) => r.status + " " + JSON.stringify(r.body).slice(0, 120)).join(" | "));
  ok("R2-LEGIT-03: …even as a 20-call batch (reaches the forward, or 429 notForwarded — never the stub)", () => reachedForward(bhFlood) || (bhFlood.status === 429 && notForwarded(bhFlood)), () => bhFlood.status + " " + JSON.stringify(bhFlood.body).slice(0, 200));
  const stB = await rpc(B, status(), "198.51.102.200");
  ok("with reads spilling, a status poll still goes to Helius (reaches the Helius forward here)", () => reachedForward(stB), () => stB.status + " " + JSON.stringify(stB.body));
  const sdB = await rpc(B, sendTx(), "198.51.102.201");
  ok("…and so does a sendTransaction", () => reachedForward(sdB), () => sdB.status + " " + JSON.stringify(sdB.body));
  const mixed = await rpc(B, [sendTx(), ...many(20, bal)], "198.51.102.202");
  ok("a batch mixing sendTransaction with reads, reads spent: 429 notForwarded, not forwarded anywhere", () => mixed.status === 429 && notForwarded(mixed), () => mixed.status + " " + JSON.stringify(mixed.body));
  ok("the fallback NEVER received a sendTransaction or a status poll", () => stubSeen.length > 0 && !stubSeen.includes("sendTransaction") && !stubSeen.includes("getSignatureStatuses"), () => JSON.stringify([...new Set(stubSeen)]));
  ok("R2-LEGIT-03: …nor a getLatestBlockhash, getBlockHeight or isBlockhashValid", () => !["getLatestBlockhash", "getBlockHeight", "isBlockhashValid"].some((m) => stubSeen.includes(m)), () => JSON.stringify([...new Set(stubSeen)]));

  stub.close();
  cleanup();
  console.log("\n" + (failures ? failures + " FAILED" : "all passed") + "\n");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("\nharness error: " + ((e && e.stack) || e)); cleanup(); process.exit(1); });
