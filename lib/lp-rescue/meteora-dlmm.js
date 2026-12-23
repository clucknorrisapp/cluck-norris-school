// LP Rescue — Meteora DLMM adapter (read + withdrawal builder).
//
// The blockchain is the source of truth: nothing here depends on Meteora's
// website or indexer to decide whether liquidity exists. The indexer is probed
// only as SUPPLEMENTAL context (to tell the user "your position is real but
// Meteora's frontend can't see it" — the product's whole reason to exist).
//
// Non-custodial by construction: this module only ever handles PUBLIC keys and
// returns UNSIGNED transactions. No secret material exists anywhere in the flow.
//
// ⚠ SDK interop: require("@meteora-ag/dlmm") returns the DLMM class ITSELF
// (the package ships a CJS shim that replaces module.exports with the default
// export). `.default` is undefined — do not "fix" this back.
const DLMM = require("@meteora-ag/dlmm");
const BN = require("bn.js");
const { PublicKey, Connection } = require("@solana/web3.js");
const rpc = require("../rpc");
const { checkDeadline, rethrowTimeout, raceDeadline } = require("./guard"); // a timed-out scan stops issuing reads; every catch passes SCAN_TIMEOUT on

const DLMM_PROGRAM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const METEORA_INDEXER = "https://dlmm-api.meteora.ag";

// Typed failure so the API layer can distinguish "scan failed" from "nothing found".
class RescueError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function conn() { return rpc.connection("confirmed"); }

// Program scans (getProgramAccounts) run on the public node, as the DAMM v2 adapter's do — the paid
// provider's credits are not spent counting positions; rpcFetch fails over from there. Tests swap it.
const defaultProgramScanConnection = () => new Connection(rpc.PUBLIC_FALLBACK, { commitment: "confirmed", fetch: rpc.rpcFetch });
let programScanConnection = defaultProgramScanConnection;

// How many positions one request may decode (SECURITY_SCAN_2026-12-22 G17). The SDK's owner scans pull and
// decode every matching position account (8 KB+ each, plus their bin arrays); a wallet that holds
// thousands — a market maker, a bot — would cost a scan hundreds of MB. Above the cap the scan is refused
// with TOO_MANY_POSITIONS and the person is pointed at the one-position path. Env LP_RESCUE_MAX_POSITIONS.
function maxPositions() {
  const n = Math.floor(Number(process.env.LP_RESCUE_MAX_POSITIONS));
  return Number.isFinite(n) && n >= 1 ? n : 100;
}

// Count first, keys only (no account data), so the cap holds before anything is downloaded or decoded.
// A failed count is a failed scan — never "no positions", and never a scan run without the cap.
async function assertPositionCount(filters, what) {
  let n;
  try {
    const res = await raceDeadline(programScanConnection().getProgramAccounts(new PublicKey(DLMM_PROGRAM_ID), {
      commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters,
    }));
    n = Array.isArray(res) ? res.length : (res && Array.isArray(res.value) ? res.value.length : NaN);
  } catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not count the positions to scan: " + (e.message || e)); }
  if (!Number.isFinite(n)) throw new RescueError("RPC_SCAN_FAILED", "could not count the positions to scan");
  const max = maxPositions();
  if (n > max) {
    throw new RescueError("TOO_MANY_POSITIONS",
      `${what} holds ${n} Meteora DLMM positions — more than LP Rescue reads in one scan (${max}). Paste the position address you want to recover to check it on its own.`);
  }
  return n;
}

// ---- position lock -----------------------------------------------------------
// A DLMM position's lock is its own lock_release_point, a POINT on the pool's activation clock: a slot for
// slot-activated pools, a unix timestamp for timestamp-activated ones (the SDK compares it the same way).
// It is read from the one position account — never from getLbPairLockInfo, which downloads and decodes
// every position in the pool (P1-020: ~4,900 accounts, ~40 MB and ~0.6 GB of heap for SOL-USDC).
function poolPoint(pool) {
  const c = pool && pool.clock;
  const type = pool && pool.lbPair ? Number(pool.lbPair.activationType) : NaN;
  if (!c) return null;
  if (type === DLMM.ActivationType.Slot && c.slot != null) return { now: new BN(c.slot.toString()), unit: "slot" };
  if (type === DLMM.ActivationType.Timestamp && c.unixTimestamp != null) return { now: new BN(c.unixTimestamp.toString()), unit: "timestamp" };
  return null;
}

// -> Map(positionAddress -> { known, locked, point, unit }). `known:false` when the account or the pool's
// clock could not be read or did not check out; the caller decides what unknown means (a scan says so, a
// build refuses).
async function readLocks(pool, keys) {
  const out = new Map();
  const unknown = { known: false, locked: false, point: "0", unit: null };
  for (const k of keys) out.set(k.toBase58(), unknown);
  const clock = poolPoint(pool);
  if (!clock || !keys.length) return out;
  const poolKey = pool.pubkey && pool.pubkey.toBase58 ? pool.pubkey.toBase58() : null;
  for (let i = 0; i < keys.length; i += 100) {
    checkDeadline();
    const chunk = keys.slice(i, i + 100);
    let infos;
    try { infos = await conn().getMultipleAccountsInfo(chunk); } catch (_t) { rethrowTimeout(_t); return out; }
    chunk.forEach((k, j) => {
      const acc = infos && infos[j];
      if (!acc || !acc.owner || acc.owner.toBase58() !== DLMM_PROGRAM_ID) return;
      try {
        const w = DLMM.wrapPosition(pool.program, k, acc);
        if (poolKey && w.lbPair().toBase58() !== poolKey) { out.set(k.toBase58(), { ...unknown, otherPool: w.lbPair().toBase58() }); return; }
        const point = new BN(w.lockReleasePoint().toString());
        out.set(k.toBase58(), { known: true, locked: point.gt(clock.now), point: point.toString(), unit: clock.unit });
      } catch (_t) { rethrowTimeout(_t); /* undecodable: stays unknown */ }
    });
  }
  return out;
}

// ---- helpers ---------------------------------------------------------------

function pk(s, what) {
  try { return new PublicKey(String(s).trim()); }
  catch (_t) { rethrowTimeout(_t); throw new RescueError("BAD_ADDRESS", `${what || "address"} is not a valid Solana address`); }
}

// Raw base-unit string → ui string, without float precision loss.
function uiAmount(raw, decimals) {
  const s = String(raw ?? "0").split(".")[0].replace(/^0+(?=\d)/, "");
  if (!/^\d+$/.test(s)) return "0";
  const d = Number(decimals) || 0;
  if (d === 0) return s; // .slice(-0) is .slice(0): the whole number would become the "fraction"
  const whole = s.length > d ? s.slice(0, s.length - d) : "0";
  const frac = s.padStart(d + 1, "0").slice(-d).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

function tokenDecimals(t) {
  return t?.mint?.decimals ?? t?.decimal ?? t?.decimals ?? 0;
}

// Supplemental only (spec §35/§36): does Meteora's own indexer know this pool?
async function meteoraIndexerSeesPool(poolAddress) {
  try {
    const res = await fetch(`${METEORA_INDEXER}/pair/${poolAddress}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) return "indexed";
    if (res.status === 404) return "missing";
    return "unknown";
  } catch (_t) { rethrowTimeout(_t); return "unknown"; }
}

// ---- pool inspection -------------------------------------------------------

async function inspectPool(poolAddress) {
  const connection = conn();
  const key = pk(poolAddress, "pool address");
  let raw;
  try { raw = await connection.getAccountInfo(key); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the pool account: " + (e.message || e)); }
  if (!raw) return { found: false, error: "POOL_ACCOUNT_NOT_FOUND" };

  let pool;
  try { pool = await DLMM.create(connection, key); }
  catch (e) { rethrowTimeout(e);
    return {
      found: true, recognizedAsDlmm: false,
      rawOwnerProgram: raw.owner.toBase58(),
      error: e && e.message ? e.message : String(e),
    };
  }
  const activeBin = await pool.getActiveBin();
  return {
    found: true, recognizedAsDlmm: true, pool,
    poolAddress: key.toBase58(),
    rawOwnerProgram: raw.owner.toBase58(),
    tokenX: pool.tokenX.publicKey.toBase58(),
    tokenY: pool.tokenY.publicKey.toBase58(),
    tokenXDecimals: tokenDecimals(pool.tokenX),
    tokenYDecimals: tokenDecimals(pool.tokenY),
    activeBinId: activeBin.binId,
    activeBinPrice: activeBin.price,
    binStep: pool.lbPair.binStep,
    pairStatus: pool.lbPair.status,
  };
}

// ---- position → RescuePosition --------------------------------------------

function shapePosition(poolInfo, p, { requestedOwner, indexerVisibility, lock } = {}) {
  const d = p.positionData;
  const ownerStr = d.owner?.toBase58?.() ?? String(d.owner);
  const xDec = poolInfo.tokenXDecimals, yDec = poolInfo.tokenYDecimals;
  const rawX = String(d.totalXAmount ?? "0").split(".")[0];
  const rawY = String(d.totalYAmount ?? "0").split(".")[0];
  const feeX = d.feeX?.toString?.() ?? "0";
  const feeY = d.feeY?.toString?.() ?? "0";
  const rewardOne = d.rewardOne?.toString?.() ?? "0";
  const rewardTwo = d.rewardTwo?.toString?.() ?? "0";

  const hasLiquidity = rawX !== "0" || rawY !== "0";
  const hasClaims = feeX !== "0" || feeY !== "0" || rewardOne !== "0" || rewardTwo !== "0";

  const diagnostics = [];
  diagnostics.push("Pool exists on-chain");
  diagnostics.push("Meteora DLMM program recognizes the pool");
  diagnostics.push("Position account exists and is linked to this pool");

  let status;
  // `lock` comes from readLocks (pool scans); wallet-wide scans do not read it, and the withdrawal builder
  // re-reads it on-chain and refuses a locked position either way.
  const locked = !!(lock && lock.known && lock.locked);
  if (lock && !lock.known) diagnostics.push("Lock state could not be read right now — the withdrawal re-checks it on-chain before building anything");

  if (requestedOwner && ownerStr !== requestedOwner) {
    status = "WRONG_WALLET";
    diagnostics.push(`Position is owned by a DIFFERENT wallet: ${ownerStr}`);
  } else if (locked) {
    status = "LOCKED";
    diagnostics.push(`Position is locked until ${lock.unit === "slot" ? "slot" : "unix time"} ${lock.point} — withdrawal is not currently possible`);
  } else if (!hasLiquidity && !hasClaims) {
    status = "EMPTY";
    diagnostics.push("Position holds no liquidity and no claimable fees or rewards");
  } else if (indexerVisibility === "missing") {
    status = "FRONTEND_ISSUE";
    diagnostics.push("This pool isn't currently listed in the app's index, so it may not appear in the website interface right now — this can happen on any DEX with newer or less-common pools");
    diagnostics.push("Your liquidity is safe on-chain and can be withdrawn directly from here");
  } else {
    status = "RECOVERABLE";
    if (indexerVisibility === "indexed") diagnostics.push("Pool is visible in the app's index");
    else diagnostics.push("App-index visibility could not be confirmed (supplemental check unavailable)");
  }
  if (requestedOwner && ownerStr === requestedOwner) diagnostics.push("Owner verified on-chain");
  if (hasLiquidity) diagnostics.push("Liquidity remains in the position");
  if (hasClaims) diagnostics.push("Unclaimed fees/rewards remain");

  const withdrawable = (status === "RECOVERABLE" || status === "FRONTEND_ISSUE") && (hasLiquidity || hasClaims);
  return {
    protocol: "meteora-dlmm",
    poolAddress: poolInfo.poolAddress,
    positionAddress: p.publicKey.toBase58(),
    ownerAddress: ownerStr,
    version: String(p.version ?? ""),
    tokenX: { mint: poolInfo.tokenX, decimals: xDec, rawAmount: rawX, uiAmount: uiAmount(rawX, xDec) },
    tokenY: { mint: poolInfo.tokenY, decimals: yDec, rawAmount: rawY, uiAmount: uiAmount(rawY, yDec) },
    lowerBinId: d.lowerBinId, upperBinId: d.upperBinId,
    activeBinId: poolInfo.activeBinId,
    inRange: d.lowerBinId <= poolInfo.activeBinId && poolInfo.activeBinId <= d.upperBinId,
    feeX, feeY,
    feeXUi: uiAmount(feeX, xDec), feeYUi: uiAmount(feeY, yDec),
    rewards: [{ amount: rewardOne }, { amount: rewardTwo }].filter(r => r.amount !== "0"),
    // Only a lock still in force is reported (the page reads any non-zero value as "locked"); a string,
    // because a u64 point need not fit a JS number.
    lockReleasePoint: locked ? lock.point : 0,
    lockUnit: locked ? lock.unit : undefined,
    status, withdrawable,
    canClose: withdrawable,
    diagnostics,
  };
}

// ---- search modes ----------------------------------------------------------

// MODE A — pool + owner. MODE D — pool + position. Pool-only returns pool facts.
async function scanPool({ poolAddress, ownerAddress, positionAddress }) {
  const info = await inspectPool(poolAddress);
  if (!info.found) return { success: true, poolFound: false, positions: [], note: "No account exists at the pool address" };
  if (!info.recognizedAsDlmm) {
    return {
      success: true, poolFound: true, recognizedAsDlmm: false, positions: [],
      rawOwnerProgram: info.rawOwnerProgram,
      note: "Account exists but is not a Meteora DLMM pool (owner program: " + info.rawOwnerProgram + ")",
    };
  }
  const indexerVisibility = await meteoraIndexerSeesPool(info.poolAddress);
  const positions = [];

  if (positionAddress) {
    const posKey = pk(positionAddress, "position address");
    let p;
    try { p = await info.pool.getPosition(posKey); }
    catch (e) { rethrowTimeout(e);
      return {
        success: true, poolFound: true, recognizedAsDlmm: true, indexerVisibility,
        pool: publicPoolFacts(info), positions: [],
        note: "No DLMM position was found at that address in this pool (" + (e.message || e) + ")",
      };
    }
    const locks = await readLocks(info.pool, [posKey]);
    positions.push(shapePosition(info, p, {
      requestedOwner: ownerAddress ? pk(ownerAddress, "owner address").toBase58() : undefined,
      indexerVisibility,
      lock: locks.get(posKey.toBase58()),
    }));
  } else if (ownerAddress) {
    const owner = pk(ownerAddress, "owner address");
    await assertPositionCount([DLMM.positionV2Filter(), DLMM.positionOwnerFilter(owner), DLMM.positionLbPairFilter(new PublicKey(info.poolAddress))], "This wallet");
    let res;
    try { res = await raceDeadline(info.pool.getPositionsByUserAndLbPair(owner)); }
    catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "position scan failed: " + (e.message || e)); }
    const list = res.userPositions || [];
    const locks = await readLocks(info.pool, list.map((p) => p.publicKey));
    for (const p of list) {
      positions.push(shapePosition(info, p, {
        requestedOwner: owner.toBase58(), indexerVisibility,
        lock: locks.get(p.publicKey.toBase58()),
      }));
    }
  }
  return { success: true, poolFound: true, recognizedAsDlmm: true, indexerVisibility, pool: publicPoolFacts(info), positions };
}

function publicPoolFacts(info) {
  return {
    poolAddress: info.poolAddress, tokenX: info.tokenX, tokenY: info.tokenY,
    tokenXDecimals: info.tokenXDecimals, tokenYDecimals: info.tokenYDecimals,
    activeBinId: info.activeBinId, activeBinPrice: info.activeBinPrice,
    binStep: info.binStep, pairStatus: info.pairStatus,
    programOwner: info.rawOwnerProgram,
  };
}

// Position-only mode: derive the pool from the position account's own bytes
// (offset 8..40 is the lbPair pubkey — verified against the real fixture),
// after confirming the account is owned by the DLMM program. Never assume an
// address is a position from its shape alone.
async function derivePoolFromPosition(positionAddress) {
  const connection = conn();
  const key = pk(positionAddress, "position address");
  let raw;
  try { raw = await connection.getAccountInfo(key); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
  if (!raw) return { found: false };
  if (raw.owner.toBase58() !== DLMM_PROGRAM_ID) {
    return { found: true, isDlmmPosition: false, ownerProgram: raw.owner.toBase58() };
  }
  return { found: true, isDlmmPosition: true, poolAddress: new PublicKey(raw.data.slice(8, 40)).toBase58() };
}

// MODE B — wallet only, across all DLMM pools. RPC-heavy; failures are typed,
// never silently returned as "no positions".
async function scanWallet({ ownerAddress }) {
  const connection = conn();
  const owner = pk(ownerAddress, "owner address");
  await assertPositionCount([DLMM.positionV2Filter(), DLMM.positionOwnerFilter(owner)], "This wallet");
  let map;
  try { map = await DLMM.getAllLbPairPositionsByUser(connection, owner); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "wallet-wide scan failed: " + (e.message || e)); }
  const out = [];
  for (const [poolAddr, poolInfo] of map) {
    const facts = {
      poolAddress: poolAddr,
      tokenX: poolInfo.tokenX.publicKey.toBase58(),
      tokenY: poolInfo.tokenY.publicKey.toBase58(),
      tokenXDecimals: tokenDecimals(poolInfo.tokenX),
      tokenYDecimals: tokenDecimals(poolInfo.tokenY),
      activeBinId: poolInfo.lbPair?.activeId,
    };
    for (const p of poolInfo.lbPairPositionsData || []) {
      out.push(shapePosition(facts, p, { requestedOwner: owner.toBase58(), indexerVisibility: "unknown" }));
    }
  }
  return { success: true, positions: out };
}

// MODE C — wallet + token mint.
async function scanWalletToken({ ownerAddress, tokenMint }) {
  const connection = conn();
  const owner = pk(ownerAddress, "owner address");
  const mint = pk(tokenMint, "token mint");
  // The SDK reads every position the wallet has and filters by mint afterwards, so the cap is the wallet's.
  await assertPositionCount([DLMM.positionV2Filter(), DLMM.positionOwnerFilter(owner)], "This wallet");
  let map;
  try { map = await raceDeadline(DLMM.getPositionsByUserAndTokenAddress(connection, owner, mint)); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "wallet+token scan failed: " + (e.message || e)); }
  const out = [];
  for (const [poolAddr, poolInfo] of map) {
    const facts = {
      poolAddress: poolAddr,
      tokenX: poolInfo.tokenX.publicKey.toBase58(),
      tokenY: poolInfo.tokenY.publicKey.toBase58(),
      tokenXDecimals: tokenDecimals(poolInfo.tokenX),
      tokenYDecimals: tokenDecimals(poolInfo.tokenY),
      activeBinId: poolInfo.lbPair?.activeId,
    };
    for (const p of poolInfo.lbPairPositionsData || []) {
      out.push(shapePosition(facts, p, { requestedOwner: owner.toBase58(), indexerVisibility: "unknown" }));
    }
  }
  return { success: true, positions: out };
}

// ---- dispatcher ------------------------------------------------------------

async function scanRescue({ pool, owner, mint, position }) {
  if (position && !pool) {
    const derived = await derivePoolFromPosition(position);
    if (!derived.found) return { success: true, mode: "position", positions: [], note: "No account exists at the position address" };
    if (!derived.isDlmmPosition) {
      return {
        success: true, mode: "position", positions: [],
        note: "Account exists but is not a Meteora DLMM position (owner program: " + derived.ownerProgram + ")",
      };
    }
    pool = derived.poolAddress;
  }
  if (pool) return { mode: position ? "position" : owner ? "pool+wallet" : "pool", ...(await scanPool({ poolAddress: pool, ownerAddress: owner, positionAddress: position })) };
  if (owner && mint) return { mode: "wallet+token", ...(await scanWalletToken({ ownerAddress: owner, tokenMint: mint })) };
  if (owner) return { mode: "wallet", ...(await scanWallet({ ownerAddress: owner })) };
  throw new RescueError("BAD_REQUEST", "provide at least a pool, wallet, position, or wallet+token to scan");
}

// ---- withdrawal builder (Phase 3 — returns UNSIGNED transactions) ----------

// 100% remove + claim fees + close. Re-verifies ownership against live chain
// state immediately before building; refuses locked positions.
async function buildFullWithdrawal({ pool, position, owner }) {
  const connection = conn();
  const poolKey = pk(pool, "pool address");
  const posKey = pk(position, "position address");
  const ownerKey = pk(owner, "owner address");

  const dlmm = await DLMM.create(connection, poolKey);
  await dlmm.refetchStates();
  const pos = await dlmm.getPosition(posKey);
  const d = pos.positionData;
  const onChainOwner = d.owner?.toBase58?.() ?? String(d.owner);
  if (onChainOwner !== ownerKey.toBase58()) throw new RescueError("NOT_POSITION_OWNER", "connected wallet does not own this position (on-chain owner: " + onChainOwner + ")");

  // The lock, from this position's own account against the pool's own clock (refetchStates above read it).
  // Fail CLOSED: a lock that cannot be read is never assumed open.
  const lock = (await readLocks(dlmm, [posKey])).get(posKey.toBase58());
  if (lock && lock.otherPool) throw new RescueError("POOL_MISMATCH", "this position belongs to a different pool (" + lock.otherPool + ")");
  if (!lock || !lock.known) throw new RescueError("RPC_SCAN_FAILED", "could not read the position's lock state on-chain — nothing was built; try again in a moment");
  if (lock.locked) {
    throw new RescueError("POSITION_LOCKED", "position is locked until " + (lock.unit === "slot" ? "slot " : "unix time ") + lock.point);
  }

  // The owner's token accounts this withdrawal pays into — tokens X/Y, fees, and every initialized reward — derived
  // exactly as the SDK derives them (owner ATA under each mint's own token program). Refuse before building when one
  // carries a live delegate, a foreign close authority, a changed owner or a freeze (DESTINATION_UNSAFE), the same
  // check the DAMM v2, Orca and Raydium builders run. Lazy require: destinations.js imports RescueError from here.
  const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
  const destEntries = [dlmm.tokenX, dlmm.tokenY, ...(dlmm.rewards || [])]
    .filter((r) => r && r.publicKey && !r.publicKey.equals(PublicKey.default))
    .map((r) => ({ address: getAssociatedTokenAddressSync(r.publicKey, ownerKey, true, r.owner), mint: r.publicKey, program: r.owner }));
  await require("./destinations").readAndAssertDestinations(connection, destEntries, ownerKey);

  const txs = await dlmm.removeLiquidity({
    user: ownerKey,
    position: posKey,
    fromBinId: d.lowerBinId,
    toBinId: d.upperBinId,
    bps: new BN(10000),            // 100%
    shouldClaimAndClose: true,
  });
  const list = Array.isArray(txs) ? txs : [txs];

  const xDec = tokenDecimals(dlmm.tokenX), yDec = tokenDecimals(dlmm.tokenY);
  return {
    transactions: list,
    preview: {
      protocol: "meteora-dlmm",
      pool: poolKey.toBase58(),
      position: posKey.toBase58(),
      owner: ownerKey.toBase58(),
      removingX: uiAmount(String(d.totalXAmount).split(".")[0], xDec),
      removingY: uiAmount(String(d.totalYAmount).split(".")[0], yDec),
      claimingFeeX: uiAmount(d.feeX?.toString?.() ?? "0", xDec),
      claimingFeeY: uiAmount(d.feeY?.toString?.() ?? "0", yDec),
      tokenXMint: dlmm.tokenX.publicKey.toBase58(),
      tokenYMint: dlmm.tokenY.publicKey.toBase58(),
      willClosePosition: true,
      transactionCount: list.length,
    },
  };
}

module.exports = {
  DLMM_PROGRAM_ID,
  RescueError,
  scanRescue,
  buildFullWithdrawal,
  readLocks,
  maxPositions,
  // Tests point program scans at a fake connection; null restores the public node.
  _setProgramScanConnection(fn) { programScanConnection = fn || defaultProgramScanConnection; },
};
