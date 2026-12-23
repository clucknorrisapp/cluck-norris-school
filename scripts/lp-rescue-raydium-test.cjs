#!/usr/bin/env node
// LP Rescue — Raydium CLMM withdrawal guards. Offline: synthetic chain data (real SDK account layouts),
// never touches the network and never signs or sends.
//   node scripts/lp-rescue-raydium-test.cjs
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { PublicKey, Keypair, Transaction, SystemProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync, createCloseAccountInstruction } = require("@solana/spl-token");
const BN = require("bn.js");
const sdk = require("@raydium-io/raydium-sdk-v2");

const ray = require("../lib/lp-rescue/raydium-clmm");
const lp = require("../lib/lp-rescue");
const orca = require("../lib/lp-rescue/orca-whirlpool");
const meteora = require("../lib/lp-rescue/meteora-dlmm");
const damm = require("../lib/lp-rescue/meteora-damm-v2");
const rpc = require("../lib/rpc");

const CLMM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
const ORCA = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN22 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const LOCK_AUTH = new PublicKey("kN1kEznaF5Xbd8LYuqtEFcxzWSBk5Fv6ygX6SqEGJVy");
let pass = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log("ok  " + name); }
  catch (e) { console.error("FAIL " + name + "\n  " + (e.stack || e)); process.exitCode = 1; }
}
async function rejectsWith(code, fn) {
  try { await fn(); } catch (e) { assert.strictEqual(e.code, code, "expected " + code + ", got " + e.code + ": " + e.message); return; }
  assert.fail("expected " + code + " but nothing was thrown");
}
const kp = () => Keypair.generate().publicKey;
const owner = kp(), stranger = kp(), attacker = kp();

// ---------------- synthetic accounts, encoded with the SDK's own layouts ----------------
function zeroDecoded(layout) { return layout.decode(Buffer.alloc(layout.span)); }
function encode(layout, obj) { const b = Buffer.alloc(layout.span); layout.encode(obj, b); return b; }
function mintData(decimals) { const b = Buffer.alloc(82); b[44] = decimals; b[45] = 1; return b; }

// Token-2022 mint with a TransferFeeConfig (bps now; newer fee takes effect at epoch 501, current epoch is 500).
function feeMintData(decimals, bps, newerBps = bps, maxFee = 2n ** 63n) {
  const b = Buffer.alloc(166 + 4 + 108);
  b[44] = decimals; b[45] = 1; b[165] = 1;
  b.writeUInt16LE(1, 166); b.writeUInt16LE(108, 168);
  let o = 170 + 64 + 8;
  b.writeBigUInt64LE(0n, o); b.writeBigUInt64LE(maxFee, o + 8); b.writeUInt16LE(bps, o + 16); o += 18;
  b.writeBigUInt64LE(501n, o); b.writeBigUInt64LE(maxFee, o + 8); b.writeUInt16LE(newerBps, o + 16);
  return b;
}
function world({ mintBFee = null, nftProgram = TOKEN, mintA = WSOL, mintB = kp(), rewardMint = kp(), tickLower = -600, tickUpper = 600, tickCurrent = 0,
                 liquidity = new BN("1000000000000"), feeA = 0, feeB = 0, holder = owner, nftAccountIsAta = true, lockHolder = false,
                 rewardOwed = 0, spacing = 60, withReward = true } = {}) {
  const nftMint = kp(), poolId = kp(), vaultA = kp(), vaultB = kp(), rewardVault = kp();
  const accounts = new Map();
  const put = (k, o, data) => accounts.set(k.toBase58(), { owner: o, data, lamports: 1 });
  put(nftMint, nftProgram, mintData(0));
  put(mintA, TOKEN, mintData(9)); if (mintBFee) put(mintB, TOKEN22, feeMintData(6, mintBFee.bps, mintBFee.newerBps, mintBFee.maxFee)); else put(mintB, TOKEN, mintData(6)); put(rewardMint, TOKEN, mintData(6));
  const pool = zeroDecoded(sdk.PoolInfoLayout);
  Object.assign(pool, {
    mintA, mintB, vaultA, vaultB, mintDecimalsA: 9, mintDecimalsB: 6, tickSpacing: spacing, tickCurrent,
    sqrtPriceX64: sdk.TickUtil.getSqrtPriceAtTick(tickCurrent), liquidity: new BN(1),
  });
  if (withReward) { pool.rewardInfos[0].mint = rewardMint; pool.rewardInfos[0].vault = rewardVault; pool.rewardInfos[0].state = 2; }
  pool.rewardInfos.forEach((r, i) => { if (!(withReward && i === 0)) { r.mint = PublicKey.default; r.vault = PublicKey.default; } });
  put(poolId, new PublicKey(CLMM), encode(sdk.PoolInfoLayout, pool));
  const position = zeroDecoded(sdk.PersonalPositionLayout);
  Object.assign(position, { nftMint, poolId, tickLower, tickUpper, liquidity, tokenFeesOwedA: new BN(feeA), tokenFeesOwedB: new BN(feeB) });
  position.rewardInfos[0].rewardAmountOwed = new BN(rewardOwed);
  const posPk = ray.positionPda(nftMint);
  put(posPk, new PublicKey(CLMM), encode(sdk.PersonalPositionLayout, position));
  for (const tk of [tickLower, tickUpper]) {
    const start = sdk.TickArrayUtil.getTickArrayStartIndex(tk, spacing);
    const arr = zeroDecoded(sdk.TickArrayLayout);
    arr.poolId = poolId; arr.startTickIndex = start;
    arr.ticks.forEach((tick, i) => { tick.tick = start + i * spacing; });
    put(sdk.getPdaTickArrayAddress(new PublicKey(CLMM), poolId, start).publicKey, new PublicKey(CLMM), encode(sdk.TickArrayLayout, arr));
  }
  const nftAcct = nftAccountIsAta ? getAssociatedTokenAddressSync(nftMint, holder, false, nftProgram) : kp();
  const connection = {
    async getAccountInfo(k) { return accounts.get(k.toBase58()) || null; },
    async getEpochInfo() { return { epoch: 500 }; },
    async getMultipleAccountsInfo(ks) { return ks.map((k) => accounts.get(k.toBase58()) || null); },
    async getParsedTokenAccountsByOwner(o, f) {
      assert(f.mint && f.mint.equals(nftMint), "must filter by the position NFT mint");
      if (lockHolder || !o.equals(holder)) return { value: [] };
      return { value: [{ pubkey: nftAcct, account: { owner: nftProgram, data: { parsed: { info: { mint: nftMint.toBase58(), owner: holder.toBase58(), tokenAmount: { amount: "1" } } } } } }] };
    },
    async getTokenLargestAccounts() { return { value: [{ address: nftAcct, amount: "1" }] }; },
    async getParsedAccountInfo() { return { value: { data: { parsed: { info: { owner: lockHolder ? LOCK_AUTH.toBase58() : holder.toBase58() } } } } }; },
  };
  return { connection, nftMint, poolId, posPk, nftAcct, mintA, mintB, rewardMint, pool, position, accounts, vaultA, vaultB, rewardVault };
}

(async () => {
  await t("slippage: default 1%, bounded, integers only", () => {
    assert.strictEqual(ray.parseSlippageBps(undefined), 100);
    assert.strictEqual(ray.parseSlippageBps(""), 100);
    assert.strictEqual(ray.parseSlippageBps(50), 50);
    assert.strictEqual(ray.parseSlippageBps("500"), 500);
    for (const bad of [0, -1, 501, 10000, 1.5, "abc", NaN, Infinity]) {
      assert.throws(() => ray.parseSlippageBps(bad), (e) => e.code === "BAD_SLIPPAGE", "must reject " + bad);
    }
  });

  await t("ownership: position account must be owned by the CLMM program and be its NFT's PDA", async () => {
    const w = world();
    w.accounts.get(w.posPk.toBase58()).owner = new PublicKey("11111111111111111111111111111111");
    await rejectsWith("NOT_RAYDIUM_POSITION", () => ray.verifyPositionOwnership(w.connection, w.posPk, owner));
    const w2 = world();
    await rejectsWith("POSITION_NOT_FOUND", () => ray.verifyPositionOwnership(w2.connection, kp(), owner));
    // a CLMM-owned account that is not the personal-position PDA of the NFT it names
    const w3 = world();
    const other = kp();
    w3.accounts.set(other.toBase58(), w3.accounts.get(w3.posPk.toBase58()));
    await rejectsWith("NOT_RAYDIUM_POSITION", () => ray.verifyPositionOwnership(w3.connection, other, owner));
  });

  await t("ownership: the NFT must be held (amount 1) by the requester; legacy and Token-2022 both verify", async () => {
    for (const nftProgram of [TOKEN, TOKEN22]) {
      const w = world({ nftProgram });
      const r = await ray.verifyPositionOwnership(w.connection, w.posPk, owner);
      assert(r.mint.equals(w.nftMint) && r.tokenAccount.equals(w.nftAcct) && r.nftProgram.equals(nftProgram));
      await rejectsWith("NOT_POSITION_OWNER", () => ray.verifyPositionOwnership(w.connection, w.posPk, stranger));
    }
  });

  await t("ownership: an NFT held in a non-ATA account is verified as held and signed for as that account", async () => {
    const w = world({ nftAccountIsAta: false });
    const r = await ray.verifyPositionOwnership(w.connection, w.posPk, owner);
    assert(r.tokenAccount.equals(w.nftAcct));
  });

  await t("lock: an NFT parked in Raydium's lock program is POSITION_LOCKED for everyone, not a bare ownership error", async () => {
    const w = world({ lockHolder: true });
    await rejectsWith("POSITION_LOCKED", () => ray.verifyPositionOwnership(w.connection, w.posPk, owner));
    await rejectsWith("POSITION_LOCKED", () => ray.verifyPositionOwnership(w.connection, w.posPk, stranger));
    assert.strictEqual(ray.CLMM_LOCK_AUTH_ID, LOCK_AUTH.toBase58());
  });

  await t("price band: wide in-range position gets non-zero minimums on both sides, never above the estimate", () => {
    const sp = sdk.TickUtil.getSqrtPriceAtTick(0);
    const q = ray.priceBandQuote({ sqrtPriceX64: sp, sqrtLowerX64: sdk.TickUtil.getSqrtPriceAtTick(-6000), sqrtUpperX64: sdk.TickUtil.getSqrtPriceAtTick(6000), liquidity: new BN("1000000000000"), slippageBps: 100 });
    assert(q.estA.gtn(0) && q.estB.gtn(0));
    assert(q.minA.gtn(0) && q.minB.gtn(0) && q.minA.lt(q.estA) && q.minB.lt(q.estB));
    assert.strictEqual(q.narrowed, false);
    const q5 = ray.priceBandQuote({ sqrtPriceX64: sp, sqrtLowerX64: sdk.TickUtil.getSqrtPriceAtTick(-6000), sqrtUpperX64: sdk.TickUtil.getSqrtPriceAtTick(6000), liquidity: new BN("1000000000000"), slippageBps: 500 });
    assert(q5.minA.lt(q.minA) && q5.minB.lt(q.minB), "a wider band tolerates more");
  });

  await t("price band: out-of-range position keeps its single-token minimum; the other side is legitimately zero", () => {
    const q = ray.priceBandQuote({ sqrtPriceX64: sdk.TickUtil.getSqrtPriceAtTick(-6000), sqrtLowerX64: sdk.TickUtil.getSqrtPriceAtTick(0), sqrtUpperX64: sdk.TickUtil.getSqrtPriceAtTick(600), liquidity: new BN("1000000000000"), slippageBps: 100 });
    assert(q.estA.gtn(0) && q.estB.isZero() && q.minA.gtn(0) && q.minB.isZero());
  });

  await t("price band: a range narrower than the band is narrowed, never left with zero minimums", () => {
    const q = ray.priceBandQuote({ sqrtPriceX64: sdk.TickUtil.getSqrtPriceAtTick(0), sqrtLowerX64: sdk.TickUtil.getSqrtPriceAtTick(-10), sqrtUpperX64: sdk.TickUtil.getSqrtPriceAtTick(10), liquidity: new BN("1000000000000"), slippageBps: 100 });
    assert.strictEqual(q.narrowed, true);
    assert(q.bandUnits > 0n && q.bandUnits < 100n * ray.BAND_UNITS_PER_BPS);
    assert(q.minA.muln(10).gte(q.estA) && q.minB.muln(10).gte(q.estB), "each side keeps at least a tenth of its estimate");
    ray.assertMinimumsMatchQuote(q, q.minA, q.minB);
  });

  await t("price band: ONE material side with a zero minimum narrows the band (USD1/USDC-shaped range -81..98, pool tick -11)", () => {
    const sp = sdk.TickUtil.getSqrtPriceAtTick(-11);
    const args = { sqrtPriceX64: sp, sqrtLowerX64: sdk.TickUtil.getSqrtPriceAtTick(-81), sqrtUpperX64: sdk.TickUtil.getSqrtPriceAtTick(98), liquidity: new BN("1000000000000"), slippageBps: 100 };
    const q = ray.priceBandQuote(args);
    assert(q.estA.gtn(0) && q.estB.gtn(0));
    assert.strictEqual(q.narrowed, true, "a 1% band takes the price below the range: B would be zero");
    assert(q.minA.gtn(0) && q.minB.gtn(0), "both sides protected");
    assert(q.minB.muln(10).gte(q.estB), "the side that would have zeroed keeps a tenth of its estimate");
    assert.strictEqual(q.bandUpUnits, 100n * ray.BAND_UNITS_PER_BPS, "only the DOWN band (B's) is narrowed; the up band keeps the requested 1%");
    assert(q.bandDownUnits < q.bandUpUnits);
    ray.assertMinimumsMatchQuote(q, q.minA, q.minB);
    assert.throws(() => ray.assertMinimumsMatchQuote(q, q.minA, new BN(0)), (e) => e.code === "BUILD_FAILED");
    assert.throws(() => ray.assertMinimumsMatchQuote(q, new BN(0), q.minB), (e) => e.code === "BUILD_FAILED");
  });

  await t("price band: materiality is by VALUE; a tiny side of a large position near an edge keeps the requested band", () => {
    const T = sdk.TickUtil;
    // 25%-wide range (ticks -11000..-8800 around price tick -10990, 10 ticks inside the LOWER edge): nearly all token A, a sliver of B.
    const args = { sqrtPriceX64: T.getSqrtPriceAtTick(-10990), sqrtLowerX64: T.getSqrtPriceAtTick(-11000), sqrtUpperX64: T.getSqrtPriceAtTick(-8800), liquidity: new BN("1000000000000000"), slippageBps: 100 };
    const q = ray.priceBandQuote(args);
    assert(q.estA.gtn(0) && q.estB.gtn(0) && !q.matB && q.matA, "B is a sliver by value");
    assert.strictEqual(q.narrowed, false, "the sliver does not narrow the band");
    assert.strictEqual(q.bandUnits, 100n * ray.BAND_UNITS_PER_BPS);
    assert(q.minA.gtn(0));
    ray.assertMinimumsMatchQuote(q, q.minA, new BN(0));   // the immaterial side may carry a zero minimum
    // price 1 tick under the UPPER edge of a wide range: A is the sliver, B material; the down band stays requested
    const up = ray.priceBandQuote({ sqrtPriceX64: T.getSqrtPriceAtTick(-8801), sqrtLowerX64: T.getSqrtPriceAtTick(-11000), sqrtUpperX64: T.getSqrtPriceAtTick(-8800), liquidity: new BN("1000000000000000"), slippageBps: 500 });
    assert(up.matB && !up.matA && up.bandDownUnits === 500n * ray.BAND_UNITS_PER_BPS && up.minB.gtn(0));
    // empty position: nothing material, nothing narrowed
    const z = ray.priceBandQuote({ ...args, liquidity: new BN(0) });
    assert(!z.matA && !z.matB && !z.narrowed);
  });


  await t("transfer fees: net estimate and minimums (worst of this and next epoch), exact against the program's rule", async () => {
    const mintKey = kp();
    const acc = { owner: TOKEN22, data: feeMintData(6, 300, 1000, 50000n), lamports: 1 };
    const nets = await ray.transferFeeNets({ async getEpochInfo() { return { epoch: 500 }; } }, new Map([[mintKey.toBase58(), { key: mintKey, acc }]]), [mintKey]);
    const n = nets.get(mintKey.toBase58());
    assert.strictEqual(n.now(new BN(1000000)).toString(), "970000", "300 bps now");
    assert.strictEqual(n.worst(new BN(1000000)).toString(), "950000", "next epoch is 1000 bps, capped at 50000 raw: the worst is the larger fee");
    assert.strictEqual(n.now(new BN(10)).toString(), "9", "fee rounds up (ceil) like the program");
    // the next epoch's fee only counts when the epoch ends inside the transaction's validity window
    const netsAt = async (slotIndex, slotsInEpoch) => (await ray.transferFeeNets({ async getEpochInfo() { return { epoch: 500, slotIndex, slotsInEpoch }; } }, new Map([[mintKey.toBase58(), { key: mintKey, acc }]]), [mintKey])).get(mintKey.toBase58());
    const mid = await netsAt(100000, 432000);
    assert.strictEqual(mid.worst(new BN(1000000)).toString(), "970000", "mid-epoch: only the current epoch's fee applies");
    const edge = await netsAt(432000 - 100, 432000);
    assert.strictEqual(edge.worst(new BN(1000000)).toString(), "950000", "100 slots before the boundary: the next epoch's fee applies");
    const justOut = await netsAt(432000 - ray.EPOCH_BOUNDARY_WINDOW_SLOTS - 1, 432000);
    assert.strictEqual(justOut.worst(new BN(1000000)).toString(), "970000", "just outside the window");
    const justIn = await netsAt(432000 - ray.EPOCH_BOUNDARY_WINDOW_SLOTS, 432000);
    assert.strictEqual(justIn.worst(new BN(1000000)).toString(), "950000", "at the window edge: still protected");
    // legacy mint and a Token-2022 mint with no fee extension: no entry
    const legacy = { owner: TOKEN, data: mintData(6), lamports: 1 };
    assert.strictEqual((await ray.transferFeeNets({}, new Map([[mintKey.toBase58(), { key: mintKey, acc: legacy }]]), [mintKey])).size, 0);
    // an unreadable epoch refuses rather than guessing "no fee"
    await rejectsWith("RPC_SCAN_FAILED", () => ray.transferFeeNets({ async getEpochInfo() { throw new Error("down"); } }, new Map([[mintKey.toBase58(), { key: mintKey, acc }]]), [mintKey]));
  });

  await t("build (fee-bearing mint B, 300 bps): minimums and estimates are NET, so the program's (amount - fee) >= min check holds", async () => {
    for (const tickCurrent of [0, -6000, 6000]) {   // in range, below range (all A), above range (all B)
      const { transactions, preview } = await build({ mintBFee: { bps: 300, newerBps: 300 }, tickCurrent, feeB: 1000 });
      const d = transactions[0].instructions.filter((i) => i.programId.toBase58() === CLMM)[0];
      const minB = new BN(d.data.subarray(32, 40), "le");
      const gross = new BN(preview.grossEstimatedYRaw), est = new BN(preview.estimatedYRaw);
      if (gross.gtn(1000)) {
        assert(est.lt(gross), "estimate is net of the fee");
        assert(minB.lte(est), "minimum never exceeds what arrives");
        // the program computes: amountOut - ceil(amountOut*300/10000) >= min, at the band-edge amount (<= gross)
        assert(minB.gtn(0) || tickCurrent === -6000);
      }
      if (tickCurrent === 6000) assert.strictEqual(est.toString(), gross.sub(gross.muln(300).addn(9999).divn(10000)).toString(), "all-B position: net = gross - ceil fee");
      assert.strictEqual(preview.transferFee, true); assert.strictEqual(preview.transferFeeY, true); assert.strictEqual(preview.transferFeeX, false); assert.strictEqual(preview.hasLiquidity, true); assert(preview.grossEstimatedY !== undefined);
    }
    // a Token-2022 mint with a TransferFeeConfig of 0 bps (PYUSD) withholds nothing: no fee flags, no card label
    const zero = await build({ mintBFee: { bps: 0, newerBps: 0, maxFee: 0n }, tickCurrent: 6000, feeB: 1000 });
    assert.strictEqual(zero.preview.transferFee, false); assert.strictEqual(zero.preview.transferFeeY, false); assert.strictEqual(zero.preview.estimatedYRaw, zero.preview.grossEstimatedYRaw);
    const plain = await build({ tickCurrent: 6000 });
    assert.strictEqual(plain.preview.transferFee, false);
    assert.strictEqual(plain.preview.estimatedYRaw, plain.preview.grossEstimatedYRaw);
  });

  await t("minimum guard: below the quote or both zero with value is refused; zero where the quote is zero is fine", () => {
    const q = { estA: new BN(5000), estB: new BN(4000), minA: new BN(3000), minB: new BN(0) };
    assert.throws(() => ray.assertMinimumsMatchQuote(q, new BN(3000), new BN(0)), (e) => e.code === "BUILD_FAILED", "zero on a material side");
    ray.assertMinimumsMatchQuote(q, new BN(3500), new BN(10));
    ray.assertMinimumsMatchQuote({ ...q, minB: new BN(0), estB: new BN(0) }, new BN(3000), new BN(0));
    assert.throws(() => ray.assertMinimumsMatchQuote(q, new BN(2999), new BN(0)), (e) => e.code === "BUILD_FAILED");
    assert.throws(() => ray.assertMinimumsMatchQuote({ ...q, minA: new BN(0) }, new BN(0), new BN(0)), (e) => e.code === "BUILD_FAILED");
    ray.assertMinimumsMatchQuote({ estA: new BN(0), estB: new BN(0), minA: new BN(0), minB: new BN(0) }, new BN(0), new BN(0));
  });

  await t("no extra signers: only the owner may be required to sign", () => {
    const ok = new Transaction().add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: stranger, lamports: 1 }));
    ok.feePayer = owner;
    ray.assertOnlyOwnerSigns(ok, owner);
    const eph = kp();
    const bad = new Transaction().add(SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: eph, lamports: 1, space: 0, programId: SystemProgram.programId }));
    bad.feePayer = owner;
    assert.throws(() => ray.assertOnlyOwnerSigns(bad, owner), (e) => e.code === "EXTRA_SIGNER");
    const fp = new Transaction().add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: stranger, lamports: 1 }));
    fp.feePayer = stranger;
    assert.throws(() => ray.assertOnlyOwnerSigns(fp, owner), (e) => e.code === "EXTRA_SIGNER");
  });

  // ---- the full build, against synthetic chain data ----
  async function build(opts = {}, args = {}) {
    const w = world(opts);
    const out = await ray.buildFullWithdrawalRaydiumClmm({ position: w.posPk.toBase58(), owner: (args.owner || owner).toBase58(), slippageBps: args.slippageBps }, { connection: w.connection });
    return { w, ...out };
  }
  const prog = (ix) => ix.programId.toBase58();

  await t("build (SOL pair, in range, reward pool): one owner-only tx — ATAs, decrease 100%, close, wrapped SOL unwrapped to the owner", async () => {
    const { w, transactions, preview } = await build({ feeA: 1234, feeB: 5678, rewardOwed: 99 });
    assert.strictEqual(transactions.length, 1);
    const tx = transactions[0];
    assert(tx.feePayer.equals(owner));
    const signers = new Set(tx.instructions.flatMap((i) => i.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())));
    assert.deepStrictEqual([...signers], [owner.toBase58()]);
    const progs = new Set(tx.instructions.map(prog));
    assert.deepStrictEqual([...progs].sort(), [CLMM, "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", TOKEN.toBase58()].sort());
    const dec = tx.instructions.filter((i) => prog(i) === CLMM);
    assert.strictEqual(dec.length, 2, "exactly one decrease and one close");
    // destinations: the owner's ATAs, taken from the instruction itself
    const d = dec[0];
    assert(d.keys[9].pubkey.equals(getAssociatedTokenAddressSync(WSOL, owner)), "token A goes to the owner's wSOL ATA");
    assert(d.keys[10].pubkey.equals(getAssociatedTokenAddressSync(w.mintB, owner)));
    assert(d.keys[1].pubkey.equals(w.nftAcct));
    const last = tx.instructions[tx.instructions.length - 1];
    assert(prog(last) === TOKEN.toBase58() && last.data[0] === 9 && last.keys[1].pubkey.equals(owner), "wSOL ATA closed to the owner");
    // preview is decoded from the instruction
    assert.strictEqual(preview.protocol, "raydium-clmm");
    assert.strictEqual(preview.unwrapsWsol, true, "the preview says the owner's wSOL account is closed");
    assert.strictEqual(preview.unprotectedX, false); assert.strictEqual(preview.unprotectedY, false);
    assert.strictEqual(preview.slippageMode, "price");
    assert.strictEqual(preview.willClosePosition, true);
    assert.strictEqual(preview.transactionCount, 1);
    assert.strictEqual(preview.simulateUpFront, 1);
    assert.strictEqual(preview.pool, w.poolId.toBase58());
    assert.strictEqual(preview.tokenXMint, WSOL.toBase58());
    assert(new BN(preview.minimumXRaw).gtn(0) && new BN(preview.minimumYRaw).gtn(0));
    assert(new BN(preview.minimumXRaw).lt(new BN(preview.estimatedXRaw)));
    assert.strictEqual(new BN(d.data.subarray(24, 32), "le").toString(), preview.minimumXRaw, "preview minimum IS the instruction's minimum");
    assert.strictEqual(new BN(d.data.subarray(32, 40), "le").toString(), preview.minimumYRaw);
    assert.strictEqual(new BN(d.data.subarray(8, 24), "le").toString(), "1000000000000", "100% of the liquidity");
    assert.strictEqual(preview.claimingFeeXRaw, "1234");
    assert.strictEqual(preview.claimingFeeYRaw, "5678");
    assert.strictEqual(preview.rewards.length, 1);
    assert.strictEqual(preview.rewards[0].raw, "99");
  });

  await t("build: Token-2022 position NFT is closed through the Token-2022 program", async () => {
    const { transactions, w } = await build({ nftProgram: TOKEN22, mintA: kp() });
    const close = transactions[0].instructions.filter((i) => prog(i) === CLMM).pop();
    assert(close.keys[5].pubkey.equals(TOKEN22));
    assert(close.keys[2].pubkey.equals(w.nftAcct));
  });

  await t("build: out-of-range position (all one token) builds with a real minimum on that token", async () => {
    const { preview } = await build({ tickCurrent: -3000, mintA: kp() });
    assert(new BN(preview.estimatedXRaw).gtn(0) && preview.estimatedYRaw === "0");
    assert(new BN(preview.minimumXRaw).gtn(0));
  });

  await t("build: a position narrower than the slippage band is narrowed and says so in the preview", async () => {
    const { preview } = await build({ tickLower: -10, tickUpper: 10, spacing: 1, mintA: kp() });
    assert.strictEqual(preview.slippageNarrowed, true);
    assert(preview.slippageBpsEffective < preview.slippageBps && preview.slippageBpsEffective > 0);
    assert(new BN(preview.minimumXRaw).gtn(0) && new BN(preview.minimumYRaw).gtn(0));
  });

  await t("build: an empty position is a bare close — no token accounts created, nothing to unwrap", async () => {
    const { transactions } = await build({ liquidity: new BN(0) });
    const ixs = transactions[0].instructions;
    assert.strictEqual(ixs.length, 1);
    assert.strictEqual(prog(ixs[0]), CLMM);
  });

  await t("build: no reward slot means no reward accounts on the decrease", async () => {
    const { transactions } = await build({ withReward: false, mintA: kp() });
    const d = transactions[0].instructions.find((i) => prog(i) === CLMM);
    assert.strictEqual(d.keys.length, 16);
  });

  await t("build: a non-owner is refused with NOT_POSITION_OWNER before anything is built", async () => {
    const w = world();
    await rejectsWith("NOT_POSITION_OWNER", () => ray.buildFullWithdrawalRaydiumClmm({ position: w.posPk.toBase58(), owner: stranger.toBase58() }, { connection: w.connection }));
  });

  await t("destinations: a live SPL delegate on the owner's token account (the drainer setup) is refused before anything is built; a spent one is fine; a bare close reads none", async () => {
    const acct = (w, mint, delegate, allowance) => {
      const b = Buffer.alloc(165); mint.toBuffer().copy(b, 0); owner.toBuffer().copy(b, 32);
      b.writeUInt32LE(1, 72); delegate.toBuffer().copy(b, 76); b[108] = 1; b.writeBigUInt64LE(allowance, 121);
      return { owner: TOKEN, data: b, lamports: 2039280, executable: false };
    };
    const w = world({ feeA: 1234, feeB: 5678 });
    const ataB = getAssociatedTokenAddressSync(w.mintB, owner);
    const run = (x) => ray.buildFullWithdrawalRaydiumClmm({ position: x.posPk.toBase58(), owner: owner.toBase58() }, { connection: x.connection });
    w.accounts.set(ataB.toBase58(), acct(w, w.mintB, attacker, (1n << 64n) - 1n));
    await assert.rejects(run(w), (e) => e.code === "DESTINATION_UNSAFE" && e.message.includes(attacker.toBase58()) && e.message.includes(w.mintB.toBase58()) && /any amount/.test(e.message));
    // the reward destination and the wSOL account are covered too
    const wr = world({ rewardOwed: 9 }); wr.accounts.set(getAssociatedTokenAddressSync(wr.rewardMint, owner).toBase58(), acct(wr, wr.rewardMint, attacker, 5n));
    await assert.rejects(run(wr), (e) => e.code === "DESTINATION_UNSAFE" && /move 5 raw units/.test(e.message));
    const ws = world({ feeA: 1 }); ws.accounts.set(getAssociatedTokenAddressSync(WSOL, owner).toBase58(), acct(ws, WSOL, attacker, 1n));
    await assert.rejects(run(ws), (e) => e.code === "DESTINATION_UNSAFE" && /wrapped-SOL/.test(e.message));
    // a delegate whose allowance is spent cannot move anything
    w.accounts.set(ataB.toBase58(), acct(w, w.mintB, attacker, 0n));
    assert.strictEqual((await run(w)).preview.protocol, "raydium-clmm");
    // an empty position is a bare close: it pays into nothing, so nothing there can refuse it
    const we = world({ liquidity: new BN(0) }); we.accounts.set(getAssociatedTokenAddressSync(we.mintB, owner).toBase58(), acct(we, we.mintB, attacker, 7n));
    assert.strictEqual((await run(we)).transactions.length, 1);
  });

  await t("destinations: the Meteora DLMM builder refuses a delegated payout account (token, Token-2022 token, reward) before the SDK builds anything; clean or absent accounts build", async () => {
    const DLMM = require("@meteora-ag/dlmm");
    const realCreate = DLMM.create, realConn = rpc.connection;
    const mintX = kp(), mintY = kp(), rewardMint = kp(), poolPk = kp(), posPk = kp();
    const accounts = new Map();
    let built = 0, readFails = false;
    const acct = (mint, prog, delegate, allowance) => {
      const b = Buffer.alloc(165); mint.toBuffer().copy(b, 0); owner.toBuffer().copy(b, 32);
      b.writeUInt32LE(1, 72); delegate.toBuffer().copy(b, 76); b[108] = 1; b.writeBigUInt64LE(allowance, 121);
      return { owner: prog, data: b, lamports: 2039280, executable: false };
    };
    rpc.connection = () => ({ getMultipleAccountsInfo: async (keys) => { if (readFails) throw new Error("429"); return keys.map((k) => accounts.get(k.toBase58()) || null); } });
    // The builder reads the lock from the position's OWN account against the pool's clock (G17), so the
    // world holds a real PositionV2 account for posPk in this pool, unlocked (lock_release_point 0).
    const program = DLMM.createProgram(new (require("@solana/web3.js").Connection)("http://127.0.0.1:9"));
    const posData = Buffer.alloc(8 + DLMM.POSITION_MIN_SIZE);
    Buffer.from(DLMM.getAccountDiscriminator("positionV2")).copy(posData, 0);
    poolPk.toBuffer().copy(posData, 8); owner.toBuffer().copy(posData, 40);
    posData.writeInt32LE(0, 7912); posData.writeInt32LE(1, 7916);
    accounts.set(posPk.toBase58(), { owner: new PublicKey(meteora.DLMM_PROGRAM_ID), data: posData, lamports: 0, executable: false });
    DLMM.create = async () => ({
      pubkey: poolPk, program,
      lbPair: { activationType: 0 }, clock: { slot: new BN(1000), unixTimestamp: new BN(1700000000) },
      refetchStates: async () => {},
      getPosition: async () => ({ positionData: { owner, lowerBinId: 0, upperBinId: 1, totalXAmount: "10", totalYAmount: "20", feeX: new BN(1), feeY: new BN(2) } }),
      tokenX: { publicKey: mintX, owner: TOKEN, mint: { decimals: 6 } },
      tokenY: { publicKey: mintY, owner: TOKEN22, mint: { decimals: 9 } },
      rewards: [{ publicKey: rewardMint, owner: TOKEN }, null],
      removeLiquidity: async () => { built++; return [new Transaction()]; },
    });
    const run = () => meteora.buildFullWithdrawal({ pool: poolPk.toBase58(), position: posPk.toBase58(), owner: owner.toBase58() });
    try {
      // nothing there yet: the recovery creates the accounts, so it builds
      assert.strictEqual((await run()).preview.protocol, "meteora-dlmm"); assert.strictEqual(built, 1);
      // a live delegate on the Token-2022 side's ATA (derived under Token-2022, as the SDK derives it)
      const ataY = getAssociatedTokenAddressSync(mintY, owner, true, TOKEN22);
      accounts.set(ataY.toBase58(), acct(mintY, TOKEN22, attacker, (1n << 64n) - 1n));
      await assert.rejects(run(), (e) => e.code === "DESTINATION_UNSAFE" && e.message.includes(attacker.toBase58()) && e.message.includes(mintY.toBase58()));
      assert.strictEqual(built, 1, "the SDK builder never ran");
      accounts.delete(ataY.toBase58());
      // the reward destination is covered too
      accounts.set(getAssociatedTokenAddressSync(rewardMint, owner, true, TOKEN).toBase58(), acct(rewardMint, TOKEN, attacker, 5n));
      await assert.rejects(run(), (e) => e.code === "DESTINATION_UNSAFE" && /move 5 raw units/.test(e.message));
      // a spent allowance cannot move anything
      accounts.set(getAssociatedTokenAddressSync(rewardMint, owner, true, TOKEN).toBase58(), acct(rewardMint, TOKEN, attacker, 0n));
      await run(); assert.strictEqual(built, 2);
      // a failed read is a failed read, never "no account"
      readFails = true;
      await rejectsWith("RPC_SCAN_FAILED", run);
      assert.strictEqual(built, 2);
    } finally { DLMM.create = realCreate; rpc.connection = realConn; }
  });

  await t("build: a locked position and a wrong pool hint are refused", async () => {
    const w = world({ lockHolder: true });
    await rejectsWith("POSITION_LOCKED", () => ray.buildFullWithdrawalRaydiumClmm({ position: w.posPk.toBase58(), owner: owner.toBase58() }, { connection: w.connection }));
    const w2 = world();
    await rejectsWith("POOL_MISMATCH", () => ray.buildFullWithdrawalRaydiumClmm({ position: w2.posPk.toBase58(), owner: owner.toBase58(), pool: kp().toBase58() }, { connection: w2.connection }));
  });

  await t("build: bad addresses and bad slippage fail before any chain read", async () => {
    await rejectsWith("BAD_ADDRESS", () => ray.buildFullWithdrawalRaydiumClmm({ position: "nope", owner: owner.toBase58() }));
    await rejectsWith("BAD_ADDRESS", () => ray.buildFullWithdrawalRaydiumClmm({ position: kp().toBase58(), owner: "nope" }));
    await rejectsWith("BAD_SLIPPAGE", () => ray.buildFullWithdrawalRaydiumClmm({ position: kp().toBase58(), owner: owner.toBase58(), slippageBps: 9999 }));
  });

  await t("shape guard: every way of redirecting value is refused", async () => {
    const { w, transactions } = await build({ feeA: 10, feeB: 10, rewardOwed: 5 });
    const ex = ray.expectedAccounts({
      ownerPk: owner, mintA: w.mintA, mintB: w.mintB, mintProgs: new Map([[w.mintA.toBase58(), TOKEN], [w.mintB.toBase58(), TOKEN], [w.rewardMint.toBase58(), TOKEN]]),
      rewardMints: [w.rewardMint], nftTokenAccount: w.nftAcct, nftMint: w.nftMint, nftProgram: TOKEN, poolId: w.poolId, personalPosition: w.posPk,
    });
    ray.assertRaydiumInstructionShape(transactions, ex);                          // the genuine build passes
    const clone = () => { const t0 = transactions[0]; const t1 = new Transaction(); t1.feePayer = t0.feePayer; t1.recentBlockhash = t0.recentBlockhash;
      t0.instructions.forEach((i) => t1.add(new (require("@solana/web3.js").TransactionInstruction)({ programId: i.programId, data: Buffer.from(i.data), keys: i.keys.map((k) => ({ ...k })) }))); return t1; };
    const decIdx = (t1) => t1.instructions.findIndex((i) => prog(i) === CLMM && i.keys.length > 10);
    const mutate = (fn) => { const t1 = clone(); fn(t1); assert.throws(() => ray.assertRaydiumInstructionShape([t1], ex), (e) => e.code === "BUILD_FAILED"); };
    mutate((t1) => { t1.instructions[decIdx(t1)].keys[9].pubkey = attacker; });                   // token A to someone else
    mutate((t1) => { t1.instructions[decIdx(t1)].keys[10].pubkey = attacker; });                  // token B to someone else
    mutate((t1) => { t1.instructions[decIdx(t1)].keys[17].pubkey = attacker; });                  // reward to someone else
    mutate((t1) => { t1.instructions[decIdx(t1)].keys[0].pubkey = attacker; });                   // different authority
    mutate((t1) => { t1.instructions[decIdx(t1)].keys[1].pubkey = attacker; });                   // unverified NFT account
    mutate((t1) => { t1.instructions[decIdx(t1)].keys[3].pubkey = attacker; });                   // different pool
    mutate((t1) => { t1.instructions[decIdx(t1)].data[3] ^= 0xff; });                             // unknown Raydium instruction
    mutate((t1) => { const l = t1.instructions[t1.instructions.length - 1]; l.keys[1].pubkey = attacker; }); // wSOL close paid to someone else
    mutate((t1) => { t1.add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: attacker, lamports: 1000000 })); }); // extra program
    mutate((t1) => { t1.add(createCloseAccountInstruction(attacker, owner, owner, [], TOKEN)); });      // closing a foreign account
    mutate((t1) => { t1.instructions.find((i) => prog(i) === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL").keys[2].pubkey = attacker; }); // ATA owned by someone else
  });

  await t("build: a stolen-destination instruction can never leave the builder (tampered SDK output is refused)", async () => {
    const orig = sdk.ClmmInstrument.decreaseLiquidityV2Instruction;
    sdk.ClmmInstrument.decreaseLiquidityV2Instruction = function (...a) { a[8] = attacker; return orig.apply(this, a); };   // token A account argument
    try {
      const w = world({ mintA: kp() });
      await rejectsWith("BUILD_FAILED", () => ray.buildFullWithdrawalRaydiumClmm({ position: w.posPk.toBase58(), owner: owner.toBase58() }, { connection: w.connection }));
    } finally { sdk.ClmmInstrument.decreaseLiquidityV2Instruction = orig; }
  });

  await t("size: a transaction over the limit splits into sequential ones, only the wrapped-SOL close moves to the second one", () => {
    const ixs = [];
    for (let i = 0; i < 40; i++) ixs.push(SystemProgram.transfer({ fromPubkey: owner, toPubkey: kp(), lamports: 1 }));
    const txs = ray.packTransactions({ ownerPk: owner, pre: ixs.slice(0, 16), main: ixs.slice(16, 18), post: ixs.slice(18, 26) });
    assert.strictEqual(txs.length, 2);
    assert.strictEqual(txs[0].instructions.length, 18); assert.strictEqual(txs[1].instructions.length, 8);
    assert.throws(() => ray.packTransactions({ ownerPk: owner, pre: ixs.slice(0, 30), main: ixs.slice(30, 40), post: [] }), (e) => e.code === "BUILD_FAILED", "unfittable even split is refused");
    const small = ray.packTransactions({ ownerPk: owner, pre: ixs.slice(0, 2), main: ixs.slice(2, 4), post: ixs.slice(4, 5) });
    assert.strictEqual(small.length, 1);
  });

  await t("allowlist: exactly the CLMM program added next to Whirlpool (then DAMM v2, its own test), nothing broad, every other entry unchanged", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
    const block = src.slice(src.indexOf("const LP_RESCUE_ALLOWED_PROGRAMS = new Set(["));
    const body = block.slice(0, block.indexOf("]);"));
    const entries = [...body.matchAll(/^\s+(lpRescue\.[A-Z0-9_]+|"[1-9A-HJ-NP-Za-km-z]+"),/gm)].map((m) => m[1]);
    assert.strictEqual(entries.length, (body.match(/,\s*(\/\/[^\n]*)?\n/g) || []).length, "every allowlist line is an entry the pattern reads");
    assert.deepStrictEqual(entries, [
      "lpRescue.DLMM_PROGRAM_ID", "lpRescue.ORCA_PROGRAM_ID", "lpRescue.RAYDIUM_CLMM_PROGRAM_ID", "lpRescue.DAMM_V2_PROGRAM_ID",
      '"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"', '"TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"',
      '"ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"', '"11111111111111111111111111111111"',
      '"ComputeBudget111111111111111111111111111111"', '"MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"',
    ]);
    assert.strictEqual(lp.RAYDIUM_CLMM_PROGRAM_ID, CLMM);
    assert.strictEqual(ray.RAYDIUM_CLMM_PROGRAM_ID, CLMM);
    assert(/preview\.protocol === "orca-whirlpool" \|\| preview\.protocol === "raydium-clmm" \|\| preview\.protocol === "meteora-damm-v2"\) lpRescue\.assertOnlyOwnerSigns\(tx, ownerKeyForTx\)/.test(src), "route must run the owner-only check for Raydium");
    assert(/LP_RESCUE_ALLOWED_PROGRAMS\.has\(pid\)/.test(src));
    assert(/"NOT_RAYDIUM_POSITION"/.test(src), "a non-Raydium account is a 400, not a 500");
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
    assert(html.includes('"' + CLMM + '": 1'), "page allowlist must include the CLMM program");
    assert(html.includes(ORCA), "Orca stays in the page allowlist");
    assert(/raydium\.io/.test(html) && /or manage it on/.test(html), "the manage-on-raydium.io link ships with the in-app button");
    assert(/pv\.protocol === "raydium-clmm"/.test(html), "page treats Raydium as a withdraw-and-close flow");
    assert(/i > 0 && isAmmProto\(activeWithdraw\.meta\.preview\.protocol\)/.test(html), "later Raydium transactions are simulated just before signing");
    const iA = html.indexOf("function isAmmProto("), isAmm = require("vm").runInNewContext(html.slice(iA, html.indexOf("\n", iA)) + "\nisAmmProto", {});
    assert(isAmm("raydium-clmm"), "the per-transaction check covers Raydium");
  });

  await t("dispatch: routes by the position account's owning program; Orca and Meteora are unchanged", async () => {
    const realConn = rpc.connection, realRay = ray.buildFullWithdrawalRaydiumClmm, realOrca = orca.buildFullWithdrawalOrca, realMet = meteora.buildFullWithdrawal;
    const calls = [];
    ray.buildFullWithdrawalRaydiumClmm = async (a) => { calls.push(["raydium", a]); return { transactions: [], preview: { protocol: "raydium-clmm" } }; };
    orca.buildFullWithdrawalOrca = async (a) => { calls.push(["orca", a]); return { transactions: [], preview: { protocol: "orca-whirlpool" } }; };
    meteora.buildFullWithdrawal = async (a) => { calls.push(["meteora", a]); return { transactions: [], preview: { protocol: "meteora-dlmm" } }; };
    const posPk = kp(), poolPk = kp();
    try {
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(CLMM) }) });
      await lp.buildFullWithdrawal({ position: posPk.toBase58(), owner: owner.toBase58(), slippageBps: 250 });   // a pasted Raydium position address: pool optional
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(ORCA) }) });
      await lp.buildFullWithdrawal({ position: posPk.toBase58(), owner: owner.toBase58(), slippageBps: 250 });
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(meteora.DLMM_PROGRAM_ID) }) });
      await lp.buildFullWithdrawal({ pool: poolPk.toBase58(), position: posPk.toBase58(), owner: owner.toBase58(), slippageBps: 250 });
      assert.deepStrictEqual(calls.map((c) => c[0]), ["raydium", "orca", "meteora"]);
      assert.strictEqual(calls[0][1].slippageBps, 250);
      assert.deepStrictEqual(Object.keys(calls[2][1]).sort(), ["owner", "pool", "position"], "Meteora call is unchanged (no slippage arg)");
    } finally { rpc.connection = realConn; ray.buildFullWithdrawalRaydiumClmm = realRay; orca.buildFullWithdrawalOrca = realOrca; meteora.buildFullWithdrawal = realMet; }
  });

  await t("scan: a CLMM-owned position address goes to the Raydium scan, not Meteora or Orca", async () => {
    const realConn = rpc.connection, realMetScan = meteora.scanRescue, realRayPos = ray.scanPositionRaydiumClmm, realOrcaPos = orca.scanPositionOrca;
    const calls = [];
    ray.scanPositionRaydiumClmm = async (a) => { calls.push("raydium"); return { success: true, mode: "position", positions: [] }; };
    orca.scanPositionOrca = async () => { calls.push("orca"); return { success: true, mode: "position", positions: [] }; };
    meteora.scanRescue = async () => { calls.push("meteora"); return { success: true, positions: [] }; };
    const posPk = kp();
    try {
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(CLMM) }) });
      await lp.scanRescue({ position: posPk.toBase58(), owner: owner.toBase58() });
      await lp.scanRescue({ pool: kp().toBase58(), position: posPk.toBase58() });
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(ORCA) }) });
      await lp.scanRescue({ position: posPk.toBase58() });
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(meteora.DLMM_PROGRAM_ID) }) });
      await lp.scanRescue({ position: posPk.toBase58(), pool: kp().toBase58() });
      assert.deepStrictEqual(calls, ["raydium", "raydium", "orca", "meteora"]);
    } finally { rpc.connection = realConn; meteora.scanRescue = realMetScan; ray.scanPositionRaydiumClmm = realRayPos; orca.scanPositionOrca = realOrcaPos; }
  });

  await t("scan flags: liquidity/fees/rewards => withdrawable + canClose; empty or locked => not", () => {
    const f = ray.raydiumWithdrawFlags;
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: false, lock: null }), { withdrawable: true, canClose: true, locked: false });
    assert.deepStrictEqual(f({ hasLiquidity: false, hasClaims: true, lock: null }), { withdrawable: true, canClose: true, locked: false });
    assert.deepStrictEqual(f({ hasLiquidity: false, hasClaims: false, lock: null }), { withdrawable: false, canClose: false, locked: false });
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: true, lock: { lockType: "x" } }), { withdrawable: false, canClose: false, locked: true });
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "raydium-clmm.js"), "utf8");
    assert(!/withdrawable:\s*true/.test(src.replace(/\/\/.*$/gm, "")), "withdrawable comes only from raydiumWithdrawFlags");
    assert(/manageUrl:\s*"https:\/\/raydium\.io\/portfolio\/"/.test(src), "manageUrl stays as the fallback link");
  });

  await t("scan: a synthetic wallet scan reports live amounts and the withdraw flags", async () => {
    const w = world({ feeA: 7, feeB: 9, mintA: kp() });
    const connection = {
      ...w.connection,
      async getParsedTokenAccountsByOwner(o, f) {
        if (f.programId && f.programId.equals(TOKEN)) return { value: [{ pubkey: w.nftAcct, account: { owner: TOKEN, data: { parsed: { info: { mint: w.nftMint.toBase58(), owner: owner.toBase58(), tokenAmount: { amount: "1", decimals: 0 } } } } } }] };
        return { value: [] };
      },
    };
    const realConn = rpc.connection;
    rpc.connection = () => connection;
    try {
      const [p] = await ray.scanWalletRaydiumClmm(owner.toBase58());
      assert.strictEqual(p.protocol, "raydium-clmm");
      assert.strictEqual(p.positionAddress, w.posPk.toBase58());
      assert.strictEqual(p.withdrawable, true); assert.strictEqual(p.canClose, true);
      assert(new BN(p.tokenX.rawAmount).gtn(0) && new BN(p.tokenY.rawAmount).gtn(0), "live amounts from liquidity math, not a placeholder");
      assert.strictEqual(p.feeX, "7"); assert.strictEqual(p.feeY, "9");
      assert.strictEqual(p.inRange, true);
    } finally { rpc.connection = realConn; }
  });

  await t("scan: a failed read is never 'no positions' (Token-2022 list, pool, mint) — transient is retried, persistent is RPC_SCAN_FAILED", async () => {
    const w = world({ feeA: 7, feeB: 9, mintA: kp(), nftProgram: TOKEN22 });
    const nftRow = { pubkey: w.nftAcct, account: { owner: TOKEN22, data: { parsed: { info: { mint: w.nftMint.toBase58(), owner: owner.toBase58(), tokenAmount: { amount: "1", decimals: 0 } } } } } };
    const mk = (over) => ({ ...w.connection,
      async getParsedTokenAccountsByOwner(o, f) { return f.programId.equals(TOKEN22) ? { value: [nftRow] } : { value: [] }; }, ...over });
    const deps = (c) => ({ connection: c, retryDelayMs: 0 });
    // Token-2022 read fails persistently (the NFT lives there) -> throws, NOT []
    const t22Down = mk({ async getParsedTokenAccountsByOwner(o, f) { if (f.programId.equals(TOKEN22)) throw new Error("429 Too Many Requests"); return { value: [] }; } });
    await rejectsWith("RPC_SCAN_FAILED", () => ray.scanWalletRaydiumClmm(owner.toBase58(), deps(t22Down)));
    // legacy read fails persistently -> throws
    const legDown = mk({ async getParsedTokenAccountsByOwner(o, f) { if (f.programId.equals(TOKEN)) throw new Error("timeout"); return { value: [nftRow] }; } });
    await rejectsWith("RPC_SCAN_FAILED", () => ray.scanWalletRaydiumClmm(owner.toBase58(), deps(legDown)));
    // transient Token-2022 failure is retried and the position is found
    let n = 0;
    const flaky = mk({ async getParsedTokenAccountsByOwner(o, f) { if (f.programId.equals(TOKEN22) && n++ < 2) throw new Error("429"); return f.programId.equals(TOKEN22) ? { value: [nftRow] } : { value: [] }; } });
    const found = await ray.scanWalletRaydiumClmm(owner.toBase58(), deps(flaky));
    assert.strictEqual(found.length, 1); assert.strictEqual(found[0].withdrawable, true); assert.strictEqual(n, 3);
    // pool account / mint read failure -> RPC_SCAN_FAILED, never the "could not be safely decoded" card
    const poolKey = w.poolId.toBase58();
    const poolDown = mk({ async getAccountInfo(k) { if (k.toBase58() === poolKey) throw new Error("503"); return w.connection.getAccountInfo(k); } });
    await rejectsWith("RPC_SCAN_FAILED", () => ray.scanWalletRaydiumClmm(owner.toBase58(), deps(poolDown)));
    const mintKey = w.mintA.toBase58();
    const mintDown = mk({ async getAccountInfo(k) { if (k.toBase58() === mintKey) throw new Error("503"); return w.connection.getAccountInfo(k); } });
    await rejectsWith("RPC_SCAN_FAILED", () => ray.scanWalletRaydiumClmm(owner.toBase58(), deps(mintDown)));
    // pool+wallet mode surfaces the failure instead of "no positions in this pool"
    const prev = rpc.connection; rpc.connection = () => t22Down;
    try { await rejectsWith("RPC_SCAN_FAILED", () => ray.scanPoolRaydiumClmm(w.poolId.toBase58(), owner.toBase58())); } finally { rpc.connection = prev; }
  });

  await t("scanPositionRaydiumClmm: owner given -> that wallet's position; none -> the NFT holder; wrong wallet -> empty with a note; locked -> says so", async () => {
    const w = world();
    const pos = { positionAddress: w.posPk.toBase58(), poolAddress: w.poolId.toBase58(), tokenX: {}, tokenY: {} };
    const scanned = [];
    const scanWallet = async (x) => { scanned.push(x); return x === owner.toBase58() ? [pos, { positionAddress: "other" }] : []; };
    let r = await ray.scanPositionRaydiumClmm({ position: w.posPk.toBase58(), owner: owner.toBase58() }, { connection: w.connection, scanWallet });
    assert.strictEqual(r.positions.length, 1);
    r = await ray.scanPositionRaydiumClmm({ position: w.posPk.toBase58() }, { connection: w.connection, scanWallet });
    assert.strictEqual(r.positions.length, 1); assert.strictEqual(scanned[1], owner.toBase58());
    r = await ray.scanPositionRaydiumClmm({ position: w.posPk.toBase58(), owner: stranger.toBase58() }, { connection: w.connection, scanWallet });
    assert.strictEqual(r.positions.length, 0); assert(/does not hold/.test(r.note));
    r = await ray.scanPositionRaydiumClmm({ position: w.posPk.toBase58(), pool: kp().toBase58() }, { connection: w.connection, scanWallet });
    assert.strictEqual(r.positions.length, 0); assert(/not the pool supplied/.test(r.note));
    const wl = world({ lockHolder: true });
    r = await ray.scanPositionRaydiumClmm({ position: wl.posPk.toBase58() }, { connection: wl.connection, scanWallet });
    assert.strictEqual(r.positions.length, 1); assert(/LOCKED/.test(r.note));
    assert.strictEqual(r.positions[0].status, "LOCKED"); assert.strictEqual(r.positions[0].withdrawable, false); assert.strictEqual(r.positions[0].canClose, false);
    // the real lock owner (or anyone) naming a wallet gets LOCKED, never "does not hold this NFT"
    r = await ray.scanPositionRaydiumClmm({ position: wl.posPk.toBase58(), owner: owner.toBase58() }, { connection: wl.connection, scanWallet });
    assert.strictEqual(r.positions[0].status, "LOCKED"); assert(!/does not hold/.test(r.note));
  });

  await t("builder never signs or sends", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "raydium-clmm.js"), "utf8");
    const code = src.replace(/\/\/.*$/gm, "");
    assert(!/sendTransaction|sendRawTransaction|partialSign|\.sign\(|secretKey|Keypair|simulateTransaction/.test(code), "no signing / sending / keys in the adapter");
  });


  // ---- follow-ups: wallet+token sweep, refresh wording, fee label, unwrap-only failure, indexer visibility ----
  const vm = require("vm");
  const HTML = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
  const fnSrc = (name) => { const i = HTML.indexOf("function " + name + "("); assert(i >= 0, name + " exists"); let d = 0, j = HTML.indexOf("{", i); for (let k = j; k < HTML.length; k++) { if (HTML[k] === "{") d++; else if (HTML[k] === "}" && --d === 0) return HTML.slice(i, k + 1); } };

  await t("wallet + token scan sweeps Meteora DLMM, DAMM v2, Orca and Raydium and keeps only positions holding the mint", async () => {
    const MINT = kp().toBase58(), OTHER = kp().toBase58();
    const realMet = meteora.scanRescue, realOrca = orca.scanWalletOrca, realRay = ray.scanWalletRaydiumClmm, realDamm = damm.scanWalletDammV2;
    damm.scanWalletDammV2 = async () => [];
    const seen = [];
    meteora.scanRescue = async (a) => { seen.push(a); return { success: true, positions: [{ protocol: "meteora-dlmm", tokenX: { mint: MINT }, tokenY: { mint: OTHER } }] }; };
    orca.scanWalletOrca = async () => [{ protocol: "orca-whirlpool", tokenX: { mint: MINT }, tokenY: { mint: OTHER } }, { protocol: "orca-whirlpool", tokenX: { mint: OTHER }, tokenY: { mint: MINT } }, { protocol: "orca-whirlpool", tokenX: { mint: OTHER }, tokenY: { mint: OTHER } }];
    ray.scanWalletRaydiumClmm = async () => [{ protocol: "raydium-clmm", tokenX: { mint: OTHER }, tokenY: { mint: OTHER } }];
    try {
      const r = await lp.scanRescue({ owner: owner.toBase58(), mint: MINT });
      assert.deepStrictEqual(seen[0], { owner: owner.toBase58(), mint: MINT });
      assert.deepStrictEqual(r.positions.map((p) => p.protocol), ["meteora-dlmm", "orca-whirlpool", "orca-whirlpool"]);
      assert.strictEqual(r.byProtocol["orca-whirlpool"].count, 2); assert.strictEqual(r.byProtocol["raydium-clmm"].count, 0); assert.strictEqual(r.byProtocol["meteora-dlmm"].count, 1);
      // one protocol failing is a failure entry, never "none"
      ray.scanWalletRaydiumClmm = async () => { throw new Error("rpc down"); };
      const r2 = await lp.scanRescue({ owner: owner.toBase58(), mint: MINT });
      assert.strictEqual(r2.byProtocol["raydium-clmm"].success, false); assert.strictEqual(r2.positions.length, 3);
      // wallet only stays unfiltered
      orca.scanWalletOrca = async () => [{ tokenX: { mint: OTHER }, tokenY: { mint: OTHER } }];
      ray.scanWalletRaydiumClmm = async () => [];
      assert.strictEqual((await lp.scanRescue({ owner: owner.toBase58() })).positions.length, 2);
      // pool + owner + mint still goes by the pool, and a mint with no owner still goes to Meteora alone
      let metOnly = 0; meteora.scanRescue = async () => { metOnly++; return { success: true, positions: [] }; };
      await lp.scanRescue({ mint: MINT }); assert.strictEqual(metOnly, 1);
    } finally { meteora.scanRescue = realMet; orca.scanWalletOrca = realOrca; ray.scanWalletRaydiumClmm = realRay; damm.scanWalletDammV2 = realDamm; }
  });

  await t("a ticker or a .sol name is BAD_ADDRESS with a plain message, never a failed scan or a false '0 positions'", async () => {
    const realMet = meteora.scanRescue, realOrca = orca.scanWalletOrca, realRay = ray.scanWalletRaydiumClmm, realDamm = damm.scanWalletDammV2;
    let touched = 0;
    meteora.scanRescue = async () => { touched++; return { success: true, positions: [] }; };
    orca.scanWalletOrca = async () => { touched++; return []; };
    ray.scanWalletRaydiumClmm = async () => { touched++; return []; };
    damm.scanWalletDammV2 = async () => { touched++; return []; };
    try {
      const e1 = await lp.scanRescue({ owner: owner.toBase58(), mint: "USDC" }).then(() => null, (e) => e);
      assert(e1 && e1.code === "BAD_ADDRESS" && /token mint is not a valid Solana address/.test(e1.message) && /not its ticker/.test(e1.message), String(e1 && e1.message));
      const e2 = await lp.scanRescue({ owner: "myname.sol" }).then(() => null, (e) => e);
      assert(e2 && e2.code === "BAD_ADDRESS" && /wallet address is not a valid Solana address/.test(e2.message) && /\.sol name/.test(e2.message), String(e2 && e2.message));
      const e3 = await lp.scanRescue({ owner: "myname.sol", mint: kp().toBase58() }).then(() => null, (e) => e);
      assert(e3 && e3.code === "BAD_ADDRESS", "wallet + token with a .sol wallet");
      const e4 = await lp.scanRescue({ owner: "  " + owner.toBase58() + "  ", mint: "So1" }).then(() => null, (e) => e);
      assert(e4 && e4.code === "BAD_ADDRESS", "a short base58 string is not a mint");
      assert.strictEqual(touched, 0, "no protocol scan runs on a bad address");
      // a padded real address still scans
      await lp.scanRescue({ owner: "  " + owner.toBase58() + " " });
      assert.strictEqual(touched, 4);
    } finally { meteora.scanRescue = realMet; orca.scanWalletOrca = realOrca; ray.scanWalletRaydiumClmm = realRay; damm.scanWalletDammV2 = realDamm; }
    const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
    assert(/e && e\.code === "BAD_ADDRESS"/.test(src), "the scan route turns BAD_ADDRESS into a 400 with its message");
  });

  await t("wallet + token keeps a position whose pool could not be decoded (mint unknown) instead of dropping it", async () => {
    const MINT = kp().toBase58(), OTHER = kp().toBase58();
    const realMet = meteora.scanRescue, realOrca = orca.scanWalletOrca, realRay = ray.scanWalletRaydiumClmm, realDamm = damm.scanWalletDammV2;
    meteora.scanRescue = async () => ({ success: true, positions: [] });
    orca.scanWalletOrca = async () => [];
    damm.scanWalletDammV2 = async () => [];
    ray.scanWalletRaydiumClmm = async () => [{ protocol: "raydium-clmm", tokenX: { mint: "unknown" }, tokenY: { mint: "unknown" } }, { protocol: "raydium-clmm", tokenX: { mint: OTHER }, tokenY: { mint: OTHER } }];
    try {
      const r = await lp.scanRescue({ owner: owner.toBase58(), mint: MINT });
      assert.strictEqual(r.positions.length, 1); assert.strictEqual(r.positions[0].tokenX.mint, "unknown");
    } finally { meteora.scanRescue = realMet; orca.scanWalletOrca = realOrca; ray.scanWalletRaydiumClmm = realRay; damm.scanWalletDammV2 = realDamm; }
  });

  await t("Step 1 copy: a mint needs the wallet; the mint field asks for the address, not the ticker", () => {
    assert(!/any one field is enough/.test(HTML));
    assert(/a token mint needs the wallet too/.test(HTML) && /mint address \(not its ticker\)/.test(HTML));
  });

  await t("renderResults: empty sweep says none in all four protocols; a failed protocol is a failure, never none", () => {
    const run = (d) => { const ctx = { out: null, STATUS_META: {}, esc: (x) => String(x), exp: (x) => x, shortAddr: (x) => x, tokLabel: () => "", fmtAmt: (x) => x, dexSiteFor: () => "", $: () => ({}) };
      vm.createContext(ctx); vm.runInContext(fnSrc("renderResults") + "; var __r = renderResults;", ctx);
      // renderResults writes into the DOM; capture via a stubbed element
      let html = ""; ctx.$ = () => ({ set innerHTML(v) { html = v; }, get innerHTML() { return html; }, classList: { add() {}, remove() {} } });
      try { ctx.__r(d, "w"); } catch (e) { /* tail DOM calls are not under test */ }
      return html; };
    const body = fnSrc("renderResults");
    assert(/No positions found for this wallet' \+ \(d\.mode === 'wallet\+token-multi' \? ' and token' : ''\) \+ ' in Meteora DLMM, Meteora DAMM v2, Orca or Raydium/.test(body));
    const ok = (n) => ({ success: true, count: n });
    // evaluate the pieces: pull the out[] pushes by running with an `out` capture
    const cap = (d) => { const ctx = { esc: (x) => String(x), exp: (x) => x, shortAddr: (x) => x, tokLabel: () => "", fmtAmt: (x) => x, dexSiteFor: () => "", STATUS_META: { UNKNOWN: {} }, $: () => ({ innerHTML: "", classList: { add() {}, remove() {} }, style: {} }), document: {}, window: {} };
      vm.createContext(ctx);
      vm.runInContext(fnSrc("renderResults").replace("var out = [];", "var out = []; globalThis.__out = out;"), ctx);
      try { vm.runInContext("renderResults(" + JSON.stringify(d) + ", 'w')", ctx); } catch (e) {}
      return (ctx.__out || []).join("\n"); };
    const none = cap({ mode: "wallet+token-multi", positions: [], byProtocol: { "meteora-dlmm": ok(0), "meteora-damm-v2": ok(0), "orca-whirlpool": ok(0), "raydium-clmm": ok(0) } });
    assert(/No positions found for this wallet and token in Meteora DLMM, Meteora DAMM v2, Orca or Raydium/.test(none), none);
    assert(/METEORA DAMM V2/.test(none), "the sweep summary names the DAMM v2 arm");
    const part = cap({ mode: "wallet+token-multi", positions: [], byProtocol: { "meteora-dlmm": ok(0), "meteora-damm-v2": ok(0), "orca-whirlpool": ok(0), "raydium-clmm": { success: false } } });
    assert(!/No positions found for this wallet/.test(part) && /NOT the same as none/.test(part), part);
    assert(/Meteora DLMM, Meteora DAMM v2, Orca Whirlpool and Raydium CLMM position/.test(HTML) && /placeholder="the pool, if you know it"/.test(HTML) && !/the DLMM pool, if you know it/.test(HTML));
  });

  await t("Refresh after a failed build: 'no longer held' unless a transaction of this window confirmed", () => {
    const src = fnSrc("refreshRebuild");
    assert(/anyConfirmedTx\s*\?/.test(src));
    assert(/no longer held by this wallet — it may have been closed, transferred or locked since the scan/.test(src) && /rescan Step 1/.test(src));
    const unconditional = src.replace(/anyConfirmedTx\s*\?[^:]*:/s, "");
    assert(!/already empty on-chain/.test(src), "the unconditional 'already empty' claim is gone");
    assert(/!stillHasBalance && fresh\)\{[\s\S]{0,200}still held by this wallet but has no liquidity left/.test(src), "a still-held empty position is never called 'no longer held'");
    assert(src.indexOf("!stillHasBalance && fresh)") < src.indexOf("no longer held by this wallet"), "the still-held branch runs first");
    assert(/an earlier attempt likely went through/.test(src) && /anyConfirmedTx = true;\s*\n\s*setTx\(i, "ok"/.test(HTML), "the flag is set only where a tx confirms");
    assert(/anyConfirmedTx = false;/.test(HTML.slice(HTML.indexOf("slipTouched = false; autoSlipTried"), HTML.indexOf("async function openWithdraw"))), "reset when a fresh window opens");
  });

  await t("Raydium scan card fee label: older 300 / newer 0 past the epoch -> false; 0/0 -> false; 300/300 -> true; max 0 -> false", () => {
    const cfg = (older, newer, maxO = 2n ** 63n, maxN = 2n ** 63n) => ({ olderTransferFee: { epoch: 0n, maximumFee: maxO, transferFeeBasisPoints: older }, newerTransferFee: { epoch: 501n, maximumFee: maxN, transferFeeBasisPoints: newer } });
    assert.strictEqual(ray.feeWithholdsAround(cfg(300, 0), 600n), false);   // past the newer entry: 0 bps now and next
    assert.strictEqual(ray.feeWithholdsAround(cfg(0, 0), 500n), false);
    assert.strictEqual(ray.feeWithholdsAround(cfg(300, 300), 600n), true);
    assert.strictEqual(ray.feeWithholdsAround(cfg(300, 300, 0n, 0n), 600n), false);
    assert.strictEqual(ray.feeWithholdsAround(cfg(300, 0), 500n), true, "newer 0 bps not yet in force and older still charges: next epoch is free but this one is not");
    assert.strictEqual(ray.feeWithholdsAround(cfg(0, 300), 500n), true, "a fee starting next epoch counts");
    assert.strictEqual(ray.feeWithholdsAround(cfg(300, 0), null), true, "unknown epoch: the cautious direction");
  });

  await t("Raydium scan: the fee label follows the live epoch (one getEpochInfo per scan, 0 bps past epoch -> no flag)", async () => {
    const feeScan = async (mintBFee, epoch) => {
      const w = world({ feeA: 7, feeB: 9, mintA: kp(), mintBFee });
      let epochCalls = 0;
      const connection = { ...w.connection, async getEpochInfo() { epochCalls++; return { epoch }; },
        async getParsedTokenAccountsByOwner(o, f) { return f.programId.equals(TOKEN) ? { value: [{ pubkey: w.nftAcct, account: { owner: TOKEN, data: { parsed: { info: { mint: w.nftMint.toBase58(), owner: owner.toBase58(), tokenAmount: { amount: "1", decimals: 0 } } } } } }] } : { value: [] }; } };
      const [p] = await ray.scanWalletRaydiumClmm(owner.toBase58(), { connection });
      return { p, epochCalls };
    };
    let r = await feeScan({ bps: 300, newerBps: 0, maxFee: 2n ** 63n }, 600); assert.strictEqual(r.p.transferFeeY, false); assert.strictEqual(r.epochCalls, 1);
    r = await feeScan({ bps: 300, newerBps: 300, maxFee: 2n ** 63n }, 600); assert.strictEqual(r.p.transferFeeY, true);
    r = await feeScan({ bps: 0, newerBps: 0, maxFee: 0n }, 600); assert.strictEqual(r.p.transferFeeY, false);
    r = await feeScan(null, 600); assert.strictEqual(r.epochCalls, 0, "no TransferFeeConfig: no epoch read"); assert.strictEqual(r.p.transferFeeY, false);
  });

  await t("wSOL unwrap-only tail: preview names the unwrap-only transaction; its failure does not promise a rebuild", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "raydium-clmm.js"), "utf8").replace(/\/\/.*$/gm, "");
    assert(/unwrapOnlyTxIndex:\s*\(wsolAta && claimsToCollect && transactions\.length === 2\)\s*\?\s*1\s*:\s*null/.test(src));
    const body = fnSrc("runWithdrawInner");
    assert(/unwrapOnlyTxIndex != null && i === pvF\.unwrapOnlyTxIndex/.test(body));
    const m = body.match(/unwrapOnlyTxIndex != null[\s\S]*?return false;/)[0];
    assert(/closed and its tokens are in your wallet/.test(m) && /only the wrapped-SOL unwrap did not run/.test(m) && /as wrapped SOL \(wSOL\) and can be unwrapped in your wallet/.test(m));
    assert(!/rebuild|Refresh/i.test(m), "no promise of a rebuild");
    assert(m.indexOf("m-refresh-wrap") < 0, "the Refresh button stays hidden");
  });

  await t("Orca, Raydium and DAMM v2 pool scans report indexerVisibility 'unknown', never 'indexed'", () => {
    for (const f of ["orca-whirlpool.js", "raydium-clmm.js", "meteora-damm-v2.js"]) {
      const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", f), "utf8").replace(/\/\/.*$/gm, "");
      assert(/indexerVisibility: "unknown"/.test(src) && !/indexerVisibility: "indexed"/.test(src), f);
    }
  });

  console.log(pass + " passed" + (process.exitCode ? " — WITH FAILURES" : ""));
})();
