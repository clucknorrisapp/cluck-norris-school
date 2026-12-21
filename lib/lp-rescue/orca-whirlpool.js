// LP Rescue — Orca Whirlpools adapter (read-only wallet scan).
//
// Finds EVERY Whirlpool position a wallet owns, across all pools: position
// NFTs (legacy Token AND Token-2022) → position PDA → on-chain position +
// pool state → live token amounts from liquidity math. Unlike the engine's
// lib/orca-whirlpools.listPositions (which is deliberately scoped to one
// project token), this scan is unscoped — "I forgot where my LP is" is the
// whole use case. Orca's frontend is generally healthy, so v1 is detect +
// diagnose; withdrawal links out to Orca itself.
//
// Withdrawal (buildFullWithdrawalOrca, bottom of file): collect fees + rewards,
// remove 100% of the liquidity and close the position (burn the NFT, reclaim
// rent), all to the OWNER's own wallet, as UNSIGNED transactions only the owner
// signs. Nothing here ever signs or sends.
const {
  WhirlpoolContext,
  buildWhirlpoolClient,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  PriceMath,
  PoolUtil,
  PDAUtil,
  TickArrayUtil,
  collectFeesQuote,
  IGNORE_CACHE,
  NO_TOKEN_EXTENSION_CONTEXT,
  TokenExtensionUtil,
  collectRewardsQuote,
  decreaseLiquidityQuoteByLiquidityWithParamsUsingPriceSlippage,
} = require("@orca-so/whirlpools-sdk");
const { Percentage } = require("@orca-so/common-sdk");
const { DecimalUtil } = require("@orca-so/common-sdk");
const { PublicKey } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const rpc = require("../rpc");

// Same error type the Meteora adapter throws (lazy: meteora-dlmm is heavy and
// index.js already loads it; requiring it here keeps ONE RescueError class).
const { RescueError } = require("./meteora-dlmm");

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

function readonlyCtx(ownerPk) {
  const conn = rpc.connection("confirmed");
  const wallet = {
    publicKey: ownerPk,
    signTransaction: async () => { throw new Error("read-only"); },
    signAllTransactions: async () => { throw new Error("read-only"); },
  };
  // NOTE: .from(connection, wallet, fetcher?) — the 3rd arg is the account
  // FETCHER, not the program id (mainnet program id is the default). Passing
  // the program id there silently breaks every ctx.fetcher call.
  return WhirlpoolContext.from(conn, wallet);
}

// Orca's position lock (LockConfig PDA ["lock_config", position]). A locked
// position refuses decrease_liquidity and close_position on-chain (error 6059,
// OperationNotAllowedOnLockedPosition) — a Permanent lock is forever. Fees and
// rewards can still be collected, but that is not a withdrawal, so LP Rescue
// treats a locked position as not withdrawable instead of building a
// transaction that can only fail. Returns null when there is no lock.
function lockConfigPda(positionPk) {
  return PublicKey.findProgramAddressSync([Buffer.from("lock_config"), positionPk.toBuffer()], ORCA_WHIRLPOOL_PROGRAM_ID)[0];
}
async function getPositionLock(connection, positionPk) {
  const acc = await connection.getAccountInfo(lockConfigPda(positionPk), "confirmed");
  if (!acc || !acc.owner.equals(ORCA_WHIRLPOOL_PROGRAM_ID)) return null;
  // layout: 8 disc | position 32 | owner 32 | whirlpool 32 | locked_timestamp i64 | lock_type u8
  const lockType = acc.data.length > 112 ? acc.data[112] : 0;
  return { lockType: lockType === 0 ? "permanent" : "type-" + lockType };
}

// Single source of truth for the scan's action flags (unit-tested).
function orcaWithdrawFlags({ hasLiquidity, hasClaims, lock }) {
  const can = !lock && !!(hasLiquidity || hasClaims);
  return { withdrawable: can, canClose: can, locked: !!lock };
}

function uiFromBN(bn, decimals) {
  try { return DecimalUtil.fromBN(bn, decimals).toString(); } catch { return "0"; }
}

// Wallet-wide scan. Returns RescuePosition-shaped entries (protocol "orca-whirlpool").
async function scanWalletOrca(ownerAddress) {
  const ownerPk = new PublicKey(ownerAddress);
  const ctx = readonlyCtx(ownerPk);
  const client = buildWhirlpoolClient(ctx);

  const [legacy, t22] = await Promise.all([
    ctx.connection.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_PROGRAM }),
    ctx.connection.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_2022_PROGRAM }).catch(() => ({ value: [] })),
  ]);
  const nftMints = [];
  for (const { account } of [...legacy.value, ...t22.value]) {
    const info = account.data?.parsed?.info;
    const amt = info?.tokenAmount;
    if (info && amt && amt.decimals === 0 && amt.amount === "1") nftMints.push(info.mint);
  }

  const positions = [];
  const poolCache = new Map();
  for (const mint of nftMints) {
    let pda, pos, data;
    try {
      pda = PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, new PublicKey(mint)).publicKey;
      pos = await client.getPosition(pda, IGNORE_CACHE);
      data = pos.getData();
    } catch { continue; } // NFT is not an Orca position — expected for most NFTs
    const poolAddr = data.whirlpool.toBase58();
    let pool = poolCache.get(poolAddr);
    if (!pool) {
      try {
        const wp = await client.getPool(data.whirlpool, IGNORE_CACHE);
        const wd = wp.getData();
        const ta = wp.getTokenAInfo(), tb = wp.getTokenBInfo();
        pool = { wd, mintA: ta.mint.toBase58(), mintB: tb.mint.toBase58(), decA: ta.decimals, decB: tb.decimals };
        poolCache.set(poolAddr, pool);
      } catch { continue; }
    }
    // Live token amounts from liquidity + current/boundary sqrt prices.
    let amtA = "0", amtB = "0";
    try {
      const amounts = PoolUtil.getTokenAmountsFromLiquidity(
        data.liquidity,
        pool.wd.sqrtPrice,
        PriceMath.tickIndexToSqrtPriceX64(data.tickLowerIndex),
        PriceMath.tickIndexToSqrtPriceX64(data.tickUpperIndex),
        false
      );
      amtA = amounts.tokenA.toString(); amtB = amounts.tokenB.toString();
    } catch {}
    // Up-to-date uncollected fees (feeOwed on the account is a stale checkpoint).
    let rewardsOwed = [];
    let feeA = data.feeOwedA?.toString?.() ?? "0", feeB = data.feeOwedB?.toString?.() ?? "0";
    try {
      const ts = pool.wd.tickSpacing;
      const wpPk = data.whirlpool;
      const loPda = PDAUtil.getTickArrayFromTickIndex(data.tickLowerIndex, ts, wpPk, ORCA_WHIRLPOOL_PROGRAM_ID).publicKey;
      const hiPda = PDAUtil.getTickArrayFromTickIndex(data.tickUpperIndex, ts, wpPk, ORCA_WHIRLPOOL_PROGRAM_ID).publicKey;
      const [loArr, hiArr] = await Promise.all([
        ctx.fetcher.getTickArray(loPda, IGNORE_CACHE),
        ctx.fetcher.getTickArray(hiPda, IGNORE_CACHE),
      ]);
      const tickLower = TickArrayUtil.getTickFromArray(loArr, data.tickLowerIndex, ts);
      const tickUpper = TickArrayUtil.getTickFromArray(hiArr, data.tickUpperIndex, ts);
      const fq = collectFeesQuote({ whirlpool: pool.wd, position: data, tickLower, tickUpper, tokenExtensionCtx: NO_TOKEN_EXTENSION_CONTEXT });
      feeA = fq.feeOwedA.toString(); feeB = fq.feeOwedB.toString();
      try {
        const rq = collectRewardsQuote({ whirlpool: pool.wd, position: data, tickLower, tickUpper, tokenExtensionCtx: NO_TOKEN_EXTENSION_CONTEXT });
        rewardsOwed = (rq.rewardOwed || []).map((b, i) => ({ index: i, mint: pool.wd.rewardInfos[i]?.mint?.toBase58?.(), raw: (b || amounts_bn(0)).toString() }))
          .filter((r) => r.raw !== "0" && PoolUtil.isRewardInitialized(pool.wd.rewardInfos[r.index]));
      } catch {}
    } catch {}

    let lock = null;
    try { lock = await getPositionLock(ctx.connection, pda); } catch {} // unknown → builder re-checks and refuses on failure
    const hasLiquidity = amtA !== "0" || amtB !== "0" || String(data.liquidity) !== "0";
    const hasClaims = feeA !== "0" || feeB !== "0" || rewardsOwed.length > 0;
    const activeTick = pool.wd.tickCurrentIndex;
    const diagnostics = [
      "Position NFT found in the wallet",
      "Orca Whirlpool program recognizes the position",
      "Pool and balances read directly from the chain",
      hasLiquidity ? "Liquidity remains in the position" : "Position holds no liquidity",
    ];
    if (hasClaims) diagnostics.push("Uncollected fees or rewards remain");
    if (lock) diagnostics.push("Position is LOCKED by Orca's position lock (" + lock.lockType + ") — liquidity cannot be withdrawn and the position cannot be closed, by anyone, including LP Rescue. Fees and rewards can still be collected on orca.so");
    else if (hasLiquidity || hasClaims) diagnostics.push("LP Rescue can withdraw this position in-app: collect fees and rewards, remove 100% of the liquidity and close the position — your wallet signs every transaction (or manage it on orca.so)");
    else diagnostics.push("Nothing left to withdraw — closing the empty position reclaims its rent; manage it on orca.so");

    positions.push({
      protocol: "orca-whirlpool",
      poolAddress: poolAddr,
      positionAddress: pda.toBase58(),
      positionNftMint: mint,
      ownerAddress: ownerPk.toBase58(),
      tokenX: { mint: pool.mintA, decimals: pool.decA, rawAmount: amtA, uiAmount: uiFromBN(amounts_bn(amtA), pool.decA) },
      tokenY: { mint: pool.mintB, decimals: pool.decB, rawAmount: amtB, uiAmount: uiFromBN(amounts_bn(amtB), pool.decB) },
      lowerBinId: data.tickLowerIndex, upperBinId: data.tickUpperIndex,
      activeBinId: activeTick,
      inRange: data.tickLowerIndex <= activeTick && activeTick < data.tickUpperIndex,
      feeX: feeA, feeY: feeB,
      feeXUi: uiFromBN(amounts_bn(feeA), pool.decA), feeYUi: uiFromBN(amounts_bn(feeB), pool.decB),
      rewards: rewardsOwed,
      lockReleasePoint: 0,
      status: hasLiquidity || hasClaims ? "RECOVERABLE" : "EMPTY",
      // In-app recovery (buildFullWithdrawalOrca) exists for any position that
      // still holds liquidity, fees or rewards. manageUrl stays as the fallback.
      ...orcaWithdrawFlags({ hasLiquidity, hasClaims, lock }),
      manageUrl: "https://www.orca.so/portfolio",
      diagnostics,
    });
  }
  return positions;
}

// BN-ish from decimal string (amounts already stringified base units).
function amounts_bn(s) {
  const { BN } = require("@coral-xyz/anchor");
  try { return new BN(String(s)); } catch { return new BN(0); }
}

// Position-address mode: a pasted Whirlpool position address. The position NFT's holder is public chain
// data, so with no wallet given we scan its holder; with a wallet given the position must be that wallet's.
async function scanPositionOrca({ position, owner, pool }, deps = {}) {
  const positionPk = new PublicKey(String(position).trim());
  const connection = deps.connection || rpc.connection("confirmed");
  const fetcher = deps.fetcher || readonlyCtx(new PublicKey("11111111111111111111111111111111")).fetcher;
  const scanWallet = deps.scanWallet || scanWalletOrca;
  const data = await fetcher.getPosition(positionPk, IGNORE_CACHE);
  if (!data) return { success: true, mode: "position", positions: [], note: "Account exists but does not decode as an Orca Whirlpool position" };
  if (pool && String(pool).trim() && data.whirlpool.toBase58() !== String(pool).trim()) {
    return { success: true, mode: "position", positions: [], note: "That position belongs to pool " + data.whirlpool.toBase58() + ", not the pool supplied" };
  }
  let holder = owner ? String(owner).trim() : null;
  if (!holder) {
    let largest;
    try { largest = await connection.getTokenLargestAccounts(data.positionMint, "confirmed"); }
    catch (e) { throw new RescueError("RPC_SCAN_FAILED", "could not find the position NFT holder: " + (e.message || e)); }
    const acct = (largest.value || []).find((a) => String(a.amount) === "1");
    if (!acct) return { success: true, mode: "position", positions: [], note: "The position NFT has no holder — the position cannot be withdrawn" };
    let info;
    try { info = await connection.getParsedAccountInfo(acct.address, "confirmed"); }
    catch (e) { throw new RescueError("RPC_SCAN_FAILED", "could not read the position NFT holder: " + (e.message || e)); }
    holder = info?.value?.data?.parsed?.info?.owner || null;
    if (!holder) return { success: true, mode: "position", positions: [], note: "Could not determine the wallet holding this position's NFT" };
  }
  const all = await scanWallet(holder);
  const positions = all.filter((p) => p.positionAddress === positionPk.toBase58());
  const out = { success: true, mode: "position", protocol: "orca-whirlpool", positions };
  if (!positions.length) out.note = owner
    ? "That wallet does not hold this Orca position's NFT, so it cannot withdraw it"
    : "This Orca position's NFT is not held in a normal wallet token account — LP Rescue cannot list it";
  return out;
}

// Pool-mode: a pasted address that turned out to be an Orca Whirlpool.
// Returns pool facts (+ this wallet's positions in it, when a wallet is given).
async function scanPoolOrca(poolAddress, ownerAddress) {
  const ownerPkForCtx = new PublicKey(ownerAddress || "11111111111111111111111111111111");
  const ctx = readonlyCtx(ownerPkForCtx);
  const client = buildWhirlpoolClient(ctx);
  const wp = await client.getPool(new PublicKey(poolAddress), IGNORE_CACHE);
  const wd = wp.getData();
  const ta = wp.getTokenAInfo(), tb = wp.getTokenBInfo();
  const pool = {
    poolAddress: String(poolAddress),
    tokenX: ta.mint.toBase58(), tokenY: tb.mint.toBase58(),
    tokenXDecimals: ta.decimals, tokenYDecimals: tb.decimals,
    activeBinId: wd.tickCurrentIndex, binStep: wd.tickSpacing,
    programOwner: ORCA_WHIRLPOOL_PROGRAM_ID.toBase58(),
  };
  let positions = [];
  if (ownerAddress) {
    positions = (await scanWalletOrca(ownerAddress)).filter((p) => p.poolAddress === String(poolAddress));
  }
  return {
    success: true, poolFound: true, protocol: "orca-whirlpool",
    poolProtocolName: "ORCA WHIRLPOOLS",
    indexerVisibility: "indexed",   // Orca's app lists whirlpools normally
    pool, positions,
  };
}


// ---------------------------------------------------------------------------
// WITHDRAWAL — returns UNSIGNED transactions only the owner's wallet signs.
// ---------------------------------------------------------------------------

const SLIPPAGE_DEFAULT_BPS = 100;   // 1%
const SLIPPAGE_MIN_BPS = 1;         // 0.01% — never a zero-tolerance quote that reverts on a tick
const SLIPPAGE_MAX_BPS = 500;       // 5%
const ORCA_PROGRAM_ID_STR = ORCA_WHIRLPOOL_PROGRAM_ID.toBase58();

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
  catch { throw new RescueError("BAD_ADDRESS", what + " is not a valid Solana address"); }
}

// Pure guard: the ONLY signer any built transaction may require is the owner.
// Checks the instruction account metas (what the runtime will demand signatures
// for) and the fee payer.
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

// Live ownership check, independent of the SDK: the position account is owned
// by the Whirlpool program, and the position NFT (amount 1) sits in the
// OWNER's associated token account, under either token program.
async function verifyPositionOwnership(connection, positionPk, ownerPk, fetcher) {
  let acc;
  try { acc = await connection.getAccountInfo(positionPk, "confirmed"); }
  catch (e) { throw new RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
  if (!acc) throw new RescueError("POSITION_NOT_FOUND", "no account exists at the position address");
  if (acc.owner.toBase58() !== ORCA_PROGRAM_ID_STR) {
    throw new RescueError("NOT_ORCA_POSITION", "account is not an Orca Whirlpool position (owner program: " + acc.owner.toBase58() + ")");
  }
  const data = await fetcher.getPosition(positionPk, IGNORE_CACHE);
  if (!data) throw new RescueError("NOT_ORCA_POSITION", "account does not decode as a Whirlpool position");
  const mint = data.positionMint;
  // One mint-filtered read covers both token programs (legacy + Token-2022).
  let held = null;
  let res;
  try { res = await connection.getParsedTokenAccountsByOwner(ownerPk, { mint }, "confirmed"); }
  catch (e) { throw new RescueError("RPC_SCAN_FAILED", "could not read the owner's token accounts: " + (e.message || e)); }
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
    throw new RescueError("NOT_POSITION_OWNER", "connected wallet does not hold this position's NFT — it cannot withdraw it");
  }
  const ata = getAssociatedTokenAddressSync(mint, ownerPk, false, held.programId);
  if (!held.pubkey.equals(ata)) {
    throw new RescueError("NFT_NOT_IN_ATA", "the position NFT is not in the owner's associated token account — in-app withdrawal cannot sign for it; use orca.so");
  }
  return { data, mint, tokenAccount: held.pubkey };
}

// Pull the real min amounts out of the built decrease-liquidity instruction so
// the preview shows what the chain will enforce, not what we hoped we asked for.
function decodeDecreaseArgs(program, tx) {
  const out = [];
  for (const ix of tx.instructions) {
    if (ix.programId.toBase58() !== ORCA_PROGRAM_ID_STR) continue;
    let dec = null;
    try { dec = program.coder.instruction.decode(ix.data); } catch {}
    if (dec && /^decreaseLiquidity/.test(dec.name)) out.push(dec.data);
  }
  return out;
}


// The minimums on the BUILT instruction must be at least what the price-slippage quote says. A zero
// minimum is only legitimate where the quote itself is zero — i.e. the price band reaches a tick outside
// the position's range, where that token's share really is 0. Anything lower than the quote (and in
// particular zero where the quote is not) is refused: that is a withdrawal with no protection.
function assertMinimumsMatchQuote(quote, minA, minB) {
  if (minA.lt(quote.tokenMinA) || minB.lt(quote.tokenMinB)) {
    throw new RescueError("BUILD_FAILED", "minimum-out on the liquidity withdrawal is below the slippage quote — refusing");
  }
  if ((quote.tokenEstA.gtn(0) || quote.tokenEstB.gtn(0)) && minA.isZero() && minB.isZero()) {
    throw new RescueError("BUILD_FAILED", "zero minimum-out on the liquidity withdrawal — refusing");
  }
}

async function buildFullWithdrawalOrca({ position, owner, slippageBps, pool: poolHint }, deps = {}) {
  const ownerPk = pkOrThrow(owner, "owner address");
  const positionPk = pkOrThrow(position, "position address");
  const bps = parseSlippageBps(slippageBps);

  // The same RPC failover the scan uses; wSOL goes to the owner's ATA so no
  // ephemeral keypair is needed. allowPDAOwnerAddress stays false.
  const connection = deps.connection || rpc.connection("confirmed");
  const wallet = {
    publicKey: ownerPk,
    signTransaction: async () => { throw new Error("read-only"); },
    signAllTransactions: async () => { throw new Error("read-only"); },
  };
  const ctx = WhirlpoolContext.from(connection, wallet, undefined, undefined, {
    accountResolverOptions: { createWrappedSolAccountMethod: "ata", allowPDAOwnerAddress: false },
  });

  const own = await verifyPositionOwnership(connection, positionPk, ownerPk, deps.fetcher || ctx.fetcher);
  const pd = own.data;
  let lock;
  try { lock = await getPositionLock(connection, positionPk); }
  catch (e) { throw new RescueError("RPC_SCAN_FAILED", "could not check whether the position is locked: " + (e.message || e)); }
  if (lock) throw new RescueError("POSITION_LOCKED", "this position is locked by Orca's position lock (" + lock.lockType + ") — its liquidity cannot be withdrawn or the position closed");
  if (poolHint && String(poolHint).trim() && pd.whirlpool.toBase58() !== String(poolHint).trim()) {
    throw new RescueError("POOL_MISMATCH", "position belongs to pool " + pd.whirlpool.toBase58() + ", not the pool supplied");
  }

  const client = buildWhirlpoolClient(ctx);
  const pool = await client.getPool(pd.whirlpool, IGNORE_CACHE);
  const wd = pool.getData();
  const ta = pool.getTokenAInfo(), tb = pool.getTokenBInfo();

  // Preview quotes (same functions the SDK uses inside closePosition).
  const extCtx = await TokenExtensionUtil.buildTokenExtensionContext(ctx.fetcher, wd, IGNORE_CACHE);
  const slippage = Percentage.fromFraction(bps, 10000);
  // PRICE slippage (usePriceSlippage=true on closePosition): the minimums bound a +/-bps move of the
  // pool PRICE, taking the worst case across the band. A flat token-amount cut (the SDK default) gives an
  // in-range position almost no price tolerance — the split shifts faster than 1% per tick — and the
  // withdrawal reverts (TokenMinSubceeded, 6018) within a minute in a quiet pool.
  const quote = decreaseLiquidityQuoteByLiquidityWithParamsUsingPriceSlippage({
    liquidity: pd.liquidity, slippageTolerance: slippage, sqrtPrice: wd.sqrtPrice,
    tickCurrentIndex: wd.tickCurrentIndex, tickLowerIndex: pd.tickLowerIndex, tickUpperIndex: pd.tickUpperIndex,
    tokenExtensionCtx: extCtx,
  });
  let feeOwedA = amounts_bn(0), feeOwedB = amounts_bn(0), rewardsPreview = [];
  try {
    const ts = wd.tickSpacing;
    const loPda = PDAUtil.getTickArrayFromTickIndex(pd.tickLowerIndex, ts, pd.whirlpool, ORCA_WHIRLPOOL_PROGRAM_ID).publicKey;
    const hiPda = PDAUtil.getTickArrayFromTickIndex(pd.tickUpperIndex, ts, pd.whirlpool, ORCA_WHIRLPOOL_PROGRAM_ID).publicKey;
    const [loArr, hiArr] = await Promise.all([ctx.fetcher.getTickArray(loPda, IGNORE_CACHE), ctx.fetcher.getTickArray(hiPda, IGNORE_CACHE)]);
    const tickLower = TickArrayUtil.getTickFromArray(loArr, pd.tickLowerIndex, ts);
    const tickUpper = TickArrayUtil.getTickFromArray(hiArr, pd.tickUpperIndex, ts);
    const fq = collectFeesQuote({ whirlpool: wd, position: pd, tickLower, tickUpper, tokenExtensionCtx: extCtx });
    feeOwedA = fq.feeOwedA; feeOwedB = fq.feeOwedB;
    const rq = collectRewardsQuote({ whirlpool: wd, position: pd, tickLower, tickUpper, tokenExtensionCtx: extCtx });
    for (let i = 0; i < wd.rewardInfos.length; i++) {
      const info = wd.rewardInfos[i];
      const owed = rq.rewardOwed[i];
      if (owed && !owed.isZero() && PoolUtil.isRewardInitialized(info)) {
        let dec = 0;
        try { dec = extCtx.rewardTokenMintsWithProgram[i].decimals; } catch {}
        rewardsPreview.push({ mint: info.mint.toBase58(), decimals: dec, raw: owed.toString(), ui: uiFromBN(owed, dec) });
      }
    }
  } catch (e) {
    throw new RescueError("QUOTE_FAILED", "could not quote fees and rewards for this position: " + (e.message || e));
  }

  // destination = owner, position authority = owner, payer = owner.
  const builders = await pool.closePosition(positionPk, slippage, ownerPk, ownerPk, ownerPk, true);
  const transactions = [];
  const decoded = [];
  for (const b of builders) {
    const { transaction, signers } = await b.build({ maxSupportedTransactionVersion: "legacy" });
    if ((signers || []).some((s) => s && s.secretKey)) {
      throw new RescueError("EXTRA_SIGNER", "the built close transaction needs an ephemeral signer — refusing (owner-only signing)");
    }
    transaction.feePayer = ownerPk;
    assertOnlyOwnerSigns(transaction, ownerPk);
    for (const a of decodeDecreaseArgs(ctx.program, transaction)) decoded.push(a);
    transactions.push(transaction);
  }
  if (!transactions.length) throw new RescueError("NOTHING_TO_DO", "no transactions were produced for this position");

  // Slippage protection must be on the instruction, never 0 when value is there.
  let minA = quote.tokenMinA, minB = quote.tokenMinB;
  if (pd.liquidity.gtn(0)) {
    if (decoded.length !== 1) throw new RescueError("BUILD_FAILED", "expected exactly one decrease-liquidity instruction, found " + decoded.length);
    const d = decoded[0];
    if (!d.liquidityAmount.eq(pd.liquidity)) throw new RescueError("BUILD_FAILED", "decrease-liquidity amount is not 100% of the position — refusing");
    minA = d.tokenMinA; minB = d.tokenMinB;
    assertMinimumsMatchQuote(quote, minA, minB);
  }

  const fmt = (bn, dec) => uiFromBN(bn, dec);
  return {
    transactions,
    preview: {
      protocol: "orca-whirlpool",
      pool: pd.whirlpool.toBase58(),
      position: positionPk.toBase58(),
      positionNftMint: own.mint.toBase58(),
      owner: ownerPk.toBase58(),
      slippageBps: bps, slippageMode: "price",
      tokenXMint: ta.mint.toBase58(), tokenYMint: tb.mint.toBase58(),
      tokenXDecimals: ta.decimals, tokenYDecimals: tb.decimals,
      removingX: fmt(quote.tokenEstA, ta.decimals), removingY: fmt(quote.tokenEstB, tb.decimals),
      estimatedX: fmt(quote.tokenEstA, ta.decimals), estimatedY: fmt(quote.tokenEstB, tb.decimals),
      minimumX: fmt(minA, ta.decimals), minimumY: fmt(minB, tb.decimals),
      minimumXRaw: minA.toString(), minimumYRaw: minB.toString(),
      estimatedXRaw: quote.tokenEstA.toString(), estimatedYRaw: quote.tokenEstB.toString(),
      claimingFeeX: fmt(feeOwedA, ta.decimals), claimingFeeY: fmt(feeOwedB, tb.decimals),
      claimingFeeXRaw: feeOwedA.toString(), claimingFeeYRaw: feeOwedB.toString(),
      rewards: rewardsPreview,
      willClosePosition: true,
      transactionCount: transactions.length,
      // Later transactions depend on the earlier ones (liquidity out before the position can close), so a
      // client may only pre-simulate the FIRST; the rest are checked just before they are signed.
      simulateUpFront: 1,
    },
  };
}

module.exports = {
  scanWalletOrca, scanPoolOrca, scanPositionOrca, assertMinimumsMatchQuote,
  buildFullWithdrawalOrca,
  verifyPositionOwnership, assertOnlyOwnerSigns, getPositionLock, orcaWithdrawFlags, parseSlippageBps, decodeDecreaseArgs,
  ORCA_PROGRAM_ID: ORCA_PROGRAM_ID_STR,
  SLIPPAGE_DEFAULT_BPS, SLIPPAGE_MIN_BPS, SLIPPAGE_MAX_BPS,
};

