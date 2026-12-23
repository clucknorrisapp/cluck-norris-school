// LP Rescue — Raydium CLMM adapter (read-only wallet scan, detect + diagnose).
//
// Raydium concentrated positions are NFTs, like Orca's: wallet NFT → position
// PDA (seeds ["position", nftMint]) under the CLMM program → PersonalPositionState.
// We decode the few fields we need from the raw account instead of pulling in
// the heavy Raydium SDK — and every decode is SELF-VALIDATING: the decoded
// pool id must be a real account owned by the CLMM program, and the pool's
// decoded mints must be real token mints. A layout drift therefore fails
// loudly (position skipped with a diagnostic), never silently misreports.
//
// Withdrawal (buildFullWithdrawalRaydiumClmm, bottom of file): collect fees and
// rewards, remove 100% of the liquidity and close the position (burn the NFT,
// reclaim rent), all to the OWNER's own wallet, as UNSIGNED transactions only the
// owner signs. Nothing here ever signs or sends. The instructions are built
// straight from the SDK's instruction helpers (no SDK transaction builder, so no
// ephemeral wrapped-SOL signer and no API/network dependency beyond the RPC).
const { PublicKey, Transaction } = require("@solana/web3.js");
const {
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  unpackMint, getTransferFeeConfig, calculateEpochFee,
} = require("@solana/spl-token");
const BN = require("bn.js");
const crypto = require("crypto");
const rpc = require("../rpc");
const { checkDeadline, rethrowTimeout } = require("./guard"); // a timed-out scan stops issuing reads; every catch passes SCAN_TIMEOUT on
const { RescueError } = require("./meteora-dlmm");
// The owner's destination token accounts: read and checked (delegate, close authority, owner, frozen) before paying in.
const dest = require("./destinations");

// The SDK is heavy; load it only when a Raydium position is actually decoded.
let _sdk = null;
function sdk() { return (_sdk = _sdk || require("@raydium-io/raydium-sdk-v2")); }

const CLMM_PROGRAM = new PublicKey("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
// Raydium's CLMM "lock position" feature (separate program): the position NFT is moved into a token
// account owned by this authority PDA and the wallet gets a different lock NFT. A locked position
// cannot be withdrawn or closed by anyone; fees are claimed through the lock program on raydium.io.
const CLMM_LOCK_AUTH = new PublicKey("kN1kEznaF5Xbd8LYuqtEFcxzWSBk5Fv6ygX6SqEGJVy");
const CLMM_PROGRAM_ID_STR = CLMM_PROGRAM.toBase58();

// PersonalPositionState offsets (anchor): 8 disc, 1 bump, 32 nft_mint, 32 pool_id,
// 4 tick_lower(i32 LE), 4 tick_upper(i32 LE), 16 liquidity(u128 LE),
// 16+16 fee growth checkpoints, 8 token_fees_owed_0, 8 token_fees_owed_1.
const P = { NFT_MINT: 9, POOL_ID: 41, TICK_LO: 73, TICK_HI: 77, LIQ: 81, FEE0: 129, FEE1: 137 };
// PoolState offsets: 8 disc, 1 bump, 32 amm_config, 32 owner, 32 mint0, 32 mint1,
// 32 vault0, 32 vault1, 32 observation_key, 1 dec0, 1 dec1, 2 tick_spacing,
// 16 liquidity, 16 sqrt_price, 4 tick_current(i32 LE).
const S = { MINT0: 73, MINT1: 105, DEC0: 233, DEC1: 234, TICK_CUR: 269 };

const i32 = (buf, o) => buf.readInt32LE(o);
const u64 = (buf, o) => buf.readBigUInt64LE(o).toString();
const u128 = (buf, o) => ((buf.readBigUInt64LE(o + 8) << 64n) | buf.readBigUInt64LE(o)).toString();
const pubkey = (buf, o) => new PublicKey(buf.slice(o, o + 32));

function uiAmount(raw, decimals) {
  const s = String(raw); const d = Number(decimals) || 0;
  if (d === 0) return s; // .slice(-0) is .slice(0): the whole number would become the "fraction"
  const whole = s.length > d ? s.slice(0, s.length - d) : "0";
  const frac = s.padStart(d + 1, "0").slice(-d).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

// ---------------------------------------------------------------------------
// Shared decode + live math (scan and builder use the same code, so the figures
// on the card are the figures the builder protects).
// ---------------------------------------------------------------------------

const bn = (v) => new BN(String(v));
function bnStr(b) { return b.toString(); }
function uiFromBN(b, decimals) { return uiAmount(b.toString(), decimals); }

// Derive the personal-position PDA for an NFT mint.
function positionPda(nftMint) {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), new PublicKey(nftMint).toBuffer()], CLMM_PROGRAM)[0];
}

function decodePosition(data) {
  const { PersonalPositionLayout } = sdk();
  if (!data || data.length < PersonalPositionLayout.span) return null;
  try { return PersonalPositionLayout.decode(data); } catch (_t) { rethrowTimeout(_t); return null; }
}
function decodePool(data) {
  const { PoolInfoLayout } = sdk();
  if (!data || data.length < PoolInfoLayout.span) return null;
  try { return PoolInfoLayout.decode(data); } catch (_t) { rethrowTimeout(_t); return null; }
}

// Tick-array accounts a position's lower and upper ticks live in.
function tickArrayKeys(pos, pool, poolId) {
  const { TickArrayUtil, getPdaTickArrayAddress } = sdk();
  const loStart = TickArrayUtil.getTickArrayStartIndex(pos.tickLower, pool.tickSpacing);
  const hiStart = TickArrayUtil.getTickArrayStartIndex(pos.tickUpper, pool.tickSpacing);
  return {
    loStart, hiStart,
    lo: getPdaTickArrayAddress(CLMM_PROGRAM, poolId, loStart).publicKey,
    hi: getPdaTickArrayAddress(CLMM_PROGRAM, poolId, hiStart).publicKey,
  };
}

function tickFromArray(acc, startIndex, tick, tickSpacing) {
  const { TickArrayLayout } = sdk();
  if (!acc || !acc.owner.equals(CLMM_PROGRAM)) return null;
  const arr = TickArrayLayout.decode(acc.data);
  if (arr.startTickIndex !== startIndex) return null;
  const off = Math.floor((tick - startIndex) / tickSpacing);
  return arr.ticks[off] && arr.ticks[off].tick === tick ? arr.ticks[off] : null;
}

// Live amounts, fees and rewards for one position. `loAcc`/`hiAcc` are the tick-array accounts (any may
// be null — then fees/rewards fall back to the stored checkpoint, flagged `checkpointOnly`).
function computeLive(pos, pool, loAcc, hiAcc) {
  const { LiquidityMathUtil, TickUtil, PositionUtils } = sdk();
  const sqrtLo = TickUtil.getSqrtPriceAtTick(pos.tickLower), sqrtHi = TickUtil.getSqrtPriceAtTick(pos.tickUpper);
  const amounts = LiquidityMathUtil.getAmountsForLiquidity(pool.sqrtPriceX64, sqrtLo, sqrtHi, pos.liquidity, false);
  let feeA = pos.tokenFeesOwedA, feeB = pos.tokenFeesOwedB;
  const rewardOwed = pos.rewardInfos.map((r) => r.rewardAmountOwed);
  let checkpointOnly = true;
  if (pos.liquidity.isZero()) {
    checkpointOnly = false;                        // no liquidity => nothing accrues; the checkpoint is exact
  } else {
    try {
      const { TickArrayUtil } = sdk();
      const loStart = TickArrayUtil.getTickArrayStartIndex(pos.tickLower, pool.tickSpacing);
      const hiStart = TickArrayUtil.getTickArrayStartIndex(pos.tickUpper, pool.tickSpacing);
      const tickLo = tickFromArray(loAcc, loStart, pos.tickLower, pool.tickSpacing);
      const tickHi = tickFromArray(hiAcc, hiStart, pos.tickUpper, pool.tickSpacing);
      if (tickLo && tickHi) {
        const f = PositionUtils.GetPositionFees(
          { tickCurrent: pool.tickCurrent, feeGrowthGlobalX64A: pool.feeGrowthGlobalX64A, feeGrowthGlobalX64B: pool.feeGrowthGlobalX64B },
          pos, tickLo, tickHi);
        feeA = f.tokenFeeAmountA; feeB = f.tokenFeeAmountB;
        const rw = PositionUtils.GetPositionRewards({ tickCurrent: pool.tickCurrent, rewardInfos: pool.rewardInfos }, pos, tickLo, tickHi);
        rw.forEach((v, i) => { rewardOwed[i] = v; });
        checkpointOnly = false;
      }
    } catch (_t) { rethrowTimeout(_t); /* keep the checkpoint figures, flagged */ }
  }
  const rewards = [];
  pool.rewardInfos.forEach((ri, i) => {
    if (ri.vault.equals(PublicKey.default)) return;     // slot not in use
    if (rewardOwed[i] && !rewardOwed[i].isZero()) rewards.push({ index: i, mint: ri.mint.toBase58(), raw: rewardOwed[i].toString() });
  });
  return { amountA: amounts.amountA, amountB: amounts.amountB, feeA, feeB, rewards, checkpointOnly, sqrtLo, sqrtHi };
}

// Single source of truth for the scan's action flags (unit-tested).
function raydiumWithdrawFlags({ hasLiquidity, hasClaims, lock }) {
  const can = !lock && !!(hasLiquidity || hasClaims);
  return { withdrawable: can, canClose: can, locked: !!lock };
}

// Does this mint's transfer fee withhold anything at the current epoch or the next one? A side is flagged only for a
// fee with transferFeeBasisPoints > 0 AND maximumFee > 0: an older 300 bps fee already superseded by a newer 0 bps one
// (epoch past the newer entry), and a 0 bps / 0 maximum config, withhold nothing. Unknown epoch: either entry counts.
function feeWithholdsAround(cfg, epoch) {
  const live = (f) => !!f && Number(f.transferFeeBasisPoints) > 0 && BigInt(f.maximumFee.toString()) > 0n;
  if (epoch === null || epoch === undefined) return live(cfg.olderTransferFee) || live(cfg.newerTransferFee);
  const at = (ep) => (ep >= BigInt(cfg.newerTransferFee.epoch.toString()) ? cfg.newerTransferFee : cfg.olderTransferFee);
  return live(at(BigInt(epoch))) || live(at(BigInt(epoch) + 1n));
}

async function scanWalletRaydiumClmm(ownerAddress, deps = {}) {
  const conn = deps.connection || rpc.connection("confirmed");
  const ownerPk = new PublicKey(ownerAddress);
  const delay = deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs;
  const retry = (fn) => require("./orca-whirlpool").withRetry(fn, delay);
  // A failed read of EITHER token program is never "no positions": most Raydium position NFTs are Token-2022.
  let legacy, t22;
  try {
    [legacy, t22] = await Promise.all([
      retry(() => conn.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_PROGRAM })),
      retry(() => conn.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_2022_PROGRAM })),
    ]);
  } catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not list the wallet's token accounts: " + (e.message || e)); }
  // One getEpochInfo per scan, and only when a mint carries a TransferFeeConfig. A failed read leaves the epoch
  // unknown: feeWithholdsAround then flags any config that could withhold at all (the cautious direction).
  let epochPromise = null;
  const epochState = { value: null };
  const epochOf = () => epochState.value;
  const loadEpoch = async () => {
    if (!epochPromise) epochPromise = (async () => { try { const info = await retry(() => conn.getEpochInfo("confirmed")); epochState.value = BigInt(info.epoch); } catch (_t) { rethrowTimeout(_t); epochState.value = null; } })();
    return epochPromise;
  };
  const nftMints = [];
  for (const { account } of [...legacy.value, ...t22.value]) {
    const info = account.data?.parsed?.info;
    const amt = info?.tokenAmount;
    if (info && amt && amt.decimals === 0 && amt.amount === "1") nftMints.push(info.mint);
  }
  if (!nftMints.length) return [];

  // Derive all candidate position PDAs and fetch in chunks.
  const pdas = nftMints.map(positionPda);
  const found = [];
  for (let i = 0; i < pdas.length; i += 100) {
    checkDeadline();
    const chunk = pdas.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(chunk);
    infos.forEach((acc, j) => {
      if (acc && acc.owner.equals(CLMM_PROGRAM) && acc.data.length >= 145) {
        found.push({ pda: chunk[j], data: acc.data, nftMint: nftMints[i + j] });
      }
    });
  }
  if (!found.length) return [];

  const positions = [];
  const poolCache = new Map();
  for (const f of found) {
    checkDeadline();
    const poolId = pubkey(f.data, P.POOL_ID).toBase58();
    let pool = poolCache.get(poolId);
    if (pool === undefined) {
      pool = null;
      try {
        let acc, m0, m1 = null, decoded = null;
        try { acc = await retry(() => conn.getAccountInfo(new PublicKey(poolId))); }
        catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the pool account: " + (e.message || e)); }
        // Self-validation: pool account must be CLMM-owned and its decoded mints
        // must be real mints — otherwise our layout assumptions are wrong for
        // this account version and we must not report numbers from it.
        decoded = acc && acc.owner.equals(CLMM_PROGRAM) ? decodePool(acc.data) : null;
        if (decoded) {
          try { m0 = await retry(() => conn.getAccountInfo(decoded.mintA)); }
          catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the pool's token mint: " + (e.message || e)); }
          const mintOk = m0 && (m0.owner.equals(TOKEN_PROGRAM) || m0.owner.equals(TOKEN_2022_PROGRAM));
          if (mintOk) {
            pool = decoded;
            // Which side's token withholds a Token-2022 transfer fee: the amounts on the card are before that fee.
            const hasFee = (key, a) => { try { const c = a && a.owner.equals(TOKEN_2022_PROGRAM) && a.data.length > 82 && getTransferFeeConfig(unpackMint(key, a, TOKEN_2022_PROGRAM)); return c ? feeWithholdsAround(c, epochOf()) : false; } catch (_t) { rethrowTimeout(_t); return false; } };   // a 0 bps or 0 maximum config (PYUSD) withholds nothing
            try { m1 = await retry(() => conn.getAccountInfo(decoded.mintB)); }
            catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the pool's token mint: " + (e.message || e)); }
            if ([m0, m1].some((a) => a && a.owner.equals(TOKEN_2022_PROGRAM) && a.data.length > 82)) await loadEpoch();
            pool = { ...decoded, feeBearing: { x: hasFee(decoded.mintA, m0), y: hasFee(decoded.mintB, m1) } };
          }
        }
      } catch (e) { rethrowTimeout(e); if (e instanceof RescueError) throw e; /* a decode failure stays "could not be safely decoded" */ }
      poolCache.set(poolId, pool);
    }

    const tickLo = i32(f.data, P.TICK_LO), tickHi = i32(f.data, P.TICK_HI);
    const liquidity = u128(f.data, P.LIQ);
    const fee0 = u64(f.data, P.FEE0), fee1 = u64(f.data, P.FEE1);
    const hasLiquidity = liquidity !== "0";
    const hasClaims = fee0 !== "0" || fee1 !== "0";

    if (!pool) {
      positions.push({
        protocol: "raydium-clmm",
        poolAddress: poolId, positionAddress: f.pda.toBase58(), positionNftMint: f.nftMint,
        ownerAddress: ownerPk.toBase58(),
        tokenX: { mint: "unknown", decimals: 0, rawAmount: "0", uiAmount: "?" },
        tokenY: { mint: "unknown", decimals: 0, rawAmount: "0", uiAmount: "?" },
        lowerBinId: tickLo, upperBinId: tickHi, inRange: undefined,
        feeX: fee0, feeY: fee1, feeXUi: "?", feeYUi: "?", rewards: [], lockReleasePoint: 0,
        status: hasLiquidity || hasClaims ? "RECOVERABLE" : "UNKNOWN",
        withdrawable: false, canClose: false,
        manageUrl: "https://raydium.io/portfolio/",
        diagnostics: [
          "A Raydium CLMM position account exists for an NFT in this wallet",
          "Pool details could not be safely decoded — treat amounts as unverified",
          "Manage it at raydium.io/portfolio",
        ],
      });
      continue;
    }

    // Live token amounts from liquidity + the pool's current price; live fees and rewards from the tick
    // arrays. Each failure degrades to the stored checkpoint, said so in the diagnostics.
    const pos = decodePosition(f.data);
    let live = null;
    if (pos) {
      try {
        const keys = tickArrayKeys(pos, pool, new PublicKey(poolId));
        const [loAcc, hiAcc] = await conn.getMultipleAccountsInfo([keys.lo, keys.hi]);
        live = computeLive(pos, pool, loAcc, hiAcc);
      } catch (_t) { rethrowTimeout(_t);}
    }
    const mint0 = pool.mintA.toBase58(), mint1 = pool.mintB.toBase58();
    const dec0 = pool.mintDecimalsA, dec1 = pool.mintDecimalsB;
    const amtA = live ? live.amountA.toString() : "0", amtB = live ? live.amountB.toString() : "0";
    const feeA = live ? live.feeA.toString() : fee0, feeB = live ? live.feeB.toString() : fee1;
    const rewardsOwed = live ? live.rewards : [];
    const claims = feeA !== "0" || feeB !== "0" || rewardsOwed.length > 0 || hasClaims;

    const diagnostics = [
      "Position NFT found in the wallet",
      "Raydium CLMM program recognizes the position",
      "Pool verified on-chain (" + mint0.slice(0, 4) + "… / " + mint1.slice(0, 4) + "…)",
      hasLiquidity ? "Liquidity remains in the position (raw liquidity " + liquidity + ")" : "Position holds no liquidity",
    ];
    if (claims) diagnostics.push("Uncollected fees or rewards remain");
    if (hasLiquidity && live && live.checkpointOnly) diagnostics.push("Live fee figure could not be read — the stored checkpoint is shown (the live figure may be higher)");
    if (hasLiquidity || claims) diagnostics.push("LP Rescue can withdraw this position in-app: collect fees and rewards, remove 100% of the liquidity and close the position — your wallet signs every transaction (or manage it on raydium.io)");
    else diagnostics.push("Nothing left to withdraw — closing the empty position reclaims its rent; manage it on raydium.io");

    positions.push({
      protocol: "raydium-clmm",
      poolAddress: poolId, positionAddress: f.pda.toBase58(), positionNftMint: f.nftMint,
      ownerAddress: ownerPk.toBase58(),
      tokenX: { mint: mint0, decimals: dec0, rawAmount: amtA, uiAmount: live ? uiAmount(amtA, dec0) : (hasLiquidity ? "(in position)" : "0") },
      tokenY: { mint: mint1, decimals: dec1, rawAmount: amtB, uiAmount: live ? uiAmount(amtB, dec1) : (hasLiquidity ? "(in position)" : "0") },
      lowerBinId: tickLo, upperBinId: tickHi,
      activeBinId: pool.tickCurrent,
      inRange: tickLo <= pool.tickCurrent && pool.tickCurrent < tickHi,
      feeX: feeA, feeY: feeB,
      feeXUi: uiAmount(feeA, dec0), feeYUi: uiAmount(feeB, dec1),
      rewards: rewardsOwed, lockReleasePoint: 0, liquidityRaw: liquidity,
      transferFeeX: !!(pool.feeBearing && pool.feeBearing.x), transferFeeY: !!(pool.feeBearing && pool.feeBearing.y),
      status: hasLiquidity || claims ? "RECOVERABLE" : "EMPTY",
      // In-app recovery (buildFullWithdrawalRaydiumClmm) exists for any position that still holds
      // liquidity, fees or rewards. manageUrl stays as the fallback link.
      ...raydiumWithdrawFlags({ hasLiquidity, hasClaims: claims, lock: null }),
      manageUrl: "https://raydium.io/portfolio/",
      diagnostics,
    });
  }
  return positions;
}


// Pool-mode: a pasted address that turned out to be a Raydium CLMM pool.
// Same self-validating raw decode as the wallet scan.
async function scanPoolRaydiumClmm(poolAddress, ownerAddress) {
  const conn = rpc.connection("confirmed");
  const acc = await conn.getAccountInfo(new PublicKey(poolAddress));
  if (!acc || !acc.owner.equals(CLMM_PROGRAM) || acc.data.length < 273) {
    return { success: true, poolFound: !!acc, positions: [], note: "Account is not a readable Raydium CLMM pool" };
  }
  const mint0 = pubkey(acc.data, S.MINT0), mint1 = pubkey(acc.data, S.MINT1);
  const m0 = await conn.getAccountInfo(mint0);
  if (!m0 || !(m0.owner.equals(TOKEN_PROGRAM) || m0.owner.equals(TOKEN_2022_PROGRAM))) {
    return { success: true, poolFound: true, positions: [], note: "Raydium CLMM pool found, but its layout could not be safely decoded" };
  }
  const pool = {
    poolAddress: String(poolAddress),
    tokenX: mint0.toBase58(), tokenY: mint1.toBase58(),
    tokenXDecimals: acc.data[S.DEC0], tokenYDecimals: acc.data[S.DEC1],
    activeBinId: i32(acc.data, S.TICK_CUR), binStep: null,
    programOwner: CLMM_PROGRAM.toBase58(),
  };
  let positions = [];
  if (ownerAddress) {
    positions = (await scanWalletRaydiumClmm(ownerAddress)).filter((p) => p.poolAddress === String(poolAddress));
  }
  return {
    success: true, poolFound: true, protocol: "raydium-clmm",
    poolProtocolName: "RAYDIUM CLMM",
    indexerVisibility: "unknown",   // no probe of the Raydium app's index exists yet: say unknown, never "indexed"
    pool, positions,
  };
}

// Position-address mode: a pasted Raydium CLMM personal-position address. The position NFT's holder is
// public chain data, so with no wallet given we scan its holder; with a wallet given the position must be
// that wallet's. A position whose NFT sits in Raydium's lock program is reported as locked.
const LOCKED_NOTE = "LOCKED via Raydium's lock program — this position cannot be withdrawn in-app (nobody can withdraw or close it, including LP Rescue). Fees are claimed on raydium.io";
function lockedPositionResult(positionPk, data, owner) {
  const unknownTok = { mint: "unknown", decimals: 0, rawAmount: "0", uiAmount: "?" };
  return { success: true, mode: "position", protocol: "raydium-clmm", note: LOCKED_NOTE, positions: [{
    protocol: "raydium-clmm", poolAddress: data.poolId.toBase58(), positionAddress: positionPk.toBase58(), positionNftMint: data.nftMint.toBase58(),
    ownerAddress: owner || null, tokenX: unknownTok, tokenY: { ...unknownTok }, lowerBinId: data.tickLower, upperBinId: data.tickUpper, inRange: undefined,
    feeX: "0", feeY: "0", feeXUi: "?", feeYUi: "?", rewards: [], lockReleasePoint: 0,
    status: "LOCKED", ...raydiumWithdrawFlags({ hasLiquidity: true, hasClaims: true, lock: true }),
    manageUrl: "https://raydium.io/portfolio/",
    diagnostics: ["The position NFT sits with Raydium's lock program (" + CLMM_LOCK_AUTH.toBase58().slice(0, 4) + "…) — " + LOCKED_NOTE],
  }] };
}
async function scanPositionRaydiumClmm({ position, owner, pool }, deps = {}) {
  const positionPk = new PublicKey(String(position).trim());
  const connection = deps.connection || rpc.connection("confirmed");
  const scanWallet = deps.scanWallet || scanWalletRaydiumClmm;
  const acc = await connection.getAccountInfo(positionPk, "confirmed");
  const data = acc && acc.owner.equals(CLMM_PROGRAM) ? decodePosition(acc.data) : null;
  if (!data) return { success: true, mode: "position", positions: [], note: "Account exists but does not decode as a Raydium CLMM position" };
  if (!positionPda(data.nftMint).equals(positionPk)) return { success: true, mode: "position", positions: [], note: "Account is not the personal-position account of its NFT" };
  if (pool && String(pool).trim() && data.poolId.toBase58() !== String(pool).trim()) {
    return { success: true, mode: "position", positions: [], note: "That position belongs to pool " + data.poolId.toBase58() + ", not the pool supplied" };
  }
  let holder = owner ? String(owner).trim() : null;
  // Whoever asks, an NFT parked with Raydium's lock authority is a LOCKED position — never "not your NFT".
  let h = null;
  if (!holder || owner) { try { h = await findNftHolder(connection, data.nftMint); } catch (e) { rethrowTimeout(e); if (!holder) throw e; } }
  if (h && h.owner === CLMM_LOCK_AUTH.toBase58()) return lockedPositionResult(positionPk, data, owner ? String(owner).trim() : null);
  if (!holder) {
    if (!h) return { success: true, mode: "position", positions: [], note: "The position NFT has no holder — the position cannot be withdrawn" };
    holder = h.owner;
  }
  const all = await scanWallet(holder);
  const positions = all.filter((p) => p.positionAddress === positionPk.toBase58());
  const out = { success: true, mode: "position", protocol: "raydium-clmm", positions };
  if (!positions.length) out.note = owner
    ? "That wallet does not hold this Raydium position's NFT, so it cannot withdraw it"
    : "This Raydium position's NFT is not held in a normal wallet token account — LP Rescue cannot list it";
  return out;
}

// The wallet that holds the (supply 1) NFT, and the token account it sits in.
async function findNftHolder(connection, nftMint) {
  let largest;
  try { largest = await connection.getTokenLargestAccounts(nftMint, "confirmed"); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not find the position NFT holder: " + (e.message || e)); }
  const acct = (largest.value || []).find((a) => String(a.amount) === "1");
  if (!acct) return null;
  let info;
  try { info = await connection.getParsedAccountInfo(acct.address, "confirmed"); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position NFT holder: " + (e.message || e)); }
  const o = info?.value?.data?.parsed?.info?.owner;
  return o ? { owner: o, tokenAccount: acct.address } : null;
}

// ---------------------------------------------------------------------------
// WITHDRAWAL — returns UNSIGNED transactions only the owner's wallet signs.
// ---------------------------------------------------------------------------

const SLIPPAGE_DEFAULT_BPS = 100;   // 1%
const SLIPPAGE_MIN_BPS = 1;         // 0.01%
const SLIPPAGE_MAX_BPS = 500;       // 5%
const MAX_TX_BYTES = 1232;

function parseSlippageBps(v) {
  if (v === undefined || v === null || v === "") return SLIPPAGE_DEFAULT_BPS;
  const n = Number(v);
  if (!Number.isInteger(n) || n < SLIPPAGE_MIN_BPS || n > SLIPPAGE_MAX_BPS) {
    throw new RescueError("BAD_SLIPPAGE", "slippageBps must be a whole number between " + SLIPPAGE_MIN_BPS + " and " + SLIPPAGE_MAX_BPS);
  }
  return n;
}
function pkOrThrow(s, what) {
  try { return new PublicKey(String(s).trim()); }
  catch (_t) { rethrowTimeout(_t); throw new RescueError("BAD_ADDRESS", what + " is not a valid Solana address"); }
}

// Anchor discriminators of the two CLMM instructions we emit.
const disc = (name) => crypto.createHash("sha256").update("global:" + name).digest().subarray(0, 8);
const DISC_DECREASE_V2 = disc("decrease_liquidity_v2");
const DISC_CLOSE_POSITION = disc("close_position");

function isqrt(n) {
  if (n < 2n) return n;
  let x = n, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}

// PRICE slippage: the minimums bound a +/-bps move of the pool PRICE, taking the worst case across the
// band for each token. Token A (price = B per A) shrinks as price rises, token B shrinks as price falls,
// so min A is read at the top of the band and min B at the bottom. A flat token-amount cut gives an
// in-range position almost no price tolerance and the withdrawal reverts (PriceSlippageCheck) within a
// minute in a quiet pool.
//
// NARROWING: when the price is close to an edge of the position's range (nearer than the requested band),
// the band would carry it past that edge and a side that holds value would get a zero minimum, so that side
// would have NO protection (a stablecoin pair's +/-0.1% range against a 1% band, or a price a hair inside an
// edge). For that direction only, the band is narrowed to the widest one at which the material side keeps at
// least a tenth of its estimate, and the preview says so.
// The two directions are independent: token A's minimum is read at the UP move, token B's at the DOWN
// move, so the up band is narrowed only for A and the down band only for B; the other keeps the requested
// band. Pure; returns { estA, estB, minA, minB, bandUnits (the tightest), bandUpUnits, bandDownUnits,
// narrowed } with BN amounts. bandUnits are 1e-8 of price (1 bps = 1e4).
const BAND_UNITS_PER_BPS = 10000n;
//
// TRANSFER FEES: the program checks (amount out - the mint's Token-2022 transfer fee) >= minimum, so a
// pool with a fee-bearing mint reverts (PriceSlippageCheck) on any minimum computed from the gross
// amount. Callers pass netA/netB (gross -> what arrives, at the current epoch's fee) for the estimate and
// minNetA/minNetB (the same at the larger of this and the next epoch's fee when the epoch ends within the
// transaction's validity window, else at the current fee, so an epoch boundary between build and landing
// cannot revert it) for the minimums. All four default to identity. Net is monotone, so
// min(net(x)) = net(min(x)).
//
// MATERIAL SIDES: materiality is by VALUE at the current price, not by token count: a side is material
// when its value is at least 1% of the position's value (a $0.17 side of a $500 position is not, and must
// not set the tolerance for the rest). A material side must never carry a zero minimum.
const MATERIAL_PCT = 1n;
function priceBandQuote({ sqrtPriceX64, sqrtLowerX64, sqrtUpperX64, liquidity, slippageBps, netA, netB, minNetA, minNetB }) {
  const id = (x) => x;
  netA = netA || id; netB = netB || id; minNetA = minNetA || netA; minNetB = minNetB || netB;
  const { LiquidityMathUtil, MIN_SQRT_PRICE_X64, MAX_SQRT_PRICE_X64 } = sdk();
  const sp = BigInt(sqrtPriceX64.toString());
  const clamp = (v) => {
    let b = new BN(v.toString());
    if (b.lt(MIN_SQRT_PRICE_X64)) b = MIN_SQRT_PRICE_X64;
    if (b.gt(MAX_SQRT_PRICE_X64)) b = MAX_SQRT_PRICE_X64;
    return b;
  };
  const grossEst = LiquidityMathUtil.getAmountsForLiquidity(sqrtPriceX64, sqrtLowerX64, sqrtUpperX64, liquidity, false);
  const est = { amountA: netA(grossEst.amountA), amountB: netB(grossEst.amountB) };
  // Value of each side in raw token-B units at the current price (price = sp^2 / 2^128 raw B per raw A).
  const valA = (BigInt(est.amountA.toString()) * sp * sp) >> 128n, valB = BigInt(est.amountB.toString());
  const total = valA + valB;
  const matA = est.amountA.gtn(0) && valA * 100n >= total * MATERIAL_PCT;
  const matB = est.amountB.gtn(0) && valB * 100n >= total * MATERIAL_PCT;
  const D = 100000000n;
  const minAAt = (u) => {
    const up = isqrt(sp * sp * (D + u) / D);
    return minNetA(BN.min(LiquidityMathUtil.getAmountsForLiquidity(clamp(up), sqrtLowerX64, sqrtUpperX64, liquidity, false).amountA, grossEst.amountA));
  };
  const minBAt = (u) => {
    const dn = isqrt(sp * sp * (D - u) / D);
    return minNetB(BN.min(LiquidityMathUtil.getAmountsForLiquidity(clamp(dn), sqrtLowerX64, sqrtUpperX64, liquidity, false).amountB, grossEst.amountB));
  };
  const requested = BigInt(slippageBps) * BAND_UNITS_PER_BPS;
  const narrow = (minAt, estAmt, mat) => {
    let u = requested;
    if (mat && minAt(u).isZero()) {
      let lo = 0n, hi = requested;                   // lo is always acceptable (no move: minimum = estimate)
      while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (minAt(mid).muln(10).gte(estAmt)) lo = mid; else hi = mid; }
      u = lo;
    }
    return u;
  };
  const bandUpUnits = narrow(minAAt, est.amountA, matA);
  const bandDownUnits = narrow(minBAt, est.amountB, matB);
  const bandUnits = bandUpUnits < bandDownUnits ? bandUpUnits : bandDownUnits;
  return { estA: est.amountA, estB: est.amountB, grossEstA: grossEst.amountA, grossEstB: grossEst.amountB,
    minA: minAAt(bandUpUnits), minB: minBAt(bandDownUnits), bandUnits, bandUpUnits, bandDownUnits,
    narrowed: bandUpUnits !== requested || bandDownUnits !== requested, matA, matB };
}

// The built minimums must be at least the quote's, and never zero on a side whose estimate is material
// (the quote narrows the band so that cannot be the quote's own answer). Zero is only fine where the
// estimate itself is dust or zero (an out-of-range position's other token).
function assertMinimumsMatchQuote(quote, minA, minB) {
  if (minA.lt(quote.minA) || minB.lt(quote.minB)) {
    throw new RescueError("BUILD_FAILED", "minimum-out on the liquidity withdrawal is below the slippage quote — refusing");
  }
  // A zero minimum on ANY side with a material estimate is a withdrawal unprotected in that direction.
  const matA = quote.matA !== undefined ? quote.matA : quote.estA.gtn(0);
  const matB = quote.matB !== undefined ? quote.matB : quote.estB.gtn(0);
  if ((matA && minA.isZero()) || (matB && minB.isZero())) {
    throw new RescueError("BUILD_FAILED", "zero minimum-out on a side of the liquidity withdrawal that holds value — refusing");
  }
}

// Pure guard: the ONLY signer any built transaction may require is the owner (instruction account metas
// and fee payer). Same contract as the Orca guard.
function assertOnlyOwnerSigns(tx, ownerPk) {
  const owner = ownerPk.toBase58();
  if (tx.feePayer && tx.feePayer.toBase58() !== owner) {
    throw new RescueError("EXTRA_SIGNER", "transaction fee payer is not the owner — refusing");
  }
  for (const ix of tx.instructions) {
    for (const k of ix.keys) {
      if (k.isSigner && k.pubkey.toBase58() !== owner) {
        throw new RescueError("EXTRA_SIGNER", "transaction requires a signer other than the owner (" + k.pubkey.toBase58() + ") — refusing");
      }
    }
  }
}

// Live ownership check, independent of the SDK: the personal-position account is owned by the CLMM
// program and is the PDA of its NFT mint, and that NFT (amount 1, either token program) sits in a token
// account owned by the requester. If it does not, say WHY when we can: an NFT held by Raydium's lock
// program means the position is locked.
async function verifyPositionOwnership(connection, positionPk, ownerPk) {
  let acc;
  try { acc = await connection.getAccountInfo(positionPk, "confirmed"); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
  if (!acc) throw new RescueError("POSITION_NOT_FOUND", "no account exists at the position address");
  if (acc.owner.toBase58() !== CLMM_PROGRAM_ID_STR) {
    throw new RescueError("NOT_RAYDIUM_POSITION", "account is not a Raydium CLMM position (owner program: " + acc.owner.toBase58() + ")");
  }
  const data = decodePosition(acc.data);
  if (!data || !positionPda(data.nftMint).equals(positionPk)) {
    throw new RescueError("NOT_RAYDIUM_POSITION", "account does not decode as a Raydium CLMM personal position");
  }
  const mint = data.nftMint;
  let held = null, res;
  try { res = await connection.getParsedTokenAccountsByOwner(ownerPk, { mint }, "confirmed"); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the owner's token accounts: " + (e.message || e)); }
  for (const { pubkey, account } of res.value) {
    const info = account.data?.parsed?.info;
    const prog = account.owner;
    if (info && info.mint === mint.toBase58() && info.owner === ownerPk.toBase58() && info.tokenAmount?.amount === "1"
        && (prog.equals(TOKEN_PROGRAM) || prog.equals(TOKEN_2022_PROGRAM))) {
      held = { pubkey, programId: prog };
      break;
    }
  }
  if (!held) {
    let h = null;
    try { h = await findNftHolder(connection, mint); } catch (_t) { rethrowTimeout(_t); /* the plain refusal below stands */ }
    if (h && h.owner === CLMM_LOCK_AUTH.toBase58()) {
      throw new RescueError("POSITION_LOCKED", "this position is locked in Raydium's position-lock program — its liquidity cannot be withdrawn or the position closed, by anyone. Fees can be claimed on raydium.io");
    }
    throw new RescueError("NOT_POSITION_OWNER", "connected wallet does not hold this position's NFT — it cannot withdraw it");
  }
  return { data, mint, tokenAccount: held.pubkey, nftProgram: held.programId };
}

// The accounts and amounts every instruction of a built withdrawal is checked against. Everything the
// decoder accepts is derived from the OWNER's address — nothing from the instruction itself.
function expectedAccounts({ ownerPk, mintA, mintB, mintProgs, rewardMints, nftTokenAccount, nftMint, nftProgram, poolId, personalPosition }) {
  const atas = new Map();                     // mint -> ata
  const mints = [mintA, mintB, ...rewardMints];
  for (const m of mints) {
    const k = m.toBase58();
    if (!atas.has(k)) atas.set(k, getAssociatedTokenAddressSync(m, ownerPk, false, mintProgs.get(k)));
  }
  return { ownerPk, atas, mintProgs, mintA, mintB, rewardMints, nftTokenAccount, nftMint, nftProgram, poolId, personalPosition };
}

// Structural guard over every instruction of every built transaction: only ATA creation for the owner's
// own ATAs, closing the owner's own wrapped-SOL ATA back to the owner, the CLMM decrease (all token
// destinations the owner's ATAs, authority the owner) and the CLMM close. Anything else is refused.
// Returns the decoded decrease arguments so the preview shows what the chain will enforce.
function assertRaydiumInstructionShape(transactions, ex) {
  const owner = ex.ownerPk.toBase58();
  const ataSet = new Set([...ex.atas.values()].map((a) => a.toBase58()));
  const mintSet = new Set([...ex.atas.keys()]);
  const wsolAta = ex.atas.get(WSOL_MINT.toBase58());
  const decoded = [];
  let closes = 0;
  const refuse = (m) => { throw new RescueError("BUILD_FAILED", m + " — refusing"); };
  for (const tx of transactions) {
    for (const ix of tx.instructions) {
      const prog = ix.programId.toBase58();
      if (prog === ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()) {
        const k = ix.keys;
        if (!(ix.data.length === 0 || (ix.data.length === 1 && (ix.data[0] === 0 || ix.data[0] === 1))) || k.length < 6) refuse("unexpected associated-token instruction");
        if (k[0].pubkey.toBase58() !== owner || k[2].pubkey.toBase58() !== owner) refuse("associated-token account is not the owner's");
        if (!ataSet.has(k[1].pubkey.toBase58()) || !mintSet.has(k[3].pubkey.toBase58())) refuse("associated-token account is not one of the owner's expected accounts");
        if (!ex.atas.get(k[3].pubkey.toBase58()).equals(k[1].pubkey)) refuse("associated-token account does not match its mint");
      } else if (prog === TOKEN_PROGRAM.toBase58()) {
        const k = ix.keys;
        // SPL closeAccount (9): the owner's wrapped-SOL ATA, rent + balance to the owner.
        if (ix.data.length !== 1 || ix.data[0] !== 9 || k.length < 3) refuse("unexpected token instruction");
        if (!wsolAta || !k[0].pubkey.equals(wsolAta) || k[1].pubkey.toBase58() !== owner || k[2].pubkey.toBase58() !== owner) refuse("token close is not the owner's wrapped-SOL account paid to the owner");
      } else if (prog === CLMM_PROGRAM_ID_STR) {
        const k = ix.keys;
        const d8 = ix.data.subarray(0, 8);
        if (d8.equals(DISC_DECREASE_V2)) {
          if (ix.data.length !== 8 + 16 + 8 + 8 || k.length < 16) refuse("malformed decrease-liquidity instruction");
          if (k[0].pubkey.toBase58() !== owner || !k[0].isSigner) refuse("decrease-liquidity authority is not the owner");
          if (!k[1].pubkey.equals(ex.nftTokenAccount)) refuse("decrease-liquidity position-NFT account is not the verified one");
          if (!k[2].pubkey.equals(ex.personalPosition) || !k[3].pubkey.equals(ex.poolId)) refuse("decrease-liquidity position or pool mismatch");
          if (!k[9].pubkey.equals(ex.atas.get(ex.mintA.toBase58())) || !k[10].pubkey.equals(ex.atas.get(ex.mintB.toBase58()))) refuse("decrease-liquidity token destination is not the owner's account");
          if (!k[14].pubkey.equals(ex.mintA) || !k[15].pubkey.equals(ex.mintB)) refuse("decrease-liquidity mint mismatch");
          const rest = k.slice(16);
          const tail = rest.length % 3 === 1 ? rest.slice(1) : rest;       // optional extension bitmap first
          if (rest.length % 3 === 2 || tail.length % 3 !== 0 || tail.length / 3 > 3) refuse("decrease-liquidity reward accounts malformed");
          for (let i = 0; i < tail.length; i += 3) {
            const mint = tail[i + 2].pubkey.toBase58();
            if (!ex.rewardMints.some((m) => m.toBase58() === mint) || !tail[i + 1].pubkey.equals(ex.atas.get(mint))) refuse("reward destination is not the owner's account");
          }
          decoded.push({
            liquidity: new BN(ix.data.subarray(8, 24), "le"),
            minA: new BN(ix.data.subarray(24, 32), "le"),
            minB: new BN(ix.data.subarray(32, 40), "le"),
          });
        } else if (d8.equals(DISC_CLOSE_POSITION)) {
          if (ix.data.length !== 8 || k.length < 4) refuse("malformed close-position instruction");
          if (k[0].pubkey.toBase58() !== owner || !k[0].isSigner) refuse("close-position authority is not the owner");
          if (!k[1].pubkey.equals(ex.nftMint) || !k[2].pubkey.equals(ex.nftTokenAccount) || !k[3].pubkey.equals(ex.personalPosition)) refuse("close-position accounts are not the verified position");
          closes++;
        } else refuse("unexpected Raydium instruction");
      } else refuse("unexpected program " + prog);
    }
  }
  return { decoded, closes };
}

// Assemble one or two legacy transactions from the instruction lists. One atomic transaction when it
// fits; otherwise ONLY the wrapped-SOL account close moves to a second one. The decrease and the position
// close always stay together in the first (the close needs the liquidity out), so a build whose main
// instructions do not fit alone is refused.
function packTransactions({ ownerPk, pre, main, post }) {
  const mk = (ixs) => {
    const tx = new Transaction();
    tx.feePayer = ownerPk;
    tx.recentBlockhash = "11111111111111111111111111111111"; // placeholder; the route stamps the live blockhash
    ixs.forEach((i) => tx.add(i));
    return tx;
  };
  // web3.js THROWS on an oversized transaction; for this purpose that is just "too big".
  const size = (tx) => { try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch (_t) { rethrowTimeout(_t); return Infinity; } };
  const one = mk([...pre, ...main, ...post]);
  if (size(one) <= MAX_TX_BYTES) return [one];
  const a = mk([...pre, ...main]), b = mk([...post]);
  if (size(a) > MAX_TX_BYTES || (post.length && size(b) > MAX_TX_BYTES)) {
    throw new RescueError("BUILD_FAILED", "the withdrawal does not fit in a transaction for this pool — use raydium.io");
  }
  return post.length ? [a, b] : [a];
}

async function buildFullWithdrawalRaydiumClmm({ position, owner, slippageBps, pool: poolHint }, deps = {}) {
  const ownerPk = pkOrThrow(owner, "owner address");
  const positionPk = pkOrThrow(position, "position address");
  const bps = parseSlippageBps(slippageBps);
  const connection = deps.connection || rpc.connection("confirmed");
  const S2 = sdk();

  const own = await verifyPositionOwnership(connection, positionPk, ownerPk);
  const pos = own.data;
  if (poolHint && String(poolHint).trim() && pos.poolId.toBase58() !== String(poolHint).trim()) {
    throw new RescueError("POOL_MISMATCH", "position belongs to pool " + pos.poolId.toBase58() + ", not the pool supplied");
  }

  // Pool, its mints and the tick arrays — all straight from the chain.
  let poolAcc;
  try { poolAcc = await connection.getAccountInfo(pos.poolId, "confirmed"); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the pool: " + (e.message || e)); }
  const pool = poolAcc && poolAcc.owner.equals(CLMM_PROGRAM) ? decodePool(poolAcc.data) : null;
  if (!pool) throw new RescueError("NOT_RAYDIUM_POSITION", "the position's pool is not a readable Raydium CLMM pool");
  const rewardSlots = pool.rewardInfos.map((r, i) => ({ i, mint: r.mint, vault: r.vault })).filter((r) => !r.vault.equals(PublicKey.default));
  const rewardMints = [];
  for (const r of rewardSlots) if (!rewardMints.some((m) => m.equals(r.mint))) rewardMints.push(r.mint);

  const mintKeys = [pool.mintA, pool.mintB, ...rewardMints];
  let mintAccs;
  try { mintAccs = await connection.getMultipleAccountsInfo(mintKeys, "confirmed"); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the pool's token mints: " + (e.message || e)); }
  const mintProgs = new Map();
  mintKeys.forEach((m, i) => {
    const a = mintAccs[i];
    if (!a || !(a.owner.equals(TOKEN_PROGRAM) || a.owner.equals(TOKEN_2022_PROGRAM))) {
      throw new RescueError("BUILD_FAILED", "token mint " + m.toBase58() + " is not a readable SPL token mint");
    }
    mintProgs.set(m.toBase58(), a.owner);
  });
  const decOf = (m) => { const a = mintAccs[mintKeys.findIndex((k) => k.equals(m))]; return a && a.data.length > 44 ? a.data[44] : 0; };

  const personalPosition = positionPda(own.mint);
  const ex = expectedAccounts({
    ownerPk, mintA: pool.mintA, mintB: pool.mintB, mintProgs, rewardMints,
    nftTokenAccount: own.tokenAccount, nftMint: own.mint, nftProgram: own.nftProgram, poolId: pos.poolId, personalPosition,
  });

  const hasLiquidity = !pos.liquidity.isZero();
  const checkpointClaims = !pos.tokenFeesOwedA.isZero() || !pos.tokenFeesOwedB.isZero() || pos.rewardInfos.some((r) => !r.rewardAmountOwed.isZero());

  // Live quote: amounts at the current price, the price-band minimums, fees and rewards.
  const keys = tickArrayKeys(pos, pool, pos.poolId);
  let loAcc = null, hiAcc = null;
  if (hasLiquidity || checkpointClaims) {
    try { [loAcc, hiAcc] = await connection.getMultipleAccountsInfo([keys.lo, keys.hi], "confirmed"); }
    catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position's tick arrays: " + (e.message || e)); }
  }
  const live = computeLive(pos, pool, loAcc, hiAcc);
  if (hasLiquidity && live.checkpointOnly) {
    throw new RescueError("QUOTE_FAILED", "could not quote fees and rewards for this position (its tick data did not decode) — use raydium.io");
  }
  // Token-2022 transfer fees: read each mint's TransferFeeConfig (current epoch, and the next for a safe minimum).
  const fees = await transferFeeNets(connection, new Map(mintKeys.map((m, i) => [m.toBase58(), { key: m, acc: mintAccs[i] }])), [pool.mintA, pool.mintB, ...rewardMints]);
  const netOf = (m) => (fees.get(m.toBase58()) || NO_FEE);
  const quote = priceBandQuote({
    sqrtPriceX64: pool.sqrtPriceX64, sqrtLowerX64: live.sqrtLo, sqrtUpperX64: live.sqrtHi, liquidity: pos.liquidity, slippageBps: bps,
    netA: netOf(pool.mintA).now, netB: netOf(pool.mintB).now, minNetA: netOf(pool.mintA).worst, minNetB: netOf(pool.mintB).worst,
  });
  // A band narrower than 0.01% is not a protection worth the name (and reverts on any tick): use raydium.io.
  if (quote.narrowed && quote.bandUnits < 100n * BAND_UNITS_PER_BPS / 100n) {
    throw new RescueError("BUILD_FAILED", "the price is too close to the edge of this position's range for in-app price protection — use raydium.io");
  }

  // ---- instructions ----
  const pre = [], main = [], post = [];
  const claimsToCollect = hasLiquidity || checkpointClaims;
  // Every account the withdrawal pays into (liquidity, fees, rewards) is the owner's own ATA: refuse one that another
  // address can drain (a live delegate), close, or that the owner no longer owns / that is frozen.
  if (claimsToCollect) {
    await dest.readAndAssertDestinations(connection, [...ex.atas].map(([m, ata]) => ({ address: ata, mint: new PublicKey(m), program: mintProgs.get(m) })), ownerPk);
  }
  if (claimsToCollect) {
    // An empty position (nothing to collect) is a bare close: no token accounts are touched.
    for (const [mintStr, ata] of ex.atas) {
      pre.push(createAssociatedTokenAccountIdempotentInstruction(ownerPk, ata, ownerPk, new PublicKey(mintStr), mintProgs.get(mintStr)));
    }
    const ataOf = (m) => ex.atas.get(m.toBase58());
    const lowStart = keys.loStart, hiStart = keys.hiStart;
    const protocolPosition = S2.getPdaProtocolPositionAddress(CLMM_PROGRAM, pos.poolId, pos.tickLower, pos.tickUpper).publicKey;
    const rewardAccounts = rewardSlots.map((r) => ({ poolRewardVault: r.vault, ownerRewardVault: ataOf(r.mint), rewardMint: r.mint }));
    const overflow = S2.PoolUtil.isOverflowDefaultTickarrayBitmap({ tickSpacing: pool.tickSpacing, tickIndexs: [lowStart, hiStart] });
    main.push(S2.ClmmInstrument.decreaseLiquidityV2Instruction(
      CLMM_PROGRAM, ownerPk, own.tokenAccount, personalPosition, pos.poolId, protocolPosition, keys.lo, keys.hi,
      ataOf(pool.mintA), ataOf(pool.mintB), vaultOf(pool, "A"), vaultOf(pool, "B"), pool.mintA, pool.mintB,
      rewardAccounts, pos.liquidity, quote.minA, quote.minB,
      overflow ? S2.getPdaExBitmapAccount(CLMM_PROGRAM, pos.poolId).publicKey : undefined,
    ));
  }
  main.push(S2.ClmmInstrument.closePositionInstruction(CLMM_PROGRAM, ownerPk, own.mint, own.tokenAccount, personalPosition, own.nftProgram.equals(TOKEN_2022_PROGRAM)));
  // Wrapped SOL ends as plain SOL in the owner's wallet.
  const wsolAta = ex.atas.get(WSOL_MINT.toBase58());
  if (wsolAta && claimsToCollect) post.push(createCloseAccountInstruction(wsolAta, ownerPk, ownerPk, [], TOKEN_PROGRAM));

  const transactions = packTransactions({ ownerPk, pre, main, post });
  for (const tx of transactions) assertOnlyOwnerSigns(tx, ownerPk);
  const { decoded, closes } = assertRaydiumInstructionShape(transactions, ex);
  if (closes !== 1) throw new RescueError("BUILD_FAILED", "expected exactly one close-position instruction, found " + closes);

  let minA = quote.minA, minB = quote.minB;
  if (hasLiquidity) {
    if (decoded.length !== 1) throw new RescueError("BUILD_FAILED", "expected exactly one decrease-liquidity instruction, found " + decoded.length);
    const d = decoded[0];
    if (!d.liquidity.eq(pos.liquidity)) throw new RescueError("BUILD_FAILED", "decrease-liquidity amount is not 100% of the position — refusing");
    minA = d.minA; minB = d.minB;
    assertMinimumsMatchQuote(quote, minA, minB);
  }

  const decA = pool.mintDecimalsA, decB = pool.mintDecimalsB;
  const fmt = (b, dec) => uiFromBN(b, dec);
  const rewardsPreview = live.rewards.map((r) => {
    const dec = decOf(new PublicKey(r.mint));
    const netRaw = netOf(new PublicKey(r.mint)).now(new BN(r.raw)).toString();
    return { mint: r.mint, decimals: dec, raw: netRaw, grossRaw: r.raw, ui: uiAmount(netRaw, dec) };
  });
  // Fees owed travel in the same transfer as the principal; show what arrives net of the mint's transfer fee.
  const netFeeA = netOf(pool.mintA).now(quote.grossEstA.add(live.feeA)).sub(quote.estA);
  const netFeeB = netOf(pool.mintB).now(quote.grossEstB.add(live.feeB)).sub(quote.estB);
  // Only a mint that really withholds something from THIS withdrawal is called fee-bearing: a Token-2022 mint whose
  // fee is 0 bps (PYUSD) has a TransferFeeConfig but takes nothing, and must not be described as withholding.
  const withholds = (mint, gross) => { const n = netOf(mint); return !gross.isZero() && (n.now(gross).lt(gross) || n.worst(gross).lt(gross)); };
  const transferFeeXNow = withholds(pool.mintA, quote.grossEstA.add(live.feeA)), transferFeeYNow = withholds(pool.mintB, quote.grossEstB.add(live.feeB));
  const transferFee = transferFeeXNow || transferFeeYNow;
  return {
    transactions,
    preview: {
      protocol: "raydium-clmm",
      pool: pos.poolId.toBase58(),
      position: positionPk.toBase58(),
      positionNftMint: own.mint.toBase58(),
      owner: ownerPk.toBase58(),
      slippageBps: bps, slippageMode: "price",
      slippageBpsEffective: Number(quote.bandUnits) / Number(BAND_UNITS_PER_BPS), slippageNarrowed: quote.narrowed,
      slippageUpBps: Number(quote.bandUpUnits) / Number(BAND_UNITS_PER_BPS), slippageDownBps: Number(quote.bandDownUnits) / Number(BAND_UNITS_PER_BPS),
      // a side worth under 1% of the position may carry a zero minimum: it is not protected
      unprotectedX: minA.isZero() && quote.estA.gtn(0), unprotectedY: minB.isZero() && quote.estB.gtn(0),
      noMinimumX: minA.isZero() && quote.estA.gtn(0), noMinimumY: minB.isZero() && quote.estB.gtn(0),   // the shared copy's names
      hasLiquidity, bandSpansRange: false, floorBySelector: {},
      // the owner's own wrapped-SOL account is closed after the withdrawal: any wSOL already in it becomes SOL
      unwrapsWsol: !!(wsolAta && claimsToCollect),
      tokenXMint: pool.mintA.toBase58(), tokenYMint: pool.mintB.toBase58(),
      tokenXDecimals: decA, tokenYDecimals: decB,
      removingX: fmt(quote.estA, decA), removingY: fmt(quote.estB, decB),
      estimatedX: fmt(quote.estA, decA), estimatedY: fmt(quote.estB, decB),
      minimumX: fmt(minA, decA), minimumY: fmt(minB, decB),
      minimumXRaw: minA.toString(), minimumYRaw: minB.toString(),
      estimatedXRaw: quote.estA.toString(), estimatedYRaw: quote.estB.toString(),
      claimingFeeX: fmt(netFeeA, decA), claimingFeeY: fmt(netFeeB, decB),
      claimingFeeXRaw: netFeeA.toString(), claimingFeeYRaw: netFeeB.toString(),
      transferFee,
      transferFeeX: transferFeeXNow, transferFeeY: transferFeeYNow,
      grossEstimatedX: fmt(quote.grossEstA, decA), grossEstimatedY: fmt(quote.grossEstB, decB),
      grossEstimatedXRaw: quote.grossEstA.toString(), grossEstimatedYRaw: quote.grossEstB.toString(),
      rewards: rewardsPreview,
      willClosePosition: true,
      transactionCount: transactions.length,
      // The wSOL unwrap rides alone in the LAST transaction when the withdrawal splits in two: its index, else null.
      unwrapOnlyTxIndex: (wsolAta && claimsToCollect && transactions.length === 2) ? 1 : null,
      // Later transactions depend on the earlier ones (liquidity out before the position can close), so a
      // client may only pre-simulate the FIRST; the rest are checked just before they are signed.
      simulateUpFront: 1,
    },
  };
}
// A transaction's blockhash is valid ~300 slots; 400 leaves margin for slow signing and skipped slots.
const EPOCH_BOUNDARY_WINDOW_SLOTS = 400;
const NO_FEE = { now: (x) => x, worst: (x) => x };
// Per-mint { now, worst } gross -> net functions for Token-2022 mints that carry a TransferFeeConfig.
// Mints without one are absent from the map. A mint whose extension cannot be decoded, or an epoch that
// cannot be read, REFUSES: guessing "no fee" is exactly the revert this exists to prevent.
async function transferFeeNets(connection, byMint, wanted) {
  const out = new Map();
  let epoch = null, nearBoundary = true;
  for (const m of wanted) {
    const e = byMint.get(m.toBase58());
    if (!e || !e.acc || !e.acc.owner.equals(TOKEN_2022_PROGRAM) || e.acc.data.length <= 82) continue;
    let cfg;
    try { cfg = getTransferFeeConfig(unpackMint(m, e.acc, TOKEN_2022_PROGRAM)); }
    catch (err) { rethrowTimeout(err); throw new RescueError("BUILD_FAILED", "could not decode token mint " + m.toBase58() + " — use raydium.io"); }
    if (!cfg) continue;
    if (epoch === null) {
      let info;
      try { info = await connection.getEpochInfo("confirmed"); }
      catch (err) { rethrowTimeout(err); throw new RescueError("RPC_SCAN_FAILED", "could not read the current epoch for a transfer-fee token: " + (err.message || err)); }
      epoch = BigInt(info.epoch);
      // The next epoch's fee can only apply if the epoch ends while this transaction is still valid: a blockhash
      // lives ~150 blocks (~300 slots, more with skipped slots). Away from the boundary the current fee is the whole truth;
      // when the position in the epoch cannot be read, assume the boundary is close (the safe direction).
      const left = Number(info.slotsInEpoch) - Number(info.slotIndex);
      nearBoundary = !(Number.isFinite(left) && left > EPOCH_BOUNDARY_WINDOW_SLOTS);
    }
    const feeAt = (ep, x) => new BN(calculateEpochFee(cfg, ep, BigInt(x.toString())).toString());
    out.set(m.toBase58(), {
      now: (x) => x.sub(BN.min(x, feeAt(epoch, x))),
      worst: (x) => x.sub(BN.min(x, nearBoundary ? BN.max(feeAt(epoch, x), feeAt(epoch + 1n, x)) : feeAt(epoch, x))),
    });
  }
  return out;
}
function vaultOf(pool, side) { return side === "A" ? pool.vaultA : pool.vaultB; }

module.exports = {
  feeWithholdsAround, scanWalletRaydiumClmm, scanPoolRaydiumClmm, scanPositionRaydiumClmm,
  buildFullWithdrawalRaydiumClmm,
  verifyPositionOwnership, assertOnlyOwnerSigns, assertRaydiumInstructionShape, expectedAccounts, priceBandQuote,
  assertMinimumsMatchQuote, transferFeeNets, EPOCH_BOUNDARY_WINDOW_SLOTS, raydiumWithdrawFlags, BAND_UNITS_PER_BPS, parseSlippageBps, computeLive, positionPda, packTransactions,
  RAYDIUM_CLMM_PROGRAM_ID: CLMM_PROGRAM_ID_STR, CLMM_LOCK_AUTH_ID: CLMM_LOCK_AUTH.toBase58(),
  SLIPPAGE_DEFAULT_BPS, SLIPPAGE_MIN_BPS, SLIPPAGE_MAX_BPS,
};
