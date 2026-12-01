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
  let mode = "err", calls = 0, clock = 0;
  const svc = G.createHoldersService({ crawl: async () => { calls++; if (mode === "err") throw new Error("429"); return 0; }, now: () => clock });
  await assert.rejects(() => svc.get("M1"));
  clock = 11 * 60 * 1000; mode = "zero"; await assert.rejects(() => svc.get("M1"));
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
const tx = (sig) => ({ signature: sig, timestamp: 1700000000, type: "SWAP", accountData: [{ account: "x" }] });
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
  assert(/staleSigs\.has\(s\.signature\).*\) \{ rememberSig\(s\.signature\)/.test(p));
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
  assert.strictEqual(V({ total: 40_300_000, pendingDrop: first.pendingDrop }).action, "skip");   // same instant (manual re-run) does not count
  const later = { now: () => first.pendingDrop.at + 11 * 60 * 1000 };
  assert.strictEqual(V({ total: 40_300_000, pendingDrop: first.pendingDrop, ...later }).action, "accept");  // settled, a later tick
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

// ---- review-round fixes ------------------------------------------------------------------------
t("holders: a failing crawl backs off instead of re-crawling on every poll", async () => {
  let calls = 0, clock = 0;
  const svc = G.createHoldersService({ crawl: async () => { calls++; throw new Error("429"); }, now: () => clock, ttlMs: 600000 });
  await assert.rejects(() => svc.get("M1"));
  for (let i = 0; i < 20; i++) { clock += 1000; await assert.rejects(() => svc.get("M1")); }
  assert.strictEqual(calls, 1);
  clock = 601000; await assert.rejects(() => svc.get("M1"));
  assert.strictEqual(calls, 2); // retried once the window passed
});
t("holders: backoff serves the stale value and a later success clears it", async () => {
  let calls = 0, clock = 0, fail = false;
  const svc = G.createHoldersService({ crawl: async () => { calls++; if (fail) throw new Error("x"); return 9; }, now: () => clock, ttlMs: 1000 });
  await svc.get("M1"); clock = 2000; fail = true;
  assert.deepStrictEqual(await svc.get("M1"), { holderCount: 9, stale: true });
  clock = 2500; assert.deepStrictEqual(await svc.get("M1"), { holderCount: 9, stale: true });
  assert.strictEqual(calls, 2);
  clock = 4000; fail = false; assert.deepStrictEqual(await svc.get("M1"), { holderCount: 9, stale: false });
  assert.strictEqual(svc._failed.size, 0);
});
t("holders: the crawl spaces its pages", () => {
  const crawl = SRC.slice(SRC.indexOf("const holdersService"), SRC.indexOf('app.get("/api/holders"'));
  assert(/setTimeout\(r, 500\)/.test(crawl));
});
t("tx: an un-enriched stub (empty accountData, UNKNOWN) is not cached; an enriched parse is", () => {
  assert(!G.cacheableTx("a", { signature: "a", timestamp: 5, type: "UNKNOWN", accountData: [] }));
  assert(!G.cacheableTx("a", { signature: "a", timestamp: 5, accountData: [], tokenTransfers: [] }));
  assert(G.cacheableTx("a", { signature: "a", timestamp: 5, type: "UNKNOWN", accountData: [{ account: "x" }] }));
  assert(G.cacheableTx("a", { signature: "a", timestamp: 5, type: "SWAP", accountData: [] }));
});
t("tx: the cache is capped by bytes, not just count", () => {
  const c = G.createTxCache({ max: 1000, maxBytes: 20000 });
  const big = (s) => ({ signature: s, timestamp: 1, type: "SWAP", pad: "x".repeat(800) });
  for (let i = 0; i < 100; i++) c.set("s" + i, big("s" + i));
  assert(c.bytes <= 20000 && c.size < 100, "bytes=" + c.bytes + " size=" + c.size);
  assert(c.get("s99") && c.get("s99").signature === "s99"); // newest survives
  c.set("huge", { signature: "huge", timestamp: 1, type: "SWAP", pad: "y".repeat(5000) });
  assert.strictEqual(c.get("huge"), null); // one entry over 5% of the budget is not stored
});
t("tx: the upstream budget stops a repeat caller; over budget serves cache only, no upstream call", async () => {
  let clock = 0;
  const b = G.createUpstreamBudget({ perKey: 3, global: 100, windowMs: 600000, now: () => clock });
  const c = G.createTxCache(), calls = [];
  await G.resolveTxs(c, ["hit"], upstream(calls, (l) => ok(l.map(tx))));
  let throttledSeen = 0;
  for (let i = 0; i < 60; i++) { // the forgotten tab: one NEW (or never-indexed) signature each minute
    clock += 60000;
    const r = await G.resolveTxs(c, ["hit", "new" + i], upstream(calls, () => ok([])), { canFetch: () => b.take("ip") });
    if (r.throttled) throttledSeen++;
    assert.deepStrictEqual(r.body.map((x) => x.signature), ["hit"]);
  }
  assert(calls.length <= 1 + 3 * 6 + 3, "upstream calls: " + calls.length); // 3 per 10 min window over 60 min
  assert(throttledSeen > 30);
  const b2 = G.createUpstreamBudget({ perKey: 100, global: 2, now: () => 0 });
  assert(b2.take("a") && b2.take("b") && !b2.take("c"));
});
t("bags page: skips a hidden tab and does not re-send signatures it already has or tried", () => {
  const h = fs.readFileSync(path.join(__dirname, "..", "public", "bags.html"), "utf8");
  const f = h.slice(h.indexOf("async function lfLoad()"), h.indexOf("function lfSortVal"));
  assert(/document\.hidden/.test(f) && /!lfAges\[t\.tokenMint\]/.test(f) && /lfTxTried/.test(f));
});
t("poller: a signature with a retry entry is never stale-skipped", () => {
  const p = SRC.slice(SRC.indexOf("async function pollSinglePool"), SRC.indexOf("async function reconcileMissedTrades"));
  assert(/staleSigs\.has\(s\.signature\) && !pollParseAttempts\.has\(s\.signature\)/.test(p));
  assert(!/~20 min at the 30s/.test(SRC));
});
t("lock: a confirming read must be from a later tick (and a young pending is kept, not reset)", () => {
  const T0 = 1_000_000;
  const first = G.lockReadVerdict({ prev: 100e6, total: 60e6, partial: false, success: true, now: () => T0 });
  assert.strictEqual(first.action, "skip"); assert.strictEqual(first.pendingDrop.at, T0);
  const soon = G.lockReadVerdict({ prev: 100e6, total: 60e6, partial: false, success: true, pendingDrop: first.pendingDrop, now: () => T0 + 5000 });
  assert.strictEqual(soon.action, "skip"); assert.strictEqual(soon.pendingDrop.at, T0);
  const later = G.lockReadVerdict({ prev: 100e6, total: 60e6, partial: false, success: true, pendingDrop: first.pendingDrop, now: () => T0 + 11 * 60000 });
  assert.strictEqual(later.action, "accept");
});
t("lock: classifyAddressTypes flags a failed getMultipleAccounts and getLockedSupply treats it as partial", async () => {
  assert(/out\.failed = true/.test(SRC) && /cls && cls\.failed\) partial = true/.test(SRC));
  // behavioural check of the classifier's failure detection, extracted from the real source
  const src = SRC.slice(SRC.indexOf("async function classifyAddressTypes"), SRC.indexOf("// -- Snapshot — token-agnostic"));
  const vm = require("vm");
  const { PublicKey } = require("@solana/web3.js");
  const ctx = { PublicKey, KNOWN_SERVICE_WALLETS: {}, DEX_PROGRAMS: new Set(), LOCKER_PROGRAMS: new Set(), TOKEN_PROGRAMS: new Set(), PROGRAM_LABELS: {}, console };
  vm.createContext(ctx); vm.runInContext(src + ";this.fn=classifyAddressTypes;", ctx);
  const pda = PublicKey.findProgramAddressSync([Buffer.from("t")], new PublicKey("11111111111111111111111111111111"))[0].toBase58();
  for (const bad of [{ error: { code: 429 } }, { result: {} }, { result: { value: [] } }]) {
    const m = await ctx.fn([pda], async () => bad);
    assert.strictEqual(m.failed, true);
  }
  const good = await ctx.fn([pda], async () => ({ result: { value: [{ owner: "11111111111111111111111111111111" }] } }));
  assert(!good.failed);
});

(async () => {
  let pass = 0, fail = 0;
  for (const [name, fn] of queue) {
    try { await fn(); pass++; console.log("ok   " + name); } catch (e) { fail++; console.log("FAIL " + name + "\n     " + (e && e.message)); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
