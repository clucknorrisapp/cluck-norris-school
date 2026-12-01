"use strict";
// Pure helpers behind the Helius FREE-plan guards (1M credits/month, 10 RPC/s, DAS 2/s, Enhanced
// Transactions 2/s). No network, no kv, no clock of their own (every clock is injectable), so
// scripts/helius-free-plan-guards-test.cjs can drive each rule directly. server.js wires them in.
//
//  1. createHoldersService  - /api/holders: 10-minute per-mint cache + single-flight, never caches a
//                             failed/partial/empty crawl, serves the last good value (stale) on error.
//  2. createTxCache/resolveTxs - /api/helius-tx: per-signature LRU, only uncached sigs go upstream.
//  3. staleSigSet           - CLKN poller replay horizon (same rule as the CUNA/project bot).
//  4. lockReadVerdict       - lock watcher: a failed/partial/implausibly-low read must not move the baseline.

const { freshSince } = require("./sig-cursor");

// ---- 1. holders -------------------------------------------------------------------------------
function createHoldersService({ crawl, ttlMs = 10 * 60 * 1000, max = 50, now = Date.now } = {}) {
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
    let p = inflight.get(mint);
    if (!p) {
      p = (async () => {
        const n = await crawl(mint);
        // A real crawl yields a positive integer. 0 / NaN means an empty or errored page slipped
        // through: never cache it as an answer.
        if (!Number.isInteger(n) || n <= 0) throw new Error("holders crawl returned no usable count");
        remember(mint, n);
        return n;
      })().finally(() => { inflight.delete(mint); });
      inflight.set(mint, p);
    }
    try {
      return { holderCount: await p, stale: false };
    } catch (e) {
      if (hit) return { holderCount: hit.holderCount, stale: true };
      throw e;
    }
  }
  return { get, _cache: cache, _inflight: inflight };
}

// ---- 2. enhanced transactions -----------------------------------------------------------------
function createTxCache({ max = 5000, ttlMs = 7 * 24 * 3600 * 1000, now = Date.now } = {}) {
  const m = new Map(); // sig -> { tx, at }
  return {
    get(sig) {
      const e = m.get(sig);
      if (!e) return null;
      if (now() - e.at > ttlMs) { m.delete(sig); return null; }
      m.delete(sig); m.set(sig, e); // LRU touch
      return e.tx;
    },
    set(sig, tx) {
      m.delete(sig); m.set(sig, { tx, at: now() });
      while (m.size > max) m.delete(m.keys().next().value);
    },
    get size() { return m.size; },
  };
}
// Only a parsed, indexed transaction is final: an object that names its own signature and carries a
// block timestamp. Null / {} / a signature-only stub may just not be indexed yet.
function cacheableTx(sig, tx) {
  return !!tx && typeof tx === "object" && tx.signature === sig && Number(tx.timestamp) > 0;
}
// fetchUpstream(list) -> { status, text }. Returns { status, body } (body = array, request order)
// on success, or { passthrough: { status, text } } for anything that is not a clean parsed array.
async function resolveTxs(cache, sigs, fetchUpstream) {
  const missing = [...new Set(sigs.filter((s) => cache.get(s) === null))];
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
  return { status: 200, body: body.concat(extras), upstreamSigs: missing.length };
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
function lockReadVerdict({ prev, total, partial, success = true, pendingDrop = null, minDelta = 10000 }) {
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
  if (pd !== null && Math.abs(total - pd) <= pd * LOCK_DROP_CONFIRM_TOL) {
    return { action: "accept", reason: "drop confirmed by a second read", pendingDrop: null };
  }
  return { action: "skip", reason: "implausible drop " + Math.round(prev) + " -> " + Math.round(total) + " (awaiting a confirming read)", pendingDrop: { total, at: Date.now() } };
}

module.exports = { createHoldersService, createTxCache, cacheableTx, resolveTxs, staleSigSet, lockReadVerdict };
