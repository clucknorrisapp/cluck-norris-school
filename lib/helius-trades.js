// Helius-based "who bought token X in a time window" scanner — the buy-comp's
// primary data source (replaces Solana Tracker's /trades, which is quota-billed).
// Approach: discover the token's pools via DexScreener, page each pool's tx
// signatures back to the window start, parse the txs through the Helius enhanced
// API (batched), and classify a BUY as: the fee payer's wallet had a NET INFLOW
// of the token and a NET OUTFLOW of SOL/wSOL/USDC in the same tx. volumeSol is
// the quote outflow (USDC converted at the supplied SOL price).
const { isOnCurve, LOCKER_PROGRAMS, SOL_ADDR_RE } = require("./solana-addr");   // real wallets are on-curve; pool vaults / PDAs are off-curve
const heliusUsage = require("./helius-usage"); // counts every direct Helius call (lib/helius-usage.js)
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// POST a JSON-RPC body with bounded retry on 429 / 5xx / network error. Helius
// rate-limits burst batches; a bare fetch that swallows a 429 silently drops a
// whole 100-signature batch — up to 100 buys vanish while the scan still reports
// "complete" (the exact silent-undercount class that hid a real buy). Retry with
// backoff, honouring Retry-After; throw only after all tries are exhausted so the
// caller can mark coverage incomplete rather than trusting a partial result.
async function heliusPost(rpcUrl, body, { timeoutMs = 20000, tries = 4 } = {}) {
  let delay = 500;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const r = await heliusUsage.fetchAs("helius-trades")(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 429 || r.status >= 500) {
        if (attempt === tries - 1) throw new Error("helius " + r.status);
        const ra = Number(r.headers.get("retry-after")) * 1000;
        await new Promise(res => setTimeout(res, ra > 0 ? Math.min(ra, 8000) : delay));
        delay = Math.min(delay * 2, 8000);
        continue;
      }
      return await r.json();
    } catch (e) {
      if (attempt === tries - 1) throw e;
      await new Promise(res => setTimeout(res, delay));
      delay = Math.min(delay * 2, 8000);
    }
  }
  throw new Error("helius post failed after retries");
}

async function getTokenBuyersInWindowHelius(mint, fromMs, toMs, {
  heliusKey, heliusEnhancedBatched, solUsd = 0, tokenPriceUsd = 0, maxSigPagesPerPool = 12, txCache = null,
  extraTargets = [], maxTargets = 14,
} = {}) {
  if (!mint || !heliusKey || !heliusEnhancedBatched) return null;
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`;
  const rpcCall = async (method, params) => {
    const r = await (await heliusUsage.fetchAs("helius-trades")(rpcUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "bc-disc", method, params }),
    })).json();
    return r.result;
  };

  // 1. Discover what to scan — ON-CHAIN FIRST, no indexer dependency.
  // A token's pool-routed swaps land in its AMM pool VAULTS — the token accounts that
  // hold the most of its supply — which are visible purely on-chain via
  // getTokenLargestAccounts. Scanning those vaults' signatures captures every swap,
  // whether or not DexScreener/GeckoTerminal indexes the token (ROSE, e.g., returns 0
  // DexScreener pairs but its vaults are right there on-chain). DexScreener pairs are
  // ADDED as a union supplement for any pool whose vault isn't in the top balances —
  // but the scanner no longer DEPENDS on any indexer to see buys.
  const targets = new Set();
  // Known POOLS FIRST, largest holders last, so an indexed pool is never displaced out of the
  // target slice by large NON-pool holders (locked-LP, CEX hot wallets, treasury, airdrop
  // escrows) — that silently undercounted buys on any token whose pool vault ranked below the
  // slice by balance. Order: (1) pools pinned on the comp (`extraTargets` — the owner's own
  // Orca CUNA/USDC pool, 2026-09-09), (2) DexScreener pairs, (3) GeckoTerminal pools — that day
  // DexScreener indexed 2 CUNA pairs while GeckoTerminal listed 10, so a pool only the latter
  // knew about was invisible to the scan — then (4) the largest token accounts.
  for (const a of (extraTargets || [])) if (a && SOL_ADDR_RE.test(String(a))) targets.add(String(a));
  try {
    const dx = await (await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`, { signal: AbortSignal.timeout(8000) })).json();
    if (Array.isArray(dx)) for (const p of dx) if (p && p.pairAddress) targets.add(p.pairAddress);
  } catch (_) {}
  try {
    const gt = await (await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/pools?page=1`, {
      headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; clucknorris.app buy-comp)" }, signal: AbortSignal.timeout(8000) })).json();
    for (const p of ((gt && Array.isArray(gt.data)) ? gt.data : [])) {
      const addr = p && p.attributes && p.attributes.address;
      if (addr) targets.add(addr);
    }
  } catch (_) {}
  try {
    const largest = await rpcCall("getTokenLargestAccounts", [mint]);
    for (const a of ((largest && largest.value) || [])) if (a && a.address) targets.add(a.address);
  } catch (_) {}
  if (!targets.size) return null;

  // 2. signatures per target, paging back until before the window start.
  // Coverage caps: the first `maxTargets` targets (pools first), maxSigPagesPerPool pages (12k sigs) each — plenty for
  // normal tokens, but a hyperactive token can truncate. reachedWindowStart reports
  // honestly whether EVERY scanned target got back to the window start (or end of its
  // history); false = the oldest in-window buys may be missing.
  const sigs = new Set();
  let reachedWindowStart = true;
  for (const pool of [...targets].slice(0, Math.max(1, Number(maxTargets) || 14))) {   // pools first (see above)
    let before = null;
    let covered = false;
    for (let page = 0; page < maxSigPagesPerPool; page++) {
      const params = [pool, { limit: 1000, ...(before ? { before } : {}) }];
      let arr = [], rpcErr = false;
      try {
        // Retry transient 429/5xx before giving up — otherwise one throttle blip forces the
        // whole comp scan to fall back to the quota-billed secondary source.
        const r = await heliusPost(rpcUrl, { jsonrpc: "2.0", id: "bc-sigs", method: "getSignaturesForAddress", params }, { tries: 4 });
        if (r && r.error) rpcErr = true;       // 200-with-{error} (throttle/quota) — NOT an empty page
        arr = (r && r.result) || [];
      } catch (_) { rpcErr = true; }
      if (rpcErr) break;                        // RPC error → coverage unknown (covered stays false → reachedWindowStart=false → caller falls back)
      if (!arr.length) { covered = true; break; }   // genuinely ran out of history → fully covered
      let oldest = Infinity;
      for (const s of arr) {
        const tMs = (s.blockTime || 0) * 1000;
        if (tMs < oldest) oldest = tMs;
        if (s.err) continue;
        if (tMs >= fromMs && tMs <= toMs) sigs.add(s.signature);
      }
      if (oldest < fromMs) { covered = true; break; }   // paged past the window start
      if (arr.length < 1000) { covered = true; break; } // short page = end of history
      before = arr[arr.length - 1].signature;
    }
    if (!covered) reachedWindowStart = false;
  }
  if (!sigs.size) return { buyers: [], txsScanned: 0, source: "helius", reachedWindowStart };

  // 3. fetch RAW transactions and classify from meta pre/post balances.
  // We deliberately use raw getTransaction (jsonParsed) rather than Helius's ENHANCED
  // /v0/transactions here: the enhanced tokenTransfers/accountData attribute a
  // stablecoin-routed swap's quote leg to a Jupiter/aggregator intermediate, so a
  // USDC/USDT buy showed "tokens in, nothing spent" and was silently dropped (SOL/wSOL
  // buys were unaffected). meta.pre/postTokenBalances + pre/postBalances are the
  // authoritative net deltas per OWNER — immune to that quirk — so USDC and "other
  // crypto swapped" buys are counted. (heliusEnhancedBatched is still used elsewhere.)
  const cache = txCache || new Map();
  const sigList = [...sigs];
  const rawTxs = [];
  const toFetch = [];
  for (const s of sigList) {
    if (cache.has(s)) { const t = cache.get(s); if (t) rawTxs.push(t); }
    else toFetch.push(s);
  }
  const RAW_BATCH = 100;          // Helius supports JSON-RPC batching
  const RAW_CONC = 4;             // batches in flight at once
  const batches = [];
  for (let i = 0; i < toFetch.length; i += RAW_BATCH) batches.push(toFetch.slice(i, i + RAW_BATCH));
  let rawBatchFailed = false;    // a permanently-failed batch means we scanned fewer txs than we have sigs
  for (let i = 0; i < batches.length; i += RAW_CONC) {
    await Promise.all(batches.slice(i, i + RAW_CONC).map(async (batch) => {
      const body = batch.map((sig, idx) => ({ jsonrpc: "2.0", id: idx, method: "getTransaction",
        params: [sig, { maxSupportedTransactionVersion: 1, encoding: "jsonParsed" }] }));
      let arr = [];
      try {
        arr = await heliusPost(rpcUrl, body, { timeoutMs: 20000, tries: 4 });
      } catch (_) { rawBatchFailed = true; return; }   // exhausted retries → coverage now incomplete
      if (!Array.isArray(arr)) { rawBatchFailed = true; return; }
      for (const item of arr) {
        const tx = item && item.result;
        if (!tx) continue;
        const sig = (tx.transaction && tx.transaction.signatures && tx.transaction.signatures[0]) || null;
        if (sig) cache.set(sig, tx);
        rawTxs.push(tx);
      }
    }));
  }

  // 4. classify buys from raw meta deltas (pure, unit-tested — see classifyBuyersFromRawTxs).
  // If any raw batch permanently failed we undercounted buys — degrade reachedWindowStart so
  // the caller falls back instead of trusting a partial list as authoritative (same contract
  // as the sig-paging rpcErr break above).
  const buyers = classifyBuyersFromRawTxs(rawTxs, mint, { solUsd, tokenPriceUsd });
  return { buyers, txsScanned: rawTxs.length, source: "helius", reachedWindowStart: reachedWindowStart && !rawBatchFailed };
}

const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const CASH = "CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH";   // Phantom Cash (USD stable) — what a Phantom "buy with cash" purchase spends
const BC_SOL_FEE_FLOOR = 0.002;   // native SOL out below this is just fees/rent, not a buy

// Classify RAW getTransaction results (jsonParsed) into per-wallet buy aggregates.
// A buy = the FEE PAYER (accountKeys[0]) netted +mint AND spent value in the same tx.
// Deltas come from meta.pre/postTokenBalances (per OWNER, via uiTokenAmount) and
// meta.pre/postBalances (native SOL). This is the authoritative on-chain net movement
// and — unlike Helius's enhanced tokenTransfers/accountData — is not fooled by
// aggregator-attributed quote legs, so USDC/USDT/other-quote buys are counted.
function classifyBuyersFromRawTxs(rawTxs, mint, { solUsd = 0, tokenPriceUsd = 0 } = {}) {
  const buyers = new Map();
  const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  for (const tx of (rawTxs || [])) {
    if (!tx || !tx.meta || tx.meta.err) continue;
    const msg = tx.transaction && tx.transaction.message;
    const keys = msg && Array.isArray(msg.accountKeys)
      ? msg.accountKeys.map((k) => (typeof k === "string" ? k : k && k.pubkey)) : null;
    if (!keys || !keys.length) continue;

    // OWNER-CENTRIC: net token deltas per OWNER (from meta pre/postTokenBalances), so a buy is
    // credited to whoever actually RECEIVED the token — NOT keys[0]/the fee payer. The old
    // fee-payer assumption silently dropped every gasless/relayer buy and many Jupiter-routed
    // buys, where a relayer/router pays the fee (nets 0 mint) but a different wallet gets the
    // token. Pools are excluded via the on-curve check: a pool vault's owner is an off-curve
    // PDA, so on a SELL (pool RECEIVES the token) the pool would otherwise look like a buyer.
    const byOwner = new Map();   // owner -> { [tokenMint]: netUiDelta }
    const add = (owner, m, amt) => {
      if (!owner || !m || !amt) return;
      let d = byOwner.get(owner); if (!d) { d = {}; byOwner.set(owner, d); }
      d[m] = (d[m] || 0) + amt;
    };
    for (const b of (tx.meta.preTokenBalances || [])) add(b.owner, b.mint, -(Number(b.uiTokenAmount && b.uiTokenAmount.uiAmount) || 0));
    for (const b of (tx.meta.postTokenBalances || [])) add(b.owner, b.mint, +(Number(b.uiTokenAmount && b.uiTokenAmount.uiAmount) || 0));

    // native SOL delta per account key (a wallet holds its native SOL at its own pubkey)
    const solByKey = new Map();
    const preB = tx.meta.preBalances || [], postB = tx.meta.postBalances || [];
    for (let i = 0; i < keys.length; i++) {
      const dv = ((Number(postB[i]) || 0) - (Number(preB[i]) || 0)) / 1e9;
      if (dv) solByKey.set(keys[i], dv);
    }

    // Quote spent by an owner in this tx, in SOL terms (stables via solUsd).
    const spendOf = (owner, d) => {
      const stableOut = Math.max(0, -(d[USDC] || 0)) + Math.max(0, -(d[USDT] || 0)) + Math.max(0, -(d[CASH] || 0));
      const wsolOut = Math.max(0, -(d[WSOL] || 0));
      const jupOut = Math.max(0, -(d[JUP] || 0));
      const solDelta = solByKey.get(owner) || 0;
      const solOut = solDelta < -BC_SOL_FEE_FLOOR ? -solDelta : 0;   // native SOL spent beyond fees
      const spent = stableOut > 1e-9 || wsolOut > 1e-9 || jupOut > 1e-9 || solOut > 0;
      return { spent, sol: solOut + wsolOut + (solUsd > 0 ? stableOut / solUsd : 0) };
    };
    // THE POOL LEG DECIDES (owner reports 2026-09-07, ROSE comp — two misses in one evening).
    // (1) A $49 Phantom "buy with cash": Phantom's cash account spent CASH, the pool gave up ROSE,
    //     the ROSE landed in the customer's wallet, which itself spent nothing.
    // (2) A $3.57 buy paid with a different token: DFlow sold it through a pump.fun pool for SOL and
    //     bought ROSE — no real wallet spent SOL/USDC/anything on our quote list at all.
    // Requiring the RECEIVER (or any real wallet) to have spent quote skipped both as "transfers".
    // What the buyer paid with is irrelevant. The one tell that a token was BOUGHT is the pool:
    // an OFF-CURVE owner (a pool vault) net-LOST the token AND an off-curve owner net-GAINED quote
    // (wSOL / native SOL / USDC / USDT / CASH / JUP) in the same tx. Every on-curve wallet that
    // netted +token in such a tx is a buyer; if it spent quote itself that is its size, otherwise
    // it is credited with the pool's quote intake pro-rata by tokens received. A wallet-to-wallet
    // transfer or airdrop has no pool loss; an LP withdrawal has pool loss but no pool quote gain —
    // neither is a buy.
    // Only the pool(s) that GAVE UP the token count — a routed buy (CASH → USDC → SOL → ROSE) has a
    // pool taking in quote at every hop, and summing all of them quadrupled the Phantom Cash buy.
    let poolLostMint = false, poolQuoteGainSol = 0, unpaidMintIn = 0;
    const mintLosers = new Set();
    for (const [owner, d] of byOwner) {
      if (isOnCurve(owner) || !((d[mint] || 0) < -1e-9)) continue;
      poolLostMint = true; mintLosers.add(owner);
      const stableIn = Math.max(0, d[USDC] || 0) + Math.max(0, d[USDT] || 0) + Math.max(0, d[CASH] || 0);
      poolQuoteGainSol += Math.max(0, d[WSOL] || 0) + Math.max(0, d[JUP] || 0) + (solUsd > 0 ? stableIn / solUsd : 0);
    }
    for (const [key, dv] of solByKey) { if (dv > BC_SOL_FEE_FLOOR && mintLosers.has(key)) poolQuoteGainSol += dv; }   // native-SOL pools (bonding curves hold SOL on the curve PDA itself)
    if (poolLostMint && poolQuoteGainSol > 0) {
      for (const [owner, d] of byOwner) {
        const mi = d[mint] || 0;
        if (mi > 1e-9 && isOnCurve(owner) && !spendOf(owner, d).spent) unpaidMintIn += mi;
      }
    }

    for (const [owner, d] of byOwner) {
      const mintIn = d[mint] || 0;
      if (mintIn <= 1e-9) continue;          // must RECEIVE the token (a pool net-loses it on a buy)
      if (!isOnCurve(owner)) continue;       // exclude pool vaults / PDAs (off-curve) — kills the sell-side false positive
      const own = spendOf(owner, d);
      let quoteOutSol = own.sol;
      if (!own.spent) {
        // received the token but paid no quote itself → a transfer/airdrop, UNLESS a pool sold it
        // for quote in this very tx (see above) — then the pool's intake is this buyer's size.
        if (!(poolLostMint && poolQuoteGainSol > 0 && unpaidMintIn > 0)) continue;
        quoteOutSol = poolQuoteGainSol * (mintIn / unpaidMintIn);
      }

      const tokenValueSol = (tokenPriceUsd > 0 && solUsd > 0) ? (mintIn * tokenPriceUsd) / solUsd : 0;
      const buySol = tokenValueSol > 0 ? tokenValueSol : Math.max(quoteOutSol, 0);
      const cur = buyers.get(owner) || { wallet: owner, buyCount: 0, volumeSol: 0, maxBuySol: 0, tokensBought: 0, buysSol: [] };
      cur.buyCount++; cur.volumeSol += buySol; cur.tokensBought += mintIn;
      if (cur.buysSol.length < 500) cur.buysSol.push(buySol);   // per-buy sizes (bounded) — buy-comp entries ("every $3 buy = N horses")
      if (buySol > cur.maxBuySol) cur.maxBuySol = buySol;
      buyers.set(owner, cur);
    }
  }
  return [...buyers.values()];
}

// Helius equivalent of ST's getWalletTokenPosition — for the buy-comp / buyspecial
// 48h HOLD check. Returns { balance, sells, transfersOut } in the same shape the
// verify logic expects (parseStPosition gives {sells, balance}). balance from
// getTokenAccountsByOwner; sells/transfers from parsing the token account's txns:
// a SELL = wallet net -token and +SOL/USDC in one tx; a TRANSFER-OUT = net -token
// with no quote in (moved to another wallet — the "transferred out" manual flag).
// Optional fromMs/toMs scope the sell/transfer count to a time window (e.g. a buy
// competition's window) — when set, only sells whose tx timestamp falls inside the
// window are counted. Unset (the default, used by the 48h hold check) = all-time.
// Coverage cap: maxSigPages pages (3k sigs) per token account — a wallet with a
// deeper history than that on this token could have older sells missed.
async function getWalletTokenPositionHelius(wallet, mint, {
  heliusKey, heliusEnhancedBatched, maxSigPages = 3, txCache = null, fromMs = null, toMs = null,
} = {}) {
  if (!wallet || !mint || !heliusKey || !heliusEnhancedBatched) return null;
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`;
  const rpc = async (method, params) => {
    const r = await (await heliusUsage.fetchAs("helius-trades")(rpcUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "wp", method, params }),
    })).json();
    return r.result;
  };
  // 1. current balance + the token-account address(es)
  let balance = 0; const tokenAccounts = [];
  try {
    const res = await rpc("getTokenAccountsByOwner", [wallet, { mint }, { encoding: "jsonParsed" }]);
    for (const a of ((res && res.value) || [])) {
      tokenAccounts.push(a.pubkey);
      balance += Number(a.account?.data?.parsed?.info?.tokenAmount?.uiAmount) || 0;
    }
  } catch (_) { return null; }
  // 2. signatures touching those token accounts (closed-out wallets have none → balance 0)
  const sigs = new Set();
  for (const ta of tokenAccounts) {
    let before = null;
    for (let p = 0; p < maxSigPages; p++) {
      let arr = [];
      try { arr = await rpc("getSignaturesForAddress", [ta, { limit: 1000, ...(before ? { before } : {}) }]) || []; } catch (_) { break; }
      if (!arr.length) break;
      for (const s of arr) if (!s.err) sigs.add(s.signature);
      if (arr.length < 1000) break;
      before = arr[arr.length - 1].signature;
    }
  }
  let sells = 0, transfersOut = 0, locks = 0;
  const transferDests = {};   // destination WALLET -> total mint amount moved there (non-sell transfers)
  if (sigs.size) {
    const { txs } = await heliusEnhancedBatched([...sigs], heliusKey, "wp", txCache || new Map(), null);
    // TWO PASSES. Pass 1 collects each tx's mint/quote legs; classification waits for pass 2,
    // because "off-curve" on its own cannot tell a POOL VAULT from a LOCK ESCROW and we have
    // to resolve the destinations' owning programs first.
    const recs = [];
    for (const tx of txs) {
      // NOTE: do NOT gate on tx.feePayer === wallet — that dropped gasless/relayer-paid SELLS,
      // letting a dumper who sells via a relayer stay eligible. The mint legs below are already
      // owner-centric (fromUserAccount === wallet), and we only scan this wallet's own token
      // accounts, so every tx here already touches the wallet's position.
      if (!tx || !Array.isArray(tx.tokenTransfers)) continue;
      // Window scope: tx.timestamp is unix seconds. If a window is requested and the tx
      // can't be placed inside it (or has no timestamp), skip it — never risk counting a
      // pre-window sell against an in-window rule.
      if (fromMs != null || toMs != null) {
        const tsMs = (Number(tx.timestamp) || 0) * 1000;
        if (!tsMs) continue;
        if (fromMs != null && tsMs < fromMs) continue;
        if (toMs != null && tsMs > toMs) continue;
      }
      let mintOut = 0, quoteIn = 0; const outTo = {};   // recipient wallet -> mint amount, this tx
      for (const t of tx.tokenTransfers) {
        const amt = Number(t.tokenAmount) || 0;
        if (t.mint === mint) {
          if (t.fromUserAccount === wallet) { mintOut += amt; if (t.toUserAccount && t.toUserAccount !== wallet) outTo[t.toUserAccount] = (outTo[t.toUserAccount] || 0) + amt; }
          if (t.toUserAccount === wallet) mintOut -= amt;
        } else if (t.mint === WSOL || t.mint === USDC) { if (t.toUserAccount === wallet) quoteIn += amt; }
      }
      for (const n of (tx.nativeTransfers || [])) { if (n.toUserAccount === wallet) quoteIn += (Number(n.amount) || 0) / 1e9; }
      if (mintOut > 1e-9) recs.push({ quoteIn, outTo, sig: tx.signature || null });   // classified in pass 2
    }
    // Resolve the owning program of every OFF-CURVE destination, batched 100 per call. Only
    // off-curve addresses need this (a real wallet is on-curve and is never an escrow), so on a
    // normal wallet this adds no RPC at all.
    const offCurve = [...new Set(recs.flatMap((r) => Object.keys(r.outTo)).filter((o) => !isOnCurve(o)))];
    const ownerProg = new Map();
    for (let i = 0; i < offCurve.length; i += 100) {
      const chunk = offCurve.slice(i, i + 100);
      let vals = [];
      try { const r = await rpc("getMultipleAccounts", [chunk, { encoding: "base64" }]); vals = (r && r.value) || []; } catch (_) {}
      chunk.forEach((a, j) => { const v = vals[j]; if (v && v.owner) ownerProg.set(a, v.owner); });
    }
    // Pass 2 — classify each outflow. `sig` is captured on the FIRST tx of each class — the
    // public standings page's on-chain evidence link (Colosseum roadmap §7): the reader clicks
    // through to the transaction that actually decided the hold-through call, instead of taking
    // our word for "sold" / "moved out" / "locked".
    let sellSig = null, transferOutSig = null, lockSig = null;
    for (const r of recs) {
      const all = Object.keys(r.outTo);
      const toLocker = all.filter((o) => LOCKER_PROGRAMS.has(ownerProg.get(o)));
      const outDests = all.filter((o) => !LOCKER_PROGRAMS.has(ownerProg.get(o)));
      // A LOCK is the mint moving into a locker program's escrow (Jupiter Lock and friends).
      // It is the OPPOSITE of an exit — the tokens are provably immobilised — so it counts as
      // neither a sell nor a transfer out. Escrows are PDAs and therefore off-curve, so the
      // old on-curve-only test read every lock as a pool sale and disqualified the locker from
      // the very hold check the Locker Room exists to help them pass.
      if (toLocker.length && !outDests.length) { locks++; if (!lockSig) lockSig = r.sig; continue; }
      // A sell is the mint leaving the wallet for QUOTE — or for a POOL. The quote test alone
      // only saw SOL/wSOL/USDC coming back, so a sell into a CUNA/$VETT or CUNA/JUP pool (any
      // other-token pair) read as a plain transfer and the seller kept their place on the board
      // (owner, 2026-09-09: arbers round-tripping across pools must not show as buyers). Pool
      // vaults are owned by off-curve PDAs and real wallets are on-curve, so the destination
      // tells the two apart without a pool list. An off-curve destination we could NOT resolve
      // keeps the old, conservative reading: treat it as a pool.
      const toPool = outDests.some((o) => !isOnCurve(o));
      if (r.quoteIn > 1e-6 || toPool) { sells++; if (!sellSig) sellSig = r.sig; }
      else { transfersOut++; if (!transferOutSig) transferOutSig = r.sig; for (const to of outDests) transferDests[to] = (transferDests[to] || 0) + r.outTo[to]; }
    }
    // transferDests as a sorted [{ to, amount }] list (biggest first) for one-hop payout tracing.
    const dests = Object.entries(transferDests).map(([to, amount]) => ({ to, amount })).sort((a, b) => b.amount - a.amount);
    return { balance, sells, transfersOut, locks, transferDests: dests, source: "helius", sellSig, transferOutSig, lockSig };
  }
  return { balance, sells, transfersOut, locks, transferDests: [], source: "helius", sellSig: null, transferOutSig: null, lockSig: null };
}

// Full trade TAPE for a token in a window — classifies EACH swap as buy/sell from
// the fee payer's net token+quote movement, returning a time-sorted list. Powers
// flow stats + reactive-sell detection (a sell firing seconds after a buy = the
// off-chain bot pattern resting-order scans can't see). Same pool-sig + enhanced-
// parse approach as the buyers scanner.
async function getTradeTapeHelius(mint, fromMs, toMs, {
  heliusKey, heliusEnhancedBatched, solUsd = 0, tokenPriceUsd = 0, maxSigPagesPerPool = 4, maxSigs = 900, txCache = null,
} = {}) {
  if (!mint || !heliusKey || !heliusEnhancedBatched) return null;
  const rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`;
  const rpcCall = async (method, params) => {
    const r = await (await heliusUsage.fetchAs("helius-trades")(rpcUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "tape-disc", method, params }),
    })).json();
    return r.result;
  };
  // ON-CHAIN FIRST pool discovery (see getTokenBuyersInWindowHelius) — the token's pool
  // vaults are its largest on-chain accounts, so we never go blind on a token DexScreener
  // doesn't index; DexScreener pairs are a union supplement.
  const targets = new Set();
  // DexScreener pairs FIRST so an indexed pool is never displaced out of the top-10 target slice
  // by large NON-pool holders (locked-LP, CEX hot wallets, treasury, airdrop escrows) — that
  // silently undercounted buys on any token whose pool vault ranked below 10th by balance.
  try {
    const dx = await (await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`, { signal: AbortSignal.timeout(8000) })).json();
    if (Array.isArray(dx)) for (const p of dx) if (p && p.pairAddress) targets.add(p.pairAddress);
  } catch (_) {}
  try {
    const largest = await rpcCall("getTokenLargestAccounts", [mint]);
    for (const a of ((largest && largest.value) || [])) if (a && a.address) targets.add(a.address);
  } catch (_) {}
  if (!targets.size) return null;
  const sigs = new Set();
  let capped = false;
  // THREE WAYS THIS CAN MISS TRADES, AND ONLY ONE OF THEM USED TO SAY SO.
  //
  // `capped` covered the maxSigs ceiling. The other two truncated in silence:
  //   - an RPC error (thrown, or a 200 carrying {error} — throttle/quota, which is NOT an empty
  //     page) hit `catch { break }` and abandoned the rest of that pool's history;
  //   - running out of maxSigPagesPerPool before paging back past fromMs stopped mid-window.
  // Either one returns a SHORT tape that looks complete. Callers scoring a promo off it (see
  // lib/cuna-giveaway.js) would then miss buys and sells — and a missed SELL is a wallet that
  // keeps entries it should have lost.
  //
  // reachedWindowStart mirrors getTokenBuyersInWindowHelius above: true only if EVERY scanned
  // target got back past the window start or genuinely ran out of history. false = the oldest
  // in-window trades may be missing, and the caller must not treat this tape as authoritative.
  let reachedWindowStart = true;
  const poolErrors = [];
  outer:
  for (const pool of [...targets].slice(0, 10)) {
    let before = null;
    let covered = false;
    for (let page = 0; page < maxSigPagesPerPool; page++) {
      let arr = [], rpcErr = null;
      try {
        const r = await (await heliusUsage.fetchAs("helius-trades")(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: "tape-sigs", method: "getSignaturesForAddress", params: [pool, { limit: 1000, ...(before ? { before } : {}) }] }) })).json();
        // A 200 carrying {error} is a throttle or quota refusal, not "no more signatures".
        // Reading it as an empty page is what makes a rate-limited scan look complete.
        if (r && r.error) rpcErr = String((r.error && r.error.message) || "rpc error").slice(0, 120);
        arr = (r && r.result) || [];
      } catch (e) { rpcErr = String((e && e.message) || e).slice(0, 120); }
      if (rpcErr) { poolErrors.push({ pool, page, error: rpcErr }); break; }   // coverage unknown
      if (!arr.length) { covered = true; break; }                              // ran out of history
      let oldest = Infinity;
      for (const s of arr) { const tMs = (s.blockTime || 0) * 1000; if (tMs < oldest) oldest = tMs; if (s.err) continue; if (tMs >= fromMs && tMs <= toMs) { sigs.add(s.signature); if (sigs.size >= maxSigs) { capped = true; reachedWindowStart = false; break outer; } } }
      if (oldest < fromMs) { covered = true; break; }        // paged back past the window start
      if (arr.length < 1000) { covered = true; break; }      // short page = end of history
      before = arr[arr.length - 1].signature;
    }
    if (!covered) reachedWindowStart = false;
  }
  const coverage = { capped, reachedWindowStart, ...(poolErrors.length ? { poolErrors } : {}) };
  if (!sigs.size) return { trades: [], txsScanned: 0, ...coverage };
  const { txs } = await heliusEnhancedBatched([...sigs], heliusKey, "tape", txCache || new Map(), null);
  // Count ANY common quote leaving/entering the wallet (SOL, USDC, USDT, JUP) — a
  // multi-quote token (e.g. CLKN/JUP) is otherwise invisible. Direction (spent vs
  // received quote) is per-asset so multi-quote swaps classify correctly; value
  // comes from the token leg × price (robust across quotes). Net-neutral txs (arb,
  // LP) move no quote on net → correctly skipped.
  const QUOTES = { "So11111111111111111111111111111111111111112": 1, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": 1, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": 1, "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN": 1 };
  const trades = [];
  for (const tx of txs) {
    if (!tx || !Array.isArray(tx.tokenTransfers)) continue;
    const ts = (Number(tx.timestamp) || 0) * 1000;
    if (!ts) continue;
    // OWNER-CENTRIC (not tx.feePayer): net the target mint per OWNER, and the trader is the
    // ON-CURVE wallet whose mint balance moved the most — the human counterparty, immune to
    // gasless/relayer fee payers and Jupiter routers (which net ~0 of the mint). Pools are
    // off-curve, so they're skipped. Requires some quote to have moved (else it's a transfer/LP).
    const mintNetByOwner = new Map();
    let quoteMoved = false;
    for (const t of tx.tokenTransfers) {
      const amt = Number(t.tokenAmount) || 0;
      if (!amt) continue;
      if (t.mint === mint) {
        if (t.toUserAccount) mintNetByOwner.set(t.toUserAccount, (mintNetByOwner.get(t.toUserAccount) || 0) + amt);
        if (t.fromUserAccount) mintNetByOwner.set(t.fromUserAccount, (mintNetByOwner.get(t.fromUserAccount) || 0) - amt);
      } else if (QUOTES[t.mint]) { quoteMoved = true; }
    }
    if (!quoteMoved && (tx.nativeTransfers || []).some(n => (Number(n.amount) || 0) / 1e9 > BC_SOL_FEE_FLOOR)) quoteMoved = true;
    if (!quoteMoved) continue;
    let trader = null, best = 0;
    for (const [owner, net] of mintNetByOwner) {
      if (!owner || !isOnCurve(owner)) continue;
      if (Math.abs(net) > Math.abs(best)) { best = net; trader = owner; }
    }
    if (!trader || Math.abs(best) <= 1e-9) continue;
    const tokenAbs = Math.abs(best);
    const usd = tokenPriceUsd > 0 ? tokenAbs * tokenPriceUsd : null;
    trades.push({ ts, side: best > 0 ? "buy" : "sell", wallet: trader, tokenAmt: tokenAbs, usd, sig: tx.signature });
  }
  trades.sort((a, b) => a.ts - b.ts);
  // The enhanced-tx batch can also come back short of what we asked for (a dropped page, a
  // partial batch). Say so rather than letting a short tape read as a complete one.
  const txsMissing = Math.max(0, sigs.size - txs.length);
  if (txsMissing) coverage.reachedWindowStart = false;
  return { trades, txsScanned: txs.length, sigsFound: sigs.size, txsMissing, ...coverage };
}


// Buy-comp ENTRIES: how many of a wallet's buys were at least entryUsd each (each such buy
// earns entryHorses "horses"/tickets). Per-buy sizes arrive in SOL; solUsd converts them.
// Returns null when the source carried no per-buy sizes (GeckoTerminal / Solana Tracker
// fallbacks) so the board shows "—" rather than a false zero. Pure; unit-tested.
function entriesFromBuys(buysSol, solUsd, entryUsd, entryHorses = 1) {
  if (!(entryUsd > 0) || !Array.isArray(buysSol) || !(solUsd > 0)) return null;
  const entries = buysSol.filter((sol) => Number(sol) * solUsd >= entryUsd - 1e-9).length;
  return { entries, horses: entries * Math.max(1, Math.floor(entryHorses) || 1) };
}

module.exports = { entriesFromBuys, getTokenBuyersInWindowHelius, getWalletTokenPositionHelius, getTradeTapeHelius, classifyBuyersFromRawTxs };
