#!/usr/bin/env node
"use strict";
// Helius FREE-plan guards: holders cache + single-flight, per-signature tx cache, CLKN poller replay
// horizon, lock-watcher baseline protection. Offline: every clock and upstream is injected. Source
// assertions pin the server.js wiring the pure helpers cannot reach (they fail on the pre-guard code).
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const G = require("../lib/helius-free-plan-guards");
const SRC = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

const queue = [];
const t = (name, fn) => queue.push([name, fn]);
const tick = () => new Promise((r) => setImmediate(r));

// ---- 1. holders -------------------------------------------------------------------------------
t("holders: N concurrent misses make ONE upstream crawl", async () => {
  let calls = 0;
  const svc = G.createHoldersService({ crawl: async () => { calls++; await tick(); return 1234; } });
  const rs = await Promise.all(Array.from({ length: 8 }, () => svc.get("M1")));
  assert.strictEqual(calls, 1);
  assert(rs.every((r) => r.holderCount === 1234 && r.stale === false));
});
t("holders: a second call within the TTL makes none; after the TTL it re-crawls", async () => {
  let calls = 0, clock = 0;
  const svc = G.createHoldersService({ crawl: async () => { calls++; return 10 + calls; }, now: () => clock, ttlMs: 600000 });
  await svc.get("M1"); clock = 599999; const hit = await svc.get("M1");
  assert.strictEqual(calls, 1); assert.strictEqual(hit.holderCount, 11);
  clock = 600001; const again = await svc.get("M1");
  assert.strictEqual(calls, 2); assert.strictEqual(again.holderCount, 12);
});
t("holders: a failed or empty crawl is never cached as 0", async () => {
  let mode = "err", calls = 0;
  const svc = G.createHoldersService({ crawl: async () => { calls++; if (mode === "err") throw new Error("429"); return 0; } });
  await assert.rejects(() => svc.get("M1"));
  mode = "zero"; await assert.rejects(() => svc.get("M1"));
  assert.strictEqual(svc._cache.size, 0);
  assert.strictEqual(calls, 2); // nothing cached, so the next call tries again
});
t("holders: serves the last good value (stale) when a refresh fails", async () => {
  let clock = 0, fail = false;
  const svc = G.createHoldersService({ crawl: async () => { if (fail) throw new Error("down"); return 777; }, now: () => clock });
  await svc.get("M1"); clock = 700000; fail = true;
  const r = await svc.get("M1");
  assert.deepStrictEqual(r, { holderCount: 777, stale: true });
});
t("holders: the mint map is bounded", async () => {
  const svc = G.createHoldersService({ crawl: async () => 5, max: 3 });
  for (let i = 0; i < 10; i++) await svc.get("M" + i);
  assert.strictEqual(svc._cache.size, 3);
});
t("holders: server.js uses the service and the crawl throws on an empty/errored page", () => {
  assert(/holdersService\.get\(/.test(SRC), "route must go through holdersService");
  const crawl = SRC.slice(SRC.indexOf("const holdersService"), SRC.indexOf('app.get("/api/holders"'));
  assert(/data\.error/.test(crawl) && /empty first page/.test(crawl), "crawl must reject error and empty first page");
});

// ---- 2. helius-tx ------------------------------------------------------------------------------
const tx = (sig) => ({ signature: sig, timestamp: 1700000000, type: "SWAP" });
const upstream = (calls, impl) => async (list) => { calls.push(list.slice()); return impl(list); };
const ok = (arr) => ({ status: 200, text: JSON.stringify(arr) });
t("tx: all-cached signatures make zero upstream calls", async () => {
  const c = G.createTxCache(), calls = [];
  await G.resolveTxs(c, ["a", "b"], upstream(calls, (l) => ok(l.map(tx))));
  const r = await G.resolveTxs(c, ["b", "a"], upstream(calls, () => { throw new Error("must not be called"); }));
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(r.body.map((x) => x.signature), ["b", "a"]); // request order kept
});
t("tx: a mixed request sends only the uncached signatures, response in request order", async () => {
  const c = G.createTxCache(), calls = [];
  await G.resolveTxs(c, ["a"], upstream(calls, (l) => ok(l.map(tx))));
  const r = await G.resolveTxs(c, ["a", "b", "c"], upstream(calls, (l) => ok(l.map(tx))));
  assert.deepStrictEqual(calls[1], ["b", "c"]);
  assert.deepStrictEqual(r.body.map((x) => x.signature), ["a", "b", "c"]);
});
t("tx: errors, nulls and unindexed parses are never cached", async () => {
  const c = G.createTxCache(), calls = [];
  const e = await G.resolveTxs(c, ["a"], upstream(calls, () => ({ status: 429, text: '{"error":"rate"}' })));
  assert.deepStrictEqual(e.passthrough, { status: 429, text: '{"error":"rate"}' });
  await G.resolveTxs(c, ["a", "b"], upstream(calls, () => ok([null, { signature: "b" }])));      // null + no timestamp
  await G.resolveTxs(c, ["a", "b"], upstream(calls, () => ok([])));                               // not indexed yet
  assert.strictEqual(c.size, 0);
  await G.resolveTxs(c, ["a", "b"], upstream(calls, (l) => ok(l.map(tx))));
  assert.deepStrictEqual(calls[calls.length - 1], ["a", "b"]); // still asked upstream each time until it parsed
  assert.strictEqual(c.size, 2);
});
t("tx: the cache is bounded (LRU) and honours its TTL", async () => {
  let clock = 0;
  const c = G.createTxCache({ max: 2, ttlMs: 1000, now: () => clock });
  c.set("a", tx("a")); c.set("b", tx("b")); c.get("a"); c.set("c", tx("c"));
  assert.strictEqual(c.get("b"), null); assert(c.get("a") && c.get("c"));
  clock = 5000; assert.strictEqual(c.get("a"), null);
});
t("tx: server.js routes /api/helius-tx through the cache and keeps noteProxy", () => {
  const h = SRC.slice(SRC.indexOf('app.post("/api/helius-tx"'));
  assert(/freePlanGuards\.resolveTxs\(heliusTxCache/.test(h.slice(0, 6000)));
  assert(/heliusUsage\.noteProxy\(_ip, "helius-tx"/.test(h.slice(0, 6000)));
});

// ---- 3. CLKN poller horizon --------------------------------------------------------------------
t("poller: a stale transaction is marked for skipping, a fresh one is not", () => {
  const now = 1_800_000_000;
  const sigs = [
    { signature: "new", blockTime: now - 30 },
    { signature: "old", blockTime: now - 3600 },
    { signature: "noTime" },
    { signature: "cursor", blockTime: now - 7200 },
    { signature: "beyond", blockTime: now - 9000 },
  ];
  const s = G.staleSigSet(sigs, "cursor", { maxAgeS: 900, nowS: now });
  assert.deepStrictEqual([...s], ["old"]);
  assert(!s.has("new") && !s.has("noTime") && !s.has("beyond"));
});
t("poller: pollSinglePool applies the horizon before queueing a signature; reconcile is untouched", () => {
  const p = SRC.slice(SRC.indexOf("async function pollSinglePool"), SRC.indexOf("async function reconcileMissedTrades"));
  assert(/staleSigSet\(sigs, lastSeen, \{ maxAgeS: BUYBOT_REPLAY_MAX_AGE_S \}\)/.test(p));
  assert(/staleSigs\.has\(s\.signature\)\) \{ rememberSig\(s\.signature\)/.test(p));
  assert(p.indexOf("staleSigs.has") < p.indexOf("newSigs.push"));
});

// ---- 4. lock watcher ---------------------------------------------------------------------------
const V = (o) => G.lockReadVerdict(Object.assign({ prev: 100_000_000, total: 100_000_000, partial: false, success: true }, o));
t("lock: failed, partial and zero reads do not move the baseline", () => {
  assert.strictEqual(V({ success: false }).action, "skip");
  assert.strictEqual(V({ partial: true, total: 50_000_000 }).action, "skip");
  assert.strictEqual(V({ total: 0 }).action, "skip");
  assert.strictEqual(V({ total: NaN }).action, "skip");
  assert.strictEqual(G.lockReadVerdict({ prev: 100_000_000, total: 0, partial: false, success: true, pendingDrop: { total: 0 } }).action, "skip"); // zero never self-confirms
});
t("lock: an implausible drop is held until a second read agrees; a small unlock is accepted", () => {
  const first = V({ total: 40_000_000 });
  assert.strictEqual(first.action, "skip"); assert(first.pendingDrop && first.pendingDrop.total === 40_000_000);
  assert.strictEqual(V({ total: 70_000_000, pendingDrop: first.pendingDrop }).action, "skip");   // a different level
  assert.strictEqual(V({ total: 40_300_000, pendingDrop: first.pendingDrop }).action, "accept");  // settled
  assert.strictEqual(V({ total: 90_000_000 }).action, "accept");                                  // a normal expiry
});
t("lock: a genuine increase (and the first-ever read) still pass through", () => {
  const up = V({ total: 130_000_000 });
  assert.strictEqual(up.action, "accept"); assert.strictEqual(up.pendingDrop, null);
  assert.strictEqual(G.lockReadVerdict({ prev: null, total: 5, partial: false, success: true }).action, "accept");
});
t("lock: after a skipped zero the recovery is measured against the UNCHANGED baseline", () => {
  const base = 100_000_000;
  assert.strictEqual(V({ prev: base, total: 0 }).action, "skip");        // baseline stays 100M
  const rec = V({ prev: base, total: 100_000_000 });                       // recovery: delta 0, no phantom lock
  assert.strictEqual(rec.action, "accept"); assert.strictEqual(rec.total, undefined);
});
t("lock: server.js consults the verdict before any baseline write, and a 429 body is a partial read", () => {
  const w = SRC.slice(SRC.indexOf("async function lockWatchTick"), SRC.indexOf("const delta = total - base;"));
  assert(/lockReadVerdict\(/.test(w) && /action === "skip"\) \{[^}]*return;/.test(w));
  const pre = w.slice(0, w.indexOf("if (typeof base !== \"number\")"));
  assert(/lockReadVerdict\(/.test(pre) && !/kv\.set\("lockWatchTotal"/.test(pre), "no baseline write before the verdict");
  const g = SRC.slice(SRC.indexOf("async function getLockedSupply"), SRC.indexOf("const holders = accts"));
  assert(/r\.error \|\| !r\.result\) \{ partial = true/.test(g));
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log("ok   " + name); } catch (e) { fail++; console.log("FAIL " + name + "\n     " + (e && e.message)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
