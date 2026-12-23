// LP Rescue — Meteora DAMM v2 (cp-amm) adapter: wallet / pool / position scan and an in-app recovery builder.
//
// A DAMM v2 position is an NFT, like Orca's and Raydium's: a Token-2022 NFT (decimals 0, supply 1) whose
// mint seeds the position PDA ["position", nft_mint] under the cp-amm program. The owner is NOT stored in the
// position: it is whoever holds that NFT. Liquidity sits in three buckets —
//   unlocked   withdrawable now;
//   vested     released over time, by the position's inner schedule (inside remove / refresh) or by separate
//              Vesting accounts (only by refresh_vesting);
//   permanent  never withdrawable by anyone; the position can never be closed.
// Fees and rewards accrue on all three and can ALWAYS be claimed by the NFT's holder, locked or not.
//
// Every account is decoded from its raw bytes at fixed offsets and every decode is SELF-VALIDATING (owner
// program, exact size, Anchor discriminator, PDA match, mints that are real mints of the flagged token
// program). The SDK is never used to read chain state (its fetchers swallow errors and its getCurrentPoint
// reads a block time that can be null) and never used to build: the five instructions below are built by
// hand from their documented layouts, and the test suite diffs them byte for byte against the SDK builders.
//
// Recovery (buildFullWithdrawalDammV2) returns UNSIGNED legacy transactions only the owner signs, with every
// token destination one of the owner's own associated token accounts. Depending on the position:
//   full   claim fees -> remove all liquidity -> claim rewards -> close the position (rent back)
//   claim  the position stays open (permanent lock, or liquidity still vesting): claim fees and rewards and
//          withdraw whatever is unlocked now (refreshing external vesting first)
//   close  an empty open position: close it (rent back)
// Nothing here ever signs or sends.
const { PublicKey, Transaction, TransactionInstruction, Connection, SYSVAR_CLOCK_PUBKEY, SystemProgram } = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  unpackMint, getTransferFeeConfig, getTransferHook,
} = require("@solana/spl-token");
const BN = require("bn.js");
const rpc = require("../rpc");
const { checkDeadline, rethrowTimeout, raceDeadline } = require("./guard"); // a timed-out scan stops issuing reads; every catch passes SCAN_TIMEOUT on
const { RescueError } = require("./meteora-dlmm");
// Shared guards (one implementation each): slippage parsing, owner-only signer check, minimum-vs-quote check,
// Token-2022 transfer-fee nets with the epoch-boundary rule, and the scan's fee-label rule.
const ray = require("./raydium-clmm");
// The owner's destination token accounts: read and checked (delegate, close authority, owner, frozen) before paying in.
const dest = require("./destinations");

const DAMM_PROGRAM = new PublicKey("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
const DAMM_PROGRAM_ID_STR = DAMM_PROGRAM.toBase58();
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
const POOL_AUTHORITY = PublicKey.findProgramAddressSync([Buffer.from("pool_authority")], DAMM_PROGRAM)[0];
const EVENT_AUTHORITY = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], DAMM_PROGRAM)[0];
const PROTOCOL = "meteora-damm-v2";
const MANAGE_BASE = "https://app.meteora.ag/dammv2/";

// Anchor account discriminators and exact sizes (8-byte discriminator included).
const hex = (s) => Buffer.from(s, "hex");
const ACC = {
  position: { disc: hex("aabc8fe47a40f7d0"), size: 408 },
  pool: { disc: hex("f19a6d0411b16dbc"), size: 1112 },
  vesting: { disc: hex("6495428a5fc880f1"), size: 184 },
};
// Instruction discriminators of the only five cp-amm instructions LP Rescue emits.
const IX = {
  claimPositionFee: hex("b4269a118521a2d3"),
  removeAllLiquidity: hex("0a333d2370691855"),
  claimReward: hex("955fb5f25e5a9ea2"),
  refreshVesting: hex("095ed80e74ccf700"),
  closePosition: hex("7b86510031446262"),
};
const MAX_VESTING_ACCOUNTS = 8;          // per refresh; more than this is refused rather than half-refreshed
const MAX_TX_BYTES = 1232;
const MIN_SQRT_PRICE = 4295048016n;
const MAX_SQRT_PRICE = 79226673521066979257578248091n;
const U64_MAX = (1n << 64n) - 1n;
const U256_MASK = (1n << 256n) - 1n;

// ---------------------------------------------------------------------------
// Raw decoders (offsets from the program's IDL, cross-checked against the SDK coder in the tests).
// ---------------------------------------------------------------------------
const u64 = (b, o) => b.readBigUInt64LE(o);
const u128 = (b, o) => (b.readBigUInt64LE(o + 8) << 64n) | b.readBigUInt64LE(o);
const u256 = (b, o) => (u128(b, o + 16) << 128n) | u128(b, o);
const pubkeyAt = (b, o) => new PublicKey(b.subarray(o, o + 32));
const hasDisc = (data, a) => !!data && data.length === a.size && Buffer.from(data.subarray(0, 8)).equals(a.disc);

function decodeInnerVesting(b, o) {
  return {
    cliffPoint: u64(b, o), periodFrequency: u64(b, o + 8),
    cliffUnlockLiquidity: u128(b, o + 16), liquidityPerPeriod: u128(b, o + 32),
    totalReleasedLiquidity: u128(b, o + 48), numberOfPeriod: BigInt(b.readUInt16LE(o + 64)),
  };
}
function decodePosition(data) {
  if (!hasDisc(data, ACC.position)) return null;
  const b = Buffer.from(data);
  return {
    pool: pubkeyAt(b, 8), nftMint: pubkeyAt(b, 40),
    feeACheckpoint: u256(b, 72), feeBCheckpoint: u256(b, 104),
    feeAPending: u64(b, 136), feeBPending: u64(b, 144),
    unlocked: u128(b, 152), vested: u128(b, 168), permanent: u128(b, 184),
    rewards: [0, 1].map((i) => ({ checkpoint: u256(b, 216 + 48 * i), pending: u64(b, 216 + 48 * i + 32) })),
    inner: decodeInnerVesting(b, 312),
  };
}
function decodePool(data) {
  if (!hasDisc(data, ACC.pool)) return null;
  const b = Buffer.from(data);
  const p = {
    tokenAMint: pubkeyAt(b, 168), tokenBMint: pubkeyAt(b, 200),
    tokenAVault: pubkeyAt(b, 232), tokenBVault: pubkeyAt(b, 264),
    liquidity: u128(b, 360), sqrtMin: u128(b, 424), sqrtMax: u128(b, 440), sqrtPrice: u128(b, 456),
    activationPoint: u64(b, 472), activationType: b[480], poolStatus: b[481],
    tokenAFlag: b[482], tokenBFlag: b[483], collectFeeMode: b[484], poolType: b[485],
    feeAPerLiquidity: u256(b, 488), feeBPerLiquidity: u256(b, 520),
    tokenAAmount: u64(b, 680), tokenBAmount: u64(b, 688),
    rewards: [0, 1].map((i) => {
      const o = 728 + 192 * i;
      return {
        index: i, initialized: b[o] !== 0, tokenFlag: b[o + 1],
        mint: pubkeyAt(b, o + 16), vault: pubkeyAt(b, o + 48),
        rewardDurationEnd: u64(b, o + 120), rewardRate: u128(b, o + 128),
        rewardPerTokenStored: u256(b, o + 144), lastUpdateTime: u64(b, o + 176),
      };
    }),
  };
  // Self-validation: values a real pool can hold. A layout drift fails here instead of mis-reporting amounts.
  if (p.tokenAFlag > 1 || p.tokenBFlag > 1 || p.collectFeeMode > 2 || p.activationType > 1) return null;
  if (p.collectFeeMode !== 2 && !(p.sqrtMin > 0n && p.sqrtMin <= p.sqrtPrice && p.sqrtPrice <= p.sqrtMax)) return null;
  if (p.rewards.some((r) => r.initialized && r.tokenFlag > 1)) return null;
  return p;
}
function decodeVesting(data) {
  if (!hasDisc(data, ACC.vesting)) return null;
  const b = Buffer.from(data);
  return { position: pubkeyAt(b, 8), inner: decodeInnerVesting(b, 40) };
}
// SPL / Token-2022 token account (base 165 bytes; Token-2022 extensions follow).
function decodeTokenAccount(acc) {
  if (!acc || !acc.data || acc.data.length < 165) return null;
  if (!(acc.owner.equals(TOKEN_PROGRAM) || acc.owner.equals(TOKEN_2022_PROGRAM))) return null;
  const d = Buffer.from(acc.data);
  return {
    program: acc.owner, mint: pubkeyAt(d, 0), owner: pubkeyAt(d, 32), amount: d.readBigUInt64LE(64),
    delegate: d.readUInt32LE(72) === 1 ? pubkeyAt(d, 76) : null, state: d[108],
  };
}
// Clock sysvar: slot u64 @0, unix_timestamp i64 @32. The program measures vesting and activation in slots
// (activation_type 0) or seconds (1); this is the chain's own clock, never getBlockTime(getSlot()).
function decodeClock(acc) {
  if (!acc || !acc.data || acc.data.length < 40) return null;
  const d = Buffer.from(acc.data);
  return { slot: d.readBigUInt64LE(0), unixTimestamp: d.readBigInt64LE(32) };
}
function tokenProgramOf(flag) { return flag === 0 ? TOKEN_PROGRAM : TOKEN_2022_PROGRAM; }
function positionPda(nftMint) {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), new PublicKey(nftMint).toBuffer()], DAMM_PROGRAM)[0];
}
function positionNftAccountPda(nftMint) {
  return PublicKey.findProgramAddressSync([Buffer.from("position_nft_account"), new PublicKey(nftMint).toBuffer()], DAMM_PROGRAM)[0];
}

// ---------------------------------------------------------------------------
// Math (BigInt, Rounding.Down like the program; unit-tested against the SDK helpers).
// ---------------------------------------------------------------------------
function isqrt(n) {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}
// Concentrated pools: one pool-wide range [sqrtMin, sqrtMax] every position shares (swaps cannot leave it).
function concA(L, sp, sMax) { return sp >= sMax ? 0n : (L * (sMax - sp)) / (sp * sMax); }
function concB(L, sMin, sp) { return sp <= sMin ? 0n : (L * (sp - sMin)) >> 128n; }
// Amounts a liquidity delta pays out at the pool's current state. Compounding pools (collect_fee_mode 2)
// pay a share of the reserves and must never go through the concentrated formulas.
function amountsFor(L, pool) {
  if (L <= 0n) return { a: 0n, b: 0n };
  if (pool.collectFeeMode === 2) {
    if (pool.liquidity === 0n) return { a: 0n, b: 0n };
    return { a: (L * pool.tokenAAmount) / pool.liquidity, b: (L * pool.tokenBAmount) / pool.liquidity };
  }
  return { a: concA(L, pool.sqrtPrice, pool.sqrtMax), b: concB(L, pool.sqrtMin, pool.sqrtPrice) };
}
// The pool's sqrt price in Q64.64 (compounding pools carry it implicitly in their reserves).
function sqrtPriceOf(pool) {
  if (pool.collectFeeMode !== 2) return pool.sqrtPrice;
  if (pool.tokenAAmount === 0n) return 0n;
  return isqrt((pool.tokenBAmount << 128n) / pool.tokenAAmount);
}

// Unclaimed fees: pending + total liquidity x (pool accumulator - position checkpoint) >> 128 (wrapping, u64-clamped).
function unclaimedFees(pos, pool) {
  const total = pos.unlocked + pos.vested + pos.permanent;
  const acc = (perLiq, ck) => (total * ((perLiq - ck) & U256_MASK)) >> 128n;
  const clamp = (x) => (x > U64_MAX ? U64_MAX : x);
  return {
    a: clamp(pos.feeAPending + acc(pool.feeAPerLiquidity, pos.feeACheckpoint)),
    b: clamp(pos.feeBPending + acc(pool.feeBPerLiquidity, pos.feeBCheckpoint)),
  };
}
// Display estimate of a reward slot's pending amount at unix time `now` (the stored pending at least).
function rewardPending(pos, pool, i, nowTs) {
  const r = pool.rewards[i], pr = pos.rewards[i];
  if (!r.initialized) return 0n;
  const total = pos.unlocked + pos.vested + pos.permanent;
  let rps = r.rewardPerTokenStored;
  if (pool.liquidity > 0n) {
    const until = nowTs < r.rewardDurationEnd ? nowTs : r.rewardDurationEnd;
    const dt = until > r.lastUpdateTime ? until - r.lastUpdateTime : 0n;
    rps += ((dt * r.rewardRate) << 128n) / pool.liquidity;
  }
  const accrued = (total * ((rps - pr.checkpoint) & U256_MASK)) >> 192n;
  const out = pr.pending + accrued;
  return out > U64_MAX ? U64_MAX : out;
}
// What a reward slot means for a recovery (one function for the scan and the builder). claim_reward with a FROZEN
// reward vault fails (RewardVaultFrozenSkipRequired) the moment anything is pending when it lands — and the program
// accrues the reward (update_rewards) inside that same instruction. So a frozen slot is BLOCKED when something is
// pending now OR it can still accrue before the transaction lands (emitting, the position holds liquidity): it is
// never claimed, and the position is not closed. A blocked slot is not a claim: it never makes a claim button.
function rewardState(pos, pool, i, nowTs, vaultFrozen) {
  const r = pool.rewards[i];
  const pending = rewardPending(pos, pool, i, nowTs);
  const total = pos.unlocked + pos.vested + pos.permanent;
  const emitting = !!r.initialized && r.rewardRate > 0n && r.rewardDurationEnd > nowTs && total > 0n;
  const blocked = !!r.initialized && !!vaultFrozen && (pending > 0n || emitting);
  return { index: i, pending, frozen: !!vaultFrozen, emitting, blocked, claimable: !!r.initialized && !vaultFrozen && pending > 0n };
}

// Vesting schedule (program semantics: InnerVesting::get_max_unlocked_liquidity / done).
function vestingTotal(v) { return v.cliffUnlockLiquidity + v.liquidityPerPeriod * v.numberOfPeriod; }
function vestingMaxUnlocked(v, now) {
  if (now < v.cliffPoint) return 0n;
  if (v.periodFrequency === 0n || v.liquidityPerPeriod === 0n) return v.cliffUnlockLiquidity;
  let periods = (now - v.cliffPoint) / v.periodFrequency;
  if (periods > v.numberOfPeriod) periods = v.numberOfPeriod;
  return v.cliffUnlockLiquidity + periods * v.liquidityPerPeriod;
}
function vestingReleasable(v, now) { const m = vestingMaxUnlocked(v, now); return m > v.totalReleasedLiquidity ? m - v.totalReleasedLiquidity : 0n; }
function vestingRemaining(v) { const t = vestingTotal(v); return t > v.totalReleasedLiquidity ? t - v.totalReleasedLiquidity : 0n; }
// The next point at which more of this schedule unlocks after `now`, and the point it is fully unlocked (null if never).
function vestingNextPoint(v, now) {
  if (vestingRemaining(v) === 0n) return null;
  if (now < v.cliffPoint) {
    // At the cliff the program releases cliff_unlock_liquidity and 0 periods: a cliff that unlocks nothing is not
    // an unlock — the first one is a period after it.
    if (v.cliffUnlockLiquidity === 0n && v.periodFrequency > 0n && v.liquidityPerPeriod > 0n && v.numberOfPeriod > 0n) return v.cliffPoint + v.periodFrequency;
    return v.cliffPoint;
  }
  if (v.periodFrequency === 0n || v.liquidityPerPeriod === 0n) return null;
  const done = (now - v.cliffPoint) / v.periodFrequency;
  if (done >= v.numberOfPeriod) return null;
  return v.cliffPoint + (done + 1n) * v.periodFrequency;
}
function vestingEndPoint(v) {
  if (v.periodFrequency === 0n || v.liquidityPerPeriod === 0n) return v.liquidityPerPeriod === 0n ? v.cliffPoint : null;
  return v.cliffPoint + v.periodFrequency * v.numberOfPeriod;
}

// Live liquidity picture of one position at `now` (the pool's own point: slot or unix time).
// externalVestings: decoded Vesting accounts that belong to the position, or null when they were not read.
function liquidityPicture(pos, pool, now, externalVestings) {
  const innerRemaining = vestingRemaining(pos.inner);
  const innerReleasable = vestingReleasable(pos.inner, now);
  const externalVested = pos.vested > innerRemaining ? pos.vested - innerRemaining : 0n;
  let externalReleasable = 0n, externalKnown = externalVested === 0n;
  if (externalVested > 0n && externalVestings) {
    const sum = externalVestings.reduce((s, v) => s + vestingRemaining(v.inner), 0n);
    externalKnown = sum === externalVested;
    if (externalKnown) externalReleasable = externalVestings.reduce((s, v) => s + vestingReleasable(v.inner, now), 0n);
  }
  const releasable = innerReleasable + externalReleasable;
  const liquidityNow = pos.unlocked + releasable;
  const vestingLeft = pos.vested > releasable ? pos.vested - releasable : 0n;
  const scheds = [pos.inner, ...((externalKnown && externalVestings) || []).map((v) => v.inner)].filter((v) => vestingRemaining(v) > 0n);
  const nexts = scheds.map((v) => vestingNextPoint(v, now)).filter((x) => x !== null);
  const ends = scheds.map((v) => vestingEndPoint(v));
  return {
    total: pos.unlocked + pos.vested + pos.permanent,
    innerReleasable, externalVested, externalReleasable, externalKnown,
    liquidityNow, vestingLeft, permanent: pos.permanent,
    nextUnlockPoint: nexts.length ? nexts.reduce((a, b) => (b < a ? b : a)) : null,
    vestingEndPoint: ends.length && ends.every((x) => x !== null) ? ends.reduce((a, b) => (b > a ? b : a)) : null,
  };
}

// Single source of truth for what LP Rescue offers on a position (unit-tested). The scan's flags and the
// builder's plan come from this one function, so the scan never offers an action the builder then refuses.
//   held            the wallet asking holds the NFT itself (not a program, not someone else)
//   liquidityNow    unlocked + releasable now;  removable: >0, the quote pays something, the pool is active
//   locked          permanent > 0 or liquidity still vesting after what releases now
//   hasClaims       fees or rewards to claim
//   blocked         a reason no in-app action is safe (a live transfer hook, an undecodable vesting set)
function dammPlan({ held = true, liquidityNow = 0n, removable = false, vestingLeft = 0n, permanent = 0n, hasClaims = false, rewardBlocked = false, blocked = null }) {
  const locked = permanent > 0n || vestingLeft > 0n;
  let action = "none";
  if (held && !blocked) {
    const stuck = liquidityNow > 0n && !removable;      // dust, or a pool not yet activated: the liquidity cannot leave
    if (!locked && !stuck && !rewardBlocked) action = (liquidityNow > 0n || hasClaims) ? "full" : "close";
    else if (removable || hasClaims) action = "claim";
  }
  return {
    action,
    withdrawable: action !== "none",
    canClose: action === "full" || action === "close",
    closeOnly: action === "close",
    claimOnly: action === "claim",
    withdrawsLiquidity: (action === "full" || action === "claim") && removable,
    locked, permanentlyLocked: permanent > 0n, vesting: vestingLeft > 0n,
  };
}

// ---------------------------------------------------------------------------
// Price-band minimums (the Raydium model, ported to DAMM's own math).
// ---------------------------------------------------------------------------
// PRICE slippage: each minimum is the worst case across a +/-band move of the pool PRICE. Token A shrinks as
// the price rises, token B as it falls, so min A is read at the top of the band and min B at the bottom.
// Concentrated pools clamp the band to the POOL's range (the price cannot leave it). Compounding pools are
// constant product on reserves: A scales with 1/sqrt(P), B with sqrt(P). A side worth >= 1% of the position
// is material and never gets a zero minimum: that direction's band is narrowed (to the widest band keeping
// a tenth of its estimate) and the preview says so. Minimums are net of the Token-2022 transfer fee at the
// worse of this and the next epoch when the boundary is near (the program compares net amounts).
const BAND_UNITS_PER_BPS = ray.BAND_UNITS_PER_BPS;     // 1e-8 of price per unit
const MATERIAL_PCT = 1n;
const D = 100000000n;
function dammBandQuote({ pool, liquidity, slippageBps, netA, netB, minNetA, minNetB }) {
  const id = (x) => x;
  netA = netA || id; netB = netB || id; minNetA = minNetA || netA; minNetB = minNetB || netB;
  const toBN = (x) => new BN(x.toString());
  const gross = amountsFor(liquidity, pool);
  const grossEstA = toBN(gross.a), grossEstB = toBN(gross.b);
  const estA = netA(grossEstA), estB = netB(grossEstB);
  const sp = sqrtPriceOf(pool);
  const valA = (BigInt(estA.toString()) * sp * sp) >> 128n, valB = BigInt(estB.toString());
  const total = valA + valB;
  const matA = estA.gtn(0) && valA * 100n >= total * MATERIAL_PCT;
  const matB = estB.gtn(0) && valB * 100n >= total * MATERIAL_PCT;
  const compounding = pool.collectFeeMode === 2;
  // A compounding pool with an empty reserve has no price: no band, the minimum is the net estimate itself.
  const aAt = (u) => {
    if (sp === 0n) return minNetA(grossEstA);
    const up = isqrt(sp * sp * (D + u) / D);
    let a;
    if (compounding) a = (gross.a * sp) / (up + 1n);
    else a = concA(liquidity, up > pool.sqrtMax ? pool.sqrtMax : up, pool.sqrtMax);
    return minNetA(BN.min(toBN(a), grossEstA));
  };
  const bAt = (u) => {
    if (sp === 0n) return minNetB(grossEstB);
    const dn = isqrt(sp * sp * (D - u) / D);
    let b;
    if (compounding) b = (gross.b * dn) / sp;
    else b = concB(liquidity, pool.sqrtMin, dn < pool.sqrtMin ? pool.sqrtMin : dn);
    return minNetB(BN.min(toBN(b), grossEstB));
  };
  const requested = BigInt(slippageBps) * BAND_UNITS_PER_BPS;
  const narrow = (minAt, est, mat) => {
    let u = requested;
    if (mat && minAt(u).isZero()) {
      let lo = 0n, hi = requested;
      while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (minAt(mid).muln(10).gte(est)) lo = mid; else hi = mid; }
      u = lo;
    }
    return u;
  };
  const bandUpUnits = narrow(aAt, estA, matA);
  const bandDownUnits = narrow(bAt, estB, matB);
  const bandUnits = bandUpUnits < bandDownUnits ? bandUpUnits : bandDownUnits;
  return { estA, estB, grossEstA, grossEstB, minA: aAt(bandUpUnits), minB: bAt(bandDownUnits), bandUnits, bandUpUnits, bandDownUnits,
    narrowed: bandUpUnits !== requested || bandDownUnits !== requested, matA, matB };
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------
async function withRetry(fn, delayMs = 300, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { rethrowTimeout(e); last = e; if (i < tries - 1 && delayMs) await new Promise((r) => setTimeout(r, delayMs * (i + 1))); }
  }
  throw last;
}
async function getMany(conn, keys, retry, what) {
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    checkDeadline();
    const chunk = keys.slice(i, i + 100);
    let infos;
    try { infos = await retry(() => conn.getMultipleAccountsInfo(chunk, "confirmed")); }
    catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read " + what + ": " + (e.message || e)); }
    out.push(...infos);
  }
  return out;
}
// Filtered getProgramAccounts (dataSize + memcmp) for a position's external Vesting accounts. It runs on the
// public node (the paid provider's credits are not spent on program scans; rpcFetch fails over from there) unless
// the CALLER handed in a connection (tests): the scan and the builder pass gpaConnection explicitly, never the
// primary endpoint they default to.
function gpaConnections(deps) {
  if (deps.gpaConnection) return [deps.gpaConnection];
  return [new Connection(rpc.PUBLIC_FALLBACK, { commitment: "confirmed", fetch: rpc.rpcFetch })];
}
// The connection a caller supplied for program scans: an explicit gpaConnection, else one the caller passed as
// `connection` itself — never the default primary connection an adapter creates.
function callerGpa(deps) { return deps.gpaConnection || deps.connection || null; }
async function readExternalVestings(deps, positionPk) {
  let last;
  for (const c of gpaConnections(deps)) {
    checkDeadline();
    try {
      const res = await raceDeadline(c.getProgramAccounts(DAMM_PROGRAM, {
        commitment: "confirmed",
        filters: [{ dataSize: ACC.vesting.size }, { memcmp: { offset: 8, bytes: positionPk.toBase58() } }],
      }));
      const out = [];
      for (const { pubkey, account } of res) {
        if (!account.owner.equals(DAMM_PROGRAM)) continue;
        const v = decodeVesting(account.data);
        if (v && v.position.equals(positionPk)) out.push({ pubkey, lamports: account.lamports, inner: v.inner });
      }
      return out;
    } catch (e) { rethrowTimeout(e); last = e; }
  }
  throw new RescueError("RPC_SCAN_FAILED", "could not list the position's vesting accounts: " + ((last && last.message) || last));
}

// Mint facts for the pool's tokens and reward tokens: program, decimals, transfer-fee label, live transfer hook.
function mintFacts(key, acc, expectedProgram, epoch) {
  if (!acc || !(acc.owner.equals(TOKEN_PROGRAM) || acc.owner.equals(TOKEN_2022_PROGRAM)) || acc.data.length < 82) return null;
  if (expectedProgram && !acc.owner.equals(expectedProgram)) return null;
  const decimals = acc.data[44];
  let feeLabel = false, hook = false;
  if (acc.owner.equals(TOKEN_2022_PROGRAM) && acc.data.length > 82) {
    try {
      const m = unpackMint(key, acc, TOKEN_2022_PROGRAM);
      const cfg = getTransferFeeConfig(m);
      if (cfg) feeLabel = ray.feeWithholdsAround(cfg, epoch);
      const h = getTransferHook(m);
      hook = !!(h && !h.programId.equals(PublicKey.default));
    } catch (_t) { rethrowTimeout(_t); return null; }
  }
  return { program: acc.owner, decimals, feeLabel, hook, lamports: acc.lamports };
}

function isWalletAddress(pkey, acc) {
  // A wallet signs with a key: it is on the ed25519 curve and is either unfunded or a plain system account.
  return PublicKey.isOnCurve(pkey.toBytes()) && (!acc || acc.owner.equals(SystemProgram.programId));
}

function uiAmount(raw, decimals) {
  const s = String(raw); const d = Number(decimals) || 0;
  if (d === 0) return s;
  const whole = s.length > d ? s.slice(0, s.length - d) : "0";
  const frac = s.padStart(d + 1, "0").slice(-d).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}
function pointText(point, activationType) {
  if (point === null || point === undefined) return null;
  if (activationType === 1) {
    const ms = Number(point) * 1000;
    return Number.isFinite(ms) ? new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC") : "unix time " + point;
  }
  return "slot " + point.toString();
}
function rangeLabel(pool) {
  if (pool.collectFeeMode === 2) return "compounding pool (constant product — no price range)";
  if (pool.sqrtMin === MIN_SQRT_PRICE && pool.sqrtMax === MAX_SQRT_PRICE) return "full range (every position in a DAMM v2 pool shares the pool's range)";
  return "the pool's price range (concentrated; every position in a DAMM v2 pool shares it)";
}

// ---------------------------------------------------------------------------
// Scan: describe positions from chain reads. entries: [{ positionPk, pos, nftTokenAccount, holder, holderIsWallet,
// holderProgram, held, delegate, frozen }]. One pool+clock read, one mint read, an epoch read only for a
// Token-2022 fee config, and a vesting-account scan only for a position whose vested liquidity is not all
// on its own inner schedule.
// ---------------------------------------------------------------------------
async function describePositions(entries, deps) {
  const conn = deps.connection || rpc.connection("confirmed");
  const retry = (fn) => withRetry(fn, deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs);
  if (!entries.length) return [];
  const poolKeys = [...new Map(entries.map((e) => [e.pos.pool.toBase58(), e.pos.pool])).values()];
  const accs = await getMany(conn, [...poolKeys, SYSVAR_CLOCK_PUBKEY], retry, "the position's pool");
  const clock = decodeClock(accs[accs.length - 1]);
  if (!clock) throw new RescueError("RPC_SCAN_FAILED", "could not read the chain clock");
  const pools = new Map();
  poolKeys.forEach((k, i) => {
    const a = accs[i];
    pools.set(k.toBase58(), a && a.owner.equals(DAMM_PROGRAM) ? decodePool(a.data) : null);
  });
  // Mints of every decoded pool (+ initialized reward mints).
  const mintKeys = [];
  const addMint = (m) => { if (!mintKeys.some((k) => k.equals(m))) mintKeys.push(m); };
  for (const p of pools.values()) if (p) { addMint(p.tokenAMint); addMint(p.tokenBMint); p.rewards.forEach((r) => r.initialized && addMint(r.mint)); }
  // Reward vaults ride along: a frozen vault with a reward pending means that reward cannot be paid, so the position
  // cannot be closed in-app (the builder leaves the reward and keeps the position open; the card must say the same).
  const vaultKeys = [];
  for (const p of pools.values()) if (p) p.rewards.forEach((r) => { if (r.initialized && !vaultKeys.some((k) => k.equals(r.vault))) vaultKeys.push(r.vault); });
  const readAll = mintKeys.length ? await getMany(conn, [...mintKeys, ...vaultKeys], retry, "the pool's token mints") : [];
  const mintAccs = readAll.slice(0, mintKeys.length), vaultAccs = readAll.slice(mintKeys.length);
  const vaultFrozen = (v) => { const ta = decodeTokenAccount(vaultAccs[vaultKeys.findIndex((k) => k.equals(v))]); return !!ta && ta.state === 2; };
  let epoch = null;
  if (mintAccs.some((a) => a && a.owner.equals(TOKEN_2022_PROGRAM) && a.data.length > 82)) {
    try { epoch = BigInt((await retry(() => conn.getEpochInfo("confirmed"))).epoch); } catch (_t) { rethrowTimeout(_t); epoch = null; }   // unknown: the cautious fee label
  }
  const mintAccOf = (m) => mintAccs[mintKeys.findIndex((k) => k.equals(m))];

  const out = [];
  for (const e of entries) {
    const poolId = e.pos.pool.toBase58();
    const pool = pools.get(poolId);
    const base = {
      protocol: PROTOCOL, poolAddress: poolId, positionAddress: e.positionPk.toBase58(),
      positionNftMint: e.pos.nftMint.toBase58(), positionNftTokenAccount: e.nftTokenAccount ? e.nftTokenAccount.toBase58() : null,
      ownerAddress: e.holder ? e.holder.toBase58() : null,
      lowerBinId: null, upperBinId: null, lockReleasePoint: 0, manageUrl: MANAGE_BASE + poolId,
    };
    const fa = pool && mintFacts(pool.tokenAMint, mintAccOf(pool.tokenAMint), tokenProgramOf(pool.tokenAFlag), epoch);
    const fb = pool && mintFacts(pool.tokenBMint, mintAccOf(pool.tokenBMint), tokenProgramOf(pool.tokenBFlag), epoch);
    if (!pool || !fa || !fb) {
      out.push({ ...base,
        tokenX: { mint: "unknown", decimals: 0, rawAmount: "0", uiAmount: "?" }, tokenY: { mint: "unknown", decimals: 0, rawAmount: "0", uiAmount: "?" },
        inRange: undefined, feeX: "0", feeY: "0", feeXUi: "?", feeYUi: "?", rewards: [],
        status: "UNKNOWN", ...dammPlan({ held: false }),
        diagnostics: [
          "A Meteora DAMM v2 position account exists for this NFT",
          "Its pool could not be safely decoded — treat amounts as unverified",
          "Manage it at app.meteora.ag",
        ] });
      continue;
    }
    const now = pool.activationType === 1 ? BigInt(clock.unixTimestamp) : clock.slot;
    let ext = null, extNote = null;
    const innerRemaining = vestingRemaining(e.pos.inner);
    if (e.pos.vested > innerRemaining) {
      try { ext = await readExternalVestings(deps, e.positionPk); }
      catch (_t) { rethrowTimeout(_t); extNote = "Couldn't read this position's vesting accounts — what unlocks next could not be checked. Scan again for the full picture"; }
      if (ext && ext.length > MAX_VESTING_ACCOUNTS) { ext = null; extNote = "This position has more vesting accounts than LP Rescue refreshes in one go — its vesting part is left for app.meteora.ag"; }
    }
    const pic = liquidityPicture(e.pos, pool, now, ext);
    if (ext && !pic.externalKnown) extNote = "This position's vesting accounts did not add up to its vested liquidity — LP Rescue will not withdraw the vesting part in-app";
    const fees = unclaimedFees(e.pos, pool);
    const nowTs = BigInt(clock.unixTimestamp);
    const rstates = pool.rewards.filter((r) => r.initialized).map((r) => ({ r, st: rewardState(e.pos, pool, r.index, nowTs, vaultFrozen(r.vault)) }));
    // Every pending reward is shown; one that cannot be paid (frozen vault) is marked, and is never a claim.
    const rewards = rstates.filter(({ st }) => st.pending > 0n).map(({ r, st }) => ({ index: r.index, mint: r.mint.toBase58(), raw: st.pending.toString(), ...(st.blocked ? { blocked: true } : {}) }));
    const hasClaims = fees.a > 0n || fees.b > 0n || rstates.some(({ st }) => st.claimable);
    const rewardBlocked = rstates.some(({ st }) => st.blocked);
    const totalAmt = amountsFor(pic.total, pool);
    const nowAmt = amountsFor(pic.liquidityNow, pool);
    const lockedAmt = amountsFor(pic.permanent + pic.vestingLeft, pool);
    const active = now >= pool.activationPoint;
    const removable = pic.liquidityNow > 0n && active && (nowAmt.a > 0n || nowAmt.b > 0n);
    const rf = pool.rewards.filter((r) => r.initialized).map((r) => mintFacts(r.mint, mintAccOf(r.mint), tokenProgramOf(r.tokenFlag), epoch));
    const hook = fa.hook || fb.hook || rf.some((f) => f && f.hook);
    const badRewardMint = rf.some((f) => !f);
    const held = !!e.held && !e.frozen;
    const plan = dammPlan({ held, liquidityNow: pic.liquidityNow, removable, vestingLeft: pic.vestingLeft, permanent: pic.permanent, hasClaims, rewardBlocked,
      blocked: hook ? "hook" : badRewardMint ? "reward-mint" : null });
    const decA = fa.decimals, decB = fb.decimals;
    const mintA = pool.tokenAMint.toBase58(), mintB = pool.tokenBMint.toBase58();
    const notActive = pic.liquidityNow > 0n && !active;              // the liquidity can leave once the pool activates
    const dustLeft = pic.liquidityNow > 0n && active && !removable;   // withdrawable liquidity too small to pay any token
    // Anything of value in the position at all: token amounts, fees, or a reward (claimable or not).
    const holdsValue = totalAmt.a > 0n || totalAmt.b > 0n || fees.a > 0n || fees.b > 0n || rewards.length > 0;

    // The badge says what the position IS; the button (plan) says what LP Rescue can do about it.
    let status;
    if (!e.holderIsWallet) status = "HELD_BY_PROGRAM";
    else if (!e.held) status = "WRONG_WALLET";
    else if (e.frozen) status = "UNKNOWN";
    else if (plan.locked) status = "LOCKED";
    else if (notActive) status = "NOT_YET";                                         // liquidity there, the pool not live yet
    else if (plan.action === "full" || plan.action === "claim") status = "RECOVERABLE";
    else if (plan.action === "close") status = "EMPTY";
    else if (!holdsValue) status = "EMPTY";                                         // nothing, or dust that pays no token
    else if (hook || badRewardMint) status = "MANAGE_ON_DEX";                       // value there, no safe in-app path
    else if (rewardBlocked) status = "NOT_YET";                                     // only a reward its frozen vault cannot pay
    else status = "MANAGE_ON_DEX";

    const diagnostics = [
      e.holderIsWallet ? "Position NFT found in the wallet" : "The position NFT is not held by a wallet",
      "Meteora DAMM v2 program recognizes the position",
      "Pool verified on-chain (" + mintA.slice(0, 4) + "… / " + mintB.slice(0, 4) + "…)",
    ];
    if (pic.total === 0n) diagnostics.push("Position holds no liquidity");
    else diagnostics.push("Liquidity in the position: " + pct(e.pos.unlocked, pic.total) + " unlocked, " + pct(e.pos.vested, pic.total) + " vesting, " + pct(pic.permanent, pic.total) + " permanently locked (raw liquidity " + pic.total + ")");
    if (pic.permanent > 0n) diagnostics.push("Permanently locked liquidity can never be withdrawn or the position closed, by anyone — its trading fees can still be claimed by the NFT's holder");
    if (pic.vestingLeft > 0n) {
      const nx = pointText(pic.nextUnlockPoint, pool.activationType), end = pointText(pic.vestingEndPoint, pool.activationType);
      diagnostics.push("Liquidity still vesting (locked until it unlocks)" + (nx ? "; next unlock at " + nx : "") + (end ? "; fully unlocked at " + end : ""));
    }
    if (pic.liquidityNow > e.pos.unlocked) diagnostics.push("Some vested liquidity has unlocked and can be withdrawn now");
    if (extNote) diagnostics.push(extNote);
    if (hasClaims) diagnostics.push("Unclaimed fees or rewards remain");
    if (rewardBlocked) diagnostics.push("A reward of this pool cannot be paid out right now (its reward vault is frozen) — it stays in the position, so the position cannot be closed in-app");
    if (notActive) diagnostics.push("The pool is not activated yet" + (pointText(pool.activationPoint, pool.activationType) ? " (it activates at " + pointText(pool.activationPoint, pool.activationType) + ")" : "") + " — its liquidity cannot be withdrawn until it is");
    else if (dustLeft) diagnostics.push("Only dust liquidity is withdrawable — too small to pay out any token, so it cannot be removed (and the position cannot be closed)");
    if (hook) diagnostics.push("A token in this pool has a live transfer-hook program — LP Rescue does not build transactions for it; use app.meteora.ag");
    else if (badRewardMint) diagnostics.push("A reward token of this pool could not be safely decoded — LP Rescue does not build transactions for it; use app.meteora.ag");
    if (e.delegate) diagnostics.push("The position NFT's token account has a delegate set (" + e.delegate.toBase58() + ") — a delegate may be allowed to act on this position");
    if (e.frozen) diagnostics.push("The position NFT's token account is frozen — the position cannot be closed while it is");
    if (!e.holderIsWallet) {
      diagnostics.push("The position NFT is held by " + base.ownerAddress + (e.holderProgram ? ", an account owned by program " + e.holderProgram : ", an address no wallet key controls") + " — LP Rescue can only build transactions for a wallet that holds the NFT itself");
    } else if (!e.held) {
      diagnostics.push("The position NFT is held by a DIFFERENT wallet than the one searched — only that wallet can act on it");
    } else if (plan.action === "full") {
      diagnostics.push("LP Rescue can recover this position in-app: claim its fees and rewards, withdraw 100% of the liquidity and close the position — your wallet signs every transaction (or manage it on app.meteora.ag)");
    } else if (plan.action === "claim") {
      const why = stayReason({ permanentlyLocked: plan.permanentlyLocked, vesting: plan.vesting, notActive, dustLeft, rewardBlocked });
      diagnostics.push((plan.withdrawsLiquidity
        ? "LP Rescue can withdraw the " + (plan.locked ? "unlocked " : "") + "liquidity and claim the fees in-app"
        : "LP Rescue can claim this position's fees in-app") + "; the position stays open" + (why ? " — " + why : ""));
    } else if (plan.action === "close") {
      diagnostics.push("Nothing left to withdraw — the empty position is still open; closing it returns its rent to you");
    } else if ((plan.locked || notActive || rewardBlocked) && !hook && !badRewardMint && !e.frozen) {
      diagnostics.push("Nothing can be claimed or withdrawn from this position right now");
    }

    const lockNote = e.holderIsWallet && e.held ? lockNoteFor(pic, pool) : null;

    out.push({ ...base,
      tokenX: { mint: mintA, decimals: decA, rawAmount: totalAmt.a.toString(), uiAmount: uiAmount(totalAmt.a, decA) },
      tokenY: { mint: mintB, decimals: decB, rawAmount: totalAmt.b.toString(), uiAmount: uiAmount(totalAmt.b, decB) },
      withdrawableXRaw: nowAmt.a.toString(), withdrawableYRaw: nowAmt.b.toString(),
      withdrawableXUi: uiAmount(nowAmt.a, decA), withdrawableYUi: uiAmount(nowAmt.b, decB),
      lockedXUi: uiAmount(lockedAmt.a, decA), lockedYUi: uiAmount(lockedAmt.b, decB),
      inRange: true, rangeLabel: rangeLabel(pool),
      feeX: fees.a.toString(), feeY: fees.b.toString(), feeXUi: uiAmount(fees.a, decA), feeYUi: uiAmount(fees.b, decB),
      rewards, liquidityRaw: pic.total.toString(),
      unlockedLiquidityRaw: e.pos.unlocked.toString(), vestedLiquidityRaw: e.pos.vested.toString(), permanentLockedLiquidityRaw: pic.permanent.toString(),
      withdrawableLiquidityRaw: pic.liquidityNow.toString(),
      nextUnlockAt: pointText(pic.nextUnlockPoint, pool.activationType), vestingEndsAt: pointText(pic.vestingEndPoint, pool.activationType),
      notActive, activatesAt: notActive ? pointText(pool.activationPoint, pool.activationType) : null, rewardBlocked,
      transferFeeX: !!fa.feeLabel, transferFeeY: !!fb.feeLabel,
      status, ...plan, lockNote,
      diagnostics,
    });
  }
  return out;
}
// Plain words for a locked position, shared by the scan card and the build preview. Permanent lock: the owner's own
// words for it (nobody can withdraw it, the fees stay claimable). Vesting: what is still vesting and when it ends.
function lockNoteFor(pic, pool) {
  const parts = [];
  if (pic.permanent > 0n) {
    parts.push((pic.permanent === pic.total ? "All" : "Part") + " of this position's liquidity is permanently locked — nobody can withdraw it, including you. The trading fees it earns are still yours to claim.");
  }
  if (pic.vestingLeft > 0n) {
    const nx = pointText(pic.nextUnlockPoint, pool.activationType), end = pointText(pic.vestingEndPoint, pool.activationType);
    parts.push((pic.permanent > 0n ? "Some of it" : "Some of this position's liquidity") + " is still vesting" +
      (nx ? " — next unlock at " + nx : "") + (end ? (nx ? "," : " —") + " fully unlocked at " + end : "") +
      ". What is unlocked now can be withdrawn; the position stays open" + (pic.permanent > 0n ? "." : " until the rest unlocks."));
  }
  return parts.length ? parts.join(" ") : null;
}

// Why a "claim" leaves the position open, in the words of its cause (shared by the scan card and the build preview).
function stayReason({ permanentlyLocked, vesting, notActive, dustLeft, rewardBlocked }) {
  const parts = [];
  if (permanentlyLocked || vesting) parts.push("with its locked liquidity in it");
  if (notActive) parts.push("its liquidity can be withdrawn here once the pool activates");
  if (dustLeft) parts.push("the liquidity left is dust too small to withdraw, so the position cannot be closed");
  if (rewardBlocked) parts.push("a reward it is owed cannot be paid right now (its reward vault is frozen), so the position cannot be closed");
  return parts.join("; ");
}

function pct(part, total) {
  if (total === 0n) return "0%";
  if (part === 0n) return "0%";
  if (part === total) return "100%";
  const bp = (part * 10000n) / total;
  const s = (Number(bp) / 100).toFixed(2).replace(/\.?0+$/, "");
  return (s === "0" ? "<0.01" : s === "100" ? ">99.99" : s) + "%";
}

// Wallet-wide scan: the wallet's Token-2022 accounts holding exactly one indivisible token -> the position PDA
// of each mint -> the cp-amm positions among them. A failed read is never "no positions".
async function scanWalletDammV2(ownerAddress, deps = {}) {
  const conn = deps.connection || rpc.connection("confirmed");
  const ownerPk = new PublicKey(ownerAddress);
  const retry = (fn) => withRetry(fn, deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs);
  let t22;
  try { t22 = await retry(() => conn.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_2022_PROGRAM }, "confirmed")); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not list the wallet's token accounts: " + (e.message || e)); }
  const cands = [];
  for (const { pubkey, account } of t22.value || []) {
    const info = account.data && account.data.parsed && account.data.parsed.info;
    const amt = info && info.tokenAmount;
    if (info && amt && amt.decimals === 0 && amt.amount === "1" && info.owner === ownerPk.toBase58()) {
      cands.push({ mint: new PublicKey(info.mint), tokenAccount: pubkey, delegate: info.delegate ? new PublicKey(info.delegate) : null, frozen: info.state === "frozen" });
    }
  }
  if (!cands.length) return [];
  const pdas = cands.map((c) => positionPda(c.mint));
  const accs = await getMany(conn, pdas, retry, "the wallet's position accounts");
  const entries = [];
  accs.forEach((acc, i) => {
    if (!acc || !acc.owner.equals(DAMM_PROGRAM)) return;
    const pos = decodePosition(acc.data);
    if (!pos || !pos.nftMint.equals(cands[i].mint)) return;
    entries.push({ positionPk: pdas[i], pos, nftTokenAccount: cands[i].tokenAccount, holder: ownerPk, holderIsWallet: true, held: true, delegate: cands[i].delegate, frozen: cands[i].frozen });
  });
  return describePositions(entries, { ...deps, connection: conn, gpaConnection: callerGpa(deps) });
}

// Pool mode: a pasted DAMM v2 pool address. With a wallet, that wallet's positions in this pool.
async function scanPoolDammV2(poolAddress, ownerAddress, deps = {}) {
  const conn = deps.connection || rpc.connection("confirmed");
  const retry = (fn) => withRetry(fn, deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs);
  const poolPk = new PublicKey(String(poolAddress).trim());
  let acc;
  try { acc = await retry(() => conn.getAccountInfo(poolPk, "confirmed")); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the pool account: " + (e.message || e)); }
  const pool = acc && acc.owner.equals(DAMM_PROGRAM) ? decodePool(acc.data) : null;
  if (!pool) return { success: true, poolFound: !!acc, positions: [], note: "Account is not a readable Meteora DAMM v2 pool" };
  const [ma, mb] = await getMany(conn, [pool.tokenAMint, pool.tokenBMint], retry, "the pool's token mints");
  const fa = mintFacts(pool.tokenAMint, ma, tokenProgramOf(pool.tokenAFlag), null), fb = mintFacts(pool.tokenBMint, mb, tokenProgramOf(pool.tokenBFlag), null);
  if (!fa || !fb) return { success: true, poolFound: true, positions: [], note: "Meteora DAMM v2 pool found, but its token mints could not be safely decoded" };
  let positions = [];
  if (ownerAddress) {
    const all = await module.exports.scanWalletDammV2(ownerAddress, deps);
    positions = all.filter((p) => p.poolAddress === poolPk.toBase58());
  }
  return {
    success: true, poolFound: true, protocol: PROTOCOL,
    poolProtocolName: "METEORA DAMM V2",
    indexerVisibility: "unknown",   // no probe of Meteora's DAMM v2 index exists here: say unknown, never "indexed"
    pool: {
      poolAddress: poolPk.toBase58(), tokenX: pool.tokenAMint.toBase58(), tokenY: pool.tokenBMint.toBase58(),
      tokenXDecimals: fa.decimals, tokenYDecimals: fb.decimals, activeBinId: null, binStep: null,
      rangeLabel: rangeLabel(pool), programOwner: DAMM_PROGRAM_ID_STR,
    },
    positions,
  };
}

// Where a position's NFT is: the token account holding it and who controls that account. Looked up in order
// of cost: the NFT-account PDA, then (when a wallet is named) that wallet's accounts for the mint, then the
// mint's largest holder. Throws RPC_SCAN_FAILED on a failed read; null when nobody holds it.
async function findNftHolder(conn, retry, nftMint, askedOwner) {
  const isHolding = (ta) => ta && ta.program.equals(TOKEN_2022_PROGRAM) && ta.mint.equals(nftMint) && ta.amount === 1n;
  const pdaKey = positionNftAccountPda(nftMint);
  let pdaAcc;
  try { pdaAcc = await retry(() => conn.getAccountInfo(pdaKey, "confirmed")); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position NFT account: " + (e.message || e)); }
  let ta = decodeTokenAccount(pdaAcc), taKey = pdaKey;
  if (!isHolding(ta)) {
    ta = null;
    if (askedOwner) {
      let res;
      try { res = await retry(() => conn.getTokenAccountsByOwner(askedOwner, { mint: nftMint }, "confirmed")); }
      catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the wallet's token accounts: " + (e.message || e)); }
      for (const { pubkey, account } of res.value || []) {
        const cand = decodeTokenAccount(account);
        if (isHolding(cand)) { ta = cand; taKey = pubkey; break; }
      }
    }
    if (!ta) {
      let largest;
      try { largest = await retry(() => conn.getTokenLargestAccounts(nftMint, "confirmed")); }
      catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not find the position NFT holder: " + (e.message || e)); }
      const hit = (largest.value || []).find((a) => String(a.amount) === "1");
      if (!hit) return null;
      let a;
      try { a = await retry(() => conn.getAccountInfo(new PublicKey(hit.address), "confirmed")); }
      catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position NFT holder: " + (e.message || e)); }
      ta = decodeTokenAccount(a); taKey = new PublicKey(hit.address);
      if (!isHolding(ta)) return null;
    }
  }
  let holderAcc;
  try { holderAcc = await retry(() => conn.getAccountInfo(ta.owner, "confirmed")); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position NFT holder: " + (e.message || e)); }
  return {
    tokenAccount: taKey, owner: ta.owner, delegate: ta.delegate, frozen: ta.state === 2,
    isWallet: isWalletAddress(ta.owner, holderAcc),
    ownerProgram: holderAcc && !holderAcc.owner.equals(SystemProgram.programId) ? holderAcc.owner.toBase58() : null,
  };
}

// Position-address mode: a pasted DAMM v2 position address. The NFT's holder is public chain data: with no
// wallet given the card is the holder's; with a wallet given it must be that wallet's (else WRONG_WALLET).
async function scanPositionDammV2({ position, owner, pool }, deps = {}) {
  const conn = deps.connection || rpc.connection("confirmed");
  const retry = (fn) => withRetry(fn, deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs);
  const positionPk = new PublicKey(String(position).trim());
  let acc;
  try { acc = await retry(() => conn.getAccountInfo(positionPk, "confirmed")); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
  const pos = acc && acc.owner.equals(DAMM_PROGRAM) ? decodePosition(acc.data) : null;
  if (!pos) return { success: true, mode: "position", positions: [], note: "Account exists but does not decode as a Meteora DAMM v2 position" };
  if (!positionPda(pos.nftMint).equals(positionPk)) return { success: true, mode: "position", positions: [], note: "Account is not the position account of its NFT" };
  if (pool && String(pool).trim() && pos.pool.toBase58() !== String(pool).trim()) {
    return { success: true, mode: "position", positions: [], note: "That position belongs to pool " + pos.pool.toBase58() + ", not the pool supplied" };
  }
  let askedPk = null;
  if (owner && String(owner).trim()) { try { askedPk = new PublicKey(String(owner).trim()); } catch (_t) { rethrowTimeout(_t); throw new RescueError("BAD_ADDRESS", "wallet address is not a valid Solana address"); } }
  const h = await findNftHolder(conn, retry, pos.nftMint, askedPk);
  if (!h) return { success: true, mode: "position", positions: [], note: "The position NFT has no holder — the position cannot be withdrawn" };
  const asked = owner ? String(owner).trim() : null;
  const held = h.isWallet && (!asked || asked === h.owner.toBase58());
  const positions = await describePositions([{ positionPk, pos, nftTokenAccount: h.tokenAccount, holder: h.owner, holderIsWallet: h.isWallet, holderProgram: h.ownerProgram, held, delegate: h.delegate, frozen: h.frozen }], { ...deps, connection: conn, gpaConnection: callerGpa(deps) });
  const out = { success: true, mode: "position", protocol: PROTOCOL, positions };
  if (!h.isWallet) out.note = "This position's NFT is held by an account no wallet key controls — LP Rescue cannot build a transaction for it";
  else if (!held) out.note = "That wallet does not hold this position's NFT, so it cannot withdraw it";
  return out;
}

// ---------------------------------------------------------------------------
// Instructions — built by hand from the program's account tables (tests diff them against the SDK builders).
// ---------------------------------------------------------------------------
const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isSigner, isWritable });
function ixClaimPositionFee(a) {
  return new TransactionInstruction({ programId: DAMM_PROGRAM, data: Buffer.from(IX.claimPositionFee), keys: [
    meta(POOL_AUTHORITY), meta(a.pool), meta(a.position, true), meta(a.ataA, true), meta(a.ataB, true),
    meta(a.vaultA, true), meta(a.vaultB, true), meta(a.mintA), meta(a.mintB), meta(a.nftAccount), meta(a.owner, false, true),
    meta(a.progA), meta(a.progB), meta(EVENT_AUTHORITY), meta(DAMM_PROGRAM),
  ] });
}
function ixRemoveAllLiquidity(a, minA, minB) {
  const data = Buffer.alloc(24);
  IX.removeAllLiquidity.copy(data, 0);
  data.writeBigUInt64LE(BigInt(minA.toString()), 8);
  data.writeBigUInt64LE(BigInt(minB.toString()), 16);
  return new TransactionInstruction({ programId: DAMM_PROGRAM, data, keys: [
    meta(POOL_AUTHORITY), meta(a.pool, true), meta(a.position, true), meta(a.ataA, true), meta(a.ataB, true),
    meta(a.vaultA, true), meta(a.vaultB, true), meta(a.mintA), meta(a.mintB), meta(a.nftAccount), meta(a.owner, false, true),
    meta(a.progA), meta(a.progB), meta(EVENT_AUTHORITY), meta(DAMM_PROGRAM),
  ] });
}
function ixClaimReward(a, r, userAta) {
  // skip_reward is ALWAYS 0: 1 deletes a pending reward without paying it.
  const data = Buffer.concat([IX.claimReward, Buffer.from([r.index, 0])]);
  return new TransactionInstruction({ programId: DAMM_PROGRAM, data, keys: [
    meta(POOL_AUTHORITY), meta(a.pool, true), meta(a.position, true), meta(r.vault, true), meta(r.mint),
    meta(userAta, true), meta(a.nftAccount), meta(a.owner, false, true), meta(r.program), meta(EVENT_AUTHORITY), meta(DAMM_PROGRAM),
  ] });
}
function ixRefreshVesting(a, vestingKeys) {
  // owner is WRITABLE (it receives the rent of finished Vesting accounts; required writable from program 0.2.6)
  // and NOT a signer. No event-authority prefix: the deployed program reads every remaining account as a Vesting.
  return new TransactionInstruction({ programId: DAMM_PROGRAM, data: Buffer.from(IX.refreshVesting), keys: [
    meta(a.pool), meta(a.position, true), meta(a.nftAccount), meta(a.owner, true),
    ...vestingKeys.map((k) => meta(k, true)),
  ] });
}
function ixClosePosition(a) {
  return new TransactionInstruction({ programId: DAMM_PROGRAM, data: Buffer.from(IX.closePosition), keys: [
    meta(a.nftMint, true), meta(a.nftAccount, true), meta(a.pool, true), meta(a.position, true), meta(POOL_AUTHORITY),
    meta(a.owner, true), meta(a.owner, false, true), meta(TOKEN_2022_PROGRAM), meta(EVENT_AUTHORITY), meta(DAMM_PROGRAM),
  ] });
}

// ---------------------------------------------------------------------------
// Inspector: every instruction of every built transaction, decoded and checked against accounts derived from
// the verified position and the OWNER's address — never from the instruction itself. Anything else is refused.
// ---------------------------------------------------------------------------
function expectedAccounts({ ownerPk, poolPk, positionPk, nftMint, nftAccount, pool, rewardSlots, vestingKeys, mintProgs }) {
  const atas = new Map();
  const add = (m, prog) => { const k = m.toBase58(); if (!atas.has(k)) atas.set(k, getAssociatedTokenAddressSync(m, ownerPk, false, prog)); };
  add(pool.tokenAMint, tokenProgramOf(pool.tokenAFlag)); add(pool.tokenBMint, tokenProgramOf(pool.tokenBFlag));
  for (const r of rewardSlots) add(r.mint, r.program);
  return {
    ownerPk, poolPk, positionPk, nftMint, nftAccount,
    mintA: pool.tokenAMint, mintB: pool.tokenBMint, vaultA: pool.tokenAVault, vaultB: pool.tokenBVault,
    progA: tokenProgramOf(pool.tokenAFlag), progB: tokenProgramOf(pool.tokenBFlag),
    rewardSlots, vestingKeys: vestingKeys || [], atas, mintProgs,
  };
}
function assertDammInstructionShape(transactions, ex) {
  const owner = ex.ownerPk.toBase58();
  const refuse = (m) => { throw new RescueError("BUILD_FAILED", m + " — refusing"); };
  const wsolAta = ex.atas.get(WSOL_MINT.toBase58());
  const seen = { claimFee: 0, removeAll: [], claimRewards: [], refresh: [], close: 0, ataCreates: [], wsolCloses: 0, order: [] };
  const is = (k, pubkey, w, s) => k.pubkey.equals(pubkey) && !!k.isWritable === !!w && !!k.isSigner === !!s;
  const expectKeys = (keys, want, what) => {
    if (keys.length !== want.length) refuse(what + " has the wrong number of accounts");
    want.forEach(([pubkey, w, s, label], i) => { if (!is(keys[i], pubkey, w, s)) refuse(what + ": " + label + " is not the expected account"); });
  };
  for (const tx of transactions) {
    for (const ix of tx.instructions) {
      const prog = ix.programId.toBase58();
      const k = ix.keys;
      if (prog === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
        // createAssociatedTokenAccountIdempotent for one of the owner's own expected accounts, paid by the owner.
        if (ix.data.length !== 1 || ix.data[0] !== 1 || k.length !== 6) refuse("unexpected associated-token instruction");
        const mint = k[3].pubkey.toBase58();
        const ata = ex.atas.get(mint);
        if (!ata || !k[1].pubkey.equals(ata)) refuse("associated-token account is not one of the owner's expected accounts");
        if (!is(k[0], ex.ownerPk, true, true) || !k[2].pubkey.equals(ex.ownerPk) || k[2].isSigner) refuse("associated-token account is not the owner's");
        if (!k[4].pubkey.equals(SystemProgram.programId) || !k[5].pubkey.equals(ex.mintProgs.get(mint))) refuse("associated-token account uses the wrong token program");
        seen.ataCreates.push(mint); seen.order.push("ata");
      } else if (prog === TOKEN_PROGRAM.toBase58()) {
        // SPL CloseAccount (9): the owner's wrapped-SOL ATA, rent + balance to the owner, the owner as authority. Nothing else.
        if (ix.data.length !== 1 || ix.data[0] !== 9 || k.length !== 3) refuse("unexpected token instruction");
        if (!wsolAta || !is(k[0], wsolAta, true, false) || !is(k[1], ex.ownerPk, true, false) || !k[2].pubkey.equals(ex.ownerPk) || !k[2].isSigner) refuse("token close is not the owner's wrapped-SOL account paid to the owner");
        seen.wsolCloses++; seen.order.push("unwrap");
      } else if (prog === DAMM_PROGRAM_ID_STR) {
        const d8 = Buffer.from(ix.data.subarray(0, 8));
        const ataA = ex.atas.get(ex.mintA.toBase58()), ataB = ex.atas.get(ex.mintB.toBase58());
        const common = (poolW) => [
          [POOL_AUTHORITY, false, false, "pool authority"], [ex.poolPk, poolW, false, "pool"], [ex.positionPk, true, false, "position"],
          [ataA, true, false, "token A destination (the owner's account)"], [ataB, true, false, "token B destination (the owner's account)"],
          [ex.vaultA, true, false, "token A vault"], [ex.vaultB, true, false, "token B vault"], [ex.mintA, false, false, "token A mint"], [ex.mintB, false, false, "token B mint"],
          [ex.nftAccount, false, false, "position NFT account"], [ex.ownerPk, false, true, "owner (signer)"],
          [ex.progA, false, false, "token A program"], [ex.progB, false, false, "token B program"],
          [EVENT_AUTHORITY, false, false, "event authority"], [DAMM_PROGRAM, false, false, "program"],
        ];
        if (d8.equals(IX.claimPositionFee)) {
          if (ix.data.length !== 8) refuse("malformed claim-fee instruction");
          expectKeys(k, common(false), "claim-fee");
          seen.claimFee++; seen.order.push("claimFee");
        } else if (d8.equals(IX.removeAllLiquidity)) {
          if (ix.data.length !== 24) refuse("malformed remove-liquidity instruction");
          expectKeys(k, common(true), "remove-liquidity");
          seen.removeAll.push({ minA: new BN(ix.data.subarray(8, 16), "le"), minB: new BN(ix.data.subarray(16, 24), "le") });
          seen.order.push("remove");
        } else if (d8.equals(IX.claimReward)) {
          if (ix.data.length !== 10) refuse("malformed claim-reward instruction");
          const idx = ix.data[8], skip = ix.data[9];
          if (skip !== 0) refuse("claim-reward would skip (delete) the reward instead of paying it");
          const r = ex.rewardSlots.find((s) => s.index === idx);
          if (!r) refuse("claim-reward for a reward slot that is not initialized");
          expectKeys(k, [
            [POOL_AUTHORITY, false, false, "pool authority"], [ex.poolPk, true, false, "pool"], [ex.positionPk, true, false, "position"],
            [r.vault, true, false, "reward vault"], [r.mint, false, false, "reward mint"], [ex.atas.get(r.mint.toBase58()), true, false, "reward destination (the owner's account)"],
            [ex.nftAccount, false, false, "position NFT account"], [ex.ownerPk, false, true, "owner (signer)"], [r.program, false, false, "reward token program"],
            [EVENT_AUTHORITY, false, false, "event authority"], [DAMM_PROGRAM, false, false, "program"],
          ], "claim-reward");
          if (seen.claimRewards.includes(idx)) refuse("the same reward is claimed twice");
          seen.claimRewards.push(idx); seen.order.push("reward");
        } else if (d8.equals(IX.refreshVesting)) {
          if (ix.data.length !== 8 || k.length < 5) refuse("malformed refresh-vesting instruction");
          expectKeys(k.slice(0, 4), [
            [ex.poolPk, false, false, "pool"], [ex.positionPk, true, false, "position"], [ex.nftAccount, false, false, "position NFT account"],
            [ex.ownerPk, true, false, "owner (rent receiver)"],
          ], "refresh-vesting");
          const v = k.slice(4).map((m) => { if (!m.isWritable || m.isSigner) refuse("refresh-vesting: a vesting account has the wrong flags"); return m.pubkey.toBase58(); });
          const want = ex.vestingKeys.map((x) => x.toBase58());
          if (v.length !== want.length || new Set(v).size !== v.length || !v.every((x) => want.includes(x))) refuse("refresh-vesting: the vesting accounts are not exactly this position's");
          seen.refresh.push(v); seen.order.push("refresh");
        } else if (d8.equals(IX.closePosition)) {
          if (ix.data.length !== 8) refuse("malformed close-position instruction");
          expectKeys(k, [
            [ex.nftMint, true, false, "position NFT mint"], [ex.nftAccount, true, false, "position NFT account"], [ex.poolPk, true, false, "pool"],
            [ex.positionPk, true, false, "position"], [POOL_AUTHORITY, false, false, "pool authority"], [ex.ownerPk, true, false, "rent receiver (the owner)"],
            [ex.ownerPk, false, true, "owner (signer)"], [TOKEN_2022_PROGRAM, false, false, "token program"],
            [EVENT_AUTHORITY, false, false, "event authority"], [DAMM_PROGRAM, false, false, "program"],
          ], "close-position");
          seen.close++; seen.order.push("close");
        } else refuse("unexpected Meteora DAMM v2 instruction");
      } else refuse("unexpected program " + prog);
    }
  }
  // Order: nothing of the position's comes after its close; the unwrap is last.
  const ci = seen.order.indexOf("close");
  if (ci >= 0 && seen.order.slice(ci + 1).some((x) => x !== "unwrap")) refuse("an instruction follows the position close");
  const ui = seen.order.indexOf("unwrap");
  if (ui >= 0 && ui !== seen.order.length - 1) refuse("the wrapped-SOL close is not the last instruction");
  return seen;
}

// One transaction when it fits; otherwise two, in order: [ATAs for A/B, refresh, claim fee, remove] then
// [reward ATAs, reward claims, close, unwrap]. The second only makes sense after the first (a close before the
// liquidity is out fails harmlessly with PositionIsNotEmpty), so a client pre-simulates only the first.
function packDammTransactions({ ownerPk, first, second }) {
  const mk = (ixs) => {
    const tx = new Transaction();
    tx.feePayer = ownerPk;
    tx.recentBlockhash = "11111111111111111111111111111111";   // placeholder; the route stamps the live blockhash
    ixs.forEach((i) => tx.add(i));
    return tx;
  };
  const size = (tx) => { try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch (_t) { rethrowTimeout(_t); return Infinity; } };
  const one = mk([...first, ...second]);
  if (size(one) <= MAX_TX_BYTES) return [one];
  const a = mk(first), b = mk(second);
  if (!first.length || !second.length || size(a) > MAX_TX_BYTES || size(b) > MAX_TX_BYTES) {
    throw new RescueError("BUILD_FAILED", "the recovery does not fit in a transaction for this position — use app.meteora.ag");
  }
  return [a, b];
}

function pkOrThrow(s, what) {
  try { return new PublicKey(String(s).trim()); }
  catch (_t) { rethrowTimeout(_t); throw new RescueError("BAD_ADDRESS", what + " is not a valid Solana address"); }
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------
async function buildFullWithdrawalDammV2({ position, owner, slippageBps, pool: poolHint }, deps = {}) {
  const ownerPk = pkOrThrow(owner, "owner address");
  const positionPk = pkOrThrow(position, "position address");
  const bps = ray.parseSlippageBps(slippageBps);
  const conn = deps.connection || rpc.connection("confirmed");
  const retry = (fn) => withRetry(fn, deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs);

  // 1. Position: cp-amm owned, exact layout, the PDA of its own NFT mint.
  let pacc;
  try { pacc = await retry(() => conn.getAccountInfo(positionPk, "confirmed")); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
  if (!pacc) throw new RescueError("POSITION_NOT_FOUND", "no account exists at the position address");
  if (!pacc.owner.equals(DAMM_PROGRAM)) throw new RescueError("NOT_DAMM_POSITION", "account is not a Meteora DAMM v2 position (owner program: " + pacc.owner.toBase58() + ")");
  const pos = decodePosition(pacc.data);
  if (!pos || !positionPda(pos.nftMint).equals(positionPk)) throw new RescueError("NOT_DAMM_POSITION", "account does not decode as a Meteora DAMM v2 position");
  if (poolHint && String(poolHint).trim() && pos.pool.toBase58() !== String(poolHint).trim()) {
    throw new RescueError("POOL_MISMATCH", "position belongs to pool " + pos.pool.toBase58() + ", not the pool supplied");
  }

  // 2. Pool, the chain clock and the position's NFT account in one read.
  const nftPda = positionNftAccountPda(pos.nftMint);
  const [poolAcc, clockAcc, nftPdaAcc, nftMintAcc] = await getMany(conn, [pos.pool, SYSVAR_CLOCK_PUBKEY, nftPda, pos.nftMint], retry, "the position's pool");
  const pool = poolAcc && poolAcc.owner.equals(DAMM_PROGRAM) ? decodePool(poolAcc.data) : null;
  if (!pool) throw new RescueError("NOT_DAMM_POSITION", "the position's pool is not a readable Meteora DAMM v2 pool");
  const clock = decodeClock(clockAcc);
  if (!clock) throw new RescueError("RPC_SCAN_FAILED", "could not read the chain clock");

  // 3. Ownership: a Token-2022 account holding exactly this NFT, owned by the requester, not frozen.
  const holds = (ta) => ta && ta.program.equals(TOKEN_2022_PROGRAM) && ta.mint.equals(pos.nftMint) && ta.amount === 1n && ta.owner.equals(ownerPk) && ta.state === 1;
  let nftAccount = null, nftTa = decodeTokenAccount(nftPdaAcc);
  if (holds(nftTa)) nftAccount = nftPda;
  else {
    let res;
    try { res = await retry(() => conn.getParsedTokenAccountsByOwner(ownerPk, { mint: pos.nftMint }, "confirmed")); }
    catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the owner's token accounts: " + (e.message || e)); }
    for (const { pubkey, account } of res.value || []) {
      const info = account.data && account.data.parsed && account.data.parsed.info;
      if (account.owner.equals(TOKEN_2022_PROGRAM) && info && info.mint === pos.nftMint.toBase58() && info.owner === ownerPk.toBase58()
          && info.tokenAmount && info.tokenAmount.amount === "1" && info.state === "initialized") {
        nftAccount = pubkey; nftTa = { delegate: info.delegate ? new PublicKey(info.delegate) : null, lamports: account.lamports };
        break;
      }
    }
  }
  if (!nftAccount) {
    let h = null;
    try { h = await findNftHolder(conn, retry, pos.nftMint, null); } catch (_t) { rethrowTimeout(_t); /* the plain refusal below stands */ }
    if (h && h.owner.equals(ownerPk) && h.frozen) throw new RescueError("NOT_POSITION_OWNER", "the position NFT's token account is frozen — LP Rescue cannot act on it");
    if (h && !h.isWallet) throw new RescueError("NOT_POSITION_OWNER", "this position's NFT is held by " + h.owner.toBase58() + (h.ownerProgram ? ", an account owned by program " + h.ownerProgram : "") + " — not by the connected wallet, which therefore cannot claim or withdraw it");
    throw new RescueError("NOT_POSITION_OWNER", "connected wallet does not hold this position's NFT — it cannot withdraw it");
  }

  // 4. Mints (+ reward mints and vaults): real mints of the token program the pool's flags name, no live hook. The
  //    owner's own token account for each mint rides along in the same read: every token this recovery pays out lands
  //    there, so it is checked (delegate, close authority, owner, frozen) before anything is built.
  const rewardSlotsAll = pool.rewards.filter((r) => r.initialized).map((r) => ({ index: r.index, mint: r.mint, vault: r.vault, program: tokenProgramOf(r.tokenFlag) }));
  const mintKeys = [];
  const addMint = (m) => { if (!mintKeys.some((x) => x.equals(m))) mintKeys.push(m); };
  addMint(pool.tokenAMint); addMint(pool.tokenBMint); rewardSlotsAll.forEach((r) => addMint(r.mint));
  const expectProg = (m) => (m.equals(pool.tokenAMint) ? tokenProgramOf(pool.tokenAFlag) : m.equals(pool.tokenBMint) ? tokenProgramOf(pool.tokenBFlag) : rewardSlotsAll.find((r) => r.mint.equals(m)).program);
  const destKeys = mintKeys.map((m) => getAssociatedTokenAddressSync(m, ownerPk, false, expectProg(m)));
  //    The Rent sysvar rides along too: what opening an account costs is the cluster's live rate, never a constant.
  const readKeys = [...mintKeys, ...rewardSlotsAll.map((r) => r.vault), ...destKeys, dest.RENT_SYSVAR];
  const readAccs = await getMany(conn, readKeys, retry, "the pool's token mints");
  const mintAccs = readAccs.slice(0, mintKeys.length), vaultAccs = readAccs.slice(mintKeys.length, mintKeys.length + rewardSlotsAll.length);
  const destAccs = readAccs.slice(mintKeys.length + rewardSlotsAll.length, mintKeys.length + rewardSlotsAll.length + destKeys.length);
  const rent = dest.decodeRent(readAccs[readAccs.length - 1]);
  const mintProgs = new Map(), facts = new Map();
  mintKeys.forEach((m, i) => {
    const f = mintFacts(m, mintAccs[i], expectProg(m), null);
    if (!f) throw new RescueError("BUILD_FAILED", "token mint " + m.toBase58() + " is not a readable mint of the token program the pool names — use app.meteora.ag");
    if (f.hook) throw new RescueError("BUILD_FAILED", "token " + m.toBase58() + " has a live transfer-hook program — LP Rescue does not build transactions for it; use app.meteora.ag");
    mintProgs.set(m.toBase58(), f.program); facts.set(m.toBase58(), f);
  });

  // 5. Clock point, vesting (external accounts only when the position's own schedule does not cover its vested liquidity).
  const now = pool.activationType === 1 ? BigInt(clock.unixTimestamp) : clock.slot;
  // Vesting accounts that do not add up to the vested liquidity (or more than one refresh takes) are left alone:
  // no refresh is built, the vesting part stays locked, and only what is unlocked now leaves (same as the scan).
  // A failed read of them is NOT a refusal: a fee claim does not need them. It is treated like an unmatched set — no
  // refresh, the vesting part stays locked — and the preview says the read failed.
  let vestings = [], vestingReadFailed = false;
  if (pos.vested > vestingRemaining(pos.inner)) {
    try { vestings = await readExternalVestings({ ...deps, gpaConnection: callerGpa(deps) }, positionPk); }
    catch (_t) { rethrowTimeout(_t); vestings = null; vestingReadFailed = true; }
    if (vestings && vestings.length > MAX_VESTING_ACCOUNTS) vestings = null;
  }
  let pic = liquidityPicture(pos, pool, now, vestings);
  const vestingLeftAlone = !pic.externalKnown;
  if (vestingLeftAlone) { vestings = []; pic = liquidityPicture(pos, pool, now, null); }

  // 6. Fees, rewards. A frozen reward vault blocks its slot when anything is (or can become) pending: the slot is left,
  //    the position is not closed, and a blocked reward is never counted as a claim.
  const fees = unclaimedFees(pos, pool);
  const nowTs = BigInt(clock.unixTimestamp);
  const vaultFrozen = (i) => { const ta = decodeTokenAccount(vaultAccs[i]); return !!ta && ta.state === 2; };
  const rewardEst = rewardSlotsAll.map((r, i) => ({ ...r, ...rewardState(pos, pool, r.index, nowTs, vaultFrozen(i)) }));
  const rewardSlots = rewardEst.filter((r) => !r.blocked);
  const rewardBlocked = rewardEst.some((r) => r.blocked);
  const hasClaims = fees.a > 0n || fees.b > 0n || rewardEst.some((r) => r.claimable);
  const nowAmt = amountsFor(pic.liquidityNow, pool);
  const active = now >= pool.activationPoint;
  const removable = pic.liquidityNow > 0n && active && (nowAmt.a > 0n || nowAmt.b > 0n);
  const notActive = pic.liquidityNow > 0n && !active, dustLeft = pic.liquidityNow > 0n && active && !removable;
  const plan = dammPlan({ held: true, liquidityNow: pic.liquidityNow, removable, vestingLeft: pic.vestingLeft, permanent: pic.permanent, hasClaims, rewardBlocked });
  if (plan.action === "none") {
    const frozenNote = rewardBlocked ? " (a reward it is owed cannot be paid right now: its reward vault is frozen)" : "";
    if (plan.locked) throw new RescueError("POSITION_LOCKED", "this position's liquidity is " + (plan.permanentlyLocked ? "permanently locked" : "still vesting") + " and it has no fees or unlocked liquidity to claim right now" + frozenNote + " — nothing to do");
    if (notActive) throw new RescueError("NOTHING_TO_DO", "this position's pool is not activated yet" + (pointText(pool.activationPoint, pool.activationType) ? " (it activates at " + pointText(pool.activationPoint, pool.activationType) + ")" : "") + ", so its liquidity cannot be withdrawn, and it has no fees to claim" + frozenNote + " — nothing to do");
    throw new RescueError("NOTHING_TO_DO", "nothing on this position can be withdrawn, claimed or closed right now" + frozenNote);
  }

  // 7. Quote + price-band minimums (net of Token-2022 transfer fees; the program compares net amounts).
  const byMint = new Map(mintKeys.map((m, i) => [m.toBase58(), { key: m, acc: mintAccs[i] }]));
  const tf = await ray.transferFeeNets(conn, byMint, mintKeys);
  const NO_FEE = { now: (x) => x, worst: (x) => x };
  const netOf = (m) => tf.get(m.toBase58()) || NO_FEE;
  const quote = dammBandQuote({ pool, liquidity: plan.withdrawsLiquidity ? pic.liquidityNow : 0n, slippageBps: bps,
    netA: netOf(pool.tokenAMint).now, netB: netOf(pool.tokenBMint).now, minNetA: netOf(pool.tokenAMint).worst, minNetB: netOf(pool.tokenBMint).worst });
  if (plan.withdrawsLiquidity && quote.narrowed && quote.bandUnits < BAND_UNITS_PER_BPS) {
    throw new RescueError("BUILD_FAILED", "the price is too close to the edge of this pool's range for in-app price protection — use app.meteora.ag");
  }

  // 8. Instructions.
  const ex = expectedAccounts({ ownerPk, poolPk: pos.pool, positionPk, nftMint: pos.nftMint, nftAccount, pool, rewardSlots, vestingKeys: [], mintProgs });
  const a = { pool: pos.pool, position: positionPk, owner: ownerPk, nftAccount, nftMint: pos.nftMint,
    ataA: ex.atas.get(pool.tokenAMint.toBase58()), ataB: ex.atas.get(pool.tokenBMint.toBase58()),
    vaultA: pool.tokenAVault, vaultB: pool.tokenBVault, mintA: pool.tokenAMint, mintB: pool.tokenBMint, progA: ex.progA, progB: ex.progB };
  const first = [], second = [];
  const refreshKeys = pic.externalReleasable > 0n ? vestings.map((v) => v.pubkey) : [];
  ex.vestingKeys = refreshKeys;
  const created = new Set();
  const claimRewards = plan.action === "close" ? [] : plan.action === "full" ? rewardSlots : rewardSlots.filter((r) => r.claimable);
  // Every account this recovery pays into is one of the owner's own, checked as read above; one it opens costs rent.
  const destIdx = (m) => mintKeys.findIndex((k) => k.equals(m));
  const destMints = plan.action === "close" ? [] : [pool.tokenAMint, pool.tokenBMint, ...claimRewards.map((r) => r.mint)];
  const opens = dest.assertDestinationsSafe(destMints.map((m) => ({ address: destKeys[destIdx(m)], mint: m, program: expectProg(m), acc: destAccs[destIdx(m)], mintAcc: mintAccs[destIdx(m)] })), ownerPk, rent);
  if (plan.action !== "close") {
    first.push(createAssociatedTokenAccountIdempotentInstruction(ownerPk, a.ataA, ownerPk, a.mintA, a.progA)); created.add(a.ataA.toBase58());
    first.push(createAssociatedTokenAccountIdempotentInstruction(ownerPk, a.ataB, ownerPk, a.mintB, a.progB)); created.add(a.ataB.toBase58());
    if (refreshKeys.length) first.push(ixRefreshVesting(a, refreshKeys));
    first.push(ixClaimPositionFee(a));
    if (plan.withdrawsLiquidity) first.push(ixRemoveAllLiquidity(a, quote.minA, quote.minB));
    for (const r of claimRewards) {
      const rAta = ex.atas.get(r.mint.toBase58());
      if (!created.has(rAta.toBase58())) {
        second.push(createAssociatedTokenAccountIdempotentInstruction(ownerPk, rAta, ownerPk, r.mint, r.program)); created.add(rAta.toBase58());
      }
    }
    for (const r of claimRewards) second.push(ixClaimReward(a, r, ex.atas.get(r.mint.toBase58())));
  }
  if (plan.canClose) second.push(ixClosePosition(a));
  const wsolAta = ex.atas.get(WSOL_MINT.toBase58());
  // Wrapped SOL ends as plain SOL: close the owner's wSOL account, but only one this recovery created / paid into.
  const unwraps = !!(wsolAta && created.has(wsolAta.toBase58()) && mintProgs.get(WSOL_MINT.toBase58()).equals(TOKEN_PROGRAM));
  if (unwraps) second.push(createCloseAccountInstruction(wsolAta, ownerPk, ownerPk, [], TOKEN_PROGRAM));

  const transactions = packDammTransactions({ ownerPk, first, second });
  for (const tx of transactions) ray.assertOnlyOwnerSigns(tx, ownerPk);
  const seen = assertDammInstructionShape(transactions, ex);
  // The built set must be exactly the plan.
  const wantClose = plan.canClose ? 1 : 0;
  if (seen.close !== wantClose) throw new RescueError("BUILD_FAILED", "expected " + wantClose + " close-position instruction(s), found " + seen.close);
  if (plan.action === "close" && (seen.claimFee || seen.removeAll.length || seen.claimRewards.length || seen.refresh.length || seen.ataCreates.length || seen.wsolCloses)) {
    throw new RescueError("BUILD_FAILED", "a close-only recovery may contain only the close");
  }
  if (plan.action !== "close" && seen.claimFee !== 1) throw new RescueError("BUILD_FAILED", "expected exactly one claim-fee instruction, found " + seen.claimFee);
  if (seen.removeAll.length !== (plan.withdrawsLiquidity ? 1 : 0)) throw new RescueError("BUILD_FAILED", "unexpected number of remove-liquidity instructions (" + seen.removeAll.length + ")");
  if (plan.action === "full" && rewardSlots.some((r) => !seen.claimRewards.includes(r.index))) throw new RescueError("BUILD_FAILED", "a full recovery must claim every reward before closing");
  if (seen.refresh.length > 1) throw new RescueError("BUILD_FAILED", "more than one refresh-vesting instruction");
  let minA = quote.minA, minB = quote.minB;
  if (plan.withdrawsLiquidity) {
    minA = seen.removeAll[0].minA; minB = seen.removeAll[0].minB;
    ray.assertMinimumsMatchQuote(quote, minA, minB);
  }

  // 9. Preview: every figure is what the chain will enforce or pay (net of transfer fees).
  const decA = facts.get(pool.tokenAMint.toBase58()).decimals, decB = facts.get(pool.tokenBMint.toBase58()).decimals;
  const fmt = (b, dec) => uiAmount(b.toString(), dec);
  const netFeeA = netOf(pool.tokenAMint).now(new BN(fees.a.toString())), netFeeB = netOf(pool.tokenBMint).now(new BN(fees.b.toString()));
  const claimedRewards = claimRewards.filter((r) => r.pending > 0n);
  const rewardsPreview = claimedRewards.map((r) => {
    const dec = facts.get(r.mint.toBase58()).decimals;
    const net = netOf(r.mint).now(new BN(r.pending.toString())).toString();
    return { mint: r.mint.toBase58(), decimals: dec, raw: net, grossRaw: r.pending.toString(), ui: uiAmount(net, dec) };
  });
  const withholds = (mint, gross) => { const n = netOf(mint); return !gross.isZero() && (n.now(gross).lt(gross) || n.worst(gross).lt(gross)); };
  const transferFeeX = withholds(pool.tokenAMint, quote.grossEstA.add(new BN(fees.a.toString()))), transferFeeY = withholds(pool.tokenBMint, quote.grossEstB.add(new BN(fees.b.toString())));
  const lockedAmt = amountsFor(pic.permanent + pic.vestingLeft, pool);
  const vestingClosing = vestings.filter((v) => vestingReleasable(v.inner, now) === vestingRemaining(v.inner) && refreshKeys.some((k) => k.equals(v.pubkey)));
  const nftLamports = nftAccount.equals(nftPda) ? (nftPdaAcc && nftPdaAcc.lamports) : (nftTa && nftTa.lamports);
  const rentLamports = plan.canClose ? (pacc.lamports || 0) + ((nftMintAcc && nftMintAcc.lamports) || 0) + (nftLamports || 0) : 0;
  const withdraws = plan.withdrawsLiquidity;
  return {
    transactions,
    preview: {
      protocol: PROTOCOL,
      action: plan.action,
      pool: pos.pool.toBase58(), position: positionPk.toBase58(), positionNftMint: pos.nftMint.toBase58(), owner: ownerPk.toBase58(),
      slippageBps: bps, slippageMode: "price",
      slippageBpsEffective: Number(quote.bandUnits) / Number(BAND_UNITS_PER_BPS), slippageNarrowed: withdraws && quote.narrowed,
      slippageUpBps: Number(quote.bandUpUnits) / Number(BAND_UNITS_PER_BPS), slippageDownBps: Number(quote.bandDownUnits) / Number(BAND_UNITS_PER_BPS),
      unprotectedX: withdraws && minA.isZero() && quote.estA.gtn(0), unprotectedY: withdraws && minB.isZero() && quote.estB.gtn(0),
      noMinimumX: withdraws && minA.isZero() && quote.estA.gtn(0), noMinimumY: withdraws && minB.isZero() && quote.estB.gtn(0),
      hasLiquidity: withdraws, bandSpansRange: false, floorBySelector: {},
      closeOnly: plan.closeOnly, claimOnly: plan.claimOnly, willClosePosition: plan.canClose, positionRemains: !plan.canClose,
      permanentlyLocked: plan.permanentlyLocked, vesting: plan.vesting,
      stillLockedX: fmt(lockedAmt.a, decA), stillLockedY: fmt(lockedAmt.b, decB),
      nextUnlockAt: pointText(pic.nextUnlockPoint, pool.activationType), vestingEndsAt: pointText(pic.vestingEndPoint, pool.activationType),
      refreshesVesting: refreshKeys.length > 0, vestingAccountsClosed: vestingClosing.length,
      vestingRentLamports: vestingClosing.reduce((s, v) => s + (v.lamports || 0), 0),
      lockNote: lockNoteFor(pic, pool),
      rewardLeftUnclaimed: rewardBlocked,
      // Why a claim leaves the position open, in the words of its cause (locked, not active, dust, frozen reward).
      stayReason: plan.canClose ? null : stayReason({ permanentlyLocked: plan.permanentlyLocked, vesting: plan.vesting, notActive, dustLeft, rewardBlocked }),
      notActive, activatesAt: notActive ? pointText(pool.activationPoint, pool.activationType) : null, dustLeft,
      // What waits in the position for the pool to activate (it can be withdrawn once it does).
      waitingX: notActive ? fmt(nowAmt.a, decA) : "0", waitingY: notActive ? fmt(nowAmt.b, decB) : "0",
      // Vesting accounts that could not be matched to the vested liquidity (or could not be read): no refresh,
      // that part stays locked.
      vestingLeftAlone, vestingReadFailed,
      // The owner's token accounts this recovery creates (each needs rent; it comes back if the account is closed).
      // The rent is the live Rent sysvar's figure; null when that could not be read (the page then gives no number).
      opensTokenAccounts: opens,
      opensTokenAccountsRentLamports: opens.some((o) => o.rentLamports === null) ? null : opens.reduce((n, o) => n + o.rentLamports, 0),
      unwrapsWsol: unwraps,
      tokenXMint: pool.tokenAMint.toBase58(), tokenYMint: pool.tokenBMint.toBase58(),
      tokenXDecimals: decA, tokenYDecimals: decB,
      removingX: fmt(quote.estA, decA), removingY: fmt(quote.estB, decB),
      estimatedX: fmt(quote.estA, decA), estimatedY: fmt(quote.estB, decB),
      minimumX: fmt(minA, decA), minimumY: fmt(minB, decB),
      minimumXRaw: minA.toString(), minimumYRaw: minB.toString(),
      estimatedXRaw: quote.estA.toString(), estimatedYRaw: quote.estB.toString(),
      claimingFeeX: fmt(netFeeA, decA), claimingFeeY: fmt(netFeeB, decB),
      claimingFeeXRaw: netFeeA.toString(), claimingFeeYRaw: netFeeB.toString(),
      transferFee: transferFeeX || transferFeeY, transferFeeX, transferFeeY,
      grossEstimatedX: fmt(quote.grossEstA, decA), grossEstimatedY: fmt(quote.grossEstB, decB),
      grossEstimatedXRaw: quote.grossEstA.toString(), grossEstimatedYRaw: quote.grossEstB.toString(),
      rewards: rewardsPreview,
      rentLamports: rentLamports || null,
      nftDelegate: nftTa && nftTa.delegate ? nftTa.delegate.toBase58() : null,
      transactionCount: transactions.length,
      unwrapOnlyTxIndex: null,
      // A second transaction depends on the first (liquidity out before the close), so a client pre-simulates
      // only the first; each later one is checked just before it is signed.
      simulateUpFront: 1,
    },
  };
}

module.exports = {
  scanWalletDammV2, scanPoolDammV2, scanPositionDammV2, buildFullWithdrawalDammV2,
  assertOnlyOwnerSigns: ray.assertOnlyOwnerSigns,
  // exported for tests
  decodePosition, decodePool, decodeVesting, decodeTokenAccount, decodeClock, positionPda, positionNftAccountPda,
  amountsFor, sqrtPriceOf, unclaimedFees, rewardPending, rewardState, liquidityPicture, dammPlan, lockNoteFor, stayReason, dammBandQuote, gpaConnections, callerGpa,
  vestingMaxUnlocked, vestingReleasable, vestingRemaining, vestingNextPoint, vestingEndPoint,
  ixClaimPositionFee, ixRemoveAllLiquidity, ixClaimReward, ixRefreshVesting, ixClosePosition,
  expectedAccounts, assertDammInstructionShape, packDammTransactions, describePositions, findNftHolder, readExternalVestings,
  DAMM_V2_PROGRAM_ID: DAMM_PROGRAM_ID_STR, POOL_AUTHORITY_ID: POOL_AUTHORITY.toBase58(), EVENT_AUTHORITY_ID: EVENT_AUTHORITY.toBase58(),
  ACCOUNT_SIZES: { position: ACC.position.size, pool: ACC.pool.size, vesting: ACC.vesting.size },
  IX_DISCRIMINATORS: Object.fromEntries(Object.entries(IX).map(([k, v]) => [k, v.toString("hex")])),
  MAX_VESTING_ACCOUNTS, PROTOCOL,
};
