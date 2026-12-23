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
  ParsablePosition,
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
const { checkDeadline, rethrowTimeout } = require("./guard"); // a timed-out scan stops issuing reads; every catch passes SCAN_TIMEOUT on

// Same error type the Meteora adapter throws (lazy: meteora-dlmm is heavy and
// index.js already loads it; requiring it here keeps ONE RescueError class).
const { RescueError } = require("./meteora-dlmm");
// The owner's destination token accounts: read and checked (delegate, close authority, owner, frozen) before paying in.
const destChecks = require("./destinations");

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA_PROGRAM_STR = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET_STR = "ComputeBudget111111111111111111111111111111";
// Documented caps on what a built transaction may ask of the compute-budget program (the priority fee is paid by the owner).
const MAX_COMPUTE_UNIT_LIMIT = 1400000;                    // the runtime maximum
const MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS = 1000000n;     // 1 lamport per compute unit: <= 1.4M lamports (0.0014 SOL) at the unit cap
const MEMO_STRS = new Set(["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"]);
const WSOL_MINT_PK = new PublicKey("So11111111111111111111111111111111111111112");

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

// Single source of truth for the scan's action flags (unit-tested). It applies the SAME rules the
// builder enforces, so the scan never offers an in-app action the builder will then refuse:
//   locked                -> not withdrawable (on-chain refusal)
//   lock read failed      -> unknown, not withdrawable (builder refuses RPC_SCAN_FAILED); retry
//   NFT not in owner's ATA-> not withdrawable in-app (builder refuses NFT_NOT_IN_ATA)
//   nothing left but the open position -> CLOSE-ONLY (close_position, reclaim rent)
function orcaWithdrawFlags({ hasLiquidity, hasClaims, lock, lockUnknown = false, nftInAta = true, claimsKnown = true }) {
  const blocked = !!lock || !!lockUnknown || !nftInAta;
  const hasValue = !!(hasLiquidity || hasClaims);
  const can = !blocked && !(!hasValue && !claimsKnown);
  return {
    withdrawable: can,
    canClose: can,
    // an open position with nothing in it: the only action is closing it (fees read unknown -> not claimed empty)
    closeOnly: can && !hasValue && claimsKnown,
    // no liquidity and the fee/reward read failed: we cannot say it is empty, and nothing is offered until it is read
    claimsUnknown: !hasValue && !claimsKnown,
    locked: !!lock,
    lockUnknown: !!lockUnknown,
    nftNotInAta: !nftInAta,
  };
}

// One short retry on a transient RPC error (429 / timeout); a persistent error is reported, never swallowed.
async function withRetry(fn, delayMs = 300, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { rethrowTimeout(e); last = e; if (i < tries - 1 && delayMs) await new Promise((r) => setTimeout(r, delayMs * (i + 1))); }
  }
  throw last;
}

// Read + decode a position account straight from the connection. NEVER via ctx.fetcher.getPosition: the SDK's
// SimpleAccountFetcher catches every RPC error and returns null, which a scan would read as "not an Orca NFT".
// connection.getAccountInfo THROWS on an RPC error and returns null only when the account does not exist.
// Returns the decoded position, or null when the account is missing, not owned by the Whirlpool program, or
// does not decode as a position (all of which are successful reads of "not an Orca position").
async function readPositionAccount(connection, pda) {
  const info = await connection.getAccountInfo(pda, "confirmed");
  if (!info) return null;
  if (!info.owner || !info.owner.equals(ORCA_WHIRLPOOL_PROGRAM_ID)) return null;
  return ParsablePosition.parse(pda, info) || null;
}

function uiFromBN(bn, decimals) {
  try { return DecimalUtil.fromBN(bn, decimals).toString(); } catch (_t) { rethrowTimeout(_t); return "0"; }
}

// Wallet-wide scan. Returns RescuePosition-shaped entries (protocol "orca-whirlpool").
// A READ that fails is never treated as "not an Orca position": a position whose account or pool could not
// be read after retries makes the whole scan throw RPC_SCAN_FAILED (the dispatcher reports it per protocol).
// Only a successful read that finds no position account means "this NFT is not an Orca position".
async function scanWalletOrca(ownerAddress, deps = {}) {
  const ownerPk = new PublicKey(ownerAddress);
  const ctx = deps.ctx || readonlyCtx(ownerPk);
  const client = deps.client || buildWhirlpoolClient(ctx);
  const delay = deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs;
  const retry = (fn) => withRetry(fn, delay);

  let legacy, t22;
  try {
    [legacy, t22] = await Promise.all([
      retry(() => ctx.connection.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_PROGRAM })),
      retry(() => ctx.connection.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_2022_PROGRAM })),
    ]);
  } catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not list the wallet's token accounts: " + (e.message || e)); }
  const nfts = [];
  for (const { pubkey, account } of [...legacy.value, ...t22.value]) {
    const info = account.data?.parsed?.info;
    const amt = info?.tokenAmount;
    if (info && amt && amt.decimals === 0 && amt.amount === "1") nfts.push({ mint: info.mint, tokenAccount: pubkey, programId: account.owner });
  }

  const positions = [];
  const poolCache = new Map();
  let readFailures = 0, firstFailure = null;
  for (const { mint, tokenAccount, programId } of nfts) {
    checkDeadline();
    let pda, data;
    try {
      pda = PDAUtil.getPosition(ORCA_WHIRLPOOL_PROGRAM_ID, new PublicKey(mint)).publicKey;
      data = await retry(() => readPositionAccount(ctx.connection, pda));
    } catch (e) { rethrowTimeout(e); readFailures++; firstFailure = firstFailure || e; continue; }   // READ failed — not "not Orca"
    if (!data) continue; // the read succeeded and there is no Whirlpool position account: not an Orca NFT (expected for most NFTs)
    const poolAddr = data.whirlpool.toBase58();
    let pool = poolCache.get(poolAddr);
    if (!pool) {
      try {
        const wp = await retry(() => client.getPool(data.whirlpool, IGNORE_CACHE));
        const wd = wp.getData();
        const ta = wp.getTokenAInfo(), tb = wp.getTokenBInfo();
        pool = { wd, mintA: ta.mint.toBase58(), mintB: tb.mint.toBase58(), decA: ta.decimals, decB: tb.decimals };
        poolCache.set(poolAddr, pool);
      } catch (e) { rethrowTimeout(e); readFailures++; firstFailure = firstFailure || e; continue; }
    }
    // The NFT must sit in the owner's ASSOCIATED token account for the SDK-built transactions to sign for it.
    let nftInAta = false;
    try { nftInAta = getAssociatedTokenAddressSync(new PublicKey(mint), ownerPk, false, programId).equals(new PublicKey(tokenAccount)); } catch (_t) { rethrowTimeout(_t);}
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
    } catch (_t) { rethrowTimeout(_t);}
    // Up-to-date uncollected fees (feeOwed on the account is a stale checkpoint).
    let rewardsOwed = [], claimsKnown = false;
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
        claimsKnown = true;
      } catch (_t) { rethrowTimeout(_t);}
    } catch (_t) { rethrowTimeout(_t);}

    let lock = null, lockUnknown = false;
    try { lock = await retry(() => getPositionLock(ctx.connection, pda)); } catch (_t) { rethrowTimeout(_t); lockUnknown = true; } // unknown → NOT withdrawable (the builder refuses RPC_SCAN_FAILED too)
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
    const flags = orcaWithdrawFlags({ hasLiquidity, hasClaims, lock, lockUnknown, nftInAta, claimsKnown });
    const feesUnread = flags.claimsUnknown;
    if (lockUnknown) diagnostics.push("Could not check whether this position is locked (the network read failed) — withdrawal is held back until it can be checked. Scan again in a moment; this does not mean anything is wrong");
    else if (!lock && !nftInAta) diagnostics.push("The position NFT is not in your wallet's main (associated) token account for it, so in-app withdrawal cannot sign for it. Move the NFT to the main token account, or manage it on orca.so");
    if (lock) diagnostics.push("Position is LOCKED by Orca's position lock (" + lock.lockType + ") — liquidity cannot be withdrawn and the position cannot be closed, by anyone, including LP Rescue. Fees and rewards can still be collected on orca.so");
    else if (lockUnknown || !nftInAta) { /* explained above */ }
    else if (feesUnread) diagnostics.push("Couldn't read this position's fees and rewards (the network read failed), so it can't be called empty. Scan again — nothing is offered for it until the read succeeds. This does not mean anything is wrong");
    else if (flags.closeOnly) diagnostics.push("Nothing left to withdraw, but the empty position is still open — LP Rescue can close it (owner-only) to reclaim its rent (a few thousandths of a SOL); or close it on orca.so");
    else if (hasLiquidity || hasClaims) diagnostics.push("LP Rescue can withdraw this position in-app: collect fees and rewards, remove 100% of the liquidity and close the position — your wallet signs every transaction (or manage it on orca.so)");
    else diagnostics.push("Nothing left to withdraw — closing the empty position reclaims its rent; manage it on orca.so");

    positions.push({
      protocol: "orca-whirlpool",
      poolAddress: poolAddr,
      positionAddress: pda.toBase58(),
      positionNftMint: mint,
      positionNftTokenAccount: new PublicKey(tokenAccount).toBase58(),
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
      // A locked position can be neither withdrawn nor closed by anyone; an unreadable lock is "scan incomplete".
      status: lock ? "LOCKED" : lockUnknown ? "RPC_ERROR" : hasLiquidity || hasClaims ? "RECOVERABLE" : (feesUnread ? "RPC_ERROR" : "EMPTY"),
      // In-app recovery (buildFullWithdrawalOrca) exists for any position that
      // still holds liquidity, fees or rewards. manageUrl stays as the fallback.
      ...flags,
      manageUrl: "https://www.orca.so/portfolio",
      diagnostics,
    });
  }
  if (readFailures) {
    throw new RescueError("RPC_SCAN_FAILED", readFailures + " position read" + (readFailures > 1 ? "s" : "") + " failed during the wallet scan (" + ((firstFailure && firstFailure.message) || firstFailure) + ") — the list would be incomplete, so no result is shown. Try again in a moment");
  }
  return positions;
}

// BN-ish from decimal string (amounts already stringified base units).
function amounts_bn(s) {
  const { BN } = require("@coral-xyz/anchor");
  try { return new BN(String(s)); } catch (_t) { rethrowTimeout(_t); return new BN(0); }
}

// Position-address mode: a pasted Whirlpool position address. The position NFT's holder is public chain
// data, so with no wallet given we scan its holder; with a wallet given the position must be that wallet's.
async function scanPositionOrca({ position, owner, pool }, deps = {}) {
  const positionPk = new PublicKey(String(position).trim());
  const connection = deps.connection || rpc.connection("confirmed");
  const scanWallet = deps.scanWallet || scanWalletOrca;
  let data;
  try { data = await withRetry(() => readPositionAccount(connection, positionPk), deps.retryDelayMs === undefined ? 300 : deps.retryDelayMs); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
  if (!data) return { success: true, mode: "position", positions: [], note: "Account exists but does not decode as an Orca Whirlpool position" };
  if (pool && String(pool).trim() && data.whirlpool.toBase58() !== String(pool).trim()) {
    return { success: true, mode: "position", positions: [], note: "That position belongs to pool " + data.whirlpool.toBase58() + ", not the pool supplied" };
  }
  let holder = owner ? String(owner).trim() : null;
  if (!holder) {
    let largest;
    try { largest = await connection.getTokenLargestAccounts(data.positionMint, "confirmed"); }
    catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not find the position NFT holder: " + (e.message || e)); }
    const acct = (largest.value || []).find((a) => String(a.amount) === "1");
    if (!acct) return { success: true, mode: "position", positions: [], note: "The position NFT has no holder — the position cannot be withdrawn" };
    let info;
    try { info = await connection.getParsedAccountInfo(acct.address, "confirmed"); }
    catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position NFT holder: " + (e.message || e)); }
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
    indexerVisibility: "unknown",   // no probe of the Orca app's index exists yet: say unknown, never "indexed"
    pool, positions,
  };
}


// ---------------------------------------------------------------------------
// WITHDRAWAL — returns UNSIGNED transactions only the owner's wallet signs.
// ---------------------------------------------------------------------------

const SLIPPAGE_DEFAULT_BPS = 100;   // 1%
const SLIPPAGE_MIN_BPS = 1;         // 0.01% — never a zero-tolerance quote that reverts on a tick
const SLIPPAGE_MAX_BPS = 500;       // 5%
// The values the page's selector offers; the preview reports which of them leave a floor at THIS pool price.
const SELECTOR_BPS = [50, 100, 200];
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
  catch (_t) { rethrowTimeout(_t); throw new RescueError("BAD_ADDRESS", what + " is not a valid Solana address"); }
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
async function verifyPositionOwnership(connection, positionPk, ownerPk) {
  let acc;
  try { acc = await connection.getAccountInfo(positionPk, "confirmed"); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
  if (!acc) throw new RescueError("POSITION_NOT_FOUND", "no account exists at the position address");
  if (acc.owner.toBase58() !== ORCA_PROGRAM_ID_STR) {
    throw new RescueError("NOT_ORCA_POSITION", "account is not an Orca Whirlpool position (owner program: " + acc.owner.toBase58() + ")");
  }
  const data = ParsablePosition.parse(positionPk, acc);
  if (!data) throw new RescueError("NOT_ORCA_POSITION", "account does not decode as a Whirlpool position");
  const mint = data.positionMint;
  // One mint-filtered read covers both token programs (legacy + Token-2022).
  let held = null;
  let res;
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
    throw new RescueError("NOT_POSITION_OWNER", "connected wallet does not hold this position's NFT — it cannot withdraw it");
  }
  const ata = getAssociatedTokenAddressSync(mint, ownerPk, false, held.programId);
  if (!held.pubkey.equals(ata)) {
    throw new RescueError("NFT_NOT_IN_ATA", "the position NFT is not in the owner's associated token account — in-app withdrawal cannot sign for it; use orca.so");
  }
  return { data, mint, tokenAccount: held.pubkey, nftProgram: held.programId };
}

// Pull the real min amounts out of the built decrease-liquidity instruction so
// the preview shows what the chain will enforce, not what we hoped we asked for.
function decodeDecreaseArgs(program, tx) {
  const out = [];
  for (const ix of tx.instructions) {
    if (ix.programId.toBase58() !== ORCA_PROGRAM_ID_STR) continue;
    let dec = null;
    try { dec = program.coder.instruction.decode(ix.data); } catch (_t) { rethrowTimeout(_t);}
    if (dec && /^decreaseLiquidity/.test(dec.name)) out.push(dec.data);
  }
  return out;
}


// What the built transactions may contain from the Whirlpool program, decoded from the instruction bytes (not
// from what we asked the SDK for): decrease-liquidity of exactly the position's liquidity (none at all when it
// is 0), fee/reward collection whose destination token accounts are the owner's own ATAs, and exactly ONE
// close with the owner as receiver. Any other Whirlpool instruction, or any other authority / position, is
// refused. Pure: takes the program coder and the transactions, never touches the network.
// IDL names are camelCase on ctx.program and snake_case on the raw IDL; compare them normalised.
const NORM = (n) => String(n).replace(/_/g, "").toLowerCase();
function inspectBuiltInstructions(program, transactions, { ownerPk, positionPk, liquidity, mintA, mintB, rewardMints = [] }) {
  const owner = ownerPk.toBase58();
  const idlByName = new Map(program.idl.instructions.map((i) => [NORM(i.name), i]));
  // legacy-program ATA of the owner -> its mint
  const legacyOk = new Map([mintA, mintB, ...rewardMints].map((m) => [getAssociatedTokenAddressSync(m, ownerPk, false, TOKEN_PROGRAM).toBase58(), m]));
  const fail = (m) => { throw new RescueError("BUILD_FAILED", m + " — refusing. Nothing was submitted"); };
  // destinations: every owner token account a decrease / collect pays into (or an ATA instruction creates): address -> mint
  const out = { decreases: [], collects: 0, closes: 0, closesWsol: false, destinations: new Map() };
  // Every non-Whirlpool instruction must be one of a short list of shapes, each tied to the OWNER's own accounts.
  // Anything else (a System transfer, an approve, a set-authority, a foreign program) is refused.
  const knownMints = new Map([mintA, mintB, WSOL_MINT_PK, ...rewardMints].map((m) => [m.toBase58(), m]));
  const wsolAtas = new Set([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((p) => getAssociatedTokenAddressSync(WSOL_MINT_PK, ownerPk, false, p).toBase58()));
  const checkOtherInstruction = (ix) => {
    const prog = ix.programId.toBase58(), k = ix.keys, d = ix.data;
    if (MEMO_STRS.has(prog)) return;
    if (prog === COMPUTE_BUDGET_STR) {
      // Only SetComputeUnitLimit (2, u32) and SetComputeUnitPrice (3, u64 micro-lamports), each within a cap: a built
      // transaction may not carry an unbounded priority fee, a heap request or anything else of this program.
      if (d.length === 5 && d[0] === 2 && d.readUInt32LE(1) <= MAX_COMPUTE_UNIT_LIMIT) return;
      if (d.length === 9 && d[0] === 3 && d.readBigUInt64LE(1) <= MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS) return;
      fail("the built transaction has a compute-budget instruction outside the allowed shapes (unit limit up to " + MAX_COMPUTE_UNIT_LIMIT + ", unit price up to " + MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS + " micro-lamports)");
    }
    if (prog === ATA_PROGRAM_STR) {
      // create / create-idempotent: [payer, ata, wallet, mint, system, token program]
      if (!(d.length === 0 || (d.length === 1 && (d[0] === 0 || d[0] === 1))) || k.length < 6) fail("unexpected associated-token instruction");
      if (!k[0].pubkey.equals(ownerPk) || !k[2].pubkey.equals(ownerPk)) fail("associated-token account would be created for, or paid by, someone other than the owner");
      const mint = knownMints.get(k[3].pubkey.toBase58());
      if (!mint) fail("associated-token account is for a token this withdrawal does not involve");
      if (!k[5].pubkey.equals(TOKEN_PROGRAM) && !k[5].pubkey.equals(TOKEN_2022_PROGRAM)) fail("associated-token instruction names an unexpected token program");
      if (!getAssociatedTokenAddressSync(mint, ownerPk, false, k[5].pubkey).equals(k[1].pubkey)) fail("associated-token account is not the owner's");
      out.destinations.set(k[1].pubkey.toBase58(), mint);
      return;
    }
    if (prog === TOKEN_PROGRAM.toBase58() || prog === TOKEN_2022_PROGRAM.toBase58()) {
      // SyncNative (17) on, or CloseAccount (9) of, the owner's own wrapped-SOL account — rent and balance to the owner.
      if (d.length === 1 && d[0] === 17 && k.length >= 1) { if (!wsolAtas.has(k[0].pubkey.toBase58())) fail("sync-native is not on the owner's wrapped-SOL account"); return; }
      if (d.length === 1 && d[0] === 9 && k.length >= 3) {
        if (!wsolAtas.has(k[0].pubkey.toBase58()) || !k[1].pubkey.equals(ownerPk) || !k[2].pubkey.equals(ownerPk)) fail("a token account close is not the owner's wrapped-SOL account paid to the owner");
        out.closesWsol = true;
        return;
      }
      fail("the built transaction has a token instruction this tool does not use");
    }
    fail("the built transaction has an instruction from a program this tool does not use (" + prog + ")");
  };
  // Destination token accounts of a decrease / collect must be the owner's ATA for that mint.
  const checkDest = (name, acct, isV2, d) => {
    const dest = acct[NORM(d)];
    if (!dest) fail(name + " has no " + d);
    let ok;
    if (isV2) {
      const mintKey = d === "token_owner_account_a" ? "token_mint_a" : d === "token_owner_account_b" ? "token_mint_b" : "reward_mint";
      const progKey = d === "token_owner_account_a" ? "token_program_a" : d === "token_owner_account_b" ? "token_program_b" : "reward_token_program";
      const mintPk = acct[NORM(mintKey)], progPk = acct[NORM(progKey)];
      ok = mintPk && progPk && getAssociatedTokenAddressSync(mintPk, ownerPk, false, progPk).equals(dest);
      if (ok) out.destinations.set(dest.toBase58(), mintPk);
    } else {
      ok = legacyOk.has(dest.toBase58());
      if (ok) out.destinations.set(dest.toBase58(), legacyOk.get(dest.toBase58()));
    }
    if (!ok) fail(name + " would pay " + d.replace(/_/g, " ") + " to an account that is not the owner's");
  };
  for (const tx of transactions) {
    for (const ix of tx.instructions) {
      if (ix.programId.toBase58() !== ORCA_PROGRAM_ID_STR) { checkOtherInstruction(ix); continue; }
      let dec = null;
      try { dec = program.coder.instruction.decode(ix.data); } catch (_t) { rethrowTimeout(_t);}
      if (!dec) fail("the built transaction has an unrecognised Whirlpool instruction");
      const idl = idlByName.get(NORM(dec.name));
      if (!idl) fail("the built transaction has an unrecognised Whirlpool instruction (" + dec.name + ")");
      const acct = {}; idl.accounts.forEach((a, i) => { if (ix.keys[i]) acct[NORM(a.name)] = ix.keys[i].pubkey; });
      const is = (k, v) => acct[NORM(k)] && acct[NORM(k)].toBase58() === v.toBase58();
      if (/^updateFeesAndRewards$/.test(dec.name)) { if (!is("position", positionPk)) fail("fee refresh is for a different position"); continue; }
      if (!is("position", positionPk)) fail(dec.name + " is for a different position");
      if (!is("position_authority", ownerPk)) fail(dec.name + " is not authorised by the owner");
      if (/^decreaseLiquidity/.test(dec.name)) {
        // The liquidity itself is paid to these two accounts: they must be the owner's, like fees and rewards.
        const v2 = /V2$/.test(dec.name);
        checkDest(dec.name, acct, v2, "token_owner_account_a"); checkDest(dec.name, acct, v2, "token_owner_account_b");
        out.decreases.push(dec.data); continue;
      }
      if (/^collect(Fees|Reward)/.test(dec.name)) {
        out.collects++;
        const isV2 = /V2$/.test(dec.name);
        const dests = dec.name.startsWith("collectFees") ? ["token_owner_account_a", "token_owner_account_b"] : ["reward_owner_account"];
        for (const d of dests) checkDest(dec.name, acct, isV2, d);
        continue;
      }
      if (/^closePosition(WithTokenExtensions)?$/.test(dec.name)) {
        if (!is("receiver", ownerPk)) fail("the position's rent would go to someone other than the owner");
        out.closes++; continue;
      }
      fail("the built transaction has a Whirlpool instruction this tool does not use (" + dec.name + ")");
    }
  }
  if (out.closes !== 1) fail("expected exactly one close-position instruction, found " + out.closes);
  const liq = liquidity;
  if (liq.gtn(0)) {
    if (out.decreases.length !== 1) fail("expected exactly one decrease-liquidity instruction, found " + out.decreases.length);
    if (!out.decreases[0].liquidityAmount.eq(liq)) fail("decrease-liquidity amount is not 100% of the position");
  } else if (out.decreases.some((d) => d.liquidityAmount.gtn(0))) fail("the position holds no liquidity but a decrease-liquidity was built");
  void owner;
  return out;
}

// Quote the withdrawal from the EXACT pool data a built instruction was derived from. The SDK's
// closePosition() re-reads the pool and builds from that newer price, so the comparison quote must come from
// pool.getData() AFTER closePosition returns — never from an earlier read, or a busy pool refuses a healthy
// withdrawal because the price moved between our read and the SDK's.
function quoteForPoolData({ poolData, liquidity, tickLowerIndex, tickUpperIndex, slippage, extCtx }) {
  return decreaseLiquidityQuoteByLiquidityWithParamsUsingPriceSlippage({
    liquidity, slippageTolerance: slippage, sqrtPrice: poolData.sqrtPrice,
    tickCurrentIndex: poolData.tickCurrentIndex, tickLowerIndex, tickUpperIndex,
    tokenExtensionCtx: extCtx,
  });
}

// True when the +/- price band reaches (or passes) BOTH edges of the position's range. Then each token's
// share is genuinely 0 at one end of the band, so BOTH minimums are legitimately 0 (narrow ranges).
function bandSpansRange(poolData, tickLowerIndex, tickUpperIndex, slippage) {
  const { lowerBound: [lo], upperBound: [hi] } = PriceMath.getSlippageBoundForSqrtPrice(poolData.sqrtPrice, slippage);
  return lo.lte(PriceMath.tickIndexToSqrtPriceX64(tickLowerIndex)) && hi.gte(PriceMath.tickIndexToSqrtPriceX64(tickUpperIndex));
}

// The minimums on the BUILT instruction must be at least what the price-slippage quote (for the SAME pool
// price) says. A zero minimum is only legitimate where the quote itself is zero — i.e. the price band reaches
// a tick outside the position's range, where that token's share really is 0. Both zero is allowed only when
// the band genuinely spans the whole range (opts.bandSpansRange); anything else lower than the quote is
// refused: that is a withdrawal with no protection.
function assertMinimumsMatchQuote(quote, minA, minB, opts = {}) {
  if (minA.lt(quote.tokenMinA) || minB.lt(quote.tokenMinB)) {
    throw new RescueError("BUILD_FAILED", "the withdrawal's minimum-out is below the safe minimum for the pool price it was built at — refusing. Rebuild it; nothing was submitted");
  }
  if ((quote.tokenEstA.gtn(0) || quote.tokenEstB.gtn(0)) && minA.isZero() && minB.isZero() && !opts.bandSpansRange) {
    throw new RescueError("BUILD_FAILED", "zero minimum-out on the liquidity withdrawal although the price band does not span your range — refusing");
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

  const own = await verifyPositionOwnership(connection, positionPk, ownerPk);
  const pd = own.data;
  let lock;
  try { lock = await getPositionLock(connection, positionPk); }
  catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not check whether the position is locked: " + (e.message || e)); }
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
  // (This early quote is only a fallback for an empty position. For a withdrawal the guard and the preview
  // are re-quoted below from the pool data the SDK actually built from.)
  let quote = quoteForPoolData({ poolData: wd, liquidity: pd.liquidity, tickLowerIndex: pd.tickLowerIndex, tickUpperIndex: pd.tickUpperIndex, slippage, extCtx });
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
        try { dec = extCtx.rewardTokenMintsWithProgram[i].decimals; } catch (_t) { rethrowTimeout(_t);}
        rewardsPreview.push({ mint: info.mint.toBase58(), decimals: dec, raw: owed.toString(), ui: uiFromBN(owed, dec) });
      }
    }
  } catch (e) { rethrowTimeout(e);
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
    transactions.push(transaction);
  }
  if (!transactions.length) throw new RescueError("NOTHING_TO_DO", "no transactions were produced for this position");
  // Decode what was ACTUALLY built (also for a close-only position, so "nothing left except rent" is tied to what is signed).
  const inspected = inspectBuiltInstructions(ctx.program, transactions, {
    ownerPk, positionPk, liquidity: pd.liquidity, mintA: ta.mint, mintB: tb.mint,
    rewardMints: wd.rewardInfos.filter((r) => PoolUtil.isRewardInitialized(r)).map((r) => r.mint),
  });
  decoded.push(...inspected.decreases);
  // Every owner account the built transactions pay into (liquidity, fees, rewards): refuse one that another address can
  // drain (a live delegate) or close, or that the owner no longer owns / that is frozen.
  await destChecks.readAndAssertDestinations(connection, [...inspected.destinations].map(([address, mint]) => ({ address, mint })), ownerPk);

  // Slippage protection must be on the instruction, never 0 when value is there.
  let minA = quote.tokenMinA, minB = quote.tokenMinB, spans = false;
  const floorBySelector = {};
  if (pd.liquidity.gtn(0)) {
    if (decoded.length !== 1) throw new RescueError("BUILD_FAILED", "expected exactly one decrease-liquidity instruction, found " + decoded.length);
    const d = decoded[0];
    if (!d.liquidityAmount.eq(pd.liquidity)) throw new RescueError("BUILD_FAILED", "decrease-liquidity amount is not 100% of the position — refusing");
    minA = d.tokenMinA; minB = d.tokenMinB;
    // The SDK refreshed the pool inside closePosition() and built from THAT price. Compare like with like:
    // re-quote from the pool data it used (pool.getData() now), not from the earlier read.
    const usedPool = pool.getData();
    let usedExt;
    try { usedExt = await TokenExtensionUtil.buildTokenExtensionContext(ctx.fetcher, usedPool, IGNORE_CACHE); }
    catch (e) { rethrowTimeout(e); throw new RescueError("QUOTE_FAILED", "could not read the pool's token settings: " + (e.message || e)); }
    quote = quoteForPoolData({ poolData: usedPool, liquidity: d.liquidityAmount, tickLowerIndex: pd.tickLowerIndex, tickUpperIndex: pd.tickUpperIndex, slippage, extCtx: usedExt });
    spans = bandSpansRange(usedPool, pd.tickLowerIndex, pd.tickUpperIndex, slippage);
    for (const v of SELECTOR_BPS) floorBySelector[v] = !bandSpansRange(usedPool, pd.tickLowerIndex, pd.tickUpperIndex, Percentage.fromFraction(v, 10000));
    assertMinimumsMatchQuote(quote, minA, minB, { bandSpansRange: spans });
  }
  const hasLiq = pd.liquidity.gtn(0);
  const noMinX = hasLiq && minA.isZero() && quote.tokenEstA.gtn(0);
  const noMinY = hasLiq && minB.isZero() && quote.tokenEstB.gtn(0);
  const closeOnly = !hasLiq && feeOwedA.isZero() && feeOwedB.isZero() && rewardsPreview.length === 0;

  // What closing returns: the lamports of the accounts the close empties — the position account, the NFT's token
  // account and, for a Token-2022 position NFT, its mint (closePositionWithTokenExtensions closes it too). null when unreadable.
  let rentLamports = null;
  try {
    const keys = [positionPk, own.tokenAccount];
    if (own.nftProgram && own.nftProgram.equals(TOKEN_2022_PROGRAM)) keys.push(own.mint);
    const infos = await connection.getMultipleAccountsInfo(keys, "confirmed");
    if (infos.length === keys.length && infos.every((a) => a && Number.isFinite(a.lamports))) rentLamports = infos.reduce((n, a) => n + a.lamports, 0);
  } catch (_t) { rethrowTimeout(_t); rentLamports = null; }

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
      closeOnly, hasLiquidity: hasLiq, rentLamports,
      // the owner's own wrapped-SOL account is closed by the built transactions: any wSOL already in it becomes SOL
      unwrapsWsol: inspected.closesWsol === true,
      // A token with value in the estimate but a minimum of 0 has NO floor at the edge of the range; both zero
      // means the +/- price band is wider than the position's whole range.
      noMinimumX: noMinX, noMinimumY: noMinY, bandSpansRange: spans, floorBySelector,
      transactionCount: transactions.length,
      // Later transactions depend on the earlier ones (liquidity out before the position can close), so a
      // client may only pre-simulate the FIRST; the rest are checked just before they are signed.
      simulateUpFront: 1,
    },
  };
}

module.exports = {
  scanWalletOrca, scanPoolOrca, scanPositionOrca, assertMinimumsMatchQuote, quoteForPoolData, bandSpansRange, withRetry, readPositionAccount,
  buildFullWithdrawalOrca, inspectBuiltInstructions, SELECTOR_BPS,
  verifyPositionOwnership, assertOnlyOwnerSigns, getPositionLock, orcaWithdrawFlags, parseSlippageBps, decodeDecreaseArgs,
  ORCA_PROGRAM_ID: ORCA_PROGRAM_ID_STR,
  SLIPPAGE_DEFAULT_BPS, SLIPPAGE_MIN_BPS, SLIPPAGE_MAX_BPS,
};

