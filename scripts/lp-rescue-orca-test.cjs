#!/usr/bin/env node
// LP Rescue — Orca Whirlpool withdrawal guards. Offline: mocked chain data, never touches the network.
//   node scripts/lp-rescue-orca-test.cjs
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { PublicKey, Keypair, Transaction, SystemProgram } = require("@solana/web3.js");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { BN } = require("@coral-xyz/anchor");

const orca = require("../lib/lp-rescue/orca-whirlpool");
const lp = require("../lib/lp-rescue");
const meteora = require("../lib/lp-rescue/meteora-dlmm");
const rpc = require("../lib/rpc");

const ORCA = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN22 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
let pass = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log("ok  " + name); }
  catch (e) { console.error("FAIL " + name + "\n  " + (e.stack || e)); process.exitCode = 1; }
}
async function rejectsWith(code, fn) {
  try { await fn(); } catch (e) { assert.strictEqual(e.code, code, "expected " + code + ", got " + e.code + ": " + e.message); return; }
  assert.fail("expected " + code + " but nothing was thrown");
}

const owner = Keypair.generate().publicKey;
const stranger = Keypair.generate().publicKey;
const posPk = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const poolPk = Keypair.generate().publicKey;

// Real on-chain encoding of a Whirlpool position, so every read goes through the SDK's own decoder.
const { BorshAccountsCoder } = require("@coral-xyz/anchor");
const sdkIdl = require("@orca-so/whirlpools-sdk");
const posCoder = new BorshAccountsCoder(sdkIdl.WHIRLPOOL_IDL);
async function encodePosition(o = {}) {
  const z = () => new BN(0);
  const f = { whirlpool: poolPk, positionMint: mint, liquidity: new BN(5), tickLowerIndex: -64, tickUpperIndex: 64,
    feeGrowthCheckpointA: z(), feeOwedA: z(), feeGrowthCheckpointB: z(), feeOwedB: z(),
    rewardInfos: [0, 1, 2].map(() => ({ growthInsideCheckpoint: z(), amountOwed: z() })), ...o };
  // the IDL's field names are snake_case; an unknown key would silently encode as zeros
  return posCoder.encode("Position", { whirlpool: f.whirlpool, position_mint: f.positionMint, liquidity: f.liquidity,
    tick_lower_index: f.tickLowerIndex, tick_upper_index: f.tickUpperIndex,
    fee_growth_checkpoint_a: f.feeGrowthCheckpointA, fee_owed_a: f.feeOwedA, fee_growth_checkpoint_b: f.feeGrowthCheckpointB, fee_owed_b: f.feeOwedB,
    reward_infos: f.rewardInfos.map((r) => ({ growth_inside_checkpoint: r.growthInsideCheckpoint, amount_owed: r.amountOwed })) });
}
let POSBUF;

function mockConn({ posOwner = ORCA, held = [], lock = null } = {}) {
  return {
    async getAccountInfo(k) {
      if (k.equals(posPk)) return posOwner ? { owner: new PublicKey(posOwner), data: POSBUF || Buffer.alloc(10) } : null;
      if (lock) return { owner: new PublicKey(ORCA), data: Buffer.concat([Buffer.alloc(112), Buffer.from([lock.type ?? 0])]) };
      return null;
    },
    async getParsedTokenAccountsByOwner(o, f) {
      assert(f.mint && f.mint.equals(mint), "must filter by the position mint");
      return { value: held.filter((h) => h.owner.equals(o)).map((h) => ({
        pubkey: h.pubkey, account: { owner: h.program, data: { parsed: { info: { mint: mint.toBase58(), owner: h.owner.toBase58(), tokenAmount: { amount: h.amount || "1" } } } } },
      })) };
    },
  };
}
const fetcher = { async getPosition() { return { positionMint: mint, whirlpool: poolPk, liquidity: new BN(5) }; } };

(async () => {
  POSBUF = await encodePosition();
  await t("slippage: default 1%, bounded, integers only", () => {
    assert.strictEqual(orca.parseSlippageBps(undefined), 100);
    assert.strictEqual(orca.parseSlippageBps(""), 100);
    assert.strictEqual(orca.parseSlippageBps(50), 50);
    assert.strictEqual(orca.parseSlippageBps("500"), 500);
    for (const bad of [0, -1, 501, 10000, 1.5, "abc", NaN, Infinity]) {
      assert.throws(() => orca.parseSlippageBps(bad), (e) => e.code === "BAD_SLIPPAGE", "must reject " + bad);
    }
  });

  await t("ownership: position account must be owned by the Whirlpool program", async () => {
    await rejectsWith("NOT_ORCA_POSITION", () => orca.verifyPositionOwnership(mockConn({ posOwner: "11111111111111111111111111111111" }), posPk, owner));
    await rejectsWith("POSITION_NOT_FOUND", () => orca.verifyPositionOwnership(mockConn({ posOwner: null }), posPk, owner));
  });

  await t("ownership: NFT must be held (amount 1) by the requesting owner", async () => {
    const ataStranger = getAssociatedTokenAddressSync(mint, stranger, false, TOKEN);
    const conn = mockConn({ held: [{ owner: stranger, pubkey: ataStranger, program: TOKEN }] });
    await rejectsWith("NOT_POSITION_OWNER", () => orca.verifyPositionOwnership(conn, posPk, owner));
    // owner holds an empty (amount 0) account only
    const ataOwner = getAssociatedTokenAddressSync(mint, owner, false, TOKEN);
    const conn0 = mockConn({ held: [{ owner, pubkey: ataOwner, program: TOKEN, amount: "0" }] });
    await rejectsWith("NOT_POSITION_OWNER", () => orca.verifyPositionOwnership(conn0, posPk, owner));
  });

  await t("ownership: legacy and Token-2022 position NFTs both verify", async () => {
    for (const program of [TOKEN, TOKEN22]) {
      const ata = getAssociatedTokenAddressSync(mint, owner, false, program);
      const r = await orca.verifyPositionOwnership(mockConn({ held: [{ owner, pubkey: ata, program }] }), posPk, owner);
      assert(r.mint.equals(mint) && r.tokenAccount.equals(ata));
    }
  });

  await t("ownership: NFT outside the owner's ATA is refused (the SDK signs for the ATA)", async () => {
    const odd = Keypair.generate().publicKey;
    await rejectsWith("NFT_NOT_IN_ATA", () => orca.verifyPositionOwnership(mockConn({ held: [{ owner, pubkey: odd, program: TOKEN }] }), posPk, owner));
  });

  await t("lock: a LockConfig account means locked; none means free", async () => {
    assert.strictEqual(await orca.getPositionLock(mockConn(), posPk), null);
    const l = await orca.getPositionLock(mockConn({ lock: { type: 0 } }), posPk);
    assert.strictEqual(l.lockType, "permanent");
  });

  await t("no extra signers: only the owner may be required to sign", () => {
    const ok = new Transaction().add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: stranger, lamports: 1 }));
    ok.feePayer = owner;
    orca.assertOnlyOwnerSigns(ok, owner);
    // an ephemeral co-signer as an instruction signer
    const eph = Keypair.generate().publicKey;
    const bad = new Transaction().add(SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: eph, lamports: 1, space: 0, programId: SystemProgram.programId }));
    bad.feePayer = owner;
    assert.throws(() => orca.assertOnlyOwnerSigns(bad, owner), (e) => e.code === "EXTRA_SIGNER");
    // someone else paying the fee
    const fp = new Transaction().add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: stranger, lamports: 1 }));
    fp.feePayer = stranger;
    assert.throws(() => orca.assertOnlyOwnerSigns(fp, owner), (e) => e.code === "EXTRA_SIGNER");
  });

  await t("allowlist: Whirlpool (and the Raydium CLMM and DAMM v2 programs, covered by their own tests) added, nothing broad, every other entry unchanged", () => {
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
    assert.strictEqual(lp.ORCA_PROGRAM_ID, ORCA);
    // the route runs the owner-only check for Orca and the program check for every instruction
    assert(/assertOnlyOwnerSigns\(tx, ownerKeyForTx\)/.test(src), "route must call assertOnlyOwnerSigns for Orca");
    assert(/LP_RESCUE_ALLOWED_PROGRAMS\.has\(pid\)/.test(src));
    // the client mirror carries the same program
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
    assert(html.includes(ORCA), "page allowlist must include the Whirlpool program");
  });

  await t("dispatch: routes by the position account's owning program", async () => {
    const realConn = rpc.connection, realOrca = orca.buildFullWithdrawalOrca, realMet = meteora.buildFullWithdrawal;
    const calls = [];
    orca.buildFullWithdrawalOrca = async (a) => { calls.push(["orca", a]); return { transactions: [], preview: { protocol: "orca-whirlpool" } }; };
    meteora.buildFullWithdrawal = async (a) => { calls.push(["meteora", a]); return { transactions: [], preview: { protocol: "meteora-dlmm" } }; };
    try {
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(ORCA) }) });
      await lp.buildFullWithdrawal({ position: posPk.toBase58(), owner: owner.toBase58(), slippageBps: 250 });   // Orca: pool optional
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(meteora.DLMM_PROGRAM_ID) }) });
      await lp.buildFullWithdrawal({ pool: poolPk.toBase58(), position: posPk.toBase58(), owner: owner.toBase58(), slippageBps: 250 });
      assert.deepStrictEqual(calls.map((c) => c[0]), ["orca", "meteora"]);
      assert.strictEqual(calls[0][1].slippageBps, 250);
      assert.deepStrictEqual(Object.keys(calls[1][1]).sort(), ["owner", "pool", "position"], "Meteora call is unchanged (no slippage arg)");
      await rejectsWith("BAD_ADDRESS", () => lp.buildFullWithdrawal({ position: posPk.toBase58(), owner: owner.toBase58() })); // Meteora still needs a pool
    } finally { rpc.connection = realConn; orca.buildFullWithdrawalOrca = realOrca; meteora.buildFullWithdrawal = realMet; }
  });

  await t("builder: bad addresses and bad slippage fail before any chain read", async () => {
    await rejectsWith("BAD_ADDRESS", () => orca.buildFullWithdrawalOrca({ position: "nope", owner: owner.toBase58() }));
    await rejectsWith("BAD_ADDRESS", () => orca.buildFullWithdrawalOrca({ position: posPk.toBase58(), owner: "nope" }));
    await rejectsWith("BAD_SLIPPAGE", () => orca.buildFullWithdrawalOrca({ position: posPk.toBase58(), owner: owner.toBase58(), slippageBps: 9999 }));
  });

  await t("builder: a non-owner is refused with NOT_POSITION_OWNER before anything is built (mocked chain)", async () => {
    const ataOwner = getAssociatedTokenAddressSync(mint, owner, false, TOKEN);
    const connection = mockConn({ held: [{ owner, pubkey: ataOwner, program: TOKEN }] });
    await rejectsWith("NOT_POSITION_OWNER", () => orca.buildFullWithdrawalOrca({ position: posPk.toBase58(), owner: stranger.toBase58() }, { connection }));
  });

  await t("scan flags: same rules as the builder (lock, lock-unknown, non-ATA, close-only)", () => {
    const f = orca.orcaWithdrawFlags;
    const base = { withdrawable: true, canClose: true, closeOnly: false, claimsUnknown: false, locked: false, lockUnknown: false, nftNotInAta: false };
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: false, lock: null }), base);
    assert.deepStrictEqual(f({ hasLiquidity: false, hasClaims: true, lock: null }), base);
    // empty but open: the only action is the owner-only close
    assert.deepStrictEqual(f({ hasLiquidity: false, hasClaims: false, lock: null }), { ...base, closeOnly: true });
    // fee read failed on a position with no liquidity: NOT empty, NOT offered until the read succeeds
    assert.deepStrictEqual(f({ hasLiquidity: false, hasClaims: false, lock: null, claimsKnown: false }), { ...base, withdrawable: false, canClose: false, claimsUnknown: true });
    // ...but with liquidity the builder re-quotes everything itself, so the fee read failing does not block it
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: false, lock: null, claimsKnown: false }), base);
    const none = { withdrawable: false, canClose: false, closeOnly: false, claimsUnknown: false };
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: true, lock: { lockType: "permanent" } }), { ...none, locked: true, lockUnknown: false, nftNotInAta: false });
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: true, lock: null, lockUnknown: true }), { ...none, locked: false, lockUnknown: true, nftNotInAta: false });
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: true, lock: null, nftInAta: false }), { ...none, locked: false, lockUnknown: false, nftNotInAta: true });
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    assert(!/withdrawable:\s*false/.test(src), "scan must not hard-code withdrawable:false any more");
    assert(/manageUrl:\s*"https:\/\/www\.orca\.so\/portfolio"/.test(src), "manageUrl stays as the fallback link");
  });

  await t("slippage: price-band minimums — builder uses usePriceSlippage and the guard refuses unprotected minimums", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    assert(/closePosition\(positionPk, slippage, ownerPk, ownerPk, ownerPk, true\)/.test(src), "closePosition must pass usePriceSlippage=true");
    assert(/decreaseLiquidityQuoteByLiquidityWithParamsUsingPriceSlippage\(\{/.test(src), "preview must quote with price slippage");
    assert(!/decreaseLiquidityQuoteByLiquidityWithParams\(/.test(src), "flat token-amount quote must not be used");
    const q = { tokenEstA: new BN(5000), tokenEstB: new BN(4000), tokenMinA: new BN(3000), tokenMinB: new BN(0) };
    orca.assertMinimumsMatchQuote(q, new BN(3000), new BN(0));        // zero where the quote itself is zero: legitimate
    orca.assertMinimumsMatchQuote(q, new BN(3500), new BN(10));       // tighter than the quote: fine
    assert.throws(() => orca.assertMinimumsMatchQuote(q, new BN(2999), new BN(0)), (e) => e.code === "BUILD_FAILED"); // below quote
    assert.throws(() => orca.assertMinimumsMatchQuote({ ...q, tokenMinA: new BN(0) }, new BN(0), new BN(0)), (e) => e.code === "BUILD_FAILED"); // both zero with value
    orca.assertMinimumsMatchQuote({ tokenEstA: new BN(0), tokenEstB: new BN(0), tokenMinA: new BN(0), tokenMinB: new BN(0) }, new BN(0), new BN(0)); // nothing to withdraw
  });

  await t("sequential close: page pre-simulates only the first transaction, checks later ones before signing", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
    assert(/pv\.simulateUpFront \|\| 1/.test(html), "up-front simulation count comes from the preview");
    assert(/for \(var si=0; si<upFront; si\+\+\)/.test(html), "up-front loop is bounded by upFront, not the full list");
    assert(/i > 0 && isAmmProto\(activeWithdraw\.meta\.preview\.protocol\)/.test(html), "later Orca transactions are simulated just before signing");
    const iA = html.indexOf("function isAmmProto("), isAmm = require("vm").runInNewContext(html.slice(iA, html.indexOf("\n", iA)) + "\nisAmmProto", {});
    assert(isAmm("orca-whirlpool") && isAmm("raydium-clmm") && isAmm("meteora-damm-v2") && !isAmm("meteora-dlmm"), "the per-transaction check covers Orca");
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    assert(/simulateUpFront: 1/.test(src), "builder declares that only the first transaction is simulated up front");
    // Simulate the page's loop decision for a 3-transaction build: only index 0 is checked up front.
    const n = 3, upFront = Math.min(n, 1);
    assert.strictEqual(upFront, 1);
  });

  await t("scan: a Whirlpool-owned position address goes to the Orca scan, not Meteora", async () => {
    const realConn = rpc.connection, realMetScan = meteora.scanRescue, realOrcaPos = orca.scanPositionOrca;
    const calls = [];
    orca.scanPositionOrca = async (a) => { calls.push(["orca", a]); return { success: true, mode: "position", positions: [] }; };
    meteora.scanRescue = async (a) => { calls.push(["meteora", a]); return { success: true, positions: [] }; };
    try {
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(ORCA) }) });
      await lp.scanRescue({ position: posPk.toBase58(), owner: owner.toBase58() });
      await lp.scanRescue({ pool: poolPk.toBase58(), position: posPk.toBase58() });   // pool + position also routes by the position
      rpc.connection = () => ({ getAccountInfo: async () => ({ owner: new PublicKey(meteora.DLMM_PROGRAM_ID) }) });
      await lp.scanRescue({ position: posPk.toBase58(), pool: poolPk.toBase58() });
      assert.deepStrictEqual(calls.map((c) => c[0]), ["orca", "orca", "meteora"]);
    } finally { rpc.connection = realConn; meteora.scanRescue = realMetScan; orca.scanPositionOrca = realOrcaPos; }
  });

  await t("scanPositionOrca: owner given -> that wallet's position; none -> the NFT holder; wrong wallet -> empty with a note", async () => {
    const pos = { positionAddress: posPk.toBase58(), poolAddress: poolPk.toBase58(), tokenX: {}, tokenY: {} };
    const f = { async getPosition() { return { positionMint: mint, whirlpool: poolPk, liquidity: new BN(5) }; } };
    const scanned = [];
    const scanWallet = async (w) => { scanned.push(w); return w === owner.toBase58() ? [pos, { positionAddress: "other" }] : []; };
    const conn = {
      async getAccountInfo() { return { owner: new PublicKey(ORCA), data: POSBUF }; },
      async getTokenLargestAccounts() { return { value: [{ address: posPk, amount: "1" }] }; },
      async getParsedAccountInfo() { return { value: { data: { parsed: { info: { owner: owner.toBase58() } } } } }; },
    };
    let r = await orca.scanPositionOrca({ position: posPk.toBase58(), owner: owner.toBase58() }, { connection: conn, scanWallet });
    assert.strictEqual(r.positions.length, 1); assert.strictEqual(r.positions[0].positionAddress, posPk.toBase58());
    r = await orca.scanPositionOrca({ position: posPk.toBase58() }, { connection: conn, scanWallet });
    assert.strictEqual(r.positions.length, 1, "holder derived from the NFT"); assert.strictEqual(scanned[1], owner.toBase58());
    r = await orca.scanPositionOrca({ position: posPk.toBase58(), owner: stranger.toBase58() }, { connection: conn, scanWallet });
    assert.strictEqual(r.positions.length, 0); assert(/does not hold/.test(r.note));
    r = await orca.scanPositionOrca({ position: posPk.toBase58(), pool: Keypair.generate().publicKey.toBase58() }, { connection: conn, scanWallet });
    assert.strictEqual(r.positions.length, 0); assert(/not the pool supplied/.test(r.note));
  });

  // ---- behavioural: stale-price guard, narrow ranges ----
  const sdk = require("@orca-so/whirlpools-sdk");
  const { Percentage } = require("@orca-so/common-sdk");
  const ext = { ...sdk.NO_TOKEN_EXTENSION_CONTEXT, currentEpoch: 0 };
  const poolAt = (tick) => ({ sqrtPrice: sdk.PriceMath.tickIndexToSqrtPriceX64(tick), tickCurrentIndex: tick });
  const q = (poolData, lo, hi, bps = 100) => orca.quoteForPoolData({ poolData, liquidity: new BN("5000000000000"), tickLowerIndex: lo, tickUpperIndex: hi, slippage: Percentage.fromFraction(bps, 10000), extCtx: ext });

  await t("stale price: a guard quoted at the OLD pool price refuses the SDK's NEWER instruction; the same-price quote passes", () => {
    const lo = -2000, hi = 2000;
    const older = poolAt(100), newer = poolAt(140);                 // price moved between our read and the SDK's refresh
    const builtMin = q(newer, lo, hi);                                // what the SDK put on the instruction
    assert(!q(older, lo, hi).tokenMinA.eq(builtMin.tokenMinA), "the two prices must give different minimums for this test to mean anything");
    // old behaviour (compared against the pre-refresh quote): refused a healthy withdrawal
    let refused = 0;
    for (const [a, b] of [[100, 140], [140, 100], [-300, 250], [0, 60]]) {
      try { orca.assertMinimumsMatchQuote(q(poolAt(a), lo, hi), q(poolAt(b), lo, hi).tokenMinA, q(poolAt(b), lo, hi).tokenMinB); } catch { refused++; }
    }
    assert(refused >= 2, "different-price comparison is the bug being fixed (refused " + refused + "/4)");
    // new behaviour: like with like, every pair passes
    for (const tick of [100, 140, -300, 250, 0, 60, -1999, 1999]) {
      const same = q(poolAt(tick), lo, hi);
      orca.assertMinimumsMatchQuote(same, same.tokenMinA, same.tokenMinB, { bandSpansRange: orca.bandSpansRange(poolAt(tick), lo, hi, Percentage.fromFraction(100, 10000)) });
    }
  });

  await t("stale price: the guard's money intent holds — a minimum below the SAME-price quote is refused", () => {
    const lo = -2000, hi = 2000, same = q(poolAt(100), lo, hi);
    assert(same.tokenMinA.gtn(1) && same.tokenMinB.gtn(1));
    assert.throws(() => orca.assertMinimumsMatchQuote(same, same.tokenMinA.subn(1), same.tokenMinB), (e) => e.code === "BUILD_FAILED");
    assert.throws(() => orca.assertMinimumsMatchQuote(same, same.tokenMinA, same.tokenMinB.subn(1)), (e) => e.code === "BUILD_FAILED");
    assert.throws(() => orca.assertMinimumsMatchQuote(same, new BN(0), new BN(0)), (e) => e.code === "BUILD_FAILED");
    orca.assertMinimumsMatchQuote(same, same.tokenMinA.addn(1), same.tokenMinB);   // tighter is fine
  });

  await t("narrow range: both minimums 0 is allowed only when the price band spans the whole range", () => {
    const pct1 = Percentage.fromFraction(100, 10000);
    const narrow = poolAt(0);                                          // range -20..20 ticks (~0.4%) inside a +/-1% band
    const nq = q(narrow, -20, 20);
    assert(nq.tokenEstA.gtn(0) || nq.tokenEstB.gtn(0));
    assert(nq.tokenMinA.isZero() && nq.tokenMinB.isZero(), "narrow range: both quote minimums are 0");
    assert.strictEqual(orca.bandSpansRange(narrow, -20, 20, pct1), true);
    orca.assertMinimumsMatchQuote(nq, new BN(0), new BN(0), { bandSpansRange: true });
    assert.throws(() => orca.assertMinimumsMatchQuote(nq, new BN(0), new BN(0), { bandSpansRange: false }), (e) => e.code === "BUILD_FAILED"); // not claimed => refused
    assert.strictEqual(orca.bandSpansRange(narrow, -2000, 2000, pct1), false, "a wide range is not spanned");
    assert.strictEqual(orca.bandSpansRange(narrow, -20, 2000, pct1), false, "one edge outside the band is not spanned");
    // tightening the slippage restores a floor on the narrow range
    const tight = q(narrow, -20, 20, 1);
    assert.strictEqual(orca.bandSpansRange(narrow, -20, 20, Percentage.fromFraction(1, 10000)), false);
    assert(tight.tokenMinA.gtn(0) || tight.tokenMinB.gtn(0), "0.01% band leaves a positive minimum");
  });

  // ---- behavioural: RPC honesty and scan/builder agreement ----
  const nftMint = Keypair.generate().publicKey;
  const wlt = Keypair.generate().publicKey;
  const ataOf = (m, o, prog = TOKEN) => getAssociatedTokenAddressSync(m, o, false, prog);
  const pdaOf = sdk.PDAUtil.getPosition(sdk.ORCA_WHIRLPOOL_PROGRAM_ID, nftMint).publicKey;
  const acct = (mintPk, pubkey, prog = TOKEN) => ({ pubkey, account: { owner: prog, data: { parsed: { info: { mint: mintPk.toBase58(), owner: wlt.toBase58(), tokenAmount: { decimals: 0, amount: "1" } } } } } });
  const posData = (o = {}) => ({ whirlpool: poolPk, positionMint: nftMint, liquidity: new BN(0), tickLowerIndex: -64, tickUpperIndex: 64, feeOwedA: new BN(0), feeOwedB: new BN(0), ...o });
  const wd = { feeGrowthGlobalA: new BN(0), feeGrowthGlobalB: new BN(0), rewardInfos: [0, 1, 2].map(() => ({ mint: PublicKey.default, vault: PublicKey.default, growthGlobalX64: new BN(0), emissionsPerSecondX64: new BN(0) })), sqrtPrice: sdk.PriceMath.tickIndexToSqrtPriceX64(0), tickCurrentIndex: 0, tickSpacing: 64 };
  const mkPoolObj = () => ({ getData: () => wd, getTokenAInfo: () => ({ mint: Keypair.generate().publicKey, decimals: 9 }), getTokenBInfo: () => ({ mint: Keypair.generate().publicKey, decimals: 6 }) });
  const pageHtml0 = () => fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
  function scanMocks({ ticks = false, tokens = [acct(nftMint, ataOf(nftMint, wlt))], t22 = [], getPosition, getPool, lockAcct } = {}) {
    const calls = { getPosition: 0, getPool: 0 };
    return { calls, deps: {
      retryDelayMs: 0,
      ctx: {
        connection: {
          async getParsedTokenAccountsByOwner(o, f) { if (f.programId.equals(TOKEN22)) { if (t22 instanceof Error) throw t22; return { value: t22 }; } return { value: tokens }; },
          async getAccountInfo(k) {
            if (k.equals(pdaOf)) {
              calls.getPosition++;
              const fields = getPosition ? getPosition(calls.getPosition) : posData();
              if (fields === null) return null;
              return { owner: new PublicKey(ORCA), data: await encodePosition(fields) };
            }
            if (lockAcct instanceof Error) throw lockAcct; return lockAcct || null;
          },
        },
        // The REAL SDK fetcher swallows RPC errors into null. Any position read that went through it would
        // read as "not an Orca NFT"; so here it always answers null, and the scan must not depend on it.
        fetcher: { async getPosition() { return null; }, async getTickArray(pda) {
          if (!ticks) throw new Error("no tick arrays in the mock");
          const start = [-5632, 0].find((st) => sdk.PDAUtil.getTickArray(sdk.ORCA_WHIRLPOOL_PROGRAM_ID, poolPk, st).publicKey.equals(pda));
          return { startTickIndex: start, ticks: Array.from({ length: 88 }, () => ({ initialized: true, liquidityNet: new BN(0), liquidityGross: new BN(0), feeGrowthOutsideA: new BN(0), feeGrowthOutsideB: new BN(0), rewardGrowthsOutside: [new BN(0), new BN(0), new BN(0)] })) };
        } },
      },
      client: { async getPool() { calls.getPool++; return getPool ? getPool(calls.getPool) : mkPoolObj(); } },
    } };
  }
  const e429 = Object.assign(new Error("429 Too Many Requests"), { code: 429 });

  await t("RPC honesty: a failing position read is RPC_SCAN_FAILED, never a silently dropped position", async () => {
    let m = scanMocks({ getPosition: () => { throw e429; } });
    await rejectsWith("RPC_SCAN_FAILED", () => orca.scanWalletOrca(wlt.toBase58(), m.deps));
    assert.strictEqual(m.calls.getPosition, 3, "retried before giving up");
    m = scanMocks({ getPool: () => { throw e429; } });
    await rejectsWith("RPC_SCAN_FAILED", () => orca.scanWalletOrca(wlt.toBase58(), m.deps));
    m = scanMocks({ t22: e429 });
    await rejectsWith("RPC_SCAN_FAILED", () => orca.scanWalletOrca(wlt.toBase58(), m.deps));       // Token-2022 list failure is not "no NFTs"
  });

  await t("RPC honesty (REAL WhirlpoolContext + SDK fetcher): a 429 at the connection layer is RPC_SCAN_FAILED, never 'not an Orca NFT'", async () => {
    const { Connection } = require("@solana/web3.js");
    const conn = new Connection("http://127.0.0.1:9");
    let reads = 0;
    conn.getParsedTokenAccountsByOwner = async (o, f) => ({ value: f.programId.equals(TOKEN) ? [acct(nftMint, ataOf(nftMint, wlt))] : [] });
    conn.getAccountInfo = async () => { reads++; throw e429; };
    const ctx = sdk.WhirlpoolContext.from(conn, { publicKey: wlt, signTransaction: async () => {}, signAllTransactions: async () => {} });
    // sanity: the SDK's own fetcher swallows the error into null — the bug this guards against
    assert.strictEqual(await ctx.fetcher.getPosition(pdaOf, sdk.IGNORE_CACHE), null, "the real fetcher hides RPC errors as null");
    reads = 0;
    await rejectsWith("RPC_SCAN_FAILED", () => orca.scanWalletOrca(wlt.toBase58(), { ctx, retryDelayMs: 0 }));
    assert.strictEqual(reads, 3, "retried, then reported");
    await rejectsWith("RPC_SCAN_FAILED", () => orca.scanPositionOrca({ position: pdaOf.toBase58(), owner: wlt.toBase58() }, { connection: conn, retryDelayMs: 0 }));
    await rejectsWith("RPC_SCAN_FAILED", () => orca.verifyPositionOwnership(conn, pdaOf, wlt));
    // a clean "no such account" through the same real context is the only "not Orca": empty, not an error
    conn.getAccountInfo = async () => null;
    assert.deepStrictEqual(await orca.scanWalletOrca(wlt.toBase58(), { ctx, retryDelayMs: 0 }), []);
    // an account owned by another program is also a successful "not an Orca position"
    conn.getAccountInfo = async () => ({ owner: Keypair.generate().publicKey, data: POSBUF });
    assert.deepStrictEqual(await orca.scanWalletOrca(wlt.toBase58(), { ctx, retryDelayMs: 0 }), []);
  });

  await t("RPC honesty: one transient 429 is retried; a successful read of 'no position account' is the only 'not Orca'", async () => {
    let m = scanMocks({ getPosition: (n) => { if (n === 1) throw e429; return posData(); } });
    assert.strictEqual((await orca.scanWalletOrca(wlt.toBase58(), m.deps)).length, 1, "recovered after one 429");
    m = scanMocks({ getPosition: () => null });
    assert.deepStrictEqual(await orca.scanWalletOrca(wlt.toBase58(), m.deps), [], "a clean null read means: not an Orca NFT");
  });

  await t("RPC honesty: position-address scan propagates a failed wallet scan instead of 'wallet does not hold the NFT'", async () => {
    const okConn = { async getAccountInfo() { return { owner: new PublicKey(ORCA), data: POSBUF }; } };
    const scanWallet = async () => { throw new meteora.RescueError("RPC_SCAN_FAILED", "429"); };
    await rejectsWith("RPC_SCAN_FAILED", () => orca.scanPositionOrca({ position: posPk.toBase58(), owner: owner.toBase58() }, { connection: okConn, scanWallet }));
    const failConn = { async getAccountInfo() { throw e429; } };
    await rejectsWith("RPC_SCAN_FAILED", () => orca.scanPositionOrca({ position: posPk.toBase58(), owner: owner.toBase58() }, { connection: failConn, scanWallet: async () => [], retryDelayMs: 0 }));
    // a successful read of a missing account is the ONLY "not an Orca position"
    const r = await orca.scanPositionOrca({ position: posPk.toBase58() }, { connection: { async getAccountInfo() { return null; } }, scanWallet: async () => [], retryDelayMs: 0 });
    assert.deepStrictEqual(r.positions, []);
  });

  await t("RPC honesty: a failed position read in the dispatcher is RPC_SCAN_FAILED, not a Meteora route", async () => {
    const realConn = rpc.connection, realMetScan = meteora.scanRescue;
    let metCalled = false;
    meteora.scanRescue = async () => { metCalled = true; return { success: true, positions: [] }; };
    try {
      rpc.connection = () => ({ getAccountInfo: async () => { throw e429; } });
      await rejectsWith("RPC_SCAN_FAILED", () => lp.scanRescue({ position: posPk.toBase58(), owner: owner.toBase58() }));
      assert.strictEqual(metCalled, false, "an unreadable position must not be handed to Meteora");
      await rejectsWith("RPC_SCAN_FAILED", () => lp.buildFullWithdrawal({ position: posPk.toBase58(), owner: owner.toBase58() }));
      await lp.scanRescue({ position: "not-an-address" });                  // a bad address still takes the clean Meteora path
      assert.strictEqual(metCalled, true);
    } finally { rpc.connection = realConn; meteora.scanRescue = realMetScan; }
  });

  await t("scan vs builder agree: NFT outside the ATA -> not withdrawable (builder: NFT_NOT_IN_ATA)", async () => {
    const odd = Keypair.generate().publicKey;
    const m = scanMocks({ tokens: [acct(nftMint, odd)], getPosition: () => posData({ liquidity: new BN(7) }) });
    const [p] = await orca.scanWalletOrca(wlt.toBase58(), m.deps);
    assert.strictEqual(p.withdrawable, false); assert.strictEqual(p.nftNotInAta, true);
    assert(p.diagnostics.some((d) => /associated\) token account/.test(d)), "clear note to move the NFT or use orca.so");
    const nftBuf = await encodePosition({ positionMint: nftMint, liquidity: new BN(7) });
    const heldConn = { async getAccountInfo() { return { owner: new PublicKey(ORCA), data: nftBuf }; }, async getParsedTokenAccountsByOwner() { return { value: [{ pubkey: odd, account: { owner: TOKEN, data: { parsed: { info: { mint: nftMint.toBase58(), owner: wlt.toBase58(), tokenAmount: { amount: "1" } } } } } }] }; } };
    await rejectsWith("NFT_NOT_IN_ATA", () => orca.verifyPositionOwnership(heldConn, pdaOf, wlt));
    // and the normal ATA case is offered
    const ok = scanMocks({ getPosition: () => posData({ liquidity: new BN(7) }) });
    assert.strictEqual((await orca.scanWalletOrca(wlt.toBase58(), ok.deps))[0].withdrawable, true);
  });

  await t("scan vs builder agree: lock read failed -> unknown, not withdrawable, with a retry note (builder: RPC_SCAN_FAILED)", async () => {
    const m = scanMocks({ lockAcct: e429, getPosition: () => posData({ liquidity: new BN(7) }) });
    const [p] = await orca.scanWalletOrca(wlt.toBase58(), m.deps);
    assert.strictEqual(p.withdrawable, false); assert.strictEqual(p.lockUnknown, true); assert.strictEqual(p.locked, false);
    assert(p.diagnostics.some((d) => /Scan again in a moment/.test(d)));
    const lockedAcct = { owner: new PublicKey(ORCA), data: Buffer.concat([Buffer.alloc(112), Buffer.from([0])]) };
    const l = scanMocks({ lockAcct: lockedAcct, getPosition: () => posData({ liquidity: new BN(7) }) });
    const lp0 = (await orca.scanWalletOrca(wlt.toBase58(), l.deps))[0];
    assert.strictEqual(lp0.withdrawable, false);
    assert.strictEqual(lp0.status, "LOCKED", "a locked position with liquidity is LOCKED, never RECOVERABLE");
    assert.strictEqual(p.status, "RPC_ERROR", "an unreadable lock is SCAN INCOMPLETE, never RECOVERABLE");
    assert(!/Recoverable positions show a withdraw path/.test(pageHtml0()), "the Step 2 hint no longer calls every card recoverable");
  });

  await t("partial close: an EMPTY position that still exists is offered a close-only action", async () => {
    // fee read failed on a zero-liquidity position: never EMPTY / "nothing left", not withdrawable until read
    const unk = (await orca.scanWalletOrca(wlt.toBase58(), scanMocks({ getPosition: () => posData() }).deps))[0];
    assert.strictEqual(unk.withdrawable, false); assert.strictEqual(unk.closeOnly, false); assert.strictEqual(unk.claimsUnknown, true);
    assert.notStrictEqual(unk.status, "EMPTY"); assert.strictEqual(unk.status, "RPC_ERROR");
    assert(unk.diagnostics.some((d) => /Couldn't read/.test(d) && /Scan again/.test(d)));
    assert(!unk.diagnostics.some((d) => /Nothing left to withdraw/.test(d)), "no false 'nothing left'");
    // with liquidity, a failed fee read does not hide the position (the builder re-quotes everything)
    const liqUnk = (await orca.scanWalletOrca(wlt.toBase58(), scanMocks({ getPosition: () => posData({ liquidity: new BN(7) }) }).deps))[0];
    assert.strictEqual(liqUnk.withdrawable, true); assert.strictEqual(liqUnk.status, "RECOVERABLE");
    const m = scanMocks({ ticks: true, getPosition: () => posData({ feeGrowthCheckpointA: new BN(0), feeGrowthCheckpointB: new BN(0), rewardInfos: [0, 1, 2].map(() => ({ growthInsideCheckpoint: new BN(0), amountOwed: new BN(0) })) }) });  // no liquidity, no fees, no lock, NFT in the ATA
    const [p] = await orca.scanWalletOrca(wlt.toBase58(), m.deps);
    assert.strictEqual(p.status, "EMPTY");
    assert.strictEqual(p.closeOnly, true); assert.strictEqual(p.withdrawable, true); assert.strictEqual(p.canClose, true);
    assert(p.diagnostics.some((d) => /still open/.test(d) && /rent/.test(d)));
    // the page: close-only button, preview copy and the Refresh path that used to say "Nothing left"
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
    assert(/CLOSE EMPTY POSITION/.test(html) && /fresh\.closeOnly/.test(html) && /pv\.closeOnly/.test(html));
    // a Token-2022 position closes through the same SDK path (closePositionWithTokenExtensions), owner-only
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    assert(/closeOnly,/.test(src) && /pool\.closePosition\(positionPk/.test(src));
  });

  // ---- page code under test: pull the real functions out of the page and run them ----
  const vm = require("vm");
  const pageHtml = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
  const grabFn = (name) => { const i = pageHtml.indexOf("function " + name + "("); assert(i >= 0, name + " exists on the page"); let d = 0, j = pageHtml.indexOf("{", i); for (let k = j; k < pageHtml.length; k++) { if (pageHtml[k] === "{") d++; else if (pageHtml[k] === "}" && --d === 0) return pageHtml.slice(i, k + 1); } };
  const page = vm.runInNewContext(grabFn("minimumCopy") + "\n" + grabFn("pickFloorSelector") + "\n({ minimumCopy, pickFloorSelector })", { esc: (x) => String(x) });
  const baseCopyPv = { slippageBps: 100, bandSpansRange: false, noMinimumX: false, noMinimumY: false, floorBySelector: { 50: true, 100: true, 200: true } };

  await t("copy: true by construction in every case (in range, out of range one way, one side at 0, band spans range)", () => {
    for (const pv of [baseCopyPv, { ...baseCopyPv, noMinimumX: true }, { ...baseCopyPv, noMinimumY: true }, { ...baseCopyPv, noMinimumX: true, noMinimumY: true },
      { ...baseCopyPv, bandSpansRange: true, floorBySelector: { 50: true, 100: false, 200: false } }, { ...baseCopyPv, bandSpansRange: true, floorBySelector: { 50: false, 100: false, 200: false } }]) {
      const c = page.minimumCopy(pv, "AAA", "BBB", "");
      assert(!/up or down/.test(c) && !/moves more than/.test(c) && !/\d%/.test(c.replace(/Pick a smaller percentage/, "")), "no claim about a percentage move: " + c);
    }
    const inRange = page.minimumCopy(baseCopyPv, "AAA", "BBB", "");
    assert(/enforced by the chain: if the pool price moves far enough that you would receive less than them, the withdrawal fails instead of paying less/.test(inRange));
    assert(!/No minimum on/.test(inRange));
    const oneSide = page.minimumCopy({ ...baseCopyPv, noMinimumY: true }, "AAA", "BBB", "");
    assert(/No minimum on BBB/.test(oneSide) && !/No minimum on AAA/.test(oneSide));
    // band spans the range: no "enforced" claim at all, and "smaller percentage" only if a smaller choice has a floor
    const spansFloor = page.minimumCopy({ ...baseCopyPv, bandSpansRange: true, floorBySelector: { 50: true, 100: false, 200: false } }, "A", "B", "");
    assert(/no minimum on either token/.test(spansFloor) && /Pick a smaller percentage/.test(spansFloor) && !/enforced by the chain/.test(spansFloor));
    const spansNone = page.minimumCopy({ ...baseCopyPv, bandSpansRange: true, floorBySelector: { 50: false, 100: false, 200: false } }, "A", "B", "");
    assert(!/Pick a smaller percentage/.test(spansNone) && /No choice on the selector gives a floor/.test(spansNone) && /whatever the pool pays/.test(spansNone));
    // already at the smallest value: nothing smaller to pick
    const spansSmallest = page.minimumCopy({ ...baseCopyPv, slippageBps: 50, bandSpansRange: true, floorBySelector: { 50: false, 100: false, 200: false } }, "A", "B", "");
    assert(!/Pick a smaller percentage/.test(spansSmallest));
    assert(/set to 0.5%/.test(page.minimumCopy(baseCopyPv, "A", "B", "price-move protection was set to 0.5%")));
  });

  await t("page copy: rent is the preview's own figure, the auto-selection note follows the band, transfer fees are disclosed, Raydium shares the Orca wording", () => {
    const pg = vm.runInNewContext(grabFn("rentText") + "\n" + grabFn("feeNote") + "\n" + grabFn("minimumCopy") + "\n({ rentText, feeNote, minimumCopy })", { esc: (x) => String(x), fmtAmt: (x) => String(x) });
    assert.strictEqual(pg.rentText({ rentLamports: 5_616_720 }), "0.00561672 SOL");
    assert(/a few thousandths of a SOL/.test(pg.rentText({ rentLamports: null })) && /a few thousandths/.test(pg.rentText({})));
    assert(!/0\.002/.test(pageHtml0()), "no hard-coded rent figure on the page");
    const spans = pg.minimumCopy({ ...baseCopyPv, bandSpansRange: true, floorBySelector: { 50: true, 100: false, 200: false } }, "A", "B", "price-move protection was set to 0.5%");
    assert(!/set to 0.5%/.test(spans), "the auto note is dropped while the band spans the range");
    assert(/narrowed from the requested 1% to keep/.test(pg.minimumCopy({ ...baseCopyPv, slippageNarrowed: true }, "A", "B", "")) && /narrowed from the default 1% to keep/.test(pg.minimumCopy({ ...baseCopyPv, protocol: "raydium-clmm", slippageNarrowed: true }, "A", "B", "")) && !/you chose/.test(pg.minimumCopy({ ...baseCopyPv, protocol: "raydium-clmm", slippageNarrowed: true }, "A", "B", "")) && /close to the edge of this position's range/.test(pg.minimumCopy({ ...baseCopyPv, slippageNarrowed: true }, "A", "B", "")));
    assert(!/range is (too )?narrow|narrower range/.test(pg.minimumCopy({ ...baseCopyPv, slippageNarrowed: true }, "A", "B", "")));
    const rayCopy = pg.minimumCopy({ ...baseCopyPv, protocol: "raydium-clmm", noMinimumY: true }, "A", "B", "");
    assert(/enforced by the chain/.test(rayCopy) && /No minimum on B/.test(rayCopy) && !/moves (up|more)/.test(rayCopy), "Raydium uses the same wording");
    assert.strictEqual(pg.feeNote({ transferFee: false }, "A", "B"), "");
    assert.strictEqual(pg.feeNote({ transferFee: true, transferFeeX: false, transferFeeY: false, grossEstimatedY: "100" }, "A", "B"), "", "no TRANSFER FEE row unless a side really withholds");
    // no-minimum copy: the fact for each side, never the old "very small part" claim (false for a large side)
    const nm = pg.minimumCopy({ ...baseCopyPv, noMinimumX: true, noMinimumY: true }, "AAA", "BBB", "");
    assert(/No minimum on AAA for this withdrawal/.test(nm) && /No minimum on BBB for this withdrawal/.test(nm) && !/very small part|at the edge of its range/.test(nm));
    // DEX sites: each protocol points at its own
    const dex = vm.runInNewContext(grabFn("dexSiteFor") + "\n({ dexSiteFor })", {});
    assert.strictEqual(dex.dexSiteFor({ protocol: "raydium-clmm" }), "raydium.io/portfolio");
    assert.strictEqual(dex.dexSiteFor({ protocol: "orca-whirlpool" }), "orca.so/portfolio");
    assert.strictEqual(dex.dexSiteFor({ protocol: "meteora-damm-v2" }), "app.meteora.ag");
    assert(/Close it on " \+ dexSite \+ " to reclaim/.test(grabFn("refreshRebuild")) && !/orca\.so/.test(grabFn("refreshRebuild")), "refresh message names the protocol's own site");
    // errors go through textContent: no pre-escaped strings handed to setStatus
    assert(!/setStatus\([^\n]*\besc\(/.test(pageHtml), "setStatus is never given esc()'d text (it uses textContent)");
    const stat = { textContent: "", className: "" };
    vm.runInNewContext(grabFn("setStatus") + "\nsetStatus(el, 'a & b <c>', 'err')", { el: stat });
    assert.strictEqual(stat.textContent, "a & b <c>");
    const fn = pg.feeNote({ transferFee: true, transferFeeY: true, grossEstimatedY: "100" }, "AAA", "BBB");
    assert(/withholds a transfer fee/.test(fn) && /what arrives, after the fee \(before the fee: 100 BBB\)/.test(fn) && !/AAA/.test(fn));
    assert(/transfer fee when it moves/.test(pageHtml0()) && /before this token\\'s transfer fee/.test(pageHtml0()));
  });

  await t("signing lock: a fresh open cannot replace a window being signed; the lock ends only when the window closes; setTx tolerates a missing row; no-liquidity previews hide the selector", () => {
    const src = grabFn("openWithdrawFresh");
    assert(/if \(signingLock\) return;/.test(src) && !/signingLock = false/.test(src), "openWithdrawFresh returns early and never clears the lock");
    assert(/\$\("m-cancel"\)\.addEventListener\("click", function\(\)\{[^}]*setSigningLock\(false\)/.test(pageHtml), "closing the finished window releases the lock");
    assert(/var el = \$\("txst-" \+ i\); if \(!el\) return;/.test(pageHtml));
    assert(/pv\.hasLiquidity !== false/.test(pageHtml) && /\$\("m-slip-wrap"\)\.classList\.toggle\("hidden", !hasLiq\)/.test(pageHtml) && /pv\.closeOnly \? "CLOSE EMPTY POSITION"/.test(pageHtml));
    assert(/POSITION CLOSED\. Its rent/.test(pageHtml), "close-only has its own completion message");
    assert(/hasLiquidity: hasLiq, rentLamports/.test(fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8")));
  });

  await t("narrow range: the server reports which selector values leave a floor; the page defaults to the largest that does", () => {
    // a range the 1% band spans but 0.5% does not
    const pd = poolAt(0);
    let found = null;
    for (const half of [60, 70, 80, 90, 100, 120, 140]) {
      const fl = {}; for (const v of orca.SELECTOR_BPS) fl[v] = !orca.bandSpansRange(pd, -half, half, Percentage.fromFraction(v, 10000));
      if (!fl[100] && fl[50]) { found = { half, fl }; break; }
    }
    assert(found, "test range exists where 1% spans and 0.5% does not");
    assert.strictEqual(page.pickFloorSelector({ floorBySelector: found.fl }), 50);
    assert.strictEqual(page.pickFloorSelector({ floorBySelector: { 50: true, 100: true, 200: false } }), 100, "largest value with a floor");
    assert.strictEqual(page.pickFloorSelector({ floorBySelector: { 50: false, 100: false, 200: false } }), 0, "none gives a floor");
    assert.strictEqual(page.pickFloorSelector({}), 0);
    // a range so narrow that even 0.5% spans it
    assert(orca.bandSpansRange(pd, -5, 5, Percentage.fromFraction(50, 10000)));
    // wiring: the build reports it, the page uses it only once and never overrides a user's own choice
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    assert(/floorBySelector\[v\] = !bandSpansRange\(usedPool/.test(src) && /bandSpansRange: spans, floorBySelector/.test(src));
    assert(/!slipTouched && !autoSlipTried/.test(pageHtml) && /slipTouched = true; autoSlipNote = ""/.test(pageHtml));
  });

  await t("selector lock: the slippage selector and every rebuild path are disabled from WITHDRAW until the run ends", () => {
    // execute the page's real lock/guard code against a tiny DOM
    const els = { "m-slip": { disabled: false, value: "100" }, "m-refresh": { disabled: false } };
    const ctxv = { $: (id) => els[id], signingLock: false, builds: 0 };
    vm.runInNewContext(grabFn("setSigningLock") + "\nfunction guardedOpen(){ if (signingLock) return; builds++; }\nfunction guardedRefresh(){ if (signingLock) return; builds++; }\nthis.setSigningLock = setSigningLock; this.guardedOpen = guardedOpen; this.guardedRefresh = guardedRefresh;", ctxv);
    ctxv.setSigningLock(true);
    assert.strictEqual(els["m-slip"].disabled, true); assert.strictEqual(els["m-refresh"].disabled, true);
    ctxv.guardedOpen(); ctxv.guardedRefresh(); assert.strictEqual(ctxv.builds, 0, "no rebuild while locked");
    ctxv.setSigningLock(false);
    assert.strictEqual(els["m-slip"].disabled, false); assert.strictEqual(els["m-refresh"].disabled, false);
    // the page really uses it: lock first thing in runWithdraw, release on every non-success exit, guards on the rebuild paths
    const rw = grabFn("runWithdraw");
    assert(/signingLock\) return;\s*setSigningLock\(true\)/.test(rw) && /if \(!ok\) setSigningLock\(false\)/.test(rw) && /catch\(e\)\{ setSigningLock\(false\)/.test(rw));
    assert(/if \(signingLock\) return;\s*var mySeq/.test(grabFn("openWithdraw")), "openWithdraw refuses while locked");
    assert(/if \(!p \|\| signingLock\) return;/.test(grabFn("refreshRebuild")) && /activeWithdraw \? activeWithdraw.position : lastOpenPosition/.test(grabFn("refreshRebuild")), "Refresh retries from the position being opened after a failed build");
    assert(/ev\.target\.id === "m-slip" && lastOpenPosition && !signingLock/.test(pageHtml), "the change handler ignores the selector while locked");
    const inner = grabFn("runWithdrawInner");
    assert((inner.match(/return false;/g) || []).length >= 1 && /return true;\s*\}$/.test(inner), "failure/partial return false (unlock), success returns true");
  });

  await t("copy/wiring: slippage selector offers 0.5/1/2% and every value is accepted server-side", () => {
    assert(/id="m-slip"/.test(pageHtml) && /slippageBps: slippageChoice\(\)/.test(pageHtml));
    assert(/value="50"/.test(pageHtml) && /value="100" selected/.test(pageHtml) && /value="200"/.test(pageHtml));
    for (const v of orca.SELECTOR_BPS) orca.parseSlippageBps(v);
    assert(!/fails if the pool price moves more than/.test(pageHtml));
  });

  // ---- built-instruction inspection (decoded from bytes), incl. close-only ----
  await t("inspect: close-only position — one close to the owner, no decrease; every deviation is refused", () => {
    const { TransactionInstruction } = require("@solana/web3.js");
    const ctxI = sdk.WhirlpoolContext.from(new (require("@solana/web3.js").Connection)("http://127.0.0.1:9"), { publicKey: wlt, signTransaction: async () => {}, signAllTransactions: async () => {} });
    const program = ctxI.program, pid = new PublicKey(ORCA);
    const mA = Keypair.generate().publicKey, mB = Keypair.generate().publicKey, pos = Keypair.generate().publicKey;
    const ata = (m, o = wlt, pr = TOKEN) => getAssociatedTokenAddressSync(m, o, false, pr);
    const mk = (name, accounts, args = {}, signerKey = "position_authority") => {
      const idl = program.idl.instructions.find((i) => i.name === name);
      return new TransactionInstruction({ programId: pid, data: program.coder.instruction.encode(name, args),
        keys: idl.accounts.map((a) => ({ pubkey: accounts[a.name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())] || Keypair.generate().publicKey, isSigner: a.name === "positionAuthority", isWritable: true })) });
    };
    const txOf = (...ixs) => { const t2 = new Transaction(); ixs.forEach((i) => t2.add(i)); t2.feePayer = wlt; return t2; };
    const close = (o = {}) => mk("closePosition", { position_authority: wlt, receiver: wlt, position: pos, ...o });
    const fees = (o = {}) => mk("collectFeesV2", { position_authority: wlt, position: pos, token_mint_a: mA, token_mint_b: mB, token_owner_account_a: ata(mA), token_owner_account_b: ata(mB), token_program_a: TOKEN, token_program_b: TOKEN, ...o }, { remainingAccountsInfo: null });
    const dec = (n, o = {}) => mk("decreaseLiquidityV2", { position_authority: wlt, position: pos, token_mint_a: mA, token_mint_b: mB, token_owner_account_a: ata(mA), token_owner_account_b: ata(mB), token_program_a: TOKEN, token_program_b: TOKEN, ...o }, { liquidityAmount: new BN(n), tokenMinA: new BN(0), tokenMinB: new BN(0), remainingAccountsInfo: null });
    const opts = (liq) => ({ ownerPk: wlt, positionPk: pos, liquidity: new BN(liq), mintA: mA, mintB: mB });
    const bad = (tx, liq, re) => assert.throws(() => orca.inspectBuiltInstructions(program, [tx], opts(liq)), (e) => e.code === "BUILD_FAILED" && re.test(e.message), "expected refusal " + re);
    // close-only: fees collected to the owner + one close is fine; a lone close is fine
    let r = orca.inspectBuiltInstructions(program, [txOf(fees(), close())], opts(0)); assert.strictEqual(r.closes, 1); assert.strictEqual(r.decreases.length, 0);
    orca.inspectBuiltInstructions(program, [txOf(close())], opts(0));
    // Token-2022 mint -> its own program's ATA is the owner's
    orca.inspectBuiltInstructions(program, [txOf(fees({ token_owner_account_a: ata(mA, wlt, TOKEN22), token_program_a: TOKEN22 }), close())], opts(0));
    // deviations
    // the liquidity itself must be paid to the owner's accounts, and nothing but a short list of other shapes may ride along
    orca.inspectBuiltInstructions(program, [txOf(dec(5), close())], opts(5));
    bad(txOf(dec(5, { token_owner_account_a: ata(mA, stranger), token_owner_account_b: ata(mB, stranger) }), close()), 5, /not the owner's/);
    bad(txOf(dec(5, { token_owner_account_b: Keypair.generate().publicKey }), close()), 5, /not the owner's/);
    const { SystemProgram: SysP } = require("@solana/web3.js");
    bad(txOf(dec(5), close(), SysP.transfer({ fromPubkey: wlt, toPubkey: stranger, lamports: 1000 })), 5, /program this tool does not use/);
    const WSOL = new PublicKey("So11111111111111111111111111111111111111112"), ATAP = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
    const ataIx = (payer, a, wallet, mint, d = Buffer.from([1])) => new TransactionInstruction({ programId: ATAP, data: d, keys: [payer, a, wallet, mint, SysP.programId, TOKEN].map((p, i) => ({ pubkey: p, isSigner: i === 0, isWritable: i < 2 })) });
    const wsolRes = orca.inspectBuiltInstructions(program, [txOf(ataIx(wlt, ata(WSOL), wlt, WSOL), dec(5), close(), new TransactionInstruction({ programId: TOKEN, data: Buffer.from([9]), keys: [ata(WSOL), wlt, wlt].map((p) => ({ pubkey: p, isSigner: false, isWritable: true })) }))], opts(5));   // wSOL ATA create + close to the owner
    assert.strictEqual(wsolRes.closesWsol, true, "closing the owner's wSOL account is reported so the preview can disclose it (unwrapsWsol)");
    // every owner account a decrease / collect pays into (or an ATA instruction creates) is reported with its mint, so the
    // builder reads each one (delegate, close authority, owner, frozen) before returning the transactions
    assert.deepStrictEqual([...wsolRes.destinations.keys()].sort(), [ata(WSOL), ata(mA), ata(mB)].map((k) => k.toBase58()).sort());
    assert(wsolRes.destinations.get(ata(mA).toBase58()).equals(mA) && wsolRes.destinations.get(ata(WSOL).toBase58()).equals(WSOL));
    const legacyRes = orca.inspectBuiltInstructions(program, [txOf(fees(), close())], opts(0));
    assert.deepStrictEqual([...legacyRes.destinations.keys()].sort(), [ata(mA), ata(mB)].map((k) => k.toBase58()).sort());
    assert(/await destChecks\.readAndAssertDestinations\(connection, \[\.\.\.inspected\.destinations\]/.test(fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8")), "the Orca builder checks them");
    assert.strictEqual(orca.inspectBuiltInstructions(program, [txOf(dec(5), close())], opts(5)).closesWsol, false);
    assert(/unwrapsWsol: inspected\.closesWsol === true/.test(fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8")), "Orca previews carry unwrapsWsol from the inspected transactions");
    bad(txOf(ataIx(wlt, ata(mA, stranger), stranger, mA), dec(5), close()), 5, /someone other than the owner/);
    bad(txOf(ataIx(stranger, ata(mA), wlt, mA), dec(5), close()), 5, /someone other than the owner/);
    bad(txOf(dec(5), close(), new TransactionInstruction({ programId: TOKEN, data: Buffer.from([9]), keys: [ata(WSOL), stranger, wlt].map((p) => ({ pubkey: p, isSigner: false, isWritable: true })) })), 5, /not the owner's wrapped-SOL/);
    bad(txOf(dec(5), close(), new TransactionInstruction({ programId: TOKEN, data: Buffer.from([4, 1, 0, 0, 0, 0, 0, 0, 0]), keys: [ata(mA), stranger, wlt].map((p) => ({ pubkey: p, isSigner: false, isWritable: true })) })), 5, /token instruction this tool does not use/);   // approve
    orca.inspectBuiltInstructions(program, [txOf(new TransactionInstruction({ programId: new PublicKey("ComputeBudget111111111111111111111111111111"), data: Buffer.from([2, 1, 0, 0, 0]), keys: [] }), dec(5), close())], opts(5));
    {   // compute budget: only a bounded unit limit and unit price
      const CB = new PublicKey("ComputeBudget111111111111111111111111111111");
      const cb = (bytes) => new TransactionInstruction({ programId: CB, data: Buffer.from(bytes), keys: [] });
      const u64 = (n) => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(n), 1); return b; };
      const u32 = (n) => { const b = Buffer.alloc(5); b[0] = 2; b.writeUInt32LE(n, 1); return b; };
      orca.inspectBuiltInstructions(program, [txOf(cb(u32(1400000)), cb(u64(1000000)), dec(5), close())], opts(5));
      bad(txOf(cb(u32(1400001)), dec(5), close()), 5, /compute-budget/);
      bad(txOf(cb(u64(1000001)), dec(5), close()), 5, /compute-budget/);
      bad(txOf(cb(u64("18446744073709551615")), dec(5), close()), 5, /compute-budget/);
      bad(txOf(cb([1, 0, 0, 0, 0, 0, 0, 0, 0]), dec(5), close()), 5, /compute-budget/);   // heap request
      bad(txOf(cb([4, 1, 0, 0, 0]), dec(5), close()), 5, /compute-budget/);               // loaded-accounts limit
      bad(txOf(cb([3, 1, 0]), dec(5), close()), 5, /compute-budget/);                      // malformed
    }
    bad(txOf(dec(5), close()), 0, /no liquidity but a decrease/);                        // decrease with nonzero liquidity on a "nothing left" position
    bad(txOf(fees(), close(), close()), 0, /exactly one close/);                           // two closes
    bad(txOf(fees()), 0, /exactly one close/);                                              // no close
    bad(txOf(fees({ token_owner_account_a: ata(mA, stranger) }), close()), 0, /not the owner's/); // fees to someone else
    bad(txOf(fees({ token_owner_account_b: Keypair.generate().publicKey }), close()), 0, /not the owner's/);
    bad(txOf(fees({ token_owner_account_a: ata(mA, wlt, TOKEN22) }), close()), 0, /not the owner's/);  // owner's ATA under the WRONG program
    bad(txOf(close({ receiver: stranger })), 0, /rent would go to someone other/);        // rent elsewhere
    bad(txOf(close({ position: Keypair.generate().publicKey })), 0, /different position/);
    bad(txOf(close({ position_authority: stranger })), 0, /not authorised by the owner/);
    bad(txOf(mk("increaseLiquidityV2", { position_authority: wlt, position: pos }, { liquidityAmount: new BN(1), tokenMaxA: new BN(1), tokenMaxB: new BN(1), remainingAccountsInfo: null }), close()), 0, /does not use/);
    // with liquidity: exactly one decrease of exactly 100%
    r = orca.inspectBuiltInstructions(program, [txOf(dec(9), fees()), txOf(close())], opts(9)); assert.strictEqual(r.decreases.length, 1);
    bad(txOf(dec(8), close()), 9, /not 100%/);
    bad(txOf(fees(), close()), 9, /exactly one decrease/);
    bad(txOf(dec(9), dec(9), close()), 9, /exactly one decrease/);
    // and the builder runs it for the close-only path too (no `if liquidity` around the call)
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    const call = src.indexOf("inspectBuiltInstructions(ctx.program"), liqIf = src.indexOf("if (pd.liquidity.gtn(0)) {\n    if (decoded.length");
    assert(call > 0 && liqIf > call, "inspection runs before, and regardless of, the liquidity branch");
  });

  await t("builder never signs or sends", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    assert(!/sendTransaction|sendRawTransaction|partialSign|\.sign\(|secretKey/.test(src.replace(/\/\/.*$/gm, "").replace(/\{ signers \}[^\n]*\n/g, "").replace(/s\.secretKey/g, "")), "no signing / sending in the adapter");
  });

  console.log(pass + " passed" + (process.exitCode ? " — WITH FAILURES" : ""));
})();
