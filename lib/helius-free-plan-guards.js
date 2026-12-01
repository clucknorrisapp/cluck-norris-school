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

// Upstream budget for the public proxy: at most `perKey` Enhanced calls per `windowMs` for one key
// (an IP) and `global` overall. Over budget, the caller serves what the cache holds and skips the
// upstream call (each call is 100 credits). -> { take(key): boolean }
function createUpstreamBudget({ perKey = 6, global = 30, windowMs = 10 * 60 * 1000, now = Date.now } = {}) {
  const by = new Map(); // key -> [timestamps]
  let all = [];
  const prune = (a, t) => a.filter((x) => t - x < windowMs);
  return {
    take(key) {
      const t = now();
      all = prune(all, t);
      const mine = prune(by.get(key) || [], t);
      if (mine.length >= perKey || all.length >= global) { by.set(key, mine); return false; }
      mine.push(t); all.push(t); by.set(key, mine);
      if (by.size > 5000) for (const [k, v] of by) { if (!prune(v, t).length) by.delete(k); }
      return true;
    },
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

module.exports = { createHoldersService, createTxCache, createUpstreamBudget, cacheableTx, resolveTxs, staleSigSet, lockReadVerdict };
