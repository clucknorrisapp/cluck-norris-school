// LP Rescue — Meteora DAMM v2 adapter tests. No network: every chain read goes to a stub connection built from
// synthetic accounts, and the synthetic accounts are cross-checked against the SDK's own account coder.
// Run: node scripts/lp-rescue-damm-test.cjs
"use strict";
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const vm = require("vm");
const { PublicKey, Keypair, Transaction, TransactionInstruction, SystemProgram, Connection, SYSVAR_CLOCK_PUBKEY } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createTransferCheckedInstruction, createTransferInstruction } = require("@solana/spl-token");
const BN = require("bn.js");
const S = require("@meteora-ag/cp-amm-sdk");

const damm = require("../lib/lp-rescue/meteora-damm-v2");
const dest = require("../lib/lp-rescue/destinations");
const ray = require("../lib/lp-rescue/raydium-clmm");
const orca = require("../lib/lp-rescue/orca-whirlpool");
const meteora = require("../lib/lp-rescue/meteora-dlmm");
const lp = require("../lib/lp-rescue");
const rpc = require("../lib/rpc");

const DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const DAMM_PK = new PublicKey(DAMM);
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN22 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const MIN_SQRT = 4295048016n, MAX_SQRT = 79226673521066979257578248091n, Q64 = 1n << 64n;
const U64 = (1n << 64n) - 1n, U128 = (1n << 128n) - 1n;
const NOW = 1800000000n, SLOT = 300000000n;
const L1 = 1000000000n << 64n;     // ~1e9 raw of each side at price 1

let pass = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log("ok  " + name); }
  catch (e) { console.error("FAIL " + name + "\n  " + (e.stack || e)); process.exitCode = 1; }
}
async function rejectsWith(code, fn, re) {
  try { await fn(); } catch (e) {
    assert.strictEqual(e.code, code, "expected " + code + ", got " + e.code + ": " + e.message);
    if (re) assert(re.test(e.message), "message " + JSON.stringify(e.message) + " does not match " + re);
    return e;
  }
  assert.fail("expected " + code + " but nothing was thrown");
}
const kp = () => Keypair.generate().publicKey;
const owner = kp(), stranger = kp(), attacker = kp();
const cpSdk = new S.CpAmm(new Connection("http://127.0.0.1:9"));   // never contacted: builders and coder only

// ---------------- synthetic accounts at the program's byte offsets ----------------
const DISC = { position: Buffer.from("aabc8fe47a40f7d0", "hex"), pool: Buffer.from("f19a6d0411b16dbc", "hex"), vesting: Buffer.from("6495428a5fc880f1", "hex") };
const w64 = (b, o, v) => b.writeBigUInt64LE(BigInt(v), o);
const w128 = (b, o, v) => { v = BigInt(v); w64(b, o, v & U64); w64(b, o + 8, v >> 64n); };
const w256 = (b, o, v) => { v = BigInt(v); w128(b, o, v & U128); w128(b, o + 16, v >> 128n); };
const wpk = (b, o, k) => new PublicKey(k).toBuffer().copy(b, o);
function innerAt(b, o, v) {
  if (!v) return;
  w64(b, o, v.cliffPoint || 0); w64(b, o + 8, v.periodFrequency || 0);
  w128(b, o + 16, v.cliffUnlockLiquidity || 0); w128(b, o + 32, v.liquidityPerPeriod || 0); w128(b, o + 48, v.totalReleasedLiquidity || 0);
  b.writeUInt16LE(Number(v.numberOfPeriod || 0), o + 64);
}
function positionData(p) {
  const b = Buffer.alloc(408); DISC.position.copy(b, 0);
  wpk(b, 8, p.pool); wpk(b, 40, p.nftMint);
  w256(b, 72, p.feeACk || 0); w256(b, 104, p.feeBCk || 0); w64(b, 136, p.feeAPending || 0); w64(b, 144, p.feeBPending || 0);
  w128(b, 152, p.unlocked || 0); w128(b, 168, p.vested || 0); w128(b, 184, p.permanent || 0);
  (p.rewards || []).forEach((r, i) => { w256(b, 216 + 48 * i, r.checkpoint || 0); w64(b, 216 + 48 * i + 32, r.pending || 0); });
  innerAt(b, 312, p.inner);
  return b;
}
function poolData(p) {
  const b = Buffer.alloc(1112); DISC.pool.copy(b, 0);
  wpk(b, 168, p.mintA); wpk(b, 200, p.mintB); wpk(b, 232, p.vaultA); wpk(b, 264, p.vaultB);
  w128(b, 360, p.liquidity); w128(b, 424, p.sqrtMin); w128(b, 440, p.sqrtMax); w128(b, 456, p.sqrtPrice);
  w64(b, 472, p.activationPoint || 0); b[480] = p.activationType; b[481] = p.poolStatus || 0;
  b[482] = p.tokenAFlag; b[483] = p.tokenBFlag; b[484] = p.collectFeeMode; b[485] = p.poolType || 0;
  w256(b, 488, p.feeAPerLiquidity || 0); w256(b, 520, p.feeBPerLiquidity || 0);
  w64(b, 680, p.tokenAAmount || 0); w64(b, 688, p.tokenBAmount || 0);
  (p.rewards || []).forEach((r, i) => {
    if (!r) return;
    const o = 728 + 192 * i;
    b[o] = 1; b[o + 1] = r.tokenFlag || 0; wpk(b, o + 16, r.mint); wpk(b, o + 48, r.vault);
    w64(b, o + 120, r.durationEnd || 0); w128(b, o + 128, r.rate || 0); w256(b, o + 144, r.rps || 0); w64(b, o + 176, r.lastUpdate || 0);
  });
  return b;
}
function vestingData(position, inner) { const b = Buffer.alloc(184); DISC.vesting.copy(b, 0); wpk(b, 8, position); innerAt(b, 40, inner); return b; }
function mintData(decimals) { const b = Buffer.alloc(82); b[44] = decimals; b[45] = 1; return b; }
// Token-2022 mint with a TransferFeeConfig: older fee in force now (epoch 500), newer from epoch 501.
function feeMintData(decimals, bps, newerBps = bps, maxFee = 2n ** 63n) {
  const b = Buffer.alloc(166 + 4 + 108);
  b[44] = decimals; b[45] = 1; b[165] = 1;
  b.writeUInt16LE(1, 166); b.writeUInt16LE(108, 168);
  let o = 170 + 64 + 8;
  b.writeBigUInt64LE(0n, o); b.writeBigUInt64LE(maxFee, o + 8); b.writeUInt16LE(bps, o + 16); o += 18;
  b.writeBigUInt64LE(501n, o); b.writeBigUInt64LE(maxFee, o + 8); b.writeUInt16LE(newerBps, o + 16);
  return b;
}
// Token-2022 mint with a TransferHook extension naming a live hook program.
function hookMintData(decimals, hookProgram) {
  const b = Buffer.alloc(166 + 4 + 64);
  b[44] = decimals; b[45] = 1; b[165] = 1;
  b.writeUInt16LE(14, 166); b.writeUInt16LE(64, 168); wpk(b, 170 + 32, hookProgram);
  return b;
}
function tokenAccountData(mint, holder, amount, { delegate = null, state = 1 } = {}) {
  const b = Buffer.alloc(165); wpk(b, 0, mint); wpk(b, 32, holder); w64(b, 64, amount);
  if (delegate) { b.writeUInt32LE(1, 72); wpk(b, 76, delegate); }
  b[108] = state; return b;
}
function clockData(slot, unix) { const b = Buffer.alloc(40); w64(b, 0, slot); b.writeBigInt64LE(BigInt(unix), 32); return b; }
// The Rent sysvar as mainnet holds it now (read 2026-12-21): 2575 lamports per byte-year, threshold 1.0, burn 50%.
function rentData(lpby = 2575n, threshold = 1) { const b = Buffer.alloc(17); b.writeBigUInt64LE(lpby, 0); b.writeDoubleLE(threshold, 8); b[16] = 50; return b; }
const SYSVAR_OWNER = new PublicKey("Sysvar1111111111111111111111111111111111111");
// A Token-2022 mint carrying the given extensions (type -> value length), zero-filled values.
function extMintData(decimals, exts) {
  const b = Buffer.alloc(166 + exts.reduce((n, [, l]) => n + 4 + l, 0)); b[44] = decimals; b[45] = 1; b[165] = 1;
  let o = 166; for (const [t, l] of exts) { b.writeUInt16LE(t, o); b.writeUInt16LE(l, o + 2); o += 4 + l; }
  return b;
}

// A stub chain. `nfts` are the Token-2022 NFT accounts per holder (what getParsedTokenAccountsByOwner returns).
function chain() {
  const accounts = new Map(), nfts = [], calls = {}, fail = new Set();
  const put = (k, o, data, lamports = 1000000) => { accounts.set(new PublicKey(k).toBase58(), { owner: new PublicKey(o), data, lamports, executable: false }); };
  const get = (k) => accounts.get(new PublicKey(k).toBase58()) || null;
  const hit = (m) => { calls[m] = (calls[m] || 0) + 1; if (fail.has(m)) throw new Error(m + ": 503 Service Unavailable"); };
  const parsed = (n) => ({ pubkey: n.account, account: { owner: TOKEN22, lamports: get(n.account).lamports, data: { parsed: { info: {
    mint: n.mint.toBase58(), owner: n.holder.toBase58(), tokenAmount: { amount: "1", decimals: 0 },
    state: n.frozen ? "frozen" : "initialized", ...(n.delegate ? { delegate: n.delegate.toBase58() } : {}) } } } } });
  const connection = {
    async getAccountInfo(k) { hit("getAccountInfo"); return get(k); },
    async getMultipleAccountsInfo(ks) { hit("getMultipleAccountsInfo"); return ks.map(get); },
    async getParsedTokenAccountsByOwner(o, f) {
      hit("getParsedTokenAccountsByOwner");
      if (f.programId) { assert(f.programId.equals(TOKEN22), "the wallet scan lists Token-2022 accounts"); return { value: nfts.filter((n) => n.holder.equals(o)).map(parsed) }; }
      assert(f.mint, "filtered by program or mint");
      return { value: nfts.filter((n) => n.holder.equals(o) && n.mint.equals(f.mint)).map(parsed) };
    },
    async getTokenAccountsByOwner(o, f) {
      hit("getTokenAccountsByOwner");
      return { value: nfts.filter((n) => n.holder.equals(o) && n.mint.equals(f.mint)).map((n) => ({ pubkey: n.account, account: get(n.account) })) };
    },
    async getTokenLargestAccounts(m) { hit("getTokenLargestAccounts"); return { value: nfts.filter((n) => n.mint.equals(m)).map((n) => ({ address: n.account.toBase58(), amount: "1" })) }; },
    async getEpochInfo() { hit("getEpochInfo"); return { epoch: 500, slotIndex: 1000, slotsInEpoch: 432000 }; },
    async getProgramAccounts(prog, cfg) {
      hit("getProgramAccounts");
      assert(prog.equals(DAMM_PK), "only the cp-amm program is scanned");
      const f = cfg.filters;
      assert(f.length === 2 && f[0].dataSize === 184 && f[1].memcmp.offset === 8, "a FILTERED scan: vesting size + position memcmp");
      const want = f[1].memcmp.bytes;
      return [...accounts.entries()].filter(([, a]) => a.owner.equals(DAMM_PK) && a.data.length === 184 && new PublicKey(a.data.subarray(8, 40)).toBase58() === want)
        .map(([k, a]) => ({ pubkey: new PublicKey(k), account: a }));
    },
  };
  return { accounts, nfts, calls, fail, put, get, connection, deps: { connection, retryDelayMs: 0 } };
}

// One position in one pool, on `c` (a new chain unless given). Options cover every state the adapter branches on.
function world(o = {}) {
  const c = o.chain || chain();
  const {
    holder = owner, nftInPda = true, frozen = false, delegate = null, holderProgram = null, fundOwner = true,
    unlocked = L1, vested = 0n, permanent = 0n, inner = null, externals = [],
    feeAPending = 0n, feeBPending = 0n,
    aFee = null, bFee = null, aHook = false, aWrongProgram = false,
    collectFeeMode = 1, activationType = 1, activationPoint = 0n,
    sqrtPrice = Q64, sqrtMin = MIN_SQRT, sqrtMax = MAX_SQRT, poolLiquidity = L1 * 10n,
    tokenAAmount = 0n, tokenBAmount = 0n,
    reward = null,   // { pending, vaultFrozen, tokenFlag, rate }
    poolKey = kp(),
  } = o;
  const mintA = o.mintA || kp();
  const mintB = o.mintB || (bFee ? kp() : WSOL);
  const nftMint = kp();
  const positionPk = damm.positionPda(nftMint);
  const vaultA = kp(), vaultB = kp();
  const flagA = aFee || aHook ? 1 : 0, flagB = bFee ? 1 : 0;
  // mints
  c.put(nftMint, TOKEN22, mintData(0), 2500000);
  if (aFee) c.put(mintA, TOKEN22, feeMintData(6, aFee.bps, aFee.newerBps === undefined ? aFee.bps : aFee.newerBps));
  else if (aHook) c.put(mintA, TOKEN22, hookMintData(6, kp()));
  else c.put(mintA, aWrongProgram ? TOKEN22 : TOKEN, mintData(6));
  if (bFee) c.put(mintB, TOKEN22, feeMintData(9, bFee.bps, bFee.newerBps === undefined ? bFee.bps : bFee.newerBps));
  else c.put(mintB, TOKEN, mintData(9));
  // reward
  let rewardMint = null, rewardVault = null;
  const poolRewards = [null, null], posRewards = [{}, {}];
  if (reward) {
    rewardMint = reward.mint || kp(); rewardVault = kp();
    if (!c.get(rewardMint)) c.put(rewardMint, TOKEN, mintData(6));
    c.put(rewardVault, TOKEN, tokenAccountData(rewardMint, kp(), 10n ** 12n, { state: reward.vaultFrozen ? 2 : 1 }));
    poolRewards[0] = { mint: rewardMint, vault: rewardVault, tokenFlag: 0, rate: reward.rate || 0n, durationEnd: NOW + 1000n, lastUpdate: NOW };
    posRewards[0] = { pending: reward.pending || 0n };
  }
  // pool + position
  const pool = { mintA, mintB, vaultA, vaultB, liquidity: poolLiquidity, sqrtMin, sqrtMax, sqrtPrice, activationPoint, activationType,
    tokenAFlag: flagA, tokenBFlag: flagB, collectFeeMode, tokenAAmount, tokenBAmount, rewards: poolRewards };
  c.put(poolKey, DAMM_PK, poolData(pool), 9000000);
  const pos = { pool: poolKey, nftMint, unlocked, vested, permanent, inner, feeAPending, feeBPending, rewards: posRewards };
  c.put(positionPk, DAMM_PK, positionData(pos), 3730000);
  // external vesting accounts
  const vestingKeys = externals.map((v) => { const k = kp(); c.put(k, DAMM_PK, vestingData(positionPk, v), 2171520); return k; });
  // NFT token account and its holder
  const nftAccount = nftInPda ? damm.positionNftAccountPda(nftMint) : getAssociatedTokenAddressSync(nftMint, holder, true, TOKEN22);
  c.put(nftAccount, TOKEN22, tokenAccountData(nftMint, holder, 1n, { delegate, state: frozen ? 2 : 1 }), 2074080);
  c.nfts.push({ account: nftAccount, mint: nftMint, holder, frozen, delegate });
  if (holderProgram) c.put(holder, holderProgram, Buffer.alloc(64));
  else if (fundOwner && !c.get(holder)) c.put(holder, SystemProgram.programId, Buffer.alloc(0), 5000000000);
  if (!c.get(SYSVAR_CLOCK_PUBKEY)) c.put(SYSVAR_CLOCK_PUBKEY, new PublicKey("Sysvar1111111111111111111111111111111111111"), clockData(SLOT, NOW));
  if (!o.noRent && !c.get(dest.RENT_SYSVAR)) c.put(dest.RENT_SYSVAR, SYSVAR_OWNER, rentData(), 1009200);
  return { ...c, chain: c, nftMint, positionPk, poolKey, mintA, mintB, vaultA, vaultB, nftAccount, vestingKeys, rewardMint, rewardVault, pool, pos, holder };
}
const build = (w, extra = {}) => damm.buildFullWithdrawalDammV2({ position: w.positionPk.toBase58(), owner: (extra.owner || owner).toBase58(), pool: extra.pool, slippageBps: extra.slippageBps }, w.deps);
const ixKind = (ix) => {
  const p = ix.programId.toBase58();
  if (p === DAMM) { const h = Buffer.from(ix.data.subarray(0, 8)).toString("hex"); return Object.entries(damm.IX_DISCRIMINATORS).find(([, v]) => v === h)?.[0] || "damm?"; }
  if (p === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL") return "ata";
  if (p === TOKEN.toBase58() && ix.data[0] === 9) return "unwrap";
  return p;
};
const kinds = (txs) => txs.map((tx) => tx.instructions.map(ixKind));
const find = (txs, kind) => { for (const tx of txs) for (const ix of tx.instructions) if (ixKind(ix) === kind) return ix; return null; };
const cloneTxs = (txs) => txs.map((tx) => {
  const c = new Transaction(); c.feePayer = tx.feePayer; c.recentBlockhash = tx.recentBlockhash;
  tx.instructions.forEach((ix) => c.add(new TransactionInstruction({ programId: ix.programId, data: Buffer.from(ix.data), keys: ix.keys.map((k) => ({ ...k })) })));
  return c;
});
const sdkPos = (w) => cpSdk._program.coder.accounts.decode("position", w.get(w.positionPk).data);
const sdkPool = (w) => cpSdk._program.coder.accounts.decode("pool", w.get(w.poolKey).data);
const leBig = (arr) => BigInt(new BN(Buffer.from(arr).reverse()).toString());
const ui = (raw, dec) => { const s = String(raw).padStart(dec + 1, "0"); const f = s.slice(-dec).replace(/0+$/, ""); return s.slice(0, -dec) + (f ? "." + f : ""); };

(async () => {
  // ======================= layouts, PDAs, discriminators =======================
  await t("decoders: synthetic position / pool / vesting decode the same through the SDK's account coder (every field the adapter reads)", () => {
    const w = world({ unlocked: 123n << 64n, vested: 45n << 64n, permanent: 6n << 64n, feeAPending: 77n, feeBPending: 88n,
      inner: { cliffPoint: 10n, periodFrequency: 3n, cliffUnlockLiquidity: 5n, liquidityPerPeriod: 7n, totalReleasedLiquidity: 2n, numberOfPeriod: 9 },
      reward: { pending: 999n }, externals: [{ cliffPoint: 1n, periodFrequency: 2n, cliffUnlockLiquidity: 3n, liquidityPerPeriod: 4n, totalReleasedLiquidity: 0n, numberOfPeriod: 5 }],
      sqrtPrice: Q64 * 3n, sqrtMin: Q64, sqrtMax: Q64 * 9n, collectFeeMode: 0, activationType: 0, activationPoint: 77n, tokenAAmount: 1234n, tokenBAmount: 5678n, bFee: { bps: 50 } });
    const mine = damm.decodePosition(w.get(w.positionPk).data), sp = sdkPos(w);
    assert(mine.pool.equals(sp.pool) && mine.nftMint.equals(sp.nftMint));
    for (const [a, b] of [[mine.unlocked, sp.unlockedLiquidity], [mine.vested, sp.vestedLiquidity], [mine.permanent, sp.permanentLockedLiquidity], [mine.feeAPending, sp.feeAPending], [mine.feeBPending, sp.feeBPending],
      [mine.rewards[0].pending, sp.rewardInfos[0].rewardPendings], [mine.inner.cliffPoint, sp.innerVesting.cliffPoint], [mine.inner.periodFrequency, sp.innerVesting.periodFrequency],
      [mine.inner.cliffUnlockLiquidity, sp.innerVesting.cliffUnlockLiquidity], [mine.inner.liquidityPerPeriod, sp.innerVesting.liquidityPerPeriod],
      [mine.inner.totalReleasedLiquidity, sp.innerVesting.totalReleasedLiquidity], [mine.inner.numberOfPeriod, sp.innerVesting.numberOfPeriod]]) assert.strictEqual(String(a), String(b));
    assert.strictEqual(mine.feeACheckpoint, leBig(sp.feeAPerTokenCheckpoint));
    const mp = damm.decodePool(w.get(w.poolKey).data), pp = sdkPool(w);
    assert(mp.tokenAMint.equals(pp.tokenAMint) && mp.tokenBMint.equals(pp.tokenBMint) && mp.tokenAVault.equals(pp.tokenAVault) && mp.tokenBVault.equals(pp.tokenBVault));
    for (const [a, b] of [[mp.liquidity, pp.liquidity], [mp.sqrtMin, pp.sqrtMinPrice], [mp.sqrtMax, pp.sqrtMaxPrice], [mp.sqrtPrice, pp.sqrtPrice], [mp.activationPoint, pp.activationPoint],
      [mp.activationType, pp.activationType], [mp.tokenAFlag, pp.tokenAFlag], [mp.tokenBFlag, pp.tokenBFlag], [mp.collectFeeMode, pp.collectFeeMode], [mp.tokenAAmount, pp.tokenAAmount], [mp.tokenBAmount, pp.tokenBAmount],
      [mp.rewards[0].rewardDurationEnd, pp.rewardInfos[0].rewardDurationEnd], [mp.rewards[0].lastUpdateTime, pp.rewardInfos[0].lastUpdateTime]]) assert.strictEqual(String(a), String(b));
    assert(mp.rewards[0].initialized === (pp.rewardInfos[0].initialized !== 0) && mp.rewards[0].mint.equals(pp.rewardInfos[0].mint) && mp.rewards[0].vault.equals(pp.rewardInfos[0].vault));
    assert(!mp.rewards[1].initialized && pp.rewardInfos[1].initialized === 0);
    const vk = w.vestingKeys[0], mv = damm.decodeVesting(w.get(vk).data), sv = cpSdk._program.coder.accounts.decode("vesting", w.get(vk).data);
    assert(mv.position.equals(sv.position) && String(mv.inner.liquidityPerPeriod) === String(sv.innerVesting.liquidityPerPeriod) && String(mv.inner.numberOfPeriod) === String(sv.innerVesting.numberOfPeriod));
  });

  await t("decoders are self-validating: wrong size, wrong discriminator, impossible flags or prices are refused", () => {
    const w = world();
    const pd = w.get(w.positionPk).data, pl = w.get(w.poolKey).data;
    assert.strictEqual(damm.decodePosition(pd.subarray(0, 407)), null);
    assert.strictEqual(damm.decodePosition(Buffer.concat([pd, Buffer.alloc(1)])), null);
    const bad = Buffer.from(pd); bad[0] ^= 1; assert.strictEqual(damm.decodePosition(bad), null);
    assert.strictEqual(damm.decodePosition(pl), null, "a pool is not a position");
    const flag = Buffer.from(pl); flag[482] = 2; assert.strictEqual(damm.decodePool(flag), null);
    const mode = Buffer.from(pl); mode[484] = 3; assert.strictEqual(damm.decodePool(mode), null);
    const act = Buffer.from(pl); act[480] = 2; assert.strictEqual(damm.decodePool(act), null);
    const price = Buffer.from(pl); w128(price, 456, MAX_SQRT + 1n); assert.strictEqual(damm.decodePool(price), null, "price outside the pool's own range");
    const comp = Buffer.from(price); comp[484] = 2; assert(damm.decodePool(comp), "a compounding pool carries no price range to check");
  });

  await t("PDAs, program constants and discriminators match the SDK and the IDL", () => {
    const m = kp();
    assert(damm.positionPda(m).equals(S.derivePositionAddress(m)));
    assert(damm.positionNftAccountPda(m).equals(S.derivePositionNftAccount(m)));
    assert.strictEqual(damm.POOL_AUTHORITY_ID, S.derivePoolAuthority().toBase58());
    assert.strictEqual(damm.POOL_AUTHORITY_ID, "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC");
    assert.strictEqual(damm.EVENT_AUTHORITY_ID, "3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet");
    assert.strictEqual(damm.DAMM_V2_PROGRAM_ID, DAMM); assert.strictEqual(S.CpAmmIdl.address, DAMM);
    const accD = Object.fromEntries(S.CpAmmIdl.accounts.map((a) => [a.name, Buffer.from(a.discriminator).toString("hex")]));
    assert.strictEqual(accD.Position, DISC.position.toString("hex")); assert.strictEqual(accD.Pool, DISC.pool.toString("hex")); assert.strictEqual(accD.Vesting, DISC.vesting.toString("hex"));
    const ixD = Object.fromEntries(S.CpAmmIdl.instructions.map((i) => [i.name, Buffer.from(i.discriminator).toString("hex")]));
    assert.deepStrictEqual(damm.IX_DISCRIMINATORS, { claimPositionFee: ixD.claim_position_fee, removeAllLiquidity: ixD.remove_all_liquidity, claimReward: ixD.claim_reward, refreshVesting: ixD.refresh_vesting, closePosition: ixD.close_position });
    assert.deepStrictEqual(damm.ACCOUNT_SIZES, { position: 408, pool: 1112, vesting: 184 });
    assert.strictEqual(damm.PROTOCOL, "meteora-damm-v2");
  });

  // ======================= math vs the SDK =======================
  await t("amounts: concentrated and compounding match the SDK's liquidity-delta helpers (rounding down)", () => {
    for (const [sp, smin, smax, L] of [[Q64, MIN_SQRT, MAX_SQRT, L1], [Q64 * 3n, Q64, Q64 * 9n, 12345n << 70n], [Q64 / 7n, Q64 / 100n, Q64, 987654321n << 64n], [Q64 * 9n, Q64, Q64 * 9n, L1]]) {
      const pool = { collectFeeMode: 1, sqrtPrice: sp, sqrtMin: smin, sqrtMax: smax };
      const a = damm.amountsFor(L, pool);
      const sa = S.getAmountAFromLiquidityDelta(new BN(String(sp)), new BN(String(smax)), new BN(String(L)), S.Rounding.Down, S.CollectFeeMode.OnlyB);
      const sb = S.getAmountBFromLiquidityDelta(new BN(String(smin)), new BN(String(sp)), new BN(String(L)), S.Rounding.Down, S.CollectFeeMode.OnlyB);
      assert.strictEqual(a.a.toString(), sa.toString(), "A at sp " + sp); assert.strictEqual(a.b.toString(), sb.toString(), "B at sp " + sp);
    }
    const cpool = { collectFeeMode: 2, liquidity: 10n ** 30n, tokenAAmount: 5n * 10n ** 12n, tokenBAmount: 7n * 10n ** 9n };
    const L = 3n * 10n ** 28n, c = damm.amountsFor(L, cpool);
    assert.strictEqual(c.a.toString(), S.getAmountAFromLiquidityDeltaForCompoundingLiquidity(new BN(String(L)), new BN(String(cpool.tokenAAmount)), new BN(String(cpool.liquidity)), S.Rounding.Down).toString());
    assert.strictEqual(c.b.toString(), S.getAmountBFromLiquidityDeltaForCompoundingLiquidity(new BN(String(L)), new BN(String(cpool.tokenBAmount)), new BN(String(cpool.liquidity)), S.Rounding.Down).toString());
    assert.deepStrictEqual(damm.amountsFor(0n, cpool), { a: 0n, b: 0n });
  });

  await t("unclaimed fees and rewards match the SDK (getUnClaimLpFee / getUserRewardPending)", () => {
    const w = world({ unlocked: 5n << 64n, vested: 2n << 64n, permanent: 3n << 64n, feeAPending: 1000n, feeBPending: 2000n, reward: { pending: 500n } });
    // move the pool's fee accumulators and reward clock past the position's checkpoints
    const pl = Buffer.from(w.get(w.poolKey).data);
    w256(pl, 488, 12345n << 64n); w256(pl, 520, 777n << 64n);
    const o = 728; w128(pl, o + 128, 1000000000n << 64n); w64(pl, o + 176, NOW - 100n); w64(pl, o + 120, NOW + 100n);
    w.put(w.poolKey, DAMM_PK, pl);
    const pos = damm.decodePosition(w.get(w.positionPk).data), pool = damm.decodePool(pl);
    const mine = damm.unclaimedFees(pos, pool), sdk = S.getUnClaimLpFee(sdkPool(w), sdkPos(w));
    assert.strictEqual(mine.a.toString(), sdk.feeTokenA.toString()); assert.strictEqual(mine.b.toString(), sdk.feeTokenB.toString());
    assert.strictEqual(mine.a, 1000n + 10n * 12345n);
    const r = damm.rewardPending(pos, pool, 0, NOW);
    const sr = S.getUserRewardPending(sdkPool(w), sdkPos(w), 0, new BN(String(NOW)), new BN(0));
    assert.strictEqual(r.toString(), sr.userPendingReward.toString(), "stored pending + accrued, as the SDK computes it");
    assert.strictEqual(r, 600n, "500 stored + 100 accrued over 100 s");
  });

  await t("vesting schedule: cliff, periods, release, next unlock and end point", () => {
    const v = { cliffPoint: 100n, periodFrequency: 10n, cliffUnlockLiquidity: 50n, liquidityPerPeriod: 5n, numberOfPeriod: 4n, totalReleasedLiquidity: 0n };
    assert.strictEqual(damm.vestingMaxUnlocked(v, 99n), 0n);
    assert.strictEqual(damm.vestingMaxUnlocked(v, 100n), 50n);
    assert.strictEqual(damm.vestingMaxUnlocked(v, 125n), 60n);
    assert.strictEqual(damm.vestingMaxUnlocked(v, 1000n), 70n);
    assert.strictEqual(damm.vestingReleasable({ ...v, totalReleasedLiquidity: 55n }, 125n), 5n);
    assert.strictEqual(damm.vestingRemaining({ ...v, totalReleasedLiquidity: 55n }), 15n);
    assert.strictEqual(damm.vestingNextPoint(v, 50n), 100n);
    assert.strictEqual(damm.vestingNextPoint(v, 125n), 130n);
    assert.strictEqual(damm.vestingEndPoint(v), 140n);
    assert.strictEqual(damm.vestingNextPoint({ ...v, totalReleasedLiquidity: 70n }, 125n), null, "fully released: nothing left to unlock");
    // a cliff that unlocks nothing is not an unlock: the first unlock is one period after it (program: 0 periods at the cliff)
    const z = { ...v, cliffUnlockLiquidity: 0n };
    assert.strictEqual(damm.vestingMaxUnlocked(z, 100n), 0n); assert.strictEqual(damm.vestingMaxUnlocked(z, 110n), 5n);
    assert.strictEqual(damm.vestingNextPoint(z, 50n), 110n, "next unlock is cliff + one period, not the cliff");
    assert.strictEqual(damm.vestingNextPoint(z, 100n), 110n);
    assert.strictEqual(damm.vestingNextPoint({ ...z, periodFrequency: 0n, cliffUnlockLiquidity: 7n, liquidityPerPeriod: 0n }, 50n), 100n, "a cliff-only schedule still unlocks at the cliff");
    const sdkAvail = S.getAvailableVestingLiquidity({ innerVesting: { cliffPoint: new BN(100), periodFrequency: new BN(10), cliffUnlockLiquidity: new BN(50), liquidityPerPeriod: new BN(5), numberOfPeriod: 4, totalReleasedLiquidity: new BN(0) } }, new BN(125));
    assert.strictEqual(sdkAvail.toString(), "60");
  });

  // ======================= instructions vs the SDK builders =======================
  await t("hand-built instructions are byte-identical to the SDK builders (refresh_vesting: owner writable, the deployed program's requirement)", async () => {
    const a = { pool: kp(), position: kp(), owner, nftAccount: kp(), nftMint: kp(), ataA: kp(), ataB: kp(), vaultA: kp(), vaultB: kp(), mintA: kp(), mintB: kp(), progA: TOKEN, progB: TOKEN22 };
    const same = (x, y, what) => {
      assert(x.programId.equals(y.programId), what + " program");
      assert.strictEqual(Buffer.from(x.data).toString("hex"), Buffer.from(y.data).toString("hex"), what + " data");
      assert.deepStrictEqual(x.keys.map((k) => [k.pubkey.toBase58(), k.isWritable, k.isSigner]), y.keys.map((k) => [k.pubkey.toBase58(), k.isWritable, k.isSigner]), what + " accounts");
    };
    const common = { owner, poolAuthority: cpSdk.poolAuthority, pool: a.pool, position: a.position, positionNftAccount: a.nftAccount, tokenAAccount: a.ataA, tokenBAccount: a.ataB,
      tokenAVault: a.vaultA, tokenBVault: a.vaultB, tokenAMint: a.mintA, tokenBMint: a.mintB, tokenAProgram: TOKEN, tokenBProgram: TOKEN22 };
    same(damm.ixClaimPositionFee(a), await cpSdk.buildClaimPositionFeeInstruction(common), "claim_position_fee");
    same(damm.ixRemoveAllLiquidity(a, new BN(123), new BN("18446744073709551615")), await cpSdk.buildRemoveAllLiquidityInstruction({ ...common, tokenAAmountThreshold: new BN(123), tokenBAmountThreshold: new BN("18446744073709551615") }), "remove_all_liquidity");
    same(damm.ixClosePosition(a), await cpSdk.buildClosePositionInstruction({ owner, poolAuthority: cpSdk.poolAuthority, pool: a.pool, position: a.position, positionNftAccount: a.nftAccount, positionNftMint: a.nftMint }), "close_position");
    const r = { index: 1, mint: kp(), vault: kp(), program: TOKEN22 }, ua = kp();
    same(damm.ixClaimReward(a, r, ua), await cpSdk._program.methods.claimReward(1, 0).accountsPartial({ pool: a.pool, positionNftAccount: a.nftAccount, rewardVault: r.vault, rewardMint: r.mint, poolAuthority: cpSdk.poolAuthority, position: a.position, userTokenAccount: ua, owner, tokenProgram: TOKEN22 }).instruction(), "claim_reward");
    assert.strictEqual(damm.ixClaimReward(a, r, ua).data[9], 0, "skip_reward is always 0");
    const vs = [kp(), kp()];
    const mine = damm.ixRefreshVesting(a, vs), sdk = await cpSdk.buildRefreshVestingInstruction({ owner, position: a.position, positionNftAccount: a.nftAccount, pool: a.pool, vestingAccounts: vs });
    assert.strictEqual(Buffer.from(mine.data).toString("hex"), Buffer.from(sdk.data).toString("hex"));
    const diff = mine.keys.map((k, i) => [k.pubkey.equals(sdk.keys[i].pubkey), k.isWritable === sdk.keys[i].isWritable, k.isSigner === sdk.keys[i].isSigner]);
    assert.strictEqual(mine.keys.length, sdk.keys.length);
    diff.forEach(([p, wr, s], i) => { assert(p && s, "refresh account " + i); if (i !== 3) assert(wr, "refresh account " + i + " flags"); });
    assert(mine.keys[3].pubkey.equals(owner) && mine.keys[3].isWritable && !mine.keys[3].isSigner, "owner: writable (rent of finished vestings), not a signer");
  });

  // ======================= the plan =======================
  await t("plan table: one function decides scan flags and builder actions", () => {
    const P = (x) => damm.dammPlan(x);
    const row = (x, action, extra = {}) => { const p = P(x); assert.strictEqual(p.action, action, JSON.stringify(x, (k, v) => (typeof v === "bigint" ? String(v) : v))); for (const [k, v] of Object.entries(extra)) assert.strictEqual(p[k], v, k); return p; };
    row({ liquidityNow: 5n, removable: true }, "full", { canClose: true, withdrawsLiquidity: true, locked: false });
    row({ hasClaims: true }, "full", { canClose: true, withdrawsLiquidity: false });
    row({}, "close", { closeOnly: true, canClose: true, withdrawable: true, withdrawsLiquidity: false });
    row({ permanent: 1n, hasClaims: true }, "claim", { claimOnly: true, canClose: false, locked: true, permanentlyLocked: true, withdrawsLiquidity: false });
    row({ permanent: 1n }, "none", { withdrawable: false, locked: true });
    row({ permanent: 1n, liquidityNow: 9n, removable: true }, "claim", { withdrawsLiquidity: true, canClose: false });
    row({ vestingLeft: 4n, liquidityNow: 9n, removable: true }, "claim", { vesting: true, withdrawsLiquidity: true, canClose: false });
    row({ vestingLeft: 4n }, "none");
    row({ liquidityNow: 3n, removable: false }, "none", { withdrawable: false });          // dust / pool not active: cannot leave, cannot close
    row({ liquidityNow: 3n, removable: false, hasClaims: true }, "claim", { withdrawsLiquidity: false, canClose: false });
    row({ liquidityNow: 5n, removable: true, rewardBlocked: true }, "claim", { canClose: false, withdrawsLiquidity: true });
    row({ held: false, liquidityNow: 5n, removable: true }, "none", { withdrawable: false });
    row({ blocked: "hook", hasClaims: true }, "none");
    row({ rewardBlocked: true }, "none", { withdrawable: false });                     // only a frozen-vault reward: nothing to do
    row({ permanent: 1n, rewardBlocked: true }, "none", { withdrawable: false, locked: true });
  });

  // ======================= builder: action types =======================
  await t("full (SOL pair): claim fees, remove all, close, unwrap — one transaction, the owner the only signer, every destination the owner's", async () => {
    const w = world({ feeAPending: 4000n, feeBPending: 3000n });
    const { transactions, preview } = await build(w);
    assert.deepStrictEqual(kinds(transactions), [["ata", "ata", "claimPositionFee", "removeAllLiquidity", "closePosition", "unwrap"]]);
    for (const tx of transactions) {
      assert(tx.feePayer.equals(owner));
      for (const ix of tx.instructions) for (const k of ix.keys) if (k.isSigner) assert(k.pubkey.equals(owner), "only the owner signs");
    }
    const ataA = getAssociatedTokenAddressSync(w.mintA, owner, false, TOKEN), ataB = getAssociatedTokenAddressSync(WSOL, owner, false, TOKEN);
    const cf = find(transactions, "claimPositionFee"), rm = find(transactions, "removeAllLiquidity"), cl = find(transactions, "closePosition"), uw = find(transactions, "unwrap");
    assert(cf.keys[3].pubkey.equals(ataA) && cf.keys[4].pubkey.equals(ataB) && rm.keys[3].pubkey.equals(ataA) && rm.keys[4].pubkey.equals(ataB));
    assert(cl.keys[5].pubkey.equals(owner) && cl.keys[5].isWritable, "rent goes to the owner");
    assert(uw.keys[0].pubkey.equals(ataB) && uw.keys[1].pubkey.equals(owner));
    assert.strictEqual(preview.protocol, "meteora-damm-v2"); assert.strictEqual(preview.action, "full");
    assert(preview.willClosePosition && !preview.positionRemains && !preview.claimOnly && !preview.closeOnly && preview.unwrapsWsol && preview.hasLiquidity);
    assert.strictEqual(preview.slippageBps, 100, "default 1%");
    assert.strictEqual(preview.claimingFeeXRaw, "4000"); assert.strictEqual(preview.claimingFeeYRaw, "3000");
    const est = damm.amountsFor(L1, w.pool);
    assert.strictEqual(preview.estimatedXRaw, est.a.toString()); assert.strictEqual(preview.estimatedYRaw, est.b.toString());
    const minA = new BN(rm.data.subarray(8, 16), "le"), minB = new BN(rm.data.subarray(16, 24), "le");
    assert.strictEqual(preview.minimumXRaw, minA.toString()); assert.strictEqual(preview.minimumYRaw, minB.toString());
    assert(minA.gtn(0) && minB.gtn(0) && minA.lt(new BN(est.a.toString())) && minB.lt(new BN(est.b.toString())), "a non-zero floor below the estimate on both sides");
    assert.strictEqual(preview.rentLamports, 3730000 + 2500000 + 2074080, "position + NFT mint + NFT account");
    assert.strictEqual(preview.lockNote, null);
  });

  await t("price band: 0.5% / 1% / 2% give nested minimums; out-of-bounds slippage is BAD_SLIPPAGE", async () => {
    const w = world();
    const mins = [];
    for (const s of [50, 100, 200]) { const { preview } = await build(w, { slippageBps: s }); mins.push([BigInt(preview.minimumXRaw), BigInt(preview.minimumYRaw)]); }
    assert(mins[0][0] > mins[1][0] && mins[1][0] > mins[2][0] && mins[0][1] > mins[1][1] && mins[1][1] > mins[2][1]);
    for (const bad of [0, 501, "abc", 1.5]) await rejectsWith("BAD_SLIPPAGE", () => build(w, { slippageBps: bad }));
  });

  await t("permanent lock (all): CLAIM FEES only — no remove, no close, the position stays; plain lock note", async () => {
    const w = world({ unlocked: 0n, permanent: L1, feeAPending: 10n, feeBPending: 5000n });
    const { transactions, preview } = await build(w);
    assert.deepStrictEqual(kinds(transactions), [["ata", "ata", "claimPositionFee", "unwrap"]]);
    assert.strictEqual(preview.action, "claim");
    assert(preview.claimOnly && preview.positionRemains && !preview.willClosePosition && preview.permanentlyLocked && !preview.hasLiquidity);
    assert.strictEqual(preview.lockNote, "All of this position's liquidity is permanently locked — nobody can withdraw it, including you. The trading fees it earns are still yours to claim.");
    const locked = damm.amountsFor(L1, w.pool);
    assert.strictEqual(preview.stillLockedX, ui(locked.a, 6)); assert.strictEqual(preview.stillLockedY, ui(locked.b, 9));
    // nothing to claim: refused as locked, never offered as recoverable
    const w2 = world({ unlocked: 0n, permanent: L1 });
    await rejectsWith("POSITION_LOCKED", () => build(w2), /permanently locked/);
  });

  await t("permanent lock (part) + unlocked: withdraw the unlocked part and claim; the position stays open", async () => {
    const w = world({ unlocked: L1 / 2n, permanent: L1 / 2n, feeBPending: 1n });
    const { transactions, preview } = await build(w);
    assert.deepStrictEqual(kinds(transactions), [["ata", "ata", "claimPositionFee", "removeAllLiquidity", "unwrap"]]);
    assert(preview.claimOnly && preview.hasLiquidity && preview.positionRemains);
    assert.strictEqual(preview.estimatedXRaw, damm.amountsFor(L1 / 2n, w.pool).a.toString(), "only the unlocked half leaves");
    assert(/^Part of this position's liquidity is permanently locked — nobody can withdraw it, including you\. The trading fees it earns are still yours to claim\.$/.test(preview.lockNote));
  });

  await t("inner vesting: withdraw what is released now, keep the position open, say what still vests and when it ends", async () => {
    const inner = { cliffPoint: NOW - 100n, periodFrequency: 100n, cliffUnlockLiquidity: L1 / 4n, liquidityPerPeriod: L1 / 4n, numberOfPeriod: 3, totalReleasedLiquidity: 0n };
    const w = world({ unlocked: 0n, vested: L1, inner });
    const { transactions, preview } = await build(w);
    assert.deepStrictEqual(kinds(transactions), [["ata", "ata", "claimPositionFee", "removeAllLiquidity", "unwrap"]], "inner vesting is released inside remove: no refresh");
    assert(preview.claimOnly && preview.vesting && preview.positionRemains && !preview.refreshesVesting);
    assert.strictEqual(preview.estimatedXRaw, damm.amountsFor(L1 / 2n, w.pool).a.toString(), "cliff + one period released");
    assert.strictEqual(preview.nextUnlockAt, new Date(Number(NOW + 100n) * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC"));
    assert.strictEqual(preview.vestingEndsAt, new Date(Number(NOW + 200n) * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC"));
    assert(/still vesting — next unlock at .* fully unlocked at .*the position stays open until the rest unlocks/.test(preview.lockNote), preview.lockNote);
    // a slot-based pool reads the slot, never a timestamp
    const ws = world({ unlocked: 0n, vested: L1, activationType: 0, inner: { ...inner, cliffPoint: SLOT - 10n, periodFrequency: 100n } });
    const ps = (await build(ws)).preview;
    assert.strictEqual(ps.nextUnlockAt, "slot " + (SLOT + 90n)); assert.strictEqual(ps.vestingEndsAt, "slot " + (SLOT + 290n));
    // all of it vested and released: full recovery and close
    const wd = world({ unlocked: 0n, vested: L1, inner: { ...inner, cliffPoint: NOW - 1000n } });
    const pd = await build(wd);
    assert.strictEqual(pd.preview.action, "full"); assert(pd.preview.willClosePosition);
    // nothing released yet, no fees: still vesting, nothing to do
    await rejectsWith("POSITION_LOCKED", () => build(world({ unlocked: 0n, vested: L1, inner: { ...inner, cliffPoint: NOW + 50n } })), /still vesting/);
  });

  await t("external vesting accounts: refresh with exactly this position's accounts, then withdraw; finished ones counted; unmatched ones left alone", async () => {
    const done = { cliffPoint: NOW - 10n, periodFrequency: 0n, cliffUnlockLiquidity: L1 / 2n, liquidityPerPeriod: 0n, numberOfPeriod: 0, totalReleasedLiquidity: 0n };
    const later = { cliffPoint: NOW + 500n, periodFrequency: 0n, cliffUnlockLiquidity: L1 / 2n, liquidityPerPeriod: 0n, numberOfPeriod: 0, totalReleasedLiquidity: 0n };
    // an unrelated vesting account of ANOTHER position must not be picked up
    const c = chain(); const other = world({ chain: c, unlocked: 0n, vested: L1, externals: [done] });
    const w = world({ chain: c, unlocked: 0n, vested: L1, externals: [done, later] });
    const { transactions, preview } = await build(w);
    assert.deepStrictEqual(kinds(transactions), [["ata", "ata", "refreshVesting", "claimPositionFee", "removeAllLiquidity", "unwrap"]]);
    const rf = find(transactions, "refreshVesting");
    assert.deepStrictEqual(rf.keys.slice(4).map((k) => k.pubkey.toBase58()).sort(), w.vestingKeys.map((k) => k.toBase58()).sort());
    assert(!rf.keys.some((k) => other.vestingKeys.some((o) => o.equals(k.pubkey))));
    assert(preview.refreshesVesting && preview.vesting && preview.claimOnly && preview.vestingAccountsClosed === 1 && preview.vestingRentLamports === 2171520);
    assert.strictEqual(preview.estimatedXRaw, damm.amountsFor(L1 / 2n, w.pool).a.toString());
    // finished entirely -> refresh, withdraw, close
    const wf = world({ unlocked: 0n, vested: L1, externals: [done, done] });
    const f = await build(wf);
    assert.deepStrictEqual(kinds(f.transactions), [["ata", "ata", "refreshVesting", "claimPositionFee", "removeAllLiquidity", "closePosition", "unwrap"]]);
    // accounts that do not add up to the vested liquidity: no refresh, that part stays locked, flagged in the preview
    const wm = world({ unlocked: L1, vested: L1, externals: [done] });
    const m = await build(wm);
    assert(!kinds(m.transactions)[0].includes("refreshVesting") && m.preview.vestingLeftAlone && m.preview.claimOnly && m.preview.positionRemains);
    assert.strictEqual(m.preview.estimatedXRaw, damm.amountsFor(L1, wm.pool).a.toString(), "only the unlocked part");
    // the vesting scan is filtered (asserted in the stub) and runs only when needed
    const plain = world(); await build(plain);
    assert.strictEqual(plain.calls.getProgramAccounts || 0, 0, "no vesting scan without external vesting");
    // a failed vesting read is never 'no vesting': the vesting part stays locked (no refresh, no close, no withdrawal of
    // it) and the preview says the read failed — but a fee claim, which does not need those accounts, still builds
    const wx = world({ unlocked: 0n, vested: L1, externals: [done], feeBPending: 77n }); wx.fail.add("getProgramAccounts");
    const x = await build(wx);
    assert.deepStrictEqual(kinds(x.transactions), [["ata", "ata", "claimPositionFee", "unwrap"]], "fees only: nothing of the vesting part leaves");
    assert(x.preview.vestingLeftAlone && x.preview.vestingReadFailed && x.preview.claimOnly && x.preview.positionRemains && !x.preview.refreshesVesting);
    assert.strictEqual(x.preview.claimingFeeYRaw, "77");
    // ...and with no fees there is nothing to do: refused as locked, never a smaller 'full' recovery
    const wy = world({ unlocked: 0n, vested: L1, externals: [done] }); wy.fail.add("getProgramAccounts");
    await rejectsWith("POSITION_LOCKED", () => build(wy), /still vesting/);
    // the scan says the same thing in a note
    const wz = world({ unlocked: 0n, vested: L1, externals: [done], feeBPending: 77n }); wz.fail.add("getProgramAccounts");
    const [cz] = await damm.scanWalletDammV2(owner.toBase58(), wz.deps);
    assert(cz.claimOnly && cz.status === "LOCKED" && cz.diagnostics.some((d) => /Couldn't read this position's vesting accounts/.test(d)));
  });

  await t("a deadline that fires before the vesting read stops the build — it is never swallowed as 'vesting read failed' (review F3)", async () => {
    const { createGate } = require("../lib/lp-rescue/guard");
    const done = { cliffPoint: NOW - 10n, periodFrequency: 0n, cliffUnlockLiquidity: L1 / 2n, liquidityPerPeriod: 0n, numberOfPeriod: 0, totalReleasedLiquidity: 0n };
    const w = world({ unlocked: L1, vested: L1, externals: [done] });   // builds the unlocked part even when the vesting read fails
    const orig = w.connection.getMultipleAccountsInfo; let n = 0;
    // the builder's second batch read (the pool's mints) is slow: the gate's deadline passes while it is in flight,
    // so the NEXT deadline check is the one inside readExternalVestings — inside the builder's try/catch
    w.connection.getMultipleAccountsInfo = async (ks) => { n++; if (n === 2) await new Promise((r) => setTimeout(r, 250)); return orig.call(w.connection, ks); };
    const g = createGate({ maxActive: 1, maxQueued: 0, deadlineMs: 100, holdMs: 5000 });
    let work = null;
    const caller = await g.run(() => build(w).then((v) => { work = "built " + v.transactions.length + " tx"; return v; }, (e) => { work = e.code || e.message; throw e; }))
      .then(() => "resolved", (e) => e.code);
    for (let i = 0; i < 60 && work == null; i++) await new Promise((r) => setTimeout(r, 25));
    assert.strictEqual(caller, "SCAN_TIMEOUT", "the caller is answered at the deadline");
    assert.strictEqual(work, "SCAN_TIMEOUT", "the build itself stopped with SCAN_TIMEOUT (not: " + work + ")");
    assert.strictEqual(w.calls.getProgramAccounts || 0, 0, "the vesting scan never ran");
  });

  await t("empty position: close only (no claims, no token accounts); zero liquidity with fees: claim + close", async () => {
    const w = world({ unlocked: 0n });
    const { transactions, preview } = await build(w);
    assert.deepStrictEqual(kinds(transactions), [["closePosition"]]);
    assert(preview.closeOnly && preview.willClosePosition && preview.action === "close" && !preview.hasLiquidity);
    const wf = world({ unlocked: 0n, feeBPending: 1281896625701n, bFee: null, mintB: kp() });
    const f = await build(wf);
    assert.deepStrictEqual(kinds(f.transactions), [["ata", "ata", "claimPositionFee", "closePosition"]]);
    assert.strictEqual(f.preview.action, "full"); assert(!f.preview.hasLiquidity && !f.preview.unwrapsWsol);
  });

  await t("rewards: an initialized reward is claimed (skip 0) into the owner's account; a frozen vault with pending leaves it and keeps the position open", async () => {
    const w = world({ reward: { pending: 7000n }, mintB: kp() });
    const { transactions, preview } = await build(w);
    assert.deepStrictEqual(kinds(transactions).flat(), ["ata", "ata", "claimPositionFee", "removeAllLiquidity", "ata", "claimReward", "closePosition"]);
    const cr = find(transactions, "claimReward");
    assert.strictEqual(cr.data[8], 0); assert.strictEqual(cr.data[9], 0);
    assert(cr.keys[5].pubkey.equals(getAssociatedTokenAddressSync(w.rewardMint, owner, false, TOKEN)));
    assert.deepStrictEqual(preview.rewards.map((r) => r.raw), ["7000"]);
    const wf = world({ reward: { pending: 7000n, vaultFrozen: true }, mintB: kp() });
    const f = await build(wf);
    assert(!kinds(f.transactions).flat().includes("claimReward") && !kinds(f.transactions).flat().includes("closePosition"));
    assert(f.preview.rewardLeftUnclaimed && f.preview.positionRemains && f.preview.action === "claim");
    // a frozen vault with nothing pending blocks nothing (a zero claim moves no tokens)
    const wz = world({ reward: { pending: 0n, vaultFrozen: true }, mintB: kp() });
    assert.strictEqual((await build(wz)).preview.action, "full");
  });

  await t("NFT outside the PDA (an ATA) is found through the owner's own accounts and used as the NFT account; a delegate is surfaced", async () => {
    const w = world({ nftInPda: false, feeAPending: 1n, delegate: attacker });
    const { transactions, preview } = await build(w);
    assert.strictEqual(preview.nftDelegate, attacker.toBase58());
    const [card] = await damm.scanWalletDammV2(owner.toBase58(), w.deps);
    assert(card.diagnostics.some((d) => d.includes("delegate") && d.includes(attacker.toBase58())));
    assert(find(transactions, "claimPositionFee").keys[9].pubkey.equals(w.nftAccount));
    assert(find(transactions, "closePosition").keys[1].pubkey.equals(w.nftAccount));
  });

  await t("ownership: a stranger, a program-held NFT and a frozen NFT account are refused NOT_POSITION_OWNER", async () => {
    await rejectsWith("NOT_POSITION_OWNER", () => build(world({ holder: stranger })), /does not hold/);
    const prog = kp();
    await rejectsWith("NOT_POSITION_OWNER", () => build(world({ holder: kp(), holderProgram: prog, nftInPda: false })), new RegExp("owned by program " + prog.toBase58()));
    await rejectsWith("NOT_POSITION_OWNER", () => build(world({ frozen: true })), /frozen/);
  });

  await t("account checks: wrong program, not the NFT's PDA, missing, pool mismatch, bad address", async () => {
    const w = world();
    const acc = w.get(w.positionPk); w.put(w.positionPk, kp(), acc.data);
    await rejectsWith("NOT_DAMM_POSITION", () => build(w));
    const w2 = world(); const imposter = kp(); w2.put(imposter, DAMM_PK, w2.get(w2.positionPk).data);
    await rejectsWith("NOT_DAMM_POSITION", () => damm.buildFullWithdrawalDammV2({ position: imposter.toBase58(), owner: owner.toBase58() }, w2.deps));
    await rejectsWith("POSITION_NOT_FOUND", () => damm.buildFullWithdrawalDammV2({ position: kp().toBase58(), owner: owner.toBase58() }, w2.deps));
    await rejectsWith("POOL_MISMATCH", () => build(world(), { pool: kp().toBase58() }));
    await rejectsWith("BAD_ADDRESS", () => damm.buildFullWithdrawalDammV2({ position: "USDC", owner: owner.toBase58() }, w2.deps));
    await rejectsWith("BAD_ADDRESS", () => damm.buildFullWithdrawalDammV2({ position: w2.positionPk.toBase58(), owner: "me.sol" }, w2.deps));
    // the pool account itself must be a readable DAMM v2 pool
    const w3 = world(); w3.put(w3.poolKey, kp(), w3.get(w3.poolKey).data);
    await rejectsWith("NOT_DAMM_POSITION", () => build(w3), /pool/);
  });

  await t("tokens: a live transfer hook or a mint of the wrong token program is refused before anything is built", async () => {
    await rejectsWith("BUILD_FAILED", () => build(world({ aHook: true })), /transfer-hook/);
    await rejectsWith("BUILD_FAILED", () => build(world({ aWrongProgram: true })), /token program the pool names/);
  });

  await t("Token-2022 transfer fee: estimates and minimums are net of the fee; the next epoch's fee counts near the boundary", async () => {
    const w = world({ bFee: { bps: 100 } });
    const { preview, transactions } = await build(w);
    const gross = damm.amountsFor(L1, w.pool).b;
    assert.strictEqual(preview.grossEstimatedYRaw, gross.toString());
    assert.strictEqual(preview.estimatedYRaw, (gross - (gross * 100n + 9999n) / 10000n).toString(), "1% withheld, rounded up like the program");
    assert(preview.transferFee && preview.transferFeeY && !preview.transferFeeX);
    const minB = new BN(find(transactions, "removeAllLiquidity").data.subarray(16, 24), "le");
    assert(minB.lte(new BN(preview.estimatedYRaw)) && minB.gtn(0));
    // a newer, higher fee near the epoch boundary lowers the minimum (worst of the two)
    const wn = world({ bFee: { bps: 100, newerBps: 500 } });
    wn.connection.getEpochInfo = async () => ({ epoch: 500, slotIndex: 431990, slotsInEpoch: 432000 });
    const pn = (await build(wn)).preview;
    assert(BigInt(pn.minimumYRaw) < BigInt(preview.minimumYRaw), "the higher next-epoch fee is assumed near the boundary");
    // a failed epoch read for a fee token is a failed read
    const we = world({ bFee: { bps: 100 } }); we.fail.add("getEpochInfo");
    await rejectsWith("RPC_SCAN_FAILED", () => build(we));
  });

  await t("price band at the edge of a concentrated range: narrowed for a material side, honest 'no minimum' for a dust side", async () => {
    const wn = world({ sqrtMin: Q64, sqrtMax: 2n * Q64, sqrtPrice: (2n * Q64 * 994n) / 1000n, mintB: kp() });
    const pn = (await build(wn, { slippageBps: 200 })).preview;
    assert(pn.slippageNarrowed && BigInt(pn.minimumXRaw) > 0n && !pn.noMinimumX && pn.slippageUpBps < 200);
    const wt = world({ sqrtMin: Q64, sqrtMax: 2n * Q64, sqrtPrice: 2n * Q64 - (2n * Q64) / 100000n, mintB: kp() });
    const pt = (await build(wt, { slippageBps: 200 })).preview;
    assert(pt.noMinimumX && pt.minimumXRaw === "0" && BigInt(pt.estimatedXRaw) > 0n && BigInt(pt.minimumYRaw) > 0n && !pt.noMinimumY);
  });

  await t("compounding pool: constant-product amounts and minimums", async () => {
    const w = world({ collectFeeMode: 2, sqrtMin: 0n, sqrtMax: 0n, sqrtPrice: 0n, poolLiquidity: L1 * 4n, tokenAAmount: 4000000000n, tokenBAmount: 8000000000n, mintB: kp() });
    const { preview } = await build(w);
    assert.strictEqual(preview.estimatedXRaw, "1000000000"); assert.strictEqual(preview.estimatedYRaw, "2000000000");
    assert(BigInt(preview.minimumXRaw) > 0n && BigInt(preview.minimumXRaw) < 1000000000n && BigInt(preview.minimumYRaw) > 0n && BigInt(preview.minimumYRaw) < 2000000000n);
  });

  await t("pool not active yet: the liquidity cannot leave, so nothing is built without fees (NOTHING_TO_DO), and fees alone keep it open", async () => {
    await rejectsWith("NOTHING_TO_DO", () => build(world({ activationPoint: NOW + 1000n })));
    const { preview, transactions } = await build(world({ activationPoint: NOW + 1000n, feeAPending: 5n }));
    assert.strictEqual(preview.action, "claim"); assert(!kinds(transactions).flat().includes("removeAllLiquidity") && !kinds(transactions).flat().includes("closePosition"));
  });

  await t("read failures are RPC_SCAN_FAILED, never a smaller recovery", async () => {
    for (const m of ["getAccountInfo", "getMultipleAccountsInfo"]) {
      const w = world(); w.fail.add(m);
      await rejectsWith("RPC_SCAN_FAILED", () => build(w));
    }
    const w = world({ nftInPda: false }); w.fail.add("getParsedTokenAccountsByOwner");
    await rejectsWith("RPC_SCAN_FAILED", () => build(w));
  });

  await t("packing: one transaction when it fits, two in order when not, refused when a half does not fit", () => {
    const big = () => new TransactionInstruction({ programId: DAMM_PK, data: Buffer.alloc(8), keys: Array.from({ length: 20 }, () => ({ pubkey: kp(), isSigner: false, isWritable: true })) });
    const small = () => new TransactionInstruction({ programId: DAMM_PK, data: Buffer.alloc(8), keys: [{ pubkey: owner, isSigner: true, isWritable: false }] });
    assert.strictEqual(damm.packDammTransactions({ ownerPk: owner, first: [small()], second: [small()] }).length, 1);
    const two = damm.packDammTransactions({ ownerPk: owner, first: [big()], second: [big()] });
    assert.strictEqual(two.length, 2);
    assert.throws(() => damm.packDammTransactions({ ownerPk: owner, first: [big(), big()], second: [big()] }), (e) => e.code === "BUILD_FAILED");
  });

  // ======================= the inspector: hostile shapes =======================
  const hostileWorld = world({ unlocked: L1, vested: L1, reward: { pending: 9n }, externals: [{ cliffPoint: NOW - 10n, periodFrequency: 0n, cliffUnlockLiquidity: L1, liquidityPerPeriod: 0n, numberOfPeriod: 0, totalReleasedLiquidity: 0n }] });
  const built = await build(hostileWorld);
  const hp = damm.decodePool(hostileWorld.get(hostileWorld.poolKey).data);
  const exFor = (vk = hostileWorld.vestingKeys) => {
    const mp = new Map([[hp.tokenAMint.toBase58(), TOKEN], [hp.tokenBMint.toBase58(), TOKEN], [hostileWorld.rewardMint.toBase58(), TOKEN]]);
    return damm.expectedAccounts({ ownerPk: owner, poolPk: hostileWorld.poolKey, positionPk: hostileWorld.positionPk, nftMint: hostileWorld.nftMint, nftAccount: hostileWorld.nftAccount, pool: hp,
      rewardSlots: [{ index: 0, mint: hostileWorld.rewardMint, vault: hostileWorld.rewardVault, program: TOKEN }], vestingKeys: vk, mintProgs: mp });
  };
  const refused = (name, mutate, re) => {
    const txs = cloneTxs(built.transactions);
    mutate(txs);
    assert.throws(() => damm.assertDammInstructionShape(txs, exFor()), (e) => e.code === "BUILD_FAILED" && (!re || re.test(e.message)), name);
  };
  await t("inspector: the built recovery passes, in the expected shape", () => {
    assert.deepStrictEqual(kinds(built.transactions).flat(), ["ata", "ata", "refreshVesting", "claimPositionFee", "removeAllLiquidity", "ata", "claimReward", "closePosition", "unwrap"]);
    const seen = damm.assertDammInstructionShape(cloneTxs(built.transactions), exFor());
    assert.strictEqual(seen.claimFee, 1); assert.strictEqual(seen.close, 1); assert.deepStrictEqual(seen.claimRewards, [0]); assert.strictEqual(seen.refresh.length, 1); assert.strictEqual(seen.wsolCloses, 1);
  });
  await t("inspector: stranger destinations are refused (claim fee, remove, reward, unwrap)", () => {
    refused("stranger A destination", (txs) => { find(txs, "claimPositionFee").keys[3].pubkey = getAssociatedTokenAddressSync(hp.tokenAMint, stranger, false, TOKEN); }, /destination/);
    refused("attacker B destination", (txs) => { find(txs, "removeAllLiquidity").keys[4].pubkey = attacker; }, /destination/);
    refused("reward to a stranger", (txs) => { find(txs, "claimReward").keys[5].pubkey = getAssociatedTokenAddressSync(hostileWorld.rewardMint, stranger, false, TOKEN); }, /reward destination/);
    refused("unwrap paid to an attacker", (txs) => { find(txs, "unwrap").keys[1].pubkey = attacker; }, /wrapped-SOL/);
    refused("closes a non-wSOL account", (txs) => { find(txs, "unwrap").keys[0].pubkey = getAssociatedTokenAddressSync(hp.tokenAMint, owner, false, TOKEN); }, /wrapped-SOL/);
    refused("rent to a stranger", (txs) => { find(txs, "closePosition").keys[5].pubkey = attacker; }, /rent receiver/);
    refused("ATA created for a stranger", (txs) => { const ix = find(txs, "ata"); ix.keys[2].pubkey = stranger; ix.keys[1].pubkey = getAssociatedTokenAddressSync(hp.tokenAMint, stranger, false, TOKEN); });
  });
  await t("inspector: an extra signer is refused by both the inspector and the owner-only check", () => {
    refused("extra signer account", (txs) => { find(txs, "claimPositionFee").keys.push({ pubkey: attacker, isSigner: true, isWritable: false }); });
    refused("pool marked signer", (txs) => { find(txs, "removeAllLiquidity").keys[1].isSigner = true; });
    const txs = cloneTxs(built.transactions); find(txs, "closePosition").keys.push({ pubkey: attacker, isSigner: true, isWritable: false });
    assert.throws(() => damm.assertOnlyOwnerSigns(txs[0], owner), (e) => e.code === "EXTRA_SIGNER");
    const fp = cloneTxs(built.transactions); fp[0].feePayer = attacker;
    assert.throws(() => damm.assertOnlyOwnerSigns(fp[0], owner), (e) => e.code === "EXTRA_SIGNER");
  });
  await t("inspector: wrong pool, position, NFT account, vault or token program is refused", () => {
    refused("wrong pool", (txs) => { find(txs, "claimPositionFee").keys[1].pubkey = kp(); }, /pool/);
    refused("wrong position", (txs) => { find(txs, "removeAllLiquidity").keys[2].pubkey = kp(); }, /position/);
    refused("wrong NFT account (close)", (txs) => { find(txs, "closePosition").keys[1].pubkey = kp(); }, /NFT account/);
    refused("wrong NFT account (claim)", (txs) => { find(txs, "claimPositionFee").keys[9].pubkey = kp(); }, /NFT account/);
    refused("wrong NFT mint (close)", (txs) => { find(txs, "closePosition").keys[0].pubkey = kp(); }, /NFT mint/);
    refused("wrong vault", (txs) => { find(txs, "removeAllLiquidity").keys[5].pubkey = kp(); }, /vault/);
    refused("wrong token program", (txs) => { find(txs, "claimPositionFee").keys[11].pubkey = TOKEN22; }, /token A program/);
    refused("ATA with the wrong token program", (txs) => { find(txs, "ata").keys[5].pubkey = TOKEN22; }, /token program/);
    refused("refresh: wrong pool", (txs) => { find(txs, "refreshVesting").keys[0].pubkey = kp(); });
  });
  await t("inspector: foreign programs and unknown instructions are refused", () => {
    refused("injected System transfer", (txs) => { txs[0].add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: attacker, lamports: 1 })); }, /unexpected program/);
    refused("injected Token-2022 transfer", (txs) => { txs[0].add(createTransferCheckedInstruction(kp(), kp(), attacker, owner, 1, 6, [], TOKEN22)); }, /unexpected program/);
    refused("SPL token transfer (not a close)", (txs) => { txs[0].add(createTransferInstruction(getAssociatedTokenAddressSync(hp.tokenAMint, owner, false, TOKEN), attacker, owner, 1)); }, /unexpected token instruction/);
    refused("unknown cp-amm instruction", (txs) => { const ix = find(txs, "claimPositionFee"); ix.data = Buffer.from(ix.data); ix.data[0] ^= 0xff; }, /unexpected Meteora DAMM v2 instruction/);
    refused("non-idempotent ATA create", (txs) => { const ix = find(txs, "ata"); ix.data = Buffer.from([0]); }, /associated-token/);
    refused("random program", (txs) => { txs[0].add(new TransactionInstruction({ programId: kp(), data: Buffer.alloc(0), keys: [] })); }, /unexpected program/);
  });
  await t("inspector: reward skip, uninitialized reward slot, double claims, extra or missing vesting accounts, two closes, anything after the close", () => {
    refused("skip_reward = 1", (txs) => { const ix = find(txs, "claimReward"); ix.data = Buffer.from(ix.data); ix.data[9] = 1; }, /skip/);
    refused("reward slot 1 (not initialized)", (txs) => { const ix = find(txs, "claimReward"); ix.data = Buffer.from(ix.data); ix.data[8] = 1; }, /not initialized/);
    refused("the same reward twice", (txs) => { const ix = find(txs, "claimReward"); const last = txs[txs.length - 1]; last.instructions.splice(last.instructions.indexOf(ix), 0, new TransactionInstruction({ programId: ix.programId, data: Buffer.from(ix.data), keys: ix.keys.map((k) => ({ ...k })) })); }, /twice/);
    refused("extra vesting account", (txs) => { find(txs, "refreshVesting").keys.push({ pubkey: kp(), isSigner: false, isWritable: true }); }, /vesting accounts/);
    refused("vesting account read-only", (txs) => { find(txs, "refreshVesting").keys[4].isWritable = false; }, /vesting account/);
    refused("refresh owner as signer", (txs) => { find(txs, "refreshVesting").keys[3].isSigner = true; });
    assert.throws(() => damm.assertDammInstructionShape(cloneTxs(built.transactions), exFor([])), (e) => e.code === "BUILD_FAILED" && /vesting accounts/.test(e.message), "a refresh with accounts the plan did not expect");
    refused("two closes", (txs) => { const ix = find(txs, "closePosition"); const last = txs[txs.length - 1]; last.instructions.splice(last.instructions.indexOf(ix), 0, new TransactionInstruction({ programId: ix.programId, data: Buffer.from(ix.data), keys: ix.keys.map((k) => ({ ...k })) })); }, /follows the position close/);
    refused("claim after the close", (txs) => { const cf = find(txs, "claimPositionFee"); const last = txs[txs.length - 1]; last.instructions.splice(last.instructions.length - 1, 0, new TransactionInstruction({ programId: cf.programId, data: Buffer.from(cf.data), keys: cf.keys.map((k) => ({ ...k })) })); }, /follows the position close/);
    refused("unwrap before the close", (txs) => { const last = txs[txs.length - 1]; const n = last.instructions.length; [last.instructions[n - 2], last.instructions[n - 1]] = [last.instructions[n - 1], last.instructions[n - 2]]; });
    refused("malformed remove (extra data)", (txs) => { const ix = find(txs, "removeAllLiquidity"); ix.data = Buffer.concat([Buffer.from(ix.data), Buffer.alloc(1)]); }, /malformed/);
  });
  await t("minimums: below the fresh re-quote, or zero on a material side, is refused; zero where the quote is zero is the honest no-minimum case", () => {
    const pool = damm.decodePool(hostileWorld.get(hostileWorld.poolKey).data);
    const q = damm.dammBandQuote({ pool, liquidity: L1, slippageBps: 100 });
    ray.assertMinimumsMatchQuote(q, q.minA, q.minB);
    assert.throws(() => ray.assertMinimumsMatchQuote(q, q.minA.subn(1), q.minB), (e) => e.code === "BUILD_FAILED");
    assert.throws(() => ray.assertMinimumsMatchQuote(q, q.minA, new BN(0)), (e) => e.code === "BUILD_FAILED");
    const z = damm.dammBandQuote({ pool, liquidity: 0n, slippageBps: 100 });
    ray.assertMinimumsMatchQuote(z, new BN(0), new BN(0));
    // near the top of a concentrated range a 2% band would zero a MATERIAL token A: the band is narrowed instead
    const edge = { collectFeeMode: 1, sqrtMin: Q64, sqrtMax: 2n * Q64, sqrtPrice: (2n * Q64 * 994n) / 1000n, liquidity: L1 * 10n };
    const qe = damm.dammBandQuote({ pool: edge, liquidity: L1, slippageBps: 200 });
    assert(qe.matA && qe.narrowed && qe.minA.gtn(0) && qe.bandUpUnits < 200n * ray.BAND_UNITS_PER_BPS, "material A keeps a floor (band narrowed)");
    assert(qe.minB.gtn(0) && qe.bandDownUnits === 200n * ray.BAND_UNITS_PER_BPS, "B keeps the full band");
    // a side worth well under 1% may honestly carry no minimum, and the preview says so
    const tiny = { ...edge, sqrtPrice: 2n * Q64 - (2n * Q64) / 100000n };
    const qt = damm.dammBandQuote({ pool: tiny, liquidity: L1, slippageBps: 200 });
    assert(!qt.matA && qt.estA.gtn(0) && qt.minA.isZero() && qt.minB.gtn(0));
    ray.assertMinimumsMatchQuote(qt, qt.minA, qt.minB);
  });

  // ======================= scans =======================
  await t("wallet scan: only cp-amm position NFTs become cards; statuses and actions follow the plan; the lock copy is plain", async () => {
    const c = chain();
    const free = world({ chain: c, feeAPending: 5n });
    const locked = world({ chain: c, unlocked: 0n, permanent: L1, feeBPending: 99n });
    const lockedNothing = world({ chain: c, unlocked: 0n, permanent: L1 });
    const empty = world({ chain: c, unlocked: 0n });
    const foreign = kp(); c.put(foreign, TOKEN22, mintData(0)); const fa = kp(); c.put(fa, TOKEN22, tokenAccountData(foreign, owner, 1n)); c.nfts.push({ account: fa, mint: foreign, holder: owner });
    const cards = await damm.scanWalletDammV2(owner.toBase58(), c.deps);
    assert.strictEqual(cards.length, 4, "the foreign NFT is not a position");
    const by = (w) => cards.find((x) => x.positionAddress === w.positionPk.toBase58());
    const f = by(free), l = by(locked), ln = by(lockedNothing), e = by(empty);
    assert.strictEqual(f.status, "RECOVERABLE"); assert.strictEqual(f.action, "full"); assert(f.withdrawable && f.canClose && !f.locked);
    assert.strictEqual(l.status, "LOCKED"); assert.strictEqual(l.action, "claim"); assert(l.withdrawable && l.claimOnly && !l.canClose && l.permanentlyLocked);
    assert.strictEqual(l.lockNote, "All of this position's liquidity is permanently locked — nobody can withdraw it, including you. The trading fees it earns are still yours to claim.");
    assert.strictEqual(ln.status, "LOCKED"); assert(!ln.withdrawable, "permanently locked with nothing to claim: no in-app action");
    assert.strictEqual(e.status, "EMPTY"); assert(e.withdrawable && e.closeOnly);
    const fr = world({ reward: { pending: 5n, vaultFrozen: true }, mintB: kp() });
    const [frc] = await damm.scanWalletDammV2(owner.toBase58(), fr.deps);
    assert(frc.claimOnly && !frc.canClose && frc.diagnostics.some((d) => /reward vault is frozen/.test(d)), "a reward that cannot be paid keeps the position open on the card too");
    for (const x of cards) {
      assert.strictEqual(x.protocol, "meteora-damm-v2"); assert.strictEqual(x.ownerAddress, owner.toBase58());
      assert.strictEqual(x.manageUrl, "https://app.meteora.ag/dammv2/" + x.poolAddress);
      assert(x.rangeLabel && x.inRange === true && x.lowerBinId === null);
      assert(!x.diagnostics.some((d) => /recoverable/i.test(d)) || x.status === "RECOVERABLE");
    }
    assert.strictEqual(l.withdrawableXRaw, "0"); assert.strictEqual(l.tokenX.rawAmount, damm.amountsFor(L1, locked.pool).a.toString());
    assert(l.diagnostics.some((d) => /permanently locked liquidity can never be withdrawn/i.test(d)));
    // one getParsedTokenAccountsByOwner + one position read + one pool/clock read + one mint read; no program scans
    assert.strictEqual(c.calls.getProgramAccounts || 0, 0);
  });

  await t("wallet scan: a read failure is RPC_SCAN_FAILED, never an empty list", async () => {
    for (const m of ["getParsedTokenAccountsByOwner", "getMultipleAccountsInfo"]) {
      const w = world(); w.fail.add(m);
      await rejectsWith("RPC_SCAN_FAILED", () => damm.scanWalletDammV2(owner.toBase58(), w.deps));
    }
    const none = chain();
    assert.deepStrictEqual(await damm.scanWalletDammV2(owner.toBase58(), none.deps), [], "a wallet with no NFTs has no positions");
  });

  await t("scan and build agree on every state (the scan never offers what the builder refuses)", async () => {
    const inner = { cliffPoint: NOW - 100n, periodFrequency: 100n, cliffUnlockLiquidity: L1 / 4n, liquidityPerPeriod: L1 / 4n, numberOfPeriod: 3, totalReleasedLiquidity: 0n };
    const variants = [
      {}, { unlocked: 0n }, { unlocked: 0n, feeAPending: 3n }, { unlocked: 0n, permanent: L1 }, { unlocked: 0n, permanent: L1, feeBPending: 3n },
      { unlocked: L1, permanent: L1 }, { unlocked: 0n, vested: L1, inner }, { unlocked: 0n, vested: L1, inner: { ...inner, cliffPoint: NOW + 10n } },
      { activationPoint: NOW + 10n }, { activationPoint: NOW + 10n, feeAPending: 1n }, { reward: { pending: 5n, vaultFrozen: true }, mintB: kp() },
      { unlocked: L1, vested: L1, externals: [{ cliffPoint: NOW - 1n, cliffUnlockLiquidity: L1 / 3n }] },
      { unlocked: 0n, vested: L1, externals: [{ cliffPoint: NOW - 1n, cliffUnlockLiquidity: L1 }] },
      { collectFeeMode: 2, sqrtMin: 0n, sqrtMax: 0n, sqrtPrice: 0n, poolLiquidity: L1 * 4n, tokenAAmount: 4000000000n, tokenBAmount: 8000000000n, mintB: kp() },
    ];
    for (const v of variants) {
      const w = world(v);
      const [card] = await damm.scanWalletDammV2(owner.toBase58(), w.deps);
      let out = null, err = null;
      try { out = await build(w); } catch (e) { err = e; }
      const tag = JSON.stringify(v, (k, x) => (typeof x === "bigint" ? String(x) : x));
      if (card.action === "none") assert(err && ["POSITION_LOCKED", "NOTHING_TO_DO"].includes(err.code), "scan offers nothing, builder must refuse: " + tag + " " + (err && err.code));
      else { assert(!err, "scan offers " + card.action + " but the builder refused: " + tag + " " + (err && err.message)); assert.strictEqual(out.preview.action, card.action, tag); assert.strictEqual(out.preview.hasLiquidity, card.withdrawsLiquidity, tag); }
    }
  });

  await t("position scan: the holder's card with no wallet; WRONG_WALLET for another wallet; HELD_BY_PROGRAM for a program holder", async () => {
    const w = world({ feeAPending: 1n });
    const r0 = await damm.scanPositionDammV2({ position: w.positionPk.toBase58() }, w.deps);
    assert.strictEqual(r0.positions[0].status, "RECOVERABLE"); assert.strictEqual(r0.positions[0].ownerAddress, owner.toBase58());
    const r1 = await damm.scanPositionDammV2({ position: w.positionPk.toBase58(), owner: stranger.toBase58() }, w.deps);
    assert.strictEqual(r1.positions[0].status, "WRONG_WALLET"); assert(!r1.positions[0].withdrawable && /does not hold/.test(r1.note));
    const prog = kp(), vault = kp();
    const wp = world({ holder: vault, holderProgram: prog, nftInPda: false, feeAPending: 1n });
    const r2 = await damm.scanPositionDammV2({ position: wp.positionPk.toBase58() }, wp.deps);
    assert.strictEqual(r2.positions[0].status, "HELD_BY_PROGRAM"); assert(!r2.positions[0].withdrawable && r2.positions[0].lockNote === null);
    assert(r2.positions[0].diagnostics.some((d) => d.includes(prog.toBase58())));
    // NFT in an ATA: found through the named wallet's own accounts, no largest-holder query needed
    const wa = world({ nftInPda: false });
    const r3 = await damm.scanPositionDammV2({ position: wa.positionPk.toBase58(), owner: owner.toBase58() }, wa.deps);
    assert.strictEqual(r3.positions[0].status, "RECOVERABLE"); assert.strictEqual(wa.calls.getTokenLargestAccounts || 0, 0);
    // a failed holder read is a failure, not "no holder"
    const wf = world({ nftInPda: false }); wf.fail.add("getTokenLargestAccounts");
    await rejectsWith("RPC_SCAN_FAILED", () => damm.scanPositionDammV2({ position: wf.positionPk.toBase58() }, wf.deps));
    // not a position / wrong pool: a plain note
    const r4 = await damm.scanPositionDammV2({ position: w.positionPk.toBase58(), pool: kp().toBase58() }, w.deps);
    assert(!r4.positions.length && /belongs to pool/.test(r4.note));
  });

  await t("pool scan: names the protocol and range, keeps only this pool's positions for the wallet, says 'unknown' about the app's index", async () => {
    const c = chain();
    const a = world({ chain: c }); world({ chain: c });
    const r = await damm.scanPoolDammV2(a.poolKey.toBase58(), owner.toBase58(), c.deps);
    assert.strictEqual(r.poolProtocolName, "METEORA DAMM V2"); assert.strictEqual(r.indexerVisibility, "unknown");
    assert.strictEqual(r.pool.poolAddress, a.poolKey.toBase58()); assert(/full range/.test(r.pool.rangeLabel));
    assert.strictEqual(r.positions.length, 1); assert.strictEqual(r.positions[0].poolAddress, a.poolKey.toBase58());
    const r2 = await damm.scanPoolDammV2(a.poolKey.toBase58(), undefined, c.deps);
    assert.strictEqual(r2.positions.length, 0);
    const r3 = await damm.scanPoolDammV2(a.positionPk.toBase58(), owner.toBase58(), c.deps);
    assert(!r3.positions.length && /not a readable Meteora DAMM v2 pool/.test(r3.note));
  });

  // ======================= dispatcher =======================
  await t("dispatch: DAMM v2 positions and pools route to the adapter; the build dispatches by the position's program; DAMM v2 is no longer 'recognised but unsupported'", async () => {
    const realConn = rpc.connection;
    const real = { sp: damm.scanPositionDammV2, spool: damm.scanPoolDammV2, b: damm.buildFullWithdrawalDammV2 };
    const calls = [];
    rpc.connection = () => ({ async getAccountInfo() { return { owner: DAMM_PK, data: Buffer.alloc(0), lamports: 1 }; } });
    damm.scanPositionDammV2 = async (a) => { calls.push(["pos", a]); return { success: true, positions: [] }; };
    damm.scanPoolDammV2 = async (p, o) => { calls.push(["pool", p, o]); return { success: true, positions: [] }; };
    damm.buildFullWithdrawalDammV2 = async (a) => { calls.push(["build", a]); return { transactions: [], preview: { protocol: "meteora-damm-v2" } }; };
    try {
      const P = kp().toBase58(), O = owner.toBase58();
      await lp.scanRescue({ position: P, owner: O });
      const pr = await lp.scanRescue({ pool: P, owner: O });
      assert.strictEqual(pr.mode, "pool+wallet");
      await lp.buildFullWithdrawal({ position: P, owner: O, slippageBps: 100 });
      assert.deepStrictEqual(calls.map((c) => c[0]), ["pos", "pool", "build"]);
      assert.strictEqual(calls[2][1].slippageBps, 100); assert.strictEqual(calls[2][1].pool, undefined, "no pool needed for DAMM v2");
    } finally { rpc.connection = realConn; damm.scanPositionDammV2 = real.sp; damm.scanPoolDammV2 = real.spool; damm.buildFullWithdrawalDammV2 = real.b; }
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "index.js"), "utf8");
    const known = src.slice(src.indexOf("const KNOWN_PROGRAMS"), src.indexOf("};", src.indexOf("const KNOWN_PROGRAMS")));
    assert(!known.includes(DAMM), "DAMM v2 left the recognised-but-unsupported list");
    assert.strictEqual(lp.DAMM_V2_PROGRAM_ID, DAMM);
  });

  await t("sweep: wallet scans fan out to all four protocols; a DAMM v2 failure is reported as a failure, the others still show; the token filter applies", async () => {
    const MINT = kp().toBase58(), OTHER = kp().toBase58();
    const real = { met: meteora.scanRescue, orc: orca.scanWalletOrca, ray: ray.scanWalletRaydiumClmm, dm: damm.scanWalletDammV2 };
    meteora.scanRescue = async () => ({ success: true, positions: [] });
    orca.scanWalletOrca = async () => [{ protocol: "orca-whirlpool", tokenX: { mint: OTHER }, tokenY: { mint: OTHER } }];
    ray.scanWalletRaydiumClmm = async () => [];
    damm.scanWalletDammV2 = async () => [{ protocol: "meteora-damm-v2", tokenX: { mint: MINT }, tokenY: { mint: OTHER } }, { protocol: "meteora-damm-v2", tokenX: { mint: OTHER }, tokenY: { mint: OTHER } }];
    try {
      const r = await lp.scanRescue({ owner: owner.toBase58() });
      assert.deepStrictEqual(Object.keys(r.byProtocol).sort(), ["meteora-damm-v2", "meteora-dlmm", "orca-whirlpool", "raydium-clmm"]);
      assert.strictEqual(r.byProtocol["meteora-damm-v2"].count, 2); assert.strictEqual(r.positions.length, 3);
      const f = await lp.scanRescue({ owner: owner.toBase58(), mint: MINT });
      assert.strictEqual(f.byProtocol["meteora-damm-v2"].count, 1); assert.deepStrictEqual(f.positions.map((p) => p.protocol), ["meteora-damm-v2"]);
      damm.scanWalletDammV2 = async () => { throw new meteora.RescueError("RPC_SCAN_FAILED", "rpc down"); };
      const x = await lp.scanRescue({ owner: owner.toBase58() });
      assert.strictEqual(x.byProtocol["meteora-damm-v2"].success, false); assert.strictEqual(x.byProtocol["meteora-damm-v2"].code, "RPC_SCAN_FAILED");
      assert.strictEqual(x.positions.length, 1, "Orca's position still shows");
    } finally { meteora.scanRescue = real.met; orca.scanWalletOrca = real.orc; ray.scanWalletRaydiumClmm = real.ray; damm.scanWalletDammV2 = real.dm; }
  });

  // ======================= server wiring =======================
  await t("server: DAMM v2 program allowlisted, owner-only check runs for it, NOT_DAMM_POSITION is a 400", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
    const block = src.slice(src.indexOf("const LP_RESCUE_ALLOWED_PROGRAMS = new Set(["));
    const body = block.slice(0, block.indexOf("]);"));
    assert(/^\s+lpRescue\.DAMM_V2_PROGRAM_ID,/m.test(body), "allowlist names the DAMM v2 program");
    assert(/preview\.protocol === "meteora-damm-v2"\) lpRescue\.assertOnlyOwnerSigns\(tx, ownerKeyForTx\)/.test(src), "owner-only signer check for DAMM v2");
    const list = src.match(/const status = \[([^\]]+)\]\.includes\(code\) \? 400 : 500;/);
    assert(list && /"NOT_DAMM_POSITION"/.test(list[1]), "NOT_DAMM_POSITION is a 400");
    const ci = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "syntax-check.yml"), "utf8");
    assert(/node scripts\/lp-rescue-damm-test\.cjs/.test(ci), "CI runs this test");
  });

  // ======================= the page =======================
  const HTML = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
  const fnSrc = (name) => { const i = HTML.indexOf("function " + name + "("); assert(i >= 0, name + " exists on the page"); let d = 0, j = HTML.indexOf("{", i); for (let k = j; k < HTML.length; k++) { if (HTML[k] === "{") d++; else if (HTML[k] === "}" && --d === 0) return HTML.slice(i, k + 1); } };
  const escH = (s) => String(s).replace(/[&<>"']/g, (ch) => "&#" + ch.charCodeAt(0) + ";");
  const pageCtx = () => {
    const ctx = { esc: escH, fmtAmt: (x) => String(x), shortAddr: (x) => String(x).slice(0, 4), tokLabel: (t) => (t && t.symbol) || "TOK", exp: (x) => x };
    vm.createContext(ctx);
    for (const f of ["dexSiteFor", "dexNameFor", "isAmmProto", "actionLabel", "goLabel", "lockSplitHtml", "rentText", "feeNote", "minimumCopy", "dammPreviewHtml"]) vm.runInContext(fnSrc(f), ctx);
    return ctx;
  };
  await t("page: DAMM v2 site, labels and buttons", () => {
    const p = pageCtx();
    assert.strictEqual(p.dexSiteFor({ protocol: "meteora-damm-v2" }), "app.meteora.ag");
    assert.deepStrictEqual({ ...p.dexNameFor({ protocol: "meteora-damm-v2" }) }, { site: "app.meteora.ag", short: "METEORA" });
    assert(p.isAmmProto("meteora-damm-v2"));
    const d = (x) => ({ protocol: "meteora-damm-v2", ...x });
    assert.strictEqual(p.actionLabel(d({ claimOnly: true })), "CLAIM FEES");
    assert.strictEqual(p.actionLabel(d({ claimOnly: true, withdrawsLiquidity: true, locked: true })), "WITHDRAW UNLOCKED + CLAIM FEES");
    assert.strictEqual(p.actionLabel(d({ claimOnly: true, withdrawsLiquidity: true })), "WITHDRAW + CLAIM FEES", "nothing locked (a frozen reward keeps it open): no 'unlocked'");
    assert.strictEqual(p.actionLabel(d({ closeOnly: true })), "CLOSE EMPTY POSITION (RECLAIM RENT)");
    assert.strictEqual(p.actionLabel(d({})), "WITHDRAW &amp; CLOSE POSITION");
    assert.strictEqual(p.goLabel(d({ claimOnly: true })), "CLAIM FEES");
    assert.strictEqual(p.goLabel(d({ claimOnly: true, hasLiquidity: true, permanentlyLocked: true })), "WITHDRAW UNLOCKED + CLAIM FEES");
    assert.strictEqual(p.goLabel(d({ claimOnly: true, hasLiquidity: true, vesting: true })), "WITHDRAW UNLOCKED + CLAIM FEES");
    assert.strictEqual(p.goLabel(d({ claimOnly: true, hasLiquidity: true })), "WITHDRAW + CLAIM FEES");
    assert.strictEqual(p.goLabel(d({})), "WITHDRAW ALL + CLAIM + CLOSE");
    assert.strictEqual(p.actionLabel({ protocol: "orca-whirlpool", closeOnly: true }), "CLOSE EMPTY POSITION (RECLAIM RENT)", "Orca unchanged");
    assert.strictEqual(p.actionLabel({ protocol: "meteora-dlmm" }), "WITHDRAW LIQUIDITY", "DLMM unchanged");
    assert(/A wallet-only scan covers every Meteora DLMM, Meteora DAMM v2, Orca Whirlpool and Raydium CLMM position\./.test(HTML));
    assert(/in Meteora DLMM, Meteora DAMM v2, Orca or Raydium\./.test(HTML));
    assert(HTML.includes('"' + DAMM + '": 1'), "page allowlist mirrors the server");
    assert(/d\.preview\.protocol === "meteora-damm-v2"\)\{\s*\n\s*for \(var oi=0/.test(HTML), "owner-only signer check on the page covers DAMM v2");
    assert(/HELD_BY_PROGRAM:\{ cls: "b-gray",\s*label: "HELD BY A PROGRAM" \}/.test(HTML));
    assert(!/LOCKED, EMPTY and incomplete-scan cards do not/.test(HTML), "the Step 2 hint no longer says a LOCKED card has no path");
  });

  await t("page: recovery window for a locked position says what stays locked and that the position stays open; never 'recoverable'", () => {
    const p = pageCtx();
    const pv = { protocol: "meteora-damm-v2", pool: "P", position: "Q", owner: "O", claimOnly: true, positionRemains: true, willClosePosition: false, permanentlyLocked: true,
      hasLiquidity: false, claimingFeeX: "0.1", claimingFeeY: "0.2", stillLockedX: "100", stillLockedY: "200", rewards: [],
      lockNote: "All of this position's liquidity is permanently locked — nobody can withdraw it, including you. The trading fees it earns are still yours to claim.", slippageBps: 100 };
    const h = p.dammPreviewHtml(pv, 1, "AAA", "BBB");
    assert(/STILL LOCKED/.test(h) && /100 AAA/.test(h) && /stays OPEN in your wallet with its locked liquidity/.test(h) && !/will CLOSE/.test(h));
    assert(h.includes(escH(pv.lockNote)), "the plain lock note, escaped");
    assert(/nothing from liquidity — none of this position's liquidity can be withdrawn right now\. Only its fees \(below\) are claimed\./.test(h), h);
    assert(!/recoverable/i.test(h));
    const full = p.dammPreviewHtml({ ...pv, claimOnly: false, positionRemains: false, willClosePosition: true, permanentlyLocked: false, hasLiquidity: true, estimatedX: "1", estimatedY: "2", minimumX: "0.9", minimumY: "1.9", lockNote: null, rentLamports: 8304080 }, 1, "AAA", "BBB");
    assert(/will CLOSE after successful withdrawal/.test(full) && /MINIMUM OUT/.test(full) && !/STILL LOCKED/.test(full));
    const close = p.dammPreviewHtml({ ...pv, closeOnly: true, claimOnly: false, willClosePosition: true, positionRemains: false, permanentlyLocked: false, rentLamports: 8304080 }, 1, "AAA", "BBB");
    assert(/only the empty position is still open/.test(close) && /0\.00830408 SOL/.test(close) && !/CLAIMING/.test(close));
    const left = p.dammPreviewHtml({ ...pv, vestingLeftAlone: true, rewardLeftUnclaimed: true }, 1, "AAA", "BBB");
    assert(/could not be matched/.test(left) && /left in the position and the position is not closed/.test(left));
    const narrowed = p.minimumCopy({ protocol: "meteora-damm-v2", slippageBps: 100, slippageNarrowed: true }, "AAA", "BBB", "");
    assert(/narrowed from the requested 1%/.test(narrowed), "DAMM v2 has the selector, so the band is the one requested");
    assert(/narrowed from the default 1%/.test(p.minimumCopy({ protocol: "raydium-clmm", slippageBps: 100, slippageNarrowed: true }, "AAA", "BBB", "")), "Raydium unchanged");
    const split = p.lockSplitHtml({ protocol: "meteora-damm-v2", locked: true, withdrawableXUi: "1", withdrawableYUi: "2", lockedXUi: "3", lockedYUi: "4", tokenX: {}, tokenY: {} });
    assert(/withdrawable now: 1 TOK \+ 2 TOK · locked: 3 TOK \+ 4 TOK/.test(split));
    assert.strictEqual(p.lockSplitHtml({ protocol: "orca-whirlpool", locked: true }), "");
  });

  await t("page: refresh re-reads DAMM v2 through pool + wallet and never calls a locked position empty; a claim completes with the position still there", () => {
    const rr = fnSrc("refreshRebuild");
    assert(/isOrcaP \|\| isDammP \? "" : "&position="/.test(rr));
    assert(/isDammP \? !!fresh\.withdrawable/.test(rr));
    assert(/!stillHasBalance && fresh && isDammP\)\{[\s\S]{0,300}nothing on it can be claimed, withdrawn or closed from here right now/.test(rr));
    assert(rr.indexOf("!stillHasBalance && fresh && isDammP)") < rr.indexOf("!stillHasBalance && fresh)"), "the DAMM branch runs before the 'no liquidity left' one");
    const inner = fnSrc("runWithdrawInner");
    assert(/pv\.protocol === "meteora-damm-v2" && pv\.positionRemains/.test(inner) && /The position stays open in your wallet" \+ \(pv\.stayReason \? " — " \+ pv\.stayReason : ""\)/.test(inner), "the finish message names the preview's own reason");
    assert(!/with its locked liquidity in it/.test(inner), "never 'locked liquidity' for a position that is open for another reason");
    assert(/i > 0 && isAmmProto\(activeWithdraw\.meta\.preview\.protocol\)/.test(inner), "a second DAMM transaction is simulated just before it is signed");
    assert(/isAmmProto\(pv\.protocol\) \? Math\.min\(d\.transactions\.length, pv\.simulateUpFront \|\| 1\)/.test(HTML));
    // a wallet with no SOL (seen live: InvalidAccountForFee on an unfunded owner) is named as such, not as moved chain state
    const sc = {}; vm.createContext(sc); vm.runInContext(fnSrc("noFeeSol") + "\n" + fnSrc("dammSlippageErr") + "\n" + fnSrc("simFailText"), sc);
    for (const e of ["InvalidAccountForFee", "AccountNotFound", "InsufficientFundsForFee"]) assert(/no SOL \(or too little\) to pay the network fee/.test(sc.simFailText(e)) && !/chain state may have moved/.test(sc.simFailText(e)));
    assert(/chain state may have moved/.test(sc.simFailText({ InstructionError: [0, { Custom: 1 }] })));
  });

  await t("page: a DAMM v2 card shows the price range, what can leave now, and the lock note; the sweep names the DAMM v2 arm", () => {
    const ctx = { esc: escH, exp: (x) => x, shortAddr: (x) => String(x).slice(0, 4), tokLabel: () => "TOK", fmtAmt: (x) => String(x), dexSiteFor: () => "", $: () => ({ innerHTML: "", classList: { add() {}, remove() {} }, style: {} }), document: {}, window: {}, renderActions() {}, renderPicker() {} };
    vm.createContext(ctx);
    const meta = HTML.match(/var STATUS_META = \{[\s\S]*?\n\};/)[0];
    vm.runInContext(meta + "\n" + fnSrc("lockSplitHtml") + "\n" + fnSrc("renderResults").replace("var out = [];", "var out = []; globalThis.__out = out;"), ctx);
    const card = { protocol: "meteora-damm-v2", status: "LOCKED", positionAddress: "POS", poolAddress: "POOL", ownerAddress: "OWN", rangeLabel: "full range (every position in a DAMM v2 pool shares the pool's range)",
      tokenX: { uiAmount: "10", rawAmount: "10" }, tokenY: { uiAmount: "20", rawAmount: "20" }, withdrawableXUi: "0", withdrawableYUi: "0", lockedXUi: "10", lockedYUi: "20", locked: true,
      feeXUi: "0.5", feeYUi: "0", rewards: [], lockNote: "All of this position's liquidity is permanently locked — <b>x</b>", diagnostics: ["d"], lowerBinId: null, upperBinId: null };
    try { vm.runInContext("renderResults(" + JSON.stringify({ positions: [card, { ...card, status: "HELD_BY_PROGRAM", lockNote: null }], byProtocol: { "meteora-dlmm": { success: true, count: 0 }, "meteora-damm-v2": { success: true, count: 2 } } }) + ", 'OWN')", ctx); } catch (e) { /* tail DOM calls are not under test */ }
    const out = (ctx.__out || []).join("\n");
    assert(/PRICE RANGE/.test(out) && /full range/.test(out) && !/BIN RANGE/.test(out));
    assert(/Of that, withdrawable now: 0 TOK \+ 0 TOK · locked: 10 TOK \+ 20 TOK/.test(out));
    assert(out.includes("permanently locked — &#60;b&#62;x&#60;/b&#62;"), "the lock note is escaped");
    assert(/METEORA DAMM V2/.test(out) && /HELD BY A PROGRAM/.test(out));
  });

  // ======================= review fixes: destinations, blocked rewards, statuses =======================
  await t("destinations: the owner's existing token accounts are read before anything is paid in — a live delegate, a foreign close authority, a changed owner or a frozen account is refused", async () => {
    const ataOf = (m, prog = TOKEN) => getAssociatedTokenAddressSync(m, owner, false, prog);
    const withAllowance = (data, amount) => { data.writeBigUInt64LE(BigInt(amount), 121); return data; };
    // the drainer setup: an Approve to a third party for u64::MAX on the owner's existing token-A account
    const w = world({ feeAPending: 10n ** 9n });
    w.put(ataOf(w.mintA), TOKEN, withAllowance(tokenAccountData(w.mintA, owner, 0n, { delegate: attacker }), U64), 2039280);
    const e = await rejectsWith("DESTINATION_UNSAFE", () => build(w), /approval \(SPL delegate\)/);
    assert(e.message.includes(attacker.toBase58()) && e.message.includes(w.mintA.toBase58()) && /any amount/.test(e.message) && /revoke/i.test(e.message) && /Nothing was built or sent/.test(e.message));
    // a delegate whose allowance is spent cannot move anything: fine
    const w0 = world({ feeAPending: 1n }); w0.put(ataOf(w0.mintA), TOKEN, tokenAccountData(w0.mintA, owner, 5n, { delegate: attacker }), 2039280);
    assert.strictEqual((await build(w0)).preview.action, "full");
    // the wrapped-SOL account (it also holds wSOL between the two halves of a split recovery): the same rule
    const ws = world({ feeBPending: 1n }); ws.put(ataOf(WSOL), TOKEN, withAllowance(tokenAccountData(WSOL, owner, 0n, { delegate: attacker }), 1n), 2039280);
    await rejectsWith("DESTINATION_UNSAFE", () => build(ws), /wrapped-SOL \(wSOL\) account .* move 1 raw units/);
    // a close authority that is not the owner, an owner changed away from the wallet, a frozen account
    const wc = world({ feeAPending: 1n }); const cd = tokenAccountData(wc.mintA, owner, 0n); cd.writeUInt32LE(1, 129); attacker.toBuffer().copy(cd, 133); wc.put(ataOf(wc.mintA), TOKEN, cd, 2039280);
    await rejectsWith("DESTINATION_UNSAFE", () => build(wc), /can be closed by another address/);
    const wo = world({ feeAPending: 1n }); wo.put(ataOf(wo.mintA), TOKEN, tokenAccountData(wo.mintA, attacker, 0n), 2039280);
    await rejectsWith("DESTINATION_UNSAFE", () => build(wo), /no longer owned by your wallet/);
    const wf = world({ feeAPending: 1n }); wf.put(ataOf(wf.mintA), TOKEN, tokenAccountData(wf.mintA, owner, 0n, { state: 2 }), 2039280);
    await rejectsWith("DESTINATION_UNSAFE", () => build(wf), /is frozen/);
    // a reward's destination is checked too (the full plan claims every reward before the close)
    const wr = world({ reward: { pending: 5n }, mintB: kp() }); wr.put(ataOf(wr.rewardMint), TOKEN, withAllowance(tokenAccountData(wr.rewardMint, owner, 0n, { delegate: attacker }), 9n), 2039280);
    await rejectsWith("DESTINATION_UNSAFE", () => build(wr), /9 raw units/);
    // a close-only recovery pays into nothing: no destination can refuse it
    const we = world({ unlocked: 0n }); we.put(ataOf(we.mintA), TOKEN, withAllowance(tokenAccountData(we.mintA, owner, 0n, { delegate: attacker }), U64), 2039280);
    assert.strictEqual((await build(we)).preview.action, "close");
    // the check rides in the builder's existing mint read: no extra RPC call
    const wq = world({ feeAPending: 1n }); await build(wq);
    assert.strictEqual(wq.calls.getMultipleAccountsInfo, 2, "position pool/clock/NFT read + mints/vaults/destinations read");
    // the shared rule, directly: a Token-2022 account (extensions after byte 165) decodes the same; lamports already at the address lower the rent
    const t22 = Buffer.concat([withAllowance(tokenAccountData(w.mintA, owner, 0n, { delegate: attacker }), 3n), Buffer.from([2, 7, 0, 0, 0])]);
    const r1 = dest.inspectDestinations([{ address: kp(), mint: w.mintA, program: TOKEN22, acc: { owner: TOKEN22, data: t22, lamports: 1 } }], owner);
    assert.strictEqual(r1.problems.length, 1); assert(/move 3 raw units/.test(r1.problems[0]));
    const r2 = dest.inspectDestinations([{ address: kp(), mint: w.mintA, program: TOKEN, acc: { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 39280 } }], owner, { lamportsPerByteYear: 2575n, exemptionThreshold: 1 });
    assert.deepStrictEqual([r2.problems.length, r2.opens[0].rentLamports], [0, 754475 - 39280]);
    // every in-app builder runs it: Orca and Raydium read their destinations the same way
    for (const f of ["orca-whirlpool.js", "raydium-clmm.js"]) assert(/readAndAssertDestinations\(connection, /.test(fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", f), "utf8")), f);
    const srv = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8").match(/const status = \[([^\]]+)\]\.includes\(code\) \? 400 : 500;/);
    assert(srv && /"DESTINATION_UNSAFE"/.test(srv[1]), "a refused destination is the user's to fix: a 400, not a server error");
  });

  await t("opens: the preview lists every token account the recovery creates and its rent — including the side of a B-only pool that pays nothing", async () => {
    // permanently locked, fees only in B (collect_fee_mode 1, the common locked case): the claim still needs an account for A
    const w = world({ unlocked: 0n, permanent: L1, feeBPending: 5n, bFee: { bps: 100 } });
    const { preview } = await build(w);
    const by = (m) => preview.opensTokenAccounts.find((o) => o.mint === m.toBase58());
    assert.strictEqual(preview.opensTokenAccounts.length, 2);
    // the LIVE rent (the world's Rent sysvar holds mainnet's 2575 lamports/byte, threshold 1.0) — not the old 6960 constant
    assert.strictEqual(by(w.mintA).rentLamports, 754475, "SPL Token account: 165 bytes x mainnet's live rate (754475 = getMinimumBalanceForRentExemption(165) on 2026-12-21)");
    assert.strictEqual(by(w.mintB).rentLamports, (128 + 182) * 2575, "Token-2022 account for a transfer-fee mint: 182 bytes (fee amount + immutable owner)");
    assert.strictEqual(preview.opensTokenAccountsRentLamports, 754475 + 310 * 2575);
    // an account that already exists is not opened and costs nothing
    w.put(getAssociatedTokenAddressSync(w.mintA, owner, false, TOKEN), TOKEN, tokenAccountData(w.mintA, owner, 3n), 2039280);
    assert.deepStrictEqual((await build(w)).preview.opensTokenAccounts.map((o) => o.mint), [w.mintB.toBase58()]);
    assert.deepStrictEqual((await build(world({ unlocked: 0n }))).preview.opensTokenAccounts, [], "a close opens nothing");
    // the page says it, with the rent and the small-claim warning
    const h = pageCtx().dammPreviewHtml({ ...preview, owner: "O", tokenXMint: w.mintA.toBase58(), tokenYMint: w.mintB.toBase58() }, 1, "AAA", "BBB");
    assert(/OPENS/.test(h) && /a AAA token account, a BBB token account in your wallet \(about 0\.001553 SOL of rent in all, paid by your wallet/.test(h), h);
    assert(/on a small claim the rent can be more than what is claimed/.test(h));
  });

  await t("opens: an account's size is Token-2022's own rule and its rent is the live Rent sysvar — no constant, no library guess", async () => {
    // Token-2022's rule (checked by simulating the ATA create on mainnet): an xStock-style mint — metadata pointer, permanent
    // delegate, default state, scaled UI amount, pausable, confidential transfer, transfer hook — gives a 179-byte ATA
    // (165 + type byte + ImmutableOwner 4 + TransferHookAccount 5 + PausableAccount 4). The library's
    // getAccountTypeOfMintType would add the 295-byte ConfidentialTransferAccount (478 bytes, 2.7x the rent).
    const xs = kp(), xsData = extMintData(8, [[18, 64], [12, 32], [6, 1], [25, 56], [26, 33], [4, 65], [14, 64]]);
    assert.strictEqual(dest.ataSize(xs, { owner: TOKEN22, data: xsData, lamports: 1, executable: false }, TOKEN22), 179);
    const md = kp(); // metadata pointer only (a pump-style Token-2022 mint): ImmutableOwner alone, 170 bytes
    assert.strictEqual(dest.ataSize(md, { owner: TOKEN22, data: extMintData(6, [[18, 64]]), lamports: 1, executable: false }, TOKEN22), 170);
    const cf = kp(); // confidential transfer FEE config (type 16, unknown to the library): + ConfidentialTransferFeeAmount (64)
    assert.strictEqual(dest.ataSize(cf, { owner: TOKEN22, data: extMintData(6, [[16, 129]]), lamports: 1, executable: false }, TOKEN22), 166 + 4 + 68);
    const nt = kp(); // non-transferable: NonTransferableAccount (0) + the ImmutableOwner it requires anyway
    assert.strictEqual(dest.ataSize(nt, { owner: TOKEN22, data: extMintData(6, [[9, 0]]), lamports: 1, executable: false }, TOKEN22), 166 + 4 + 4);
    assert.strictEqual(dest.ataSize(kp(), null, TOKEN), 165, "SPL Token: 165");
    // rent = Rent::minimum_balance on the sysvar's figures
    const live = { lamportsPerByteYear: 2575n, exemptionThreshold: 1 };
    assert.strictEqual(dest.rentExemptLamports(179, live), 790525, "what the mainnet simulation of that ATA create charged");
    assert.strictEqual(dest.rentExemptLamports(170, live), 767350, "what the mainnet simulation charged for the pump-style mint");
    assert.strictEqual(dest.rentExemptLamports(165, { lamportsPerByteYear: 3480n, exemptionThreshold: 2 }), 2039280, "the pre-change rate still computes");
    assert.strictEqual(dest.rentExemptLamports(165, null), null, "no rent read, no figure");
    assert.deepStrictEqual(dest.decodeRent({ owner: SYSVAR_OWNER, data: rentData(), lamports: 1 }), live);
    assert.strictEqual(dest.decodeRent({ owner: TOKEN, data: rentData(), lamports: 1 }), null, "only the sysvar's own account");
    assert.strictEqual(dest.decodeRent({ owner: SYSVAR_OWNER, data: rentData(0n), lamports: 1 }), null);
    // the builder reads the sysvar in the read it already makes (no extra call); unreadable -> the preview gives no number
    const w = world({ unlocked: 0n, permanent: L1, feeBPending: 5n, noRent: true });
    const { preview } = await build(w);
    assert.strictEqual(w.calls.getMultipleAccountsInfo, 2, "rent rides in the mints/vaults/destinations read");
    assert(preview.opensTokenAccounts.length >= 1 && preview.opensTokenAccounts.every((o) => o.rentLamports === null));
    assert.strictEqual(preview.opensTokenAccountsRentLamports, null);
    const h = pageCtx().dammPreviewHtml({ ...preview, owner: "O", tokenXMint: w.mintA.toBase58(), tokenYMint: w.mintB.toBase58() }, 1, "AAA", "BBB");
    assert(/OPENS/.test(h) && /a small SOL rent deposit, paid by your wallet; it comes back/.test(h) && !/NaN|null SOL/.test(h), h);
  });

  await t("rewards: one its frozen vault cannot pay is never a claim — no CLAIM button, no empty transaction; a frozen reward still emitting blocks the close with nothing pending yet", async () => {
    // permanently locked (or empty), no fees, only a frozen-vault reward pending: nothing LP Rescue can do
    const wl = world({ unlocked: 0n, permanent: L1, reward: { pending: 100n, vaultFrozen: true }, mintB: kp() });
    const [cl] = await damm.scanWalletDammV2(owner.toBase58(), wl.deps);
    assert.deepStrictEqual([cl.status, cl.action, cl.withdrawable], ["LOCKED", "none", false]);
    assert(cl.rewards.length === 1 && cl.rewards[0].blocked === true, "the reward is shown, marked as blocked");
    await rejectsWith("POSITION_LOCKED", () => build(wl), /reward vault is frozen/);
    const we = world({ unlocked: 0n, reward: { pending: 100n, vaultFrozen: true }, mintB: kp() });
    const [ce] = await damm.scanWalletDammV2(owner.toBase58(), we.deps);
    assert.deepStrictEqual([ce.status, ce.action, ce.withdrawable], ["NOT_YET", "none", false]);
    await rejectsWith("NOTHING_TO_DO", () => build(we), /reward vault is frozen/);
    // with fees too: the claim pays the fees and leaves the reward, and says so
    const wfe = world({ unlocked: 0n, permanent: L1, feeAPending: 9n, reward: { pending: 100n, vaultFrozen: true }, mintB: kp() });
    const f = await build(wfe);
    assert.deepStrictEqual(kinds(f.transactions), [["ata", "ata", "claimPositionFee"]]);
    assert(f.preview.rewardLeftUnclaimed && f.preview.claimingFeeXRaw === "9" && f.preview.rewards.length === 0);
    // still emitting into a frozen vault, 0 pending at build time: claim_reward would fail once it accrues on landing,
    // reverting the whole recovery — so the slot is blocked: no claim of it, no close, the liquidity still comes out
    const wm = world({ reward: { pending: 0n, vaultFrozen: true, rate: 1n << 64n }, mintB: kp() });
    const m = await build(wm);
    assert.deepStrictEqual(kinds(m.transactions), [["ata", "ata", "claimPositionFee", "removeAllLiquidity"]]);
    assert(m.preview.action === "claim" && m.preview.rewardLeftUnclaimed && m.preview.hasLiquidity && /reward vault is frozen/.test(m.preview.stayReason));
    const [cm] = await damm.scanWalletDammV2(owner.toBase58(), wm.deps);
    assert(cm.action === "claim" && !cm.canClose && cm.status === "RECOVERABLE" && cm.rewardBlocked);
    // not emitting (rate 0) with nothing pending: a zero claim moves nothing, the close goes ahead
    assert.strictEqual((await build(world({ reward: { pending: 0n, vaultFrozen: true }, mintB: kp() }))).preview.action, "full");
    // the rule itself
    const pool = { liquidity: L1, rewards: [{ initialized: true, rewardRate: 5n, rewardDurationEnd: NOW + 10n, lastUpdateTime: NOW, rewardPerTokenStored: 0n }] };
    const pos0 = { unlocked: L1, vested: 0n, permanent: 0n, rewards: [{ checkpoint: 0n, pending: 0n }] };
    assert.strictEqual(damm.rewardState(pos0, pool, 0, NOW, true).blocked, true, "frozen + emitting + liquidity");
    assert.strictEqual(damm.rewardState({ ...pos0, unlocked: 0n }, pool, 0, NOW, true).blocked, false, "no liquidity: nothing can accrue");
    assert.strictEqual(damm.rewardState(pos0, pool, 0, NOW + 10n, true).blocked, false, "emission over");
    assert.deepStrictEqual(((x) => [x.blocked, x.claimable])(damm.rewardState({ ...pos0, rewards: [{ checkpoint: 0n, pending: 4n }] }, pool, 0, NOW, false)), [false, true]);
  });

  await t("status: liquidity that cannot leave yet is never EMPTY — NOT WITHDRAWABLE YET before activation, MANAGE ON THE DEX for a hook token; EMPTY only when nothing of value is there", async () => {
    const scan = async (o) => (await damm.scanWalletDammV2(owner.toBase58(), world(o).deps))[0];
    const na = await scan({ activationPoint: NOW + 100000n });
    assert.deepStrictEqual([na.status, na.action, na.withdrawable, na.notActive], ["NOT_YET", "none", false, true]);
    assert(na.activatesAt && na.tokenX.rawAmount !== "0");
    const naf = await scan({ activationPoint: NOW + 100000n, feeBPending: 5n });
    assert.deepStrictEqual([naf.status, naf.action], ["NOT_YET", "claim"]);
    assert(naf.diagnostics.some((d) => /the position stays open — its liquidity can be withdrawn here once the pool activates/.test(d)), naf.diagnostics.join(" / "));
    assert(!naf.diagnostics.some((d) => /locked liquidity/.test(d)), "nothing is locked: the copy never says so");
    const b = await build(world({ activationPoint: NOW + 100000n, feeBPending: 5n }));
    assert(b.preview.notActive && /once the pool activates/.test(b.preview.stayReason) && b.preview.waitingX !== "0" && !b.preview.permanentlyLocked && !b.preview.vesting);
    const hk = await scan({ aHook: true });
    assert.deepStrictEqual([hk.status, hk.action, hk.withdrawable], ["MANAGE_ON_DEX", "none", false]);
    const dust = await scan({ unlocked: 1n });
    assert.deepStrictEqual([dust.status, dust.action], ["EMPTY", "none"], "dust that pays no token is empty in practice");
    const empty = await scan({ unlocked: 0n });
    assert.deepStrictEqual([empty.status, empty.action], ["EMPTY", "close"]);
    const fr = await scan({ reward: { pending: 5n, vaultFrozen: true }, mintB: kp() });
    assert.strictEqual(fr.status, "RECOVERABLE", "the liquidity comes out; only the reward stays");
    assert(fr.diagnostics.some((d) => /the position stays open — a reward it is owed cannot be paid right now/.test(d)) && !fr.diagnostics.some((d) => /locked liquidity/.test(d)));
    // the page knows both new badges
    assert(/NOT_YET:\s+\{ cls: "b-orange", label: "NOT WITHDRAWABLE YET" \}/.test(HTML) && /MANAGE_ON_DEX: \{ cls: "b-yellow", label: "MANAGE ON THE DEX" \}/.test(HTML));
  });

  await t("compounding pool with an empty reserve: no price, so the minimum is the NET estimate (never the gross of a transfer-fee token)", async () => {
    const w = world({ collectFeeMode: 2, sqrtMin: 0n, sqrtMax: 0n, sqrtPrice: 0n, tokenAAmount: 0n, tokenBAmount: 10n ** 12n, poolLiquidity: L1 * 10n, bFee: { bps: 100 } });
    const { preview } = await build(w);
    assert.strictEqual(preview.minimumYRaw, preview.estimatedYRaw, "minimum = net estimate: the program compares the amount after the fee");
    assert(BigInt(preview.minimumYRaw) < BigInt(preview.grossEstimatedYRaw));
    assert.strictEqual(preview.minimumYRaw, "99000000000");
  });

  await t("vesting-account program scans never go to the primary (paid) RPC: the public node, unless the caller hands in a connection", () => {
    const stub = { stub: true };
    assert.deepStrictEqual(damm.gpaConnections({ gpaConnection: stub }), [stub]);
    const conns = damm.gpaConnections({ connection: stub });
    assert(conns.length === 1 && conns[0] !== stub && conns[0].rpcEndpoint === rpc.PUBLIC_FALLBACK, "an adapter's own primary connection is not used for program scans");
    assert.strictEqual(damm.callerGpa({}), null, "production (no caller connection): the public node");
    assert.strictEqual(damm.callerGpa({ connection: stub }), stub);
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "meteora-damm-v2.js"), "utf8");
    assert.strictEqual((src.match(/gpaConnection: callerGpa\(deps\)/g) || []).length, 3, "the wallet scan, the position scan and the builder all pass it");
  });

  await t("page: a claim kept open for a reason other than a lock never says 'locked'; DAMM v2 has the price-move selector and names a slippage failure", () => {
    const p = pageCtx();
    const base = { protocol: "meteora-damm-v2", pool: "P", position: "Q", owner: "O", claimOnly: true, positionRemains: true, willClosePosition: false,
      claimingFeeX: "0", claimingFeeY: "1", rewards: [], stillLockedX: "0", stillLockedY: "0", slippageBps: 100 };
    const na = p.dammPreviewHtml({ ...base, hasLiquidity: false, notActive: true, activatesAt: "2027-01-01 00:00:00 UTC", waitingX: "10", waitingY: "20" }, 1, "AAA", "BBB");
    assert(!/STILL LOCKED/.test(na) && !/locked/i.test(na), na);
    assert(/NOT YET WITHDRAWABLE/.test(na) && /10 AAA/.test(na) && /the pool has not activated yet/.test(na) && /2027-01-01 00:00:00 UTC/.test(na) && /once the pool activates/.test(na));
    const fr = p.dammPreviewHtml({ ...base, hasLiquidity: true, rewardLeftUnclaimed: true, estimatedX: "1", estimatedY: "2", minimumX: "0.9", minimumY: "1.9" }, 1, "AAA", "BBB");
    assert(!/STILL LOCKED/.test(fr) && !/locked part stays/.test(fr) && !/locked liquidity/.test(fr), fr);
    assert(/REWARD LEFT/.test(fr) && /stays OPEN in your wallet — it holds a reward that cannot be paid right now/.test(fr));
    const lk = p.dammPreviewHtml({ ...base, hasLiquidity: true, vesting: true, estimatedX: "1", estimatedY: "2", minimumX: "0.9", minimumY: "1.9" }, 1, "AAA", "BBB");
    assert(/STILL LOCKED/.test(lk) && /the locked part stays in the position/.test(lk), "a real lock keeps its copy");
    const vr = p.dammPreviewHtml({ ...base, hasLiquidity: false, vesting: true, vestingLeftAlone: true, vestingReadFailed: true }, 1, "AAA", "BBB");
    assert(/could not be read just now/.test(vr) && !/could not be matched/.test(vr));
    // the selector: sent for DAMM v2, shown when the withdrawal removes liquidity
    const ow = fnSrc("openWithdraw");
    assert(/isOrcaOpen \|\| isDammOpen \? \{ pool: p\.poolAddress, position: p\.positionAddress, owner: wPubkey, slippageBps: slippageChoice\(\) \}/.test(ow));
    assert(/!\(isOrcaOpen \|\| \(isDammOpen && p\.withdrawsLiquidity\)\)/.test(ow));
    assert(/pv\.protocol === "orca-whirlpool" \|\| pv\.protocol === "meteora-damm-v2"\) \$\("m-slip-wrap"\)\.classList\.toggle\("hidden", !hasLiq\)/.test(ow));
    // ExceededSlippage (6002) from DAMM v2 is a price move, before signing and at the up-front simulation
    const sc = {}; vm.createContext(sc); vm.runInContext(fnSrc("noFeeSol") + "\n" + fnSrc("dammSlippageErr") + "\n" + fnSrc("simFailText"), sc);
    assert(/pool price has moved more than the price-move protection allows/.test(sc.simFailText({ InstructionError: [3, { Custom: 6002 }] }, "meteora-damm-v2")));
    assert(/chain state may have moved/.test(sc.simFailText({ InstructionError: [3, { Custom: 6002 }] }, "orca-whirlpool")), "6002 is DAMM v2's code only");
    assert(/simFailText\(sim\.value\.err, pv\.protocol\)/.test(ow));
    assert(/dammSlippageErr\(sim2\.value\.err, activeWithdraw\.meta\.preview\.protocol\)/.test(fnSrc("runWithdrawInner")));
  });

  // ======================= nothing here signs or sends =======================
  await t("source: the adapter never signs, sends or makes keys, and never reads chain state through the SDK", () => {
    for (const f of ["meteora-damm-v2.js", "index.js", "destinations.js"]) {
      const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", f), "utf8").replace(/\/\/.*$/gm, "");
      for (const bad of [/sendTransaction/, /sendRawTransaction/, /signTransaction/, /signAllTransactions/, /\.sign\(/, /partialSign/, /Keypair/, /secretKey/, /fromSecretKey/, /getBlockTime/, /cp-amm-sdk/]) {
        assert(!bad.test(src), f + " must not contain " + bad);
      }
    }
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "meteora-damm-v2.js"), "utf8");
    assert(/getProgramAccounts\(DAMM_PROGRAM, \{[\s\S]{0,120}filters: \[\{ dataSize: ACC\.vesting\.size \}, \{ memcmp: \{ offset: 8/.test(src), "the only program scan is filtered");
    assert.strictEqual((src.match(/getProgramAccounts\(/g) || []).length, 1);
  });

  console.log(pass + " passed" + (process.exitCode ? " — WITH FAILURES" : ""));
})();
