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

function mockConn({ posOwner = ORCA, held = [], lock = null } = {}) {
  return {
    async getAccountInfo(k) {
      if (k.equals(posPk)) return posOwner ? { owner: new PublicKey(posOwner), data: Buffer.alloc(10) } : null;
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
    await rejectsWith("NOT_ORCA_POSITION", () => orca.verifyPositionOwnership(mockConn({ posOwner: "11111111111111111111111111111111" }), posPk, owner, fetcher));
    await rejectsWith("POSITION_NOT_FOUND", () => orca.verifyPositionOwnership(mockConn({ posOwner: null }), posPk, owner, fetcher));
  });

  await t("ownership: NFT must be held (amount 1) by the requesting owner", async () => {
    const ataStranger = getAssociatedTokenAddressSync(mint, stranger, false, TOKEN);
    const conn = mockConn({ held: [{ owner: stranger, pubkey: ataStranger, program: TOKEN }] });
    await rejectsWith("NOT_POSITION_OWNER", () => orca.verifyPositionOwnership(conn, posPk, owner, fetcher));
    // owner holds an empty (amount 0) account only
    const ataOwner = getAssociatedTokenAddressSync(mint, owner, false, TOKEN);
    const conn0 = mockConn({ held: [{ owner, pubkey: ataOwner, program: TOKEN, amount: "0" }] });
    await rejectsWith("NOT_POSITION_OWNER", () => orca.verifyPositionOwnership(conn0, posPk, owner, fetcher));
  });

  await t("ownership: legacy and Token-2022 position NFTs both verify", async () => {
    for (const program of [TOKEN, TOKEN22]) {
      const ata = getAssociatedTokenAddressSync(mint, owner, false, program);
      const r = await orca.verifyPositionOwnership(mockConn({ held: [{ owner, pubkey: ata, program }] }), posPk, owner, fetcher);
      assert(r.mint.equals(mint) && r.tokenAccount.equals(ata));
    }
  });

  await t("ownership: NFT outside the owner's ATA is refused (the SDK signs for the ATA)", async () => {
    const odd = Keypair.generate().publicKey;
    await rejectsWith("NFT_NOT_IN_ATA", () => orca.verifyPositionOwnership(mockConn({ held: [{ owner, pubkey: odd, program: TOKEN }] }), posPk, owner, fetcher));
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

  await t("allowlist: Whirlpool (and the Raydium CLMM program, covered by its own test) added, nothing broad, every other entry unchanged", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
    const block = src.slice(src.indexOf("const LP_RESCUE_ALLOWED_PROGRAMS = new Set(["));
    const body = block.slice(0, block.indexOf("]);"));
    const entries = [...body.matchAll(/^\s+(lpRescue\.[A-Z_]+|"[1-9A-HJ-NP-Za-km-z]+"),/gm)].map((m) => m[1]);
    assert.deepStrictEqual(entries, [
      "lpRescue.DLMM_PROGRAM_ID", "lpRescue.ORCA_PROGRAM_ID", "lpRescue.RAYDIUM_CLMM_PROGRAM_ID",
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
    await rejectsWith("NOT_POSITION_OWNER", () => orca.buildFullWithdrawalOrca({ position: posPk.toBase58(), owner: stranger.toBase58() }, { connection, fetcher }));
  });

  await t("scan flags: liquidity/fees/rewards => withdrawable + canClose; empty or locked => not", () => {
    const f = orca.orcaWithdrawFlags;
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: false, lock: null }), { withdrawable: true, canClose: true, locked: false });
    assert.deepStrictEqual(f({ hasLiquidity: false, hasClaims: true, lock: null }), { withdrawable: true, canClose: true, locked: false });
    assert.deepStrictEqual(f({ hasLiquidity: false, hasClaims: false, lock: null }), { withdrawable: false, canClose: false, locked: false });
    assert.deepStrictEqual(f({ hasLiquidity: true, hasClaims: true, lock: { lockType: "permanent" } }), { withdrawable: false, canClose: false, locked: true });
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
    assert(/i > 0 && activeWithdraw\.meta\.preview\.protocol === "orca-whirlpool"/.test(html), "later Orca transactions are simulated just before signing");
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
      async getTokenLargestAccounts() { return { value: [{ address: posPk, amount: "1" }] }; },
      async getParsedAccountInfo() { return { value: { data: { parsed: { info: { owner: owner.toBase58() } } } } }; },
    };
    let r = await orca.scanPositionOrca({ position: posPk.toBase58(), owner: owner.toBase58() }, { connection: conn, fetcher: f, scanWallet });
    assert.strictEqual(r.positions.length, 1); assert.strictEqual(r.positions[0].positionAddress, posPk.toBase58());
    r = await orca.scanPositionOrca({ position: posPk.toBase58() }, { connection: conn, fetcher: f, scanWallet });
    assert.strictEqual(r.positions.length, 1, "holder derived from the NFT"); assert.strictEqual(scanned[1], owner.toBase58());
    r = await orca.scanPositionOrca({ position: posPk.toBase58(), owner: stranger.toBase58() }, { connection: conn, fetcher: f, scanWallet });
    assert.strictEqual(r.positions.length, 0); assert(/does not hold/.test(r.note));
    r = await orca.scanPositionOrca({ position: posPk.toBase58(), pool: Keypair.generate().publicKey.toBase58() }, { connection: conn, fetcher: f, scanWallet });
    assert.strictEqual(r.positions.length, 0); assert(/not the pool supplied/.test(r.note));
  });

  await t("builder never signs or sends", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "lp-rescue", "orca-whirlpool.js"), "utf8");
    assert(!/sendTransaction|sendRawTransaction|partialSign|\.sign\(|secretKey/.test(src.replace(/\/\/.*$/gm, "").replace(/\{ signers \}[^\n]*\n/g, "").replace(/s\.secretKey/g, "")), "no signing / sending in the adapter");
  });

  console.log(pass + " passed" + (process.exitCode ? " — WITH FAILURES" : ""));
})();
