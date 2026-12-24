// lib/helius-enhanced.js — batched Helius Enhanced Transactions reads.
//
// Moved out of lib/autopsy.js when Token Autopsy was removed (owner, 2026-12-24); the
// buy-comp ledgers, trade tapes, giveaways and Owners Snapshot in server.js still use it.

const heliusUsage = require("./helius-usage"); // counts every direct Helius call (lib/helius-usage.js)

// Helius Enhanced API batch fetch with retry-on-429 + in-memory dedup cache.
// One canonical helper for every Enhanced-API batch read (buy-comp ledgers,
// trade tapes, giveaways, Owners Snapshot), so one rate-limit event does not
// leave a caller with a silently empty batch.
// Returns { txs, attempted, succeeded, cached, rateLimited } for diagnostics.
async function heliusEnhancedBatched(sigs, HELIUS_KEY, label, txCache, scanQuality) {
  if (!sigs || sigs.length === 0) return { txs: [], attempted: 0, succeeded: 0, cached: 0, rateLimited: 0 };
  const result = { txs: [], attempted: 0, succeeded: 0, cached: 0, rateLimited: 0 };
  // De-dupe vs cache up front so we never re-fetch a sig we already have.
  const uncached = [];
  for (const s of sigs) {
    if (txCache && txCache.has(s)) {
      const cachedTx = txCache.get(s);
      if (cachedTx) result.txs.push(cachedTx);
      result.cached++;
    } else {
      uncached.push(s);
    }
  }
  // Fetch the uncached sigs in 100-batches with retry-on-429.
  // PROACTIVE THROTTLE: pace batches with a small inter-batch delay so we
  // never trip the rate limit in the first place. Reactive backoff (waiting
  // until a 429 lands) was dropping batches on busy wallets — the creator
  // trace fires 30+ batches and slamming them back-to-back exhausted the
  // 3-retry budget on some. ~140ms between batches keeps us under ~7 req/s,
  // comfortably below the Helius limit, at the cost of a few seconds per
  // scan. Skipped before the first batch and when there's only one.
  const INTER_BATCH_MS = 140;
  let batchIndex = 0;
  for (let i = 0; i < uncached.length; i += 100) {
    if (batchIndex > 0) await new Promise(res => setTimeout(res, INTER_BATCH_MS));
    batchIndex++;
    const batch = uncached.slice(i, i + 100);
    result.attempted++;
    let attempt = 0;
    let success = false;
    while (attempt < 4 && !success) {
      try {
        const r = await heliusUsage.fetchAs(label ? "enh-" + label : "enhanced-batch")(`https://api.helius.xyz/v0/transactions?api-key=${HELIUS_KEY}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ transactions: batch }),
          signal: AbortSignal.timeout(20000),
        });
        if (r.status === 429) {
          attempt++;
          result.rateLimited++;
          const waitMs = Math.min(4000, 600 * Math.pow(2, attempt - 1)); // 600, 1200, 2400
          console.warn(`[HELIUS-ENH] ${label} 429 rate-limited, backing off ${waitMs}ms (attempt ${attempt}/4)`);
          await new Promise(res => setTimeout(res, waitMs));
          continue;
        }
        if (r.status >= 500 && r.status < 600) {
          attempt++;
          const waitMs = 500 * attempt;
          console.warn(`[HELIUS-ENH] ${label} status=${r.status}, retrying after ${waitMs}ms (attempt ${attempt}/4)`);
          await new Promise(res => setTimeout(res, waitMs));
          continue;
        }
        if (!r.ok) {
          console.warn(`[HELIUS-ENH] ${label} non-OK status=${r.status} — giving up on this batch`);
          break;
        }
        const data = await r.json();
        if (Array.isArray(data)) {
          for (const tx of data) {
            if (tx && tx.signature && txCache) txCache.set(tx.signature, tx);
            if (tx) result.txs.push(tx);
          }
        }
        result.succeeded++;
        success = true;
      } catch (e) {
        attempt++;
        console.warn(`[HELIUS-ENH] ${label} batch ${i} attempt ${attempt} threw:`, e.message);
        if (attempt < 3) await new Promise(res => setTimeout(res, 500 * attempt));
      }
    }
  }
  if (scanQuality) {
    scanQuality.heliusBatches += result.attempted;
    scanQuality.heliusBatchesSucceeded += result.succeeded;
    scanQuality.heliusRateLimited += result.rateLimited;
  }
  return result;
}

module.exports = { heliusEnhancedBatched };
