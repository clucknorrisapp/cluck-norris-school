"use strict";
// Pure helpers behind the Helius FREE-plan guards (1M credits/month, 10 RPC/s, DAS 2/s, Enhanced
// Transactions 2/s). No network, no kv, no clock of their own (every clock is injectable), so
// scripts/helius-free-plan-guards-test.cjs can drive each rule directly. server.js wires them in.
//
//  1. createHoldersService  - /api/holders: 10-minute per-mint cache + single-flight, never caches a
//                             failed/partial/empty crawl, serves the last good value (stale) on error.
//  2. createTxCache/resolveTxs - per-signature LRU for an Enhanced-Transactions proxy (no server caller since /api/helius-tx was removed with the /bags page, 2026-12-01).
//  3. staleSigSet           - CLKN poller replay horizon (same rule as the CUNA/project bot).
//  4. lockReadVerdict       - lock watcher: a failed/partial/implausibly-low read must not move the baseline.

const { freshSince } = require("./sig-cursor");

// ---- 1. holders -------------------------------------------------------------------------------
function createHoldersService({ crawl, ttlMs = 10 * 60 * 1000, failBackoffMs = ttlMs, max = 50, now = Date.now } = {}) {
  const failed = new Map();    // mint -> { at, message }  (a failed crawl is not retried inside failBackoffMs)
  const cache = new Map();     // mint -> { holderCount, at }   (insertion order = oldest first)
  const inflight = new Map();  // mint -> Promise<number>
  function remember(mint, holderCount) {
    cache.delete(mint);
    cache.set(mint, { holderCount, at: now() });
    while (cache.size > max) cache.delete(cache.keys().next().value);
  }
  // -> { holderCount, stale: boolean }  or throws when there is nothing good to serve.
  async function get(mint) {
    const hit = cache.get(mint);
    if (hit && now() - hit.at < ttlMs) return { holderCount: hit.holderCount, stale: false };
    // Backoff: after a failed crawl, polls inside the window get the stale value (or the error)
    // WITHOUT a new crawl, so a throttled multi-page mint is not re-crawled on every poll.
    const f = failed.get(mint);
    if (f && !inflight.has(mint) && now() - f.at < failBackoffMs) {
      if (hit) return { holderCount: hit.holderCount, stale: true };
      throw new Error(f.message);
    }
    let p = inflight.get(mint);
    if (!p) {
      p = (async () => {
        const n = await crawl(mint);
        // A real crawl yields a positive integer. 0 / NaN means an empty or errored page slipped
        // through: never cache it as an answer.
        if (!Number.isInteger(n) || n <= 0) throw new Error("holders crawl returned no usable count");
        remember(mint, n);
        failed.delete(mint);
        return n;
      })().finally(() => { inflight.delete(mint); });
      inflight.set(mint, p);
    }
    try {
      return { holderCount: await p, stale: false };
    } catch (e) {
      failed.set(mint, { at: now(), message: (e && e.message) || "holders crawl failed" });
      while (failed.size > max) failed.delete(failed.keys().next().value);
      if (hit) return { holderCount: hit.holderCount, stale: true };
      throw e;
    }
  }
  return { get, _cache: cache, _inflight: inflight, _failed: failed };
}

// ---- 2. enhanced transactions -----------------------------------------------------------------
// Entries are stored SERIALIZED and the cache is capped by total bytes as well as count, so a
// stranger picking huge multi-hop transactions cannot grow the heap without bound.
function createTxCache({ max = 2000, maxBytes = 20 * 1024 * 1024, ttlMs = 7 * 24 * 3600 * 1000, now = Date.now } = {}) {
  const m = new Map(); // sig -> { text, at }
  let bytes = 0;
  const drop = (k) => { const e = m.get(k); if (e) { bytes -= e.text.length; m.delete(k); } };
  return {
    get(sig) {
      const e = m.get(sig);
      if (!e) return null;
      if (now() - e.at > ttlMs) { drop(sig); return null; }
      m.delete(sig); m.set(sig, e); // LRU touch
      try { return JSON.parse(e.text); } catch (_) { drop(sig); return null; }
    },
    set(sig, tx) {
      let text;
      try { text = JSON.stringify(tx); } catch (_) { return; }
      if (typeof text !== "string" || text.length > maxBytes / 20) return; // one entry never takes more than 5% of the budget
      drop(sig);
      m.set(sig, { text, at: now() }); bytes += text.length;
      while (m.size > max || bytes > maxBytes) drop(m.keys().next().value);
    },
    get size() { return m.size; },
    get bytes() { return bytes; },
  };
}
// Only a parsed, ENRICHED transaction is final: an object that names its own signature, carries a
// block timestamp, and shows real parse output (accountData / tokenTransfers / nativeTransfers, or
// a type other than UNKNOWN). The Enhanced API returns freshly landed transactions as a stub with
// empty accountData before enrichment; caching that would serve the stub as final for days.
function cacheableTx(sig, tx) {
  if (!tx || typeof tx !== "object" || tx.signature !== sig || !(Number(tx.timestamp) > 0)) return false;
  const has = (k) => Array.isArray(tx[k]) && tx[k].length > 0;
  const typed = typeof tx.type === "string" && tx.type !== "" && tx.type !== "UNKNOWN";
  return has("accountData") || has("tokenTransfers") || has("nativeTransfers") || typed;
}
// fetchUpstream(list) -> { status, text }. Returns { status, body } (body = array, request order)
// on success, or { passthrough: { status, text } } for anything that is not a clean parsed array.
async function resolveTxs(cache, sigs, fetchUpstream, { canFetch = () => true } = {}) {
  let missing = [...new Set(sigs.filter((s) => cache.get(s) === null))];
  let throttled = false;
  if (missing.length && !canFetch()) { throttled = true; missing = []; } // over budget: cached rows only
  const fetched = new Map();
  const extras = [];
  if (missing.length) {
    const up = await fetchUpstream(missing);
    let parsed;
    try { parsed = JSON.parse(up.text); } catch (_) { parsed = undefined; }
    if (up.status !== 200 || !Array.isArray(parsed)) return { passthrough: { status: up.status, text: up.text } };
    const want = new Set(missing);
    for (const t of parsed) {
      if (t && typeof t.signature === "string" && want.has(t.signature)) {
        fetched.set(t.signature, t);
        if (cacheableTx(t.signature, t)) cache.set(t.signature, t);
      } else if (t) extras.push(t);
    }
  }
  const body = [];
  for (const s of sigs) {
    const t = fetched.get(s) || cache.get(s);
    if (t) body.push(t);
  }
  return { status: 200, body: body.concat(extras), upstreamSigs: missing.length, throttled };
}

// Upstream budget for the public proxy: at most `perKey` units per `windowMs` for one key (an IP)
// and `global` overall. Over budget, the caller serves what the cache holds or refuses, and skips the
// upstream call. A unit is one call by default; `take(key, weight)` spends `weight` units at once, so
// a JSON-RPC batch is counted by its members (and a DAS member as several) rather than as one request.
// `perKey: Infinity` makes a global-only bucket; `global: Infinity` a per-key-only one.
//   take(key, weight = 1)  -> boolean, spends only when it fits (the original API, unchanged for 1)
//   check(key, weight = 1) -> { ok, scope: null | "key" | "global", retryAfterMs } without spending
//   commit(key, weight = 1)   spends unconditionally (after check() passed for every bucket in a set)
//   usage(key)             -> units this key spent in the current window (0 for an unknown key)
//   activeKeys()           -> how many keys spent anything in the current window
// retryAfterMs is how long until enough of the window has aged out for `weight` to fit — what a 429 /
// 503 Retry-After should say. A weight larger than the cap itself can never fit: retryAfterMs is the
// whole window and the caller should refuse the request outright instead of asking it to retry.
//
// ⚠️ COST IS O(buckets), NEVER O(requests) OR O(keys) (SECURITY_SCAN_2026-12-22 G10 round 3, R2-AV-1).
// The previous version kept one entry per request — per key AND in one process-wide array that every
// check() filtered and summed, even with `global: Infinity` — and re-scanned the whole key map on
// every commit past 5,000 keys. Two hourly per-client buckets then made the cost of ONE admission grow
// with clients × requests: ~110 keys inside their own shares saturated the event loop and stalled
// every route on the site. Now each window is `buckets` fixed sub-window counters (a sparse queue of at
// most `buckets` [index, units] pairs), so check/commit roll at most `buckets` entries; a global-only
// or key-only bucket does no work for the side it does not have; and keys are kept in a Map ordered by
// their last commit, so idle keys (nothing left in the window) are dropped from the FRONT in O(1)
// amortised and `maxKeys` bounds the rest. A unit counts for between windowMs − windowMs/buckets and
// windowMs (it ages out with its sub-window), i.e. the window is at most 1/buckets lenient.
// scripts/sec-helius-proxy-budget-test.cjs times admit() with 100k+ prior requests across 1,000+ keys.
function createUpstreamBudget({ perKey = 6, global = 30, windowMs = 10 * 60 * 1000, now = Date.now, buckets = 20, maxKeys = 20000 } = {}) {
  const B = Math.max(1, Math.floor(Number(buckets) || 20));
  const bw = windowMs / B;                     // sub-window width
  const idxOf = (t) => Math.floor(t / bw);
  const keyed = Number.isFinite(perKey);
  // A window: q = [idx0, units0, idx1, units1, ...] oldest first (flat, at most B pairs), total, last commit.
  const mkWin = () => ({ q: [], total: 0, last: -Infinity });
  // Drop sub-windows that have left the window at sub-window index i (one counts while idx > i - B).
  function roll(win, i) {
    const q = win.q;
    let n = 0;
    while (n < q.length && q[n] <= i - B) { win.total -= q[n + 1]; n += 2; }
    if (n) q.splice(0, n);
    if (!q.length) win.total = 0;
  }
  function add(win, i, w, t) {
    const q = win.q, L = q.length;
    if (L && q[L - 2] >= i) q[L - 1] += w;     // same sub-window (or a clock that stepped back): merge
    else q.push(i, w);
    win.total += w;
    if (t > win.last) win.last = t;
  }
  // How long until `need` more units fit under `cap` (0 = now). O(entries) ≤ O(B).
  function waitMs(win, cap, need, t) {
    if (win.total + need <= cap) return 0;
    if (need > cap) return windowMs;
    let u = win.total;
    const q = win.q;
    for (let j = 0; j < q.length; j += 2) { u -= q[j + 1]; if (u + need <= cap) return Math.max(1, Math.ceil((q[j] + B) * bw - t)); }
    return windowMs;
  }
  const g = Number.isFinite(global) ? mkWin() : null;
  const by = new Map(); // key -> window, ordered by last commit, oldest first
  // A key whose last commit is a whole window old holds nothing any more: drop it from the front.
  function evict(t) {
    for (const [k, w] of by) { if (t - w.last >= windowMs) by.delete(k); else break; }
    while (by.size > maxKeys) by.delete(by.keys().next().value);
  }
  const norm = (w) => (Number.isFinite(Number(w)) && Number(w) > 0 ? Number(w) : 1);
  function check(key, weight = 1) {
    const t = now(), w = norm(weight), i = idxOf(t);
    let gw = 0, kw = 0;
    if (g) { roll(g, i); gw = waitMs(g, global, w, t); }
    if (keyed) {
      const mine = by.get(key);
      if (mine) { roll(mine, i); kw = waitMs(mine, perKey, w, t); }
      else kw = w > perKey ? windowMs : 0;
    }
    if (!gw && !kw) return { ok: true, scope: null, retryAfterMs: 0 };
    return { ok: false, scope: kw >= gw ? "key" : "global", retryAfterMs: Math.max(gw, kw) };
  }
  function commit(key, weight = 1) {
    const t = now(), w = norm(weight), i = idxOf(t);
    if (g) { roll(g, i); add(g, i, w, t); }
    if (keyed) {
      let mine = by.get(key);
      if (mine) { by.delete(key); roll(mine, i); } else mine = mkWin();
      add(mine, i, w, t);
      by.set(key, mine);                        // re-inserted at the back: the Map stays ordered by last commit
      evict(t);
    }
  }
  function usage(key) {
    if (!keyed) return 0;
    const mine = by.get(key);
    if (!mine) return 0;
    roll(mine, idxOf(now()));
    return mine.total;
  }
  return {
    take(key, weight = 1) {
      if (!check(key, weight).ok) return false;
      commit(key, weight);
      return true;
    },
    check,
    commit,
    usage,
    activeKeys() { if (!keyed) return 0; evict(now()); return by.size; },
    // Units spent in the current window: overall (null for a per-key-only bucket) and, when given a key, for that key.
    used(key) {
      let gt = null;
      if (g) { roll(g, idxOf(now())); gt = g.total; }
      return { global: gt, key: key == null ? null : usage(key) };
    },
    get keyCount() { return by.size; },
  };
}

// A shared RATE: a token bucket refilled at `rate` units a second, holding at most `burst`. Unlike a
// windowed sum it never lets a whole window's worth through in one second (R2-AV-2: a 300-unit,
// 60-second read sum admitted 300 reads in one second). O(1).
//   has(w)    -> true when the bucket can take `w` now (a FULL bucket takes any weight, so a batch
//                heavier than the burst is not refused forever)
//   waitMs(w) -> how long until has(w)
//   take(w)      spends `w` unconditionally; the level never goes below −debt (default −burst).
//                Debt is what makes a fair-share admission (taken while the bucket is empty) still
//                count against the rate: the clients riding the bucket wait it off.
// rate <= 0 or not finite = an unlimited bucket (has() always true).
function createTokenBucket({ rate, burst, debt, now = Date.now } = {}) {
  const unlimited = !(Number.isFinite(rate) && rate > 0);
  const cap = Number.isFinite(burst) && burst > 0 ? burst : Math.max(1, rate || 1);
  const maxDebt = Number.isFinite(debt) && debt >= 0 ? debt : cap;
  let level = cap, at = now();
  function refill() {
    const t = now();
    if (t > at) { level = Math.min(cap, level + ((t - at) / 1000) * rate); at = t; }
  }
  return {
    unlimited,
    has(w) { if (unlimited) return true; refill(); return level > 0 && level >= Math.min(w, cap); },
    waitMs(w) { if (unlimited) return 0; refill(); const need = Math.min(w, cap) - level; return need <= 0 && level > 0 ? 0 : Math.max(1, Math.ceil((Math.max(need, 1e-9) / rate) * 1000)); },
    take(w) { if (unlimited) return; refill(); level = Math.max(-maxDebt, level - w); },
    get level() { if (unlimited) return Infinity; refill(); return level; },
    rate, burst: cap, debt: maxDebt,
  };
}

// ---- 3. CLKN poller replay horizon ------------------------------------------------------------
// Signatures newer than the cursor whose blockTime is older than maxAgeS. The caller marks them
// seen and does not post them. No blockTime = treated as fresh (dropping it loses a real buy).
function staleSigSet(sigs, lastSeen, { maxAgeS, nowS } = {}) {
  return new Set(freshSince(sigs, lastSeen, { maxAgeS, nowS }).stale);
}

// ---- 4. lock watcher --------------------------------------------------------------------------
const LOCK_DROP_FRACTION = 0.25;   // a drop bigger than this share of the baseline is suspect
const LOCK_DROP_CONFIRM_TOL = 0.02; // two consecutive reads within 2% = a real, settled level
// -> { action: "accept"|"skip", reason, pendingDrop: <value to store, or null to clear> }
const LOCK_CONFIRM_MIN_GAP_MS = 10 * 60 * 1000; // a confirming read must come from a LATER tick, not a manual re-run seconds after
function lockReadVerdict({ prev, total, partial, success = true, pendingDrop = null, minDelta = 10000, now = Date.now, minGapMs = LOCK_CONFIRM_MIN_GAP_MS }) {
  if (!success) return { action: "skip", reason: "failed read", pendingDrop: pendingDrop || null };
  if (partial) return { action: "skip", reason: "partial read", pendingDrop: pendingDrop || null };
  if (!Number.isFinite(total) || total < 0) return { action: "skip", reason: "unusable total", pendingDrop: pendingDrop || null };
  if (typeof prev !== "number" || !(prev > 0)) return { action: "accept", reason: "no baseline to protect", pendingDrop: null };
  const drop = prev - total;
  const suspect = (total <= 0) || (drop > minDelta && drop > prev * LOCK_DROP_FRACTION);
  if (!suspect) return { action: "accept", reason: "plausible", pendingDrop: null };
  // A zero is never confirmed by repetition: a throttled read can repeat. The owner resets by hand.
  if (total <= 0) return { action: "skip", reason: "read of 0 against a baseline of " + Math.round(prev), pendingDrop: null };
  const pd = pendingDrop && typeof pendingDrop.total === "number" ? pendingDrop.total : null;
  const aged = pendingDrop && Number.isFinite(pendingDrop.at) && now() - pendingDrop.at >= minGapMs;
  if (pd !== null && Math.abs(total - pd) <= pd * LOCK_DROP_CONFIRM_TOL) {
    if (!aged) return { action: "skip", reason: "drop awaiting a confirming read from a later tick", pendingDrop };
    return { action: "accept", reason: "drop confirmed by a second read", pendingDrop: null };
  }
  return { action: "skip", reason: "implausible drop " + Math.round(prev) + " -> " + Math.round(total) + " (awaiting a confirming read)", pendingDrop: { total, at: now() } };
}

module.exports = { createHoldersService, createTxCache, createUpstreamBudget, createTokenBucket, cacheableTx, resolveTxs, staleSigSet, lockReadVerdict };
