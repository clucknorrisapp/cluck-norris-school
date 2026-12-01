#!/usr/bin/env node
"use strict";
// Helius usage: hourly buckets, the call-counting helper, the spike monitor and the daily digest.
// Pure and offline: every clock, store, sender and fetch is injected, so nothing here touches /data,
// Telegram, Helius or the network. Source assertions pin the wiring that tests cannot reach.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// The module-level default instances (used by rpc.js and server.js) bind the real kvstore: point it at
// a throwaway directory before anything requires it.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "helius-usage-test-"));
process.env.DATA_DIR = TMP;
delete process.env.HELIUS_SPIKE_ALERT_OFF;

const ROOT = path.join(__dirname, "..");
const usageLib = require("../lib/helius-usage");
const monLib = require("../lib/helius-monitor");

let pass = 0, fail = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);

const H = 3600 * 1000;
const T0 = Date.UTC(2026, 10, 30, 12, 5, 0);   // 2026-11-30 12:05 UTC

function memStore() {
  const m = new Map();
  return {
    get: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : d),
    set: (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); },
    _m: m,
  };
}
function rig(opts = {}) {
  const clock = { t: opts.t0 || T0 };
  const store = opts.store || memStore();
  const env = Object.assign({ HELIUS_API_KEY: "KEY-ONE-secret", HELIUS_API_KEY_2: "KEY-TWO-secret" }, opts.env || {});
  const usage = usageLib.create({ store, now: () => clock.t, env, autoFlush: false });
  const sends = [];
  let sendImpl = opts.send || (async () => 111);
  const mon = monLib.createMonitor({ usage, store, now: () => clock.t, env, log: () => {}, send: async (text) => { sends.push(text); return sendImpl(text); } });
  return { clock, store, env, usage, mon, sends, setSend: (f) => { sendImpl = f; } };
}
// Put `n` calls into the hour starting `hoursAgo` hours before the rig's clock hour, split by caller.
function seedHour(r, hoursAgo, callers, ips) {
  const real = r.clock.t;
  const hourStart = Math.floor(real / H) * H - hoursAgo * H;
  r.clock.t = hourStart + 60 * 1000;
  for (const [c, n] of Object.entries(callers)) for (let i = 0; i < n; i++) r.usage.note("getBalance", c, "mainnet.helius-rpc.com", "k1");
  // `ips`: ip -> REQUESTS in that hour (each a one-call request; the alert counts requests)
  for (const [ip, n] of Object.entries(ips || {})) for (let i = 0; i < n; i++) r.usage.noteProxy(ip, "helius-rpc", 1);
  r.clock.t = real;
}
function seedBaseline(r, hours = 72, per = { a: 60, b: 40 }, upTo = 2) {
  for (let h = hours; h >= upTo; h--) seedHour(r, h, per);
}

console.log("\nHelius usage: hourly buckets, helper, spike monitor, digest\n");

// ── hourly bucketing and pruning ─────────────────────────────────────────────────────────────────
t("calls land in the right UTC hour bucket, by caller and key", () => {
  const r = rig();
  r.clock.t = Date.UTC(2026, 10, 30, 12, 59, 0);
  r.usage.note("getBalance", "alpha", "mainnet.helius-rpc.com", "k1");
  r.usage.note("getBalance", "alpha", "mainnet.helius-rpc.com", "k2");
  r.clock.t = Date.UTC(2026, 10, 30, 13, 0, 1);
  r.usage.note("getBalance", "beta", "mainnet.helius-rpc.com", "k1");
  assert.deepStrictEqual(r.usage.hourIds(), ["2026-11-30T12", "2026-11-30T13"]);
  const h12 = r.usage.hourDetail("2026-11-30T12");
  assert.strictEqual(h12.total, 2);
  assert.deepStrictEqual(h12.callers, { alpha: 2 });
  assert.deepStrictEqual(h12.keys, { k1: 1, k2: 1 });
  assert.strictEqual(r.usage.hourDetail("2026-11-30T13").total, 1);
  assert.strictEqual(r.usage.hourTotalsMap()["2026-11-30T12"], 2);
  assert.strictEqual(r.usage.dayTotals()["2026-11-30"], 3);
});
t("proxy IPs are counted per hour as well as per day", () => {
  const r = rig();
  r.usage.noteProxy("1.2.3.4", "helius-rpc", 5);
  r.usage.noteProxy("1.2.3.4", "helius-tx", 2);
  assert.strictEqual(r.usage.hourDetail("2026-11-30T12").proxyIps["1.2.3.4"], 7, "billed calls (the fan-out)");
  assert.strictEqual(r.usage.hourDetail("2026-11-30T12").proxyReqs["1.2.3.4"], 2, "requests");
  assert.strictEqual(r.usage.dayDetail("2026-11-30").proxyIps["1.2.3.4"].n, 7);
});
t("flush prunes detail past 48 h, hour totals past 8 days, days past 14", () => {
  const r = rig();
  const real = r.clock.t;
  for (let h = 0; h <= 20 * 24; h += 6) { r.clock.t = real - h * H; r.usage.note("getBalance", "x", "h", "k1"); }
  r.clock.t = real;
  r.usage.flush();
  const ids = r.usage.hourIds();
  assert.ok(ids.length <= 49, "48 h of detail (+ the current hour): " + ids.length);
  assert.ok(Object.keys(r.usage.hourTotalsMap()).length <= 8 * 24 + 1);
  assert.ok(Object.keys(r.usage.hourTotalsMap()).length > ids.length, "totals outlive the detail");
  assert.ok(Object.keys(r.usage.dayTotals()).length <= 15);
  assert.ok(r.usage.hourly().length <= 49);
});
t("state survives a restart (persisted through the store)", () => {
  const r = rig();
  r.usage.note("getBalance", "alpha", "h", "k1"); r.usage.noteProxy("9.9.9.9", "helius-rpc", 3);
  r.usage.flush();
  const r2 = rig({ store: r.store });
  assert.strictEqual(r2.usage.hourDetail("2026-11-30T12").total, 1);
  assert.strictEqual(r2.usage.hourDetail("2026-11-30T12").proxyIps["9.9.9.9"], 3);
  assert.strictEqual(r2.usage.dayTotals()["2026-11-30"], 1);
});
t("the key is recorded as k1/k2/other and the key itself is never stored", () => {
  const r = rig();
  r.usage.noteFetch("https://mainnet.helius-rpc.com/?api-key=KEY-ONE-secret", { body: JSON.stringify({ method: "getBalance", id: 1 }) }, "alpha");
  r.usage.noteFetch("https://mainnet.helius-rpc.com/?api-key=KEY-TWO-secret", { body: JSON.stringify({ method: "getBalance", id: 1 }) }, "alpha");
  r.usage.noteFetch("https://mainnet.helius-rpc.com/?api-key=SOMETHING-ELSE", { body: JSON.stringify({ method: "getBalance", id: 1 }) }, "alpha");
  r.usage.flush();
  assert.deepStrictEqual(r.usage.hourDetail("2026-11-30T12").keys, { k1: 1, k2: 1, other: 1 });
  const blob = JSON.stringify([...r.store._m.values()]);
  assert.ok(!/secret|SOMETHING-ELSE|api-key/.test(blob), "no key material in the persisted state");
  assert.ok(!/secret|SOMETHING-ELSE|api-key/.test(JSON.stringify(r.usage.summary())), "none in the summary");
});

// ── the helper ───────────────────────────────────────────────────────────────────────────────────
t("hfetch counts the call and returns exactly what fetch returned", async () => {
  const calls = [];
  const sentinel = Promise.resolve({ ok: true, status: 200, tag: "same" });
  const r0 = rig();
  const usage = usageLib.create({ store: memStore(), now: () => T0, env: r0.env, autoFlush: false, fetchImpl: () => (u, i) => { calls.push([u, i]); return sentinel; } });
  const init = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "x-1", method: "getSlot", params: [] }), signal: undefined };
  const p = usage.hfetch("https://mainnet.helius-rpc.com/?api-key=KEY-ONE-secret", init, "slotter");
  assert.strictEqual(p, sentinel, "the very same promise");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][1], init, "init passed through untouched");
  assert.deepStrictEqual(usage.summary().topCallers, [{ k: "slotter", v: 1 }]);
  assert.deepStrictEqual(usage.summary().topMethods, [{ k: "getSlot", v: 1 }]);
});
t("hfetch surfaces fetch's own failures unchanged (rejection and synchronous throw)", async () => {
  const boom = new Error("net down");
  const u1 = usageLib.create({ store: memStore(), now: () => T0, env: {}, autoFlush: false, fetchImpl: () => () => Promise.reject(boom) });
  await assert.rejects(u1.hfetch("https://mainnet.helius-rpc.com/?api-key=k", {}, "c"), (e) => e === boom);
  const u2 = usageLib.create({ store: memStore(), now: () => T0, env: {}, autoFlush: false, fetchImpl: () => () => { throw boom; } });
  assert.throws(() => u2.hfetch("https://mainnet.helius-rpc.com/?api-key=k", {}, "c"), (e) => e === boom);
});
t("a non-Helius URL is passed through and not counted", () => {
  const u = usageLib.create({ store: memStore(), now: () => T0, env: {}, autoFlush: false, fetchImpl: () => () => Promise.resolve(1) });
  u.hfetch("https://api.mainnet-beta.solana.com", { body: "{}" }, "c");
  u.hfetch("https://api.geckoterminal.com/x", {}, "c");
  assert.strictEqual(u.summary().total, 0);
});
t("REST endpoints get a method name; a JSON-RPC batch counts every item", () => {
  const u = usageLib.create({ store: memStore(), now: () => T0, env: {}, autoFlush: false });
  u.noteFetch("https://api.helius.xyz/v0/transactions?api-key=a", {}, "enh");
  u.noteFetch(new URL("https://api.helius.xyz/v0/addresses/Abc/transactions?api-key=a&limit=5"), undefined, "enh");
  u.noteFetch("https://mainnet.helius-rpc.com/?api-key=a", { body: JSON.stringify([{ id: 0, method: "getTransaction" }, { id: 1, method: "getTransaction" }, { id: 2, method: "getSlot" }]) }, "batcher");
  const s = u.summary();
  assert.strictEqual(s.total, 5);
  const m = Object.fromEntries(s.topMethods.map((x) => [x.k, x.v]));
  assert.deepStrictEqual(m, { getEnhancedTransactions: 1, getEnhancedTransactionsByAddress: 1, getTransaction: 2, getSlot: 1 });
});
t("without an explicit label the JSON-RPC id decides the caller", () => {
  const u = usageLib.create({ store: memStore(), now: () => T0, env: {}, autoFlush: false });
  u.noteFetch("https://mainnet.helius-rpc.com/?api-key=a", { body: JSON.stringify({ id: "autopsy-sigs-3", method: "getSignaturesForAddress" }) });
  u.noteFetch("https://mainnet.helius-rpc.com/?api-key=a", { body: JSON.stringify({ id: 7, method: "getSignaturesForAddress" }) });
  assert.deepStrictEqual(Object.fromEntries(u.summary().topCallers.map((x) => [x.k, x.v])), { "autopsy-sigs": 1, sdk: 1 });
});
t("fetchAs gives a web3.js `fetch:` option that counts under its label", async () => {
  const seen = [];
  const u = usageLib.create({ store: memStore(), now: () => T0, env: {}, autoFlush: false, fetchImpl: () => (url, init) => { seen.push(url); return Promise.resolve("ok"); } });
  const f = u.fetchAs("nq-wallet");
  assert.strictEqual(await f("https://mainnet.helius-rpc.com/?api-key=a", { body: JSON.stringify({ id: 4, method: "getAccountInfo" }) }), "ok");
  assert.strictEqual(seen.length, 1);
  assert.deepStrictEqual(u.summary().topCallers, [{ k: "nq-wallet", v: 1 }]);
});
t("the helper never throws: garbage in every argument, a store that throws, a clock that throws", () => {
  const evil = { get: () => { throw new Error("store get"); }, set: () => { throw new Error("store set"); } };
  const u = usageLib.create({ store: evil, now: () => T0, env: {}, autoFlush: false, fetchImpl: () => () => Promise.resolve(0) });
  const junk = [undefined, null, 0, NaN, "", "not a url", {}, [], { body: "{bad json" }, { body: 12 }, { get body() { throw new Error("getter"); } }, Symbol.iterator.toString(), { toString() { throw new Error("ts"); } }];
  for (const a of junk) for (const b of junk) {
    u.noteFetch(a, b, b); u.noteBody(a, b, b, b); u.noteProxy(a, b, b); u.note(a, b, b, b);
    try { u.hfetch(a, b, b); } catch (e) { /* fetch itself may throw; telemetry must not add to it */ }
  }
  u.flush(); u.summary(); u.hourly();
  const bad = usageLib.create({ store: memStore(), now: () => { throw new Error("clock"); }, env: {}, autoFlush: false });
  bad.note("m", "c", "h", "k1"); bad.noteProxy("1.1.1.1", "e", 1); bad.noteFetch("https://mainnet.helius-rpc.com/", {}, "c");
});
t("maps stay bounded under thousands of callers, IPs and methods", () => {
  const r = rig();
  const L = usageLib.LIMITS;
  for (let i = 0; i < 3000; i++) r.usage.note("m" + i, "caller-" + i, "h", "k1");
  for (let i = 0; i < 3000; i++) r.usage.noteProxy("10.0." + (i >> 8) + "." + (i & 255), "helius-rpc", 1 + (i % 7));
  const day = r.usage.dayDetail("2026-11-30"), hour = r.usage.hourDetail("2026-11-30T12");
  assert.ok(Object.keys(day.callers).length <= L.MAX_CALLERS + 1, "day callers " + Object.keys(day.callers).length);
  assert.ok(Object.keys(day.methods).length <= L.MAX_METHODS + 1, "day methods " + Object.keys(day.methods).length);
  assert.ok(Object.keys(day.proxyIps).length <= L.MAX_PROXY_IPS, "day ips " + Object.keys(day.proxyIps).length);
  assert.ok(Object.keys(hour.callers).length <= L.MAX_HOUR_CALLERS + 1, "hour callers " + Object.keys(hour.callers).length);
  assert.ok(Object.keys(hour.proxyIps).length <= L.MAX_HOUR_IPS, "hour ips " + Object.keys(hour.proxyIps).length);
  assert.strictEqual(day.total, 3000, "folding into 'other' never loses a call from the total");
  assert.strictEqual(hour.total, 3000);
  // and the heavy IPs survive the eviction, not the light ones
  r.usage.noteProxy("6.6.6.6", "helius-rpc", 5000);
  assert.strictEqual(r.usage.hourDetail("2026-11-30T12").proxyIps["6.6.6.6"], 5000);
});
t("a call through rpc.rpcFetch is counted exactly once, with its key", async () => {
  process.env.HELIUS_API_KEY = "KEY-ONE-secret"; delete process.env.HELIUS_API_KEY_2; delete process.env.FALLBACK_RPC_URL;
  const rpc = require("../lib/rpc");
  const realFetch = global.fetch; let n = 0;
  global.fetch = async () => { n++; return { ok: true, status: 200, json: async () => ({}) }; };
  try {
    usageLib.reset();
    await rpc.rpcFetch("https://mainnet.helius-rpc.com/?api-key=KEY-ONE-secret", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "reconcile", method: "getSlot", params: [] }) });
    assert.strictEqual(n, 1);
    const s = usageLib.summary();
    assert.strictEqual(s.total, 1, "once, not twice");
    assert.deepStrictEqual(s.keysUsed, { k1: 1 });
    assert.deepStrictEqual(s.topCallers, [{ k: "reconcile", v: 1 }]);
  } finally { global.fetch = realFetch; usageLib.reset(); }
});

// ── 2026-12-01 fixes ─────────────────────────────────────────────────────────────────────────────
t("a full DAY caller map does not turn the hour map's label into 'other'", () => {
  const r = rig();
  // 400 one-off labels spread over earlier hours of the SAME UTC day fill the day map (each hour map stays small)
  for (let h = 1; h <= 10; h++) { const c = {}; for (let i = 0; i < 40; i++) c["junk-" + h + "-" + i] = 1; seedHour(r, h, c); }
  for (let i = 0; i < 5; i++) r.usage.note("getBalance", "project-buybot", "mainnet.helius-rpc.com", "k1");
  const hr = r.usage.hourDetail("2026-11-30T12");
  assert.strictEqual(hr.callers["project-buybot"], 5, JSON.stringify(hr.callers).slice(0, 200));
  assert.strictEqual(r.usage.summary().total, 405);
  assert.strictEqual(Object.keys(r.usage.hourDetail("2026-11-30T12").callers).length, 1);
});
t("a public-proxy call with a UUID id is 'proxy'; a server-side rpcFetch call keeps its id label", async () => {
  process.env.HELIUS_API_KEY = "KEY-ONE-secret"; delete process.env.HELIUS_API_KEY_2; delete process.env.FALLBACK_RPC_URL;
  const rpc = require("../lib/rpc");
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
  try {
    usageLib.reset();
    const url = "https://mainnet.helius-rpc.com/?api-key=KEY-ONE-secret";
    const body = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "getSlot", params: [] });
    await rpc.rpcFetch(url, { method: "POST", body: body("a17f2d77-e875-41dc-98de") }, { caller: "proxy" });
    await rpc.rpcFetch(url, { method: "POST", body: body("premium") });
    const callers = Object.fromEntries(usageLib.summary().topCallers.map((c) => [c.k, c.v]));
    assert.deepStrictEqual(callers, { proxy: 1, premium: 1 });
  } finally { global.fetch = realFetch; usageLib.reset(); }
});
t("a fresh caller at 3,240/hour with only zero history raises no caller finding; a warm one 3x its median still does", async () => {
  const r = rig();
  seedBaseline(r, 48, { a: 100 });                  // 'a' is warm; 'fresh' has never been seen
  seedHour(r, 1, { a: 100, fresh: 3240 });
  let f = r.mon.evaluate();
  assert.ok(!f.some((x) => x.key === "caller:fresh"), "fresh caller must not alert: " + JSON.stringify(f.map((x) => x.key)));
  const r2 = rig();
  seedBaseline(r2, 48, { a: 100 });
  seedHour(r2, 1, { a: 3240 });
  f = r2.mon.evaluate();
  assert.ok(f.some((x) => x.key === "caller:a"), "warm caller 3x its median above the floor still alerts");
});
t("a steady new caller at 3,240/hour never alerts at 6, 12 or 23 hours of history in a full window", async () => {
  for (const k of [6, 12, 23]) {
    const r = rig();
    seedBaseline(r, 47, { a: 100 });
    for (let h = 2; h <= k + 1; h++) seedHour(r, h, { steady: 3240 });
    seedHour(r, 1, { a: 100, steady: 3240 });
    const f = r.mon.evaluate();
    assert.ok(!f.some((x) => x.key === "caller:steady"), k + " h: steady caller must not alert: " + JSON.stringify(f.map((x) => x.key)));
  }
});
t("a new caller that runs away (above the new-caller floor) alerts in its first hour; a warm runaway still alerts", async () => {
  const r = rig();
  seedBaseline(r, 47, { a: 100 });
  seedHour(r, 1, { a: 100, runaway: 9000 });
  assert.ok(r.mon.evaluate().some((x) => x.key === "caller:runaway"));
  const r2 = rig();
  seedBaseline(r2, 47, { a: 100, w: 3240 });
  seedHour(r2, 1, { a: 100, w: 12000 });
  assert.ok(r2.mon.evaluate().some((x) => x.key === "caller:w"));
});
t("replay of the 2026-12-01 shape: other ~3,750/h until midnight, then two steady bots, sends no caller alert at 01:02 or 07:02", async () => {
  const r = rig();
  r.clock.t = Date.UTC(2026, 11, 1, 7, 2);
  for (let h = 8; h <= 14; h++) seedHour(r, h, { other: 3750 });   // 17:00-23:00 on 11-30
  for (let h = 2; h <= 7; h++) seedHour(r, h, { "project-buybot": 3240, "clkn-buybot": 480 });
  seedHour(r, 1, { "project-buybot": 3240, "clkn-buybot": 480 });
  const f = r.mon.evaluate();
  assert.ok(!f.some((x) => x.kind === "caller"), JSON.stringify(f.map((x) => x.key)));
});

// ── the spike monitor ────────────────────────────────────────────────────────────────────────────
const nextHourAt = (r, min) => { r.clock.t = Math.floor(r.clock.t / H) * H + H + min * 60 * 1000; };

t("a quiet app never alerts, however much it grows relative to itself", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 3, b: 2 });
  seedHour(r, 1, { a: 40, b: 25 });          // 13x its median, but 65 calls an hour
  const out = await r.mon.tick();
  assert.strictEqual(r.sends.length, 0);
  assert.deepStrictEqual(out.findings, []);
});
t("a baseline, then a spike: total and the guilty caller alert in ONE silent-chat message", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { a: 1100, b: 40 });         // last full hour (11:00-11:59): 1140 vs median 100
  const out = await r.mon.tick();
  assert.strictEqual(r.sends.length, 1);
  assert.deepStrictEqual(out.alerted.sort(), ["caller:a", "total"]);
  const msg = r.sends[0];
  assert.ok(/1,140/.test(msg), "names the total");
  assert.ok(/11\.4×/.test(msg), "names the multiple of the median");
  assert.ok(/a 1,100/.test(msg), "names the top caller");
  assert.ok(/check the Helius dashboard; if the calls are not ours, rotate the key/.test(msg), "next step");
  assert.ok(/never shows here|never shows/.test(msg) && /access-control/.test(msg), "says what it cannot see");
});
t("below the absolute floor nothing alerts even at 10x the median", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 30, b: 20 });      // median 50
  seedHour(r, 1, { a: 500 });                 // 10x, but 500 < 600
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 0);
});
t("above the floor but not above factor x median: a big app having its normal hour does not alert", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 900, b: 300 });    // median 1200
  seedHour(r, 1, { a: 1500, b: 400 });        // 1900 > 600 but < 3600
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 0);
});
t("a cold baseline (under 24 hours) only alerts on a very large spike", async () => {
  const r = rig();
  seedBaseline(r, 10, { a: 60, b: 40 });
  seedHour(r, 1, { a: 900 });                 // above 600 but under 3 x 600
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 0, "cold + modest");
  seedHour(r, 1, { a: 1200 });                // now 2100 total... still under 1800? no: 2100 > 1800
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 1, "cold + huge");
});
t("one proxy IP over the per-hour limit alerts on its own", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { a: 60, b: 40 }, { "203.0.113.9": 2500, "198.51.100.1": 50 });
  const out = await r.mon.tick();
  assert.deepStrictEqual(out.alerted, ["ip:203.0.113.9"]);
  assert.ok(/203\.0\.113\.9/.test(r.sends[0]) && /2,500 requests/.test(r.sends[0]));
  assert.ok(/rate limit/.test(r.sends[0]) && !/check the Helius dashboard; if the calls are not ours, rotate the key/.test(r.sends[0]), "an IP-only alert points at a rate limit, not a key rotation");
});
t("an ordinary visitor never trips the IP alert: one busy page polling once a minute is 60 requests an hour, however many signatures each carries", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 60, b: 40 });
  const real = r.clock.t; r.clock.t = Math.floor(real / H) * H - H + 60000;
  for (let i = 0; i < 60; i++) r.usage.noteProxy("198.51.100.7", "helius-tx", 20);   // 20 signatures a minute: 1,200 billed calls
  r.clock.t = real;
  assert.strictEqual(r.usage.hourDetail("2026-11-30T11").proxyIps["198.51.100.7"], 1200);
  const out = await r.mon.tick();
  assert.deepStrictEqual(out.findings, [], "1,200 calls but only 60 requests");
  assert.strictEqual(r.sends.length, 0);
});
t("a huge alert still fits in one Telegram message: capped lists, a count of the rest, total and pace first", async () => {
  const r = rig({ t0: Date.UTC(2026, 10, 30, 18, 5, 0), env: { HELIUS_DIGEST_HOUR_UTC: "23" } });
  seedBaseline(r, 96, { a: 60, b: 40 }, 19);
  // the workers need 6+ non-zero prior hours of their own (a brand-new caller cannot alert on the caller test)
  for (let h = 18; h >= 2; h--) { const c = { a: 500 }; if (h <= 9) for (let i = 0; i < 40; i++) c["worker-" + i] = 10; seedHour(r, h, c); }
  const ips = {}; for (let i = 0; i < 80; i++) ips["203.0.113." + i] = 2400 + i;
  const callers = { a: 1500 }; for (let i = 0; i < 40; i++) callers["worker-" + i] = 700 + i;
  seedHour(r, 1, callers, ips);
  const out = await r.mon.tick();
  assert.strictEqual(out.sent, true, "the message was delivered (lastSendError: " + r.mon.status().lastSendError + ")");
  const msg = r.sends[0];
  assert.ok(msg.length < 4096, "length " + msg.length);
  assert.ok(msg.indexOf("Hourly total") > 0 && msg.indexOf("Hourly total") < msg.indexOf("Daily pace") && msg.indexOf("Daily pace") < msg.indexOf("Caller"), "total, pace, then the lists");
  assert.strictEqual((msg.match(/Public-proxy IP/g) || []).length, 10, "ten IP lines");
  assert.ok(/203\.0\.113\.79/.test(msg), "the heaviest IP is listed");
  assert.ok(/…and 70 more IPs/.test(msg) && /more callers/.test(msg), "says how many were left out");
  assert.strictEqual(out.alerted.filter((k) => k.startsWith("ip:")).length, 80, "every finding is marked, so the next tick does not resend the rest");
  const again = await (async () => { r.clock.t += 10 * 60 * 1000; return r.mon.tick(); })();
  assert.strictEqual(again.sent, false);
  assert.strictEqual(r.sends.length, 1);
});
t("a full hourly IP map still names a heavy newcomer (space-saving eviction)", () => {
  const r = rig();
  for (let i = 0; i < 80; i++) for (let k = 0; k < 30; k++) r.usage.noteProxy("10.1.0." + i, "helius-rpc", 25);
  for (let k = 0; k < 400; k++) r.usage.noteProxy("6.6.6.6", "helius-rpc", 25);
  const h = r.usage.hourDetail("2026-11-30T12");
  assert.ok(h.proxyReqs["6.6.6.6"] >= 400, "the farmer is in the hourly map with its requests: " + h.proxyReqs["6.6.6.6"]);
  assert.ok(h.proxyIps["6.6.6.6"] >= 9000, "and its billed calls");
  assert.ok(Object.keys(h.proxyIps).length <= usageLib.LIMITS.MAX_HOUR_IPS);
  assert.strictEqual(r.usage.hourly().pop().topProxyIp.ip, "6.6.6.6");
  assert.ok(r.usage.dayDetail("2026-11-30").proxyIps["6.6.6.6"].n >= 10000);
});
t("the first hours after a deploy: under 6 baseline hours says nothing, 6-23 hours judges against the median of the hours seen", async () => {
  const none = rig();
  seedBaseline(none, 4, { a: 60, b: 40 });
  seedHour(none, 1, { a: 5000 });
  await none.mon.tick();
  assert.strictEqual(none.sends.length, 0, "no baseline to judge a spike against");
  const busy = rig();
  seedBaseline(busy, 10, { a: 1500, b: 1000 });          // a busy app: 2,500 an hour is NORMAL (the old flat 1,800 limit alerted here)
  seedHour(busy, 1, { a: 1700, b: 1100 });               // 2,800 and a 1,700 caller
  await busy.mon.tick();
  assert.strictEqual(busy.sends.length, 0, "a busy app on a normal hour, cold or not");
  seedHour(busy, 1, { a: 9000 });                         // now a real spike (10,100 vs median 2,500)
  const out = await busy.mon.tick();
  assert.ok(out.alerted.includes("total") && out.alerted.includes("caller:a"), JSON.stringify(out.alerted));
});
t("days counted under the old rules are left out of the pace and digest baselines", async () => {
  const old = rig({ t0: Date.UTC(2026, 10, 30, 18, 5, 0) });
  seedBaseline(old, 96, { a: 60, b: 40 }, 19);
  for (let h = 18; h >= 2; h--) seedHour(old, h, { a: 500 });
  old.usage.flush();
  const blob = old.store.get("helius_usage_v1");
  delete blob.countingSince; old.store.set("helius_usage_v1", blob);        // what the previous build persisted
  const r = rig({ store: old.store, t0: Date.UTC(2026, 10, 30, 18, 5, 0) });
  assert.strictEqual(r.usage.countingSinceDay(), "2026-11-30", "stamped on first load");
  assert.strictEqual(r.store.get("helius_usage_v1").countingSince, "2026-11-30", "and persisted immediately, before any flush");
  const out = await r.mon.tick();
  assert.ok(!out.findings.includes("pace"), "the same data that alerts on a fresh install is not a pace alert: its baseline is not comparable");
  const same = rig({ store: r.store, t0: Date.UTC(2026, 10, 30, 18, 5, 0) });
  assert.strictEqual(same.usage.countingSinceDay(), "2026-11-30", "a restart keeps the stamp");
  const digStore = memStore(); digStore.set("helius_usage_v1", blob);        // the old build's data, no stamp, no monitor state
  const dig = rig({ store: digStore, t0: Date.UTC(2026, 10, 30, 13, 5, 0) });
  await dig.mon.tick();
  assert.ok(/no comparable baseline yet/.test(dig.sends[0] || ""), dig.sends[0]);
  const fresh = rig({ t0: Date.UTC(2026, 10, 30, 18, 5, 0) });
  assert.strictEqual(fresh.usage.countingSinceDay(), "", "a fresh install has no cut-off");
});
t("today's pace over 2x the 7-day daily median alerts (and not before it has a few hours of data)", async () => {
  const r = rig({ t0: Date.UTC(2026, 10, 30, 18, 5, 0) });
  seedBaseline(r, 96, { a: 60, b: 40 }, 19);  // earlier days: 2400/day
  for (let h = 18; h >= 2; h--) seedHour(r, h, { a: 500 }); // today 00:00-17:59 at 500/hr (under the 600 hourly floor)
  const out = await r.mon.tick();
  assert.deepStrictEqual(out.alerted, ["pace"]);
  assert.ok(/on pace for/.test(r.sends[0]));
  const early = rig({ t0: Date.UTC(2026, 10, 30, 3, 5, 0) });
  seedBaseline(early, 96, { a: 60, b: 40 }, 4);
  for (let h = 3; h >= 2; h--) seedHour(early, h, { a: 500 });
  await early.mon.tick();
  assert.strictEqual(early.sends.length, 0, "no projecting a day from its first hours");
});
t("dedupe: the same spike is told once per hour and re-alerted at most every 6 hours", async () => {
  const r = rig({ env: { HELIUS_SPIKE_MIN_PER_DAY: "100000000", HELIUS_DIGEST_HOUR_UTC: "23" } });   // isolate the hourly conditions from the pace alert and the digest
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { a: 1100 });
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 1);
  for (let i = 0; i < 5; i++) { r.clock.t += 10 * 60 * 1000; if (r.clock.t < Math.floor(T0 / H) * H + H) await r.mon.tick(); }
  r.clock.t = T0 + 20 * 60 * 1000; await r.mon.tick();
  r.clock.t = T0 + 50 * 60 * 1000; await r.mon.tick();
  assert.strictEqual(r.sends.length, 1, "ticks inside the same hour do not repeat it");
  // sustained: every hour keeps spiking, but nothing is re-sent for 6 h from the first alert
  for (let k = 1; k <= 5; k++) {
    r.clock.t = Math.floor(T0 / H) * H + k * H + 5 * 60 * 1000;
    seedHour(r, 1, { a: 1100 });
    await r.mon.tick();
  }
  assert.strictEqual(r.sends.length, 1, "no repeat inside 6 h of a sustained spike");
  r.clock.t = T0 + 6 * H + 5 * 60 * 1000;
  seedHour(r, 1, { a: 1100 });
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 2, "re-alerts once the 6 h window has passed");
});
t("a second, different condition in the same hour is not swallowed by the first one's dedupe", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { a: 1100 });
  await r.mon.tick();
  nextHourAt(r, 5);
  seedHour(r, 1, { a: 1100 }, { "203.0.113.50": 2100 });
  const out = await r.mon.tick();
  assert.deepStrictEqual(out.alerted, ["ip:203.0.113.50"]);
});
t("a FAILED send (null, a throw) marks nothing sent: the very next tick retries", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { a: 1100 });
  r.setSend(async () => null);                                 // tgSend's failure shape
  let out = await r.mon.tick();
  assert.strictEqual(out.sent, false);
  assert.deepStrictEqual(r.mon._state().alerts, {}, "no watermark written");
  assert.deepStrictEqual(r.mon._state().recent, []);
  assert.ok(r.mon.status().lastSendError);
  r.setSend(async () => { throw new Error("telegram down"); });
  out = await r.mon.tick();
  assert.strictEqual(out.sent, false);
  assert.deepStrictEqual(r.mon._state().alerts, {});
  r.setSend(async () => 42);
  out = await r.mon.tick();
  assert.strictEqual(out.sent, true, "recovered on the next tick");
  assert.ok(r.mon._state().alerts.total);
  assert.strictEqual(r.sends.length, 3);
  assert.strictEqual(r.mon.status().lastSendError, null);
  out = await r.mon.tick();
  assert.strictEqual(r.sends.length, 3, "and now it is deduped");
});
t("dedupe watermarks persist: a restart does not re-alert the same spike", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { a: 1100 });
  await r.mon.tick();
  r.usage.flush();
  const r2 = rig({ store: r.store, t0: T0 + 12 * 60 * 1000 });
  await r2.mon.tick();
  assert.strictEqual(r2.sends.length, 0);
});
t("caller labels and IPs from the public proxy are escaped before they reach the message", async () => {
  const r = rig();
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { "<b>x</b>&<script>": 1200 });
  await r.mon.tick();
  assert.ok(r.sends[0].includes("&lt;b&gt;x&lt;/b&gt;&amp;&lt;script&gt;"));
  assert.ok(!/<script>|<b>x<\/b>/.test(r.sends[0]));
});
t("HELIUS_SPIKE_ALERT_OFF=1 disables both the monitor and the digest", async () => {
  const r = rig({ env: { HELIUS_SPIKE_ALERT_OFF: "1" }, t0: Date.UTC(2026, 10, 30, 13, 5, 0) });
  seedBaseline(r, 72, { a: 60, b: 40 });
  seedHour(r, 1, { a: 5000 });
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 0);
  assert.strictEqual(r.mon.start(), false, "no timer started");
  assert.strictEqual(r.mon.status().enabled, false);
});
t("thresholds are env-tunable", async () => {
  const r = rig({ env: { HELIUS_SPIKE_MIN_PER_HOUR: "100", HELIUS_SPIKE_FACTOR: "1.5", HELIUS_SPIKE_CALLER_MIN_PER_HOUR: "100", HELIUS_PROXY_IP_ALERT_PER_HOUR: "50" } });
  seedBaseline(r, 72, { a: 30, b: 20 });
  seedHour(r, 1, { a: 130, b: 20 }, { "192.0.2.7": 60 });
  const out = await r.mon.tick();
  assert.deepStrictEqual(out.alerted.sort(), ["caller:a", "ip:192.0.2.7", "total"]);
  const th = r.mon.status().thresholds;
  assert.strictEqual(th.minPerHour, 100); assert.strictEqual(th.factor, 1.5); assert.strictEqual(th.proxyIpPerHour, 50);
  const d = monLib.thresholds({});
  assert.strictEqual(d.minPerHour, 600); assert.strictEqual(d.factor, 3); assert.strictEqual(d.proxyIpPerHour, 2000);
  assert.strictEqual(monLib.thresholds({ HELIUS_SPIKE_FACTOR: "junk", HELIUS_SPIKE_MIN_PER_HOUR: "-5" }).factor, 3, "junk falls back to the default");
  assert.strictEqual(monLib.thresholds({ HELIUS_SPIKE_MIN_PER_HOUR: "-5" }).minPerHour, 600);
});
t("tick never throws, whatever the sender, store or state does", async () => {
  const evilStore = { get: () => { throw new Error("get"); }, set: () => { throw new Error("set"); } };
  const usage = usageLib.create({ store: memStore(), now: () => T0, env: {}, autoFlush: false });
  const mon = monLib.createMonitor({ usage, store: evilStore, now: () => T0, env: {}, log: () => {}, send: async () => { throw new Error("x"); } });
  await mon.tick();
  await monLib.createMonitor({ usage, store: evilStore, now: () => T0, env: {}, log: () => {} }).tick();  // no sender at all
});

// ── the daily digest ─────────────────────────────────────────────────────────────────────────────
t("the digest goes out once a day, at/after 13:00 UTC, naming the numbers", async () => {
  const r = rig({ t0: Date.UTC(2026, 10, 30, 12, 50, 0) });
  // yesterday (2026-11-29) = 24 hours × 100, with a 20-call proxy IP; five earlier days the same
  for (let h = 12 + 24 * 6; h >= 13; h--) seedHour(r, h, { a: 60, b: 40 });
  r.clock.t = Date.UTC(2026, 10, 29, 20, 30, 0); r.usage.noteProxy("203.0.113.5", "helius-rpc", 20);
  r.clock.t = Date.UTC(2026, 10, 30, 12, 50, 0);
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 0, "before 13:00 UTC nothing is sent");
  r.clock.t = Date.UTC(2026, 10, 30, 13, 2, 0);
  const out = await r.mon.tick();
  assert.strictEqual(r.sends.length, 1);
  assert.deepStrictEqual(out.digest, { sent: true });
  const msg = r.sends[0];
  assert.ok(/2026-11-29/.test(msg), "dates itself");
  assert.ok(/2,400 calls/.test(msg), "yesterday's total");
  assert.ok(/vs the 7-day median/.test(msg) && /\+0%/.test(msg), "change vs the median");
  assert.ok(/a 1,440 · b 960/.test(msg), "top callers");
  assert.ok(/203\.0\.113\.5/.test(msg), "busiest proxy IP");
  r.clock.t = Date.UTC(2026, 10, 30, 13, 12, 0); await r.mon.tick();
  r.clock.t = Date.UTC(2026, 10, 30, 22, 0, 0); await r.mon.tick();
  assert.strictEqual(r.sends.length, 1, "once per day");
  r.clock.t = Date.UTC(2026, 11, 1, 13, 2, 0);
  for (let h = 37; h >= 14; h--) seedHour(r, h, { a: 60, b: 40 });   // 2026-11-30, the day the next digest reports
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 2, "and again the next day");
  assert.strictEqual(r.mon.status().lastDigestDate, "2026-12-01");
});
t("a failed digest send does not mark the day done: it retries on the next tick", async () => {
  const r = rig({ t0: Date.UTC(2026, 10, 30, 13, 2, 0) });
  for (let h = 12 + 24 * 3; h >= 13; h--) seedHour(r, h, { a: 60, b: 40 });
  r.clock.t = Date.UTC(2026, 10, 30, 13, 2, 0);
  r.setSend(async () => null);
  let out = await r.mon.tick();
  assert.deepStrictEqual(out.digest, { sent: false });
  assert.strictEqual(r.mon.status().lastDigestDate, null);
  r.setSend(async () => 5);
  r.clock.t += 10 * 60 * 1000;
  out = await r.mon.tick();
  assert.deepStrictEqual(out.digest, { sent: true });
  assert.strictEqual(r.mon.status().lastDigestDate, "2026-11-30");
  r.clock.t += 10 * 60 * 1000; await r.mon.tick();
  assert.strictEqual(r.sends.length, 2, "one failed + one delivered, then quiet");
});
t("no data for yesterday means no digest (and nothing marked)", async () => {
  const r = rig({ t0: Date.UTC(2026, 10, 30, 14, 0, 0) });
  await r.mon.tick();
  assert.strictEqual(r.sends.length, 0);
  assert.strictEqual(r.mon.status().lastDigestDate, null);
});

// ── wiring (source assertions: the parts a pure test cannot reach) ───────────────────────────────
const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
t("the monitor sends through tgSend, silent, to the operator chat — never a public room", () => {
  const i = server.indexOf('require("./lib/helius-monitor").createMonitor(');
  assert.ok(i > 0, "monitor is created in server.js");
  const blk = server.slice(i, server.indexOf("});", i) + 3);
  assert.ok(/tgSend\(operatorChatId\(\) \|\| OPERATOR_DM_FALLBACK, text, null, \{ silent: true \}\)/.test(blk), blk);
  assert.ok(!/TELEGRAM_CHAT_ID|roseRoomOk|postToX|ROSE/.test(blk));
  const lib = fs.readFileSync(path.join(ROOT, "lib", "helius-monitor.js"), "utf8");
  assert.ok(!/api\.telegram\.org|postToX|TELEGRAM_CHAT_ID|roseRoomOk/.test(lib.replace(/\/\/.*$/gm, "")), "the lib makes no send of its own");
});
t("the monitor is started inside the scheduler block, and the route serves hourly + monitor + coverage", () => {
  assert.ok(/heliusMonitor\.start\(\);/.test(server));
  const i = server.indexOf('app.get("/api/helius-usage"');
  const blk = server.slice(i, i + 900);
  assert.ok(/hourly: heliusUsage\.hourly\(\)/.test(blk) && /monitor: heliusMonitor\.status\(\)/.test(blk) && /coverage: HELIUS_COVERAGE_NOTE/.test(blk));
  assert.ok(/adminGuarded\(ADMIN_404/.test(blk), "still admin-gated");
});
// Source files under version control only: a build output (dist-store-google/, written by the store
// edition test earlier in CI, is gitignored but sits in the tree) must not be scanned.
const { execFileSync } = require("child_process");
const SKIP_DIRS = new Set(["node_modules", "dist", "public", "scripts", "docs", "src", "data", "store-edition", "packages", "tools"]);
function trackedSources() {
  const out = execFileSync("git", ["ls-files", "-z", "--", "*.js", "*.cjs", "*.mjs"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\0").filter(Boolean).filter((rel) => !rel.split("/").slice(0, -1).some((seg) => SKIP_DIRS.has(seg) || /^dist/.test(seg)));
}
t("the coverage ratchets scan tracked files only (a gitignored build directory cannot fail them)", () => {
  const list = trackedSources();
  assert.ok(list.includes("server.js") && list.includes("lib/helius-usage.js"), "finds the real sources");
  assert.ok(!list.some((f) => /^dist/.test(f) || f.startsWith("scripts/")), "no build output, no scripts");
  const ignored = execFileSync("git", ["check-ignore", "dist-store-google/x.js"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  assert.strictEqual(ignored, "dist-store-google/x.js", "dist-store-*/ is the gitignored build output this guards against");
});
t("COVERAGE RATCHET: no bare fetch() aimed at Helius survives anywhere (use heliusUsage.hfetch / fetchAs, or rpc.rpcFetch)", () => {
  const stray = [];
  for (const rel of trackedSources()) {
    if (rel === "lib/helius-usage.js" || rel === "normie-quest/src/game_logic.js") continue;
    const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split("\n");
    lines.forEach((ln, i) => {
      const re = /(?<![\w.$])fetch\(/g; let m;
      while ((m = re.exec(ln))) {
        const call = lines.slice(i, i + 2).join(" ").slice(m.index, m.index + 160);
        const back = lines.slice(Math.max(0, i - 30), i).join("\n");
        const direct = /helius|HELIUS|rpcUrl|rpcEndpoint|RPC_URL/i.test(call);
        const arg = (call.match(/fetch\(\s*([A-Za-z_$][\w$]*)/) || [])[1];
        const viaVar = arg && !direct && new RegExp("(?:const|let|var)\\s+" + arg + "\\s*=[^;]*?(helius|HELIUS|rpcUrl)", "s").test(back);
        if (direct || viaVar) stray.push(rel + ":" + (i + 1) + "  " + ln.trim().slice(0, 100));
      }
    });
  }
  assert.deepStrictEqual(stray, [], "uncounted Helius call(s):\n    " + stray.join("\n    "));
});
t("no `new Connection(<helius url>, \"confirmed\")` without the counting fetch", () => {
  const bad = [];
  for (const rel of trackedSources()) {
    if (rel === "lib/rpc.js") continue;   // the failover Connection: fetch: rpcFetch counts it
    fs.readFileSync(path.join(ROOT, rel), "utf8").split("\n").forEach((ln, i) => { if (/new (?:\(web3\(\)\.)?Connection\)?\(/.test(ln) && !/fetch:/.test(ln)) bad.push(rel + ":" + (i + 1)); });
  }
  assert.deepStrictEqual(bad, [], "Connection(s) that bypass the counter: " + bad.join(", "));
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log("  ✓ " + name); }
    catch (e) { fail++; console.log("  ✗ " + name + "\n    " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join("\n    ") : e)); }
  }
  console.log(`\n${fail ? "FAILED" : "all passed"} (${pass} passed${fail ? `, ${fail} failed` : ""})`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(fail ? 1 : 0);
})();
