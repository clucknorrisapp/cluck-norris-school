#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, P0-001 (verified P1): /api/burn-receipt took ANY balance drop as a
// "burn" and anyone could name any signer of any public transaction, so a stranger could make the
// brand X account and the community Telegram announce a victim's swap as "burned forever". This
// pins the fix (lib/burn-verify.js + the route in server.js):
//   • a swap, a sale or a transfer is refused — only a parsed burn / burnChecked counts;
//   • the amount is what the burn instructions burned, and an outflow they do not explain is
//     refused (a dust burn riding beside a transfer);
//   • the real daily CUNA burn (a mainnet transaction, trimmed) still passes — the loopback
//     announce in cunaBurnTick goes through this route;
//   • a refused submission never touches the broadcast caps;
//   • the 5,000-entry store evicts junk before the house's own burns and valued receipts.
// Offline: boots the real server with global fetch stubbed (this same file is the -r preload in
// that mode), no keys, no network. Port: SEC_BURN_TEST_PORT (default 4305).
const fs = require("fs");
const os = require("os");
const path = require("path");

const CUNA = "4yro2xbCxMFVvygCsj5FZMgZnVCb8EqcbPGTbSGCgDBc";
const TREASURY = "2zMCUkE9pBjcC7ihtLqm28EsCoEHVmCdJYr5262EuPy8";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const MINT = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";      // a stranger's priced token
const VICTIM = "2nAYWqxLN9P5HKRxgbcPVKrboWZiTNncfvUhPNYXzWtv";
const POOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const COSIGNER = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH";
const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const ACC_V = "Gg8sCHmgDpK5sWdPHEuYh5Uqb4y6jtmCnCeTGFHqxNdr";       // the victim's token account
const ACC_P = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";       // the pool's token account
const ACC_M = "3Xf5Zzk3RJm8VyS6bPgHCRbTDxZWEdRykuvGE6xUQ2Wg";       // a multisig-owned token account
const MULTISIG = "8UJgxaiQx5nTrdDgph3sbc8eGrK6U4yBJ3vb3p1r9zmC";

// ── preload mode: stub global fetch inside the spawned server ────────────────────────────────
if (process.env.SEC_BURN_PRELOAD === "1") {
  const fixtures = JSON.parse(fs.readFileSync(process.env.SEC_BURN_FIXTURES, "utf8"));
  const realFetch = global.fetch;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  global.fetch = async (url, init) => {
    const u = String(url && url.url ? url.url : url);
    if (/^http:\/\/127\.0\.0\.1[:/]/.test(u)) return realFetch(url, init);
    if (/helius-rpc\.com|api\.mainnet-beta\.solana\.com/.test(u)) {
      let body = {}; try { body = JSON.parse((init && init.body) || "{}"); } catch (_) {}
      if (body.method === "getTransaction") return json({ jsonrpc: "2.0", id: body.id, result: fixtures[body.params && body.params[0]] || null });
      if (body.method === "getAsset") return json({ jsonrpc: "2.0", id: body.id, result: { token_info: { symbol: "TST", supply: "1000000000000000000", decimals: 9 }, content: { metadata: { name: "Test" } } } });
      return json({ jsonrpc: "2.0", id: body.id, result: null });
    }
    if (/lite-api\.jup\.ag\/price\/v3/.test(u)) {
      const ids = (new URL(u).searchParams.get("ids") || "").split(",");
      const out = {}; for (const m of ids) out[m] = { usdPrice: 1 };      // $1/token: everything here is "valued"
      return json(out);
    }
    return json({ ok: false, error: "offline test stub" }, 503);
  };
  return;
}

const { spawn } = require("child_process");
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────
let n = 0;
const sigOf = () => { n++; return ("5" + String(n).padStart(4, "0") + "Ab").padEnd(88, "x").replace(/0/g, "z"); };   // 88 base58 chars
const key = (pubkey, signer) => ({ pubkey, signer: !!signer, writable: true, source: "transaction" });
const bal = (i, owner, mint, amount, program = TOKEN) => ({ accountIndex: i, mint, owner, programId: program, uiTokenAmount: { amount: String(amount), decimals: 9 } });
const burnChecked = (account, mint, authority, amount, programId = TOKEN) => ({ programId, program: programId === TOKEN ? "spl-token" : "spl-token-2022", parsed: { type: "burnChecked", info: { account, mint, authority, tokenAmount: { amount: String(amount), decimals: 9 } } } });
const transferChecked = (source, destination, authority, mint, amount) => ({ programId: TOKEN, program: "spl-token", parsed: { type: "transferChecked", info: { source, destination, authority, mint, tokenAmount: { amount: String(amount), decimals: 9 } } } });
const txOf = ({ keys, ixs = [], inner = [], pre, post, err = null }) => ({
  blockTime: 1794236684, slot: 1,
  meta: { err, fee: 5000, innerInstructions: inner, preTokenBalances: pre, postTokenBalances: post },
  transaction: { message: { accountKeys: keys, instructions: ixs } },
});

// 1) The attack: a victim's ordinary Jupiter swap — no burn anywhere, the victim's balance of
//    MINT falls by 500 tokens into a pool. The attacker submits it naming the victim.
const SWAP = sigOf();
const swapTx = txOf({
  keys: [key(VICTIM, true), key(ACC_V), key(ACC_P), key(MINT), key(JUP), key(TOKEN)],
  ixs: [{ programId: JUP, accounts: [], data: "x" }],
  inner: [{ index: 0, instructions: [transferChecked(ACC_V, ACC_P, VICTIM, MINT, 500e9)] }],
  pre: [bal(1, VICTIM, MINT, 1000e9), bal(2, POOL, MINT, 5000e9)],
  post: [bal(1, VICTIM, MINT, 500e9), bal(2, POOL, MINT, 5500e9)],
});
// 2) A plain transfer out (the victim sent tokens to someone).
const XFER = sigOf();
const xferTx = txOf({
  keys: [key(VICTIM, true), key(ACC_V), key(ACC_P), key(TOKEN)],
  ixs: [transferChecked(ACC_V, ACC_P, VICTIM, MINT, 300e9)],
  pre: [bal(1, VICTIM, MINT, 1000e9), bal(2, POOL, MINT, 0)],
  post: [bal(1, VICTIM, MINT, 700e9), bal(2, POOL, MINT, 300e9)],
});
// 3) A dust burn riding beside a big transfer: one raw unit burned, 400 tokens sent away.
const DUSTPLUS = sigOf();
const dustPlusTx = txOf({
  keys: [key(VICTIM, true), key(ACC_V), key(ACC_P), key(MINT), key(TOKEN)],
  ixs: [burnChecked(ACC_V, MINT, VICTIM, 1), transferChecked(ACC_V, ACC_P, VICTIM, MINT, 400e9)],
  pre: [bal(1, VICTIM, MINT, 1000e9), bal(2, POOL, MINT, 0)],
  post: [bal(1, VICTIM, MINT, 600e9 - 1), bal(2, POOL, MINT, 400e9)],
});
// 4) The real daily CUNA burn — mainnet 2PUzwJan…7HoMi (2026-11-11), trimmed to the fields the
//    route reads. The treasury's burnChecked of 690,000 CUNA; this is what the loopback posts.
const CUNA_SIG = "2PUzwJan8AEeFdJFf6VNuunRyJDBQ1aaa7YYfDnan8Tu7xoTfve8iYX43CgSXbwGe8uPc61TQf86pRJhMLj7HoMi";
const cunaTx = {
  blockTime: 1794236684,
  meta: { err: null, fee: 5000, innerInstructions: [],
    preTokenBalances: [{ accountIndex: 1, mint: CUNA, owner: TREASURY, programId: TOKEN, uiTokenAmount: { amount: "115014047770690432", decimals: 9, uiAmount: 115014047.77069043, uiAmountString: "115014047.770690432" } }],
    postTokenBalances: [{ accountIndex: 1, mint: CUNA, owner: TREASURY, programId: TOKEN, uiTokenAmount: { amount: "114324047770690432", decimals: 9, uiAmount: 114324047.77069043, uiAmountString: "114324047.770690432" } }] },
  transaction: { message: {
    accountKeys: [
      { pubkey: TREASURY, signer: true, source: "transaction", writable: true },
      { pubkey: "3UVWpbqA9MHtQkcbVC5JFqH38xHckpnV9LDfb4bR1U5s", signer: false, source: "transaction", writable: true },
      { pubkey: CUNA, signer: false, source: "transaction", writable: true },
      { pubkey: TOKEN, signer: false, source: "transaction", writable: false }],
    instructions: [{ parsed: { info: { account: "3UVWpbqA9MHtQkcbVC5JFqH38xHckpnV9LDfb4bR1U5s", authority: TREASURY, mint: CUNA, tokenAmount: { amount: "690000000000000", decimals: 9, uiAmount: 690000, uiAmountString: "690000" } }, type: "burnChecked" }, program: "spl-token", programId: TOKEN, stackHeight: 1 }] } },
};
// 5) A Token-2022 burn inside a program's CPI (inner instruction) — a real burn, must pass.
const INNER = sigOf();
const innerTx = txOf({
  keys: [key(VICTIM, true), key(ACC_V), key(MINT), key(JUP), key(TOKEN22)],
  ixs: [{ programId: JUP, accounts: [], data: "x" }],
  inner: [{ index: 0, instructions: [burnChecked(ACC_V, MINT, VICTIM, 250e9, TOKEN22)] }],
  pre: [bal(1, VICTIM, MINT, 1000e9, TOKEN22)], post: [bal(1, VICTIM, MINT, 750e9, TOKEN22)],
});
// 6) A co-signer of somebody else's burn: the attacker names the co-signer, who burned nothing.
const COSIGN = sigOf();
const cosignTx = txOf({
  keys: [key(COSIGNER, true), key(VICTIM, true), key(ACC_V), key(MINT), key(TOKEN)],
  ixs: [burnChecked(ACC_V, MINT, VICTIM, 100e9)],
  pre: [bal(2, VICTIM, MINT, 1000e9)], post: [bal(2, VICTIM, MINT, 900e9)],
});
// 7) Eviction: a real valued burn posted into a store already at the cap.
const FRESH_BURN = sigOf();
const freshBurnTx = txOf({
  keys: [key(VICTIM, true), key(ACC_V), key(MINT), key(TOKEN)],
  ixs: [burnChecked(ACC_V, MINT, VICTIM, 20e9)],
  pre: [bal(1, VICTIM, MINT, 1000e9)], post: [bal(1, VICTIM, MINT, 980e9)],
});

const FIXTURES = { [SWAP]: swapTx, [XFER]: xferTx, [DUSTPLUS]: dustPlusTx, [CUNA_SIG]: cunaTx, [INNER]: innerTx, [COSIGN]: cosignTx, [FRESH_BURN]: freshBurnTx };

// ── unit: lib/burn-verify.js ──────────────────────────────────────────────────────────────────
function unit() {
  console.log("\nlib/burn-verify.js\n");
  let bv;
  try { bv = require("../lib/burn-verify"); } catch (e) { ok("lib/burn-verify.js loads", false, e.message); return; }
  const v = (t, mint, wallet) => bv.verifyBurnTx(t, { mint, wallet });
  ok("a swap with no burn instruction is refused (no_burn)", v(swapTx, MINT, VICTIM).why === "no_burn");
  ok("a plain transfer out is refused (no_burn)", v(xferTx, MINT, VICTIM).why === "no_burn");
  ok("a dust burn beside a transfer is refused (unexplained_outflow)", v(dustPlusTx, MINT, VICTIM).why === "unexplained_outflow");
  const c = v(cunaTx, CUNA, TREASURY);
  ok("the real daily CUNA burnChecked passes with the instruction's amount", c.ok && c.burnedRaw === 690000000000000n && c.decimals === 9, JSON.stringify(c, (k, x) => typeof x === "bigint" ? x.toString() : x));
  ok("the CUNA burn named against another mint is refused", v(cunaTx, MINT, TREASURY).why === "no_burn");
  const i = v(innerTx, MINT, VICTIM);
  ok("a Token-2022 burn inside a CPI (inner instruction) passes", i.ok && i.burnedRaw === 250000000000n);
  ok("a co-signer who burned nothing gets no receipt", v(cosignTx, MINT, COSIGNER).why === "no_burn");
  ok("the burner of that co-signed transaction does", v(cosignTx, MINT, VICTIM).ok === true);
  ok("a wallet that did not sign is refused (not_signer)", v(cunaTx, CUNA, VICTIM).why === "not_signer");
  ok("a failed transaction is refused", v({ ...cunaTx, meta: { ...cunaTx.meta, err: { InstructionError: [0, "x"] } } }, CUNA, TREASURY).why === "failed");
  ok("no transaction is refused", v(null, CUNA, TREASURY).why === "not_found");
  // A "burn" claimed by a program that is not a token program is not a burn.
  const fakeProg = JSON.parse(JSON.stringify(freshBurnTx)); fakeProg.transaction.message.instructions[0].programId = JUP;
  ok("a parsed 'burn' from a non-token program is ignored", v(fakeProg, MINT, VICTIM).why === "no_burn");
  // A delegate burning another holder's tokens is not "this wallet burned".
  const delegate = txOf({ keys: [key(COSIGNER, true), key(ACC_V), key(MINT), key(TOKEN)], ixs: [burnChecked(ACC_V, MINT, COSIGNER, 5e9)], pre: [bal(1, VICTIM, MINT, 10e9)], post: [bal(1, VICTIM, MINT, 5e9)] });
  ok("a delegate's burn of someone else's account is refused", v(delegate, MINT, COSIGNER).why === "no_burn");
  // Multisig owner: the wallet is one of the multisig's signers.
  const ms = txOf({ keys: [key(VICTIM, true), key(ACC_M), key(MINT), key(TOKEN)],
    ixs: [{ programId: TOKEN, program: "spl-token", parsed: { type: "burn", info: { account: ACC_M, mint: MINT, multisigAuthority: MULTISIG, signers: [VICTIM], amount: "7000000000" } } }],
    pre: [bal(1, MULTISIG, MINT, 10e9)], post: [bal(1, MULTISIG, MINT, 3e9)] });
  const m = v(ms, MINT, VICTIM);
  ok("a burn by a multisig owner the wallet signs for passes (plain `burn`)", m.ok && m.burnedRaw === 7000000000n);
  ok("…and a wallet outside the multisig's signers gets nothing", v({ ...ms, transaction: { message: { ...ms.transaction.message, accountKeys: [key(COSIGNER, true), ...ms.transaction.message.accountKeys.slice(1)] } } }, MINT, COSIGNER).why === "no_burn");
  // Receive-then-burn in one transaction (net balance up) is a real burn.
  const recvBurn = txOf({ keys: [key(VICTIM, true), key(ACC_V), key(ACC_P), key(MINT), key(TOKEN)],
    ixs: [transferChecked(ACC_P, ACC_V, POOL, MINT, 50e9), burnChecked(ACC_V, MINT, VICTIM, 40e9)],
    pre: [bal(1, VICTIM, MINT, 0), bal(2, POOL, MINT, 50e9)], post: [bal(1, VICTIM, MINT, 10e9), bal(2, POOL, MINT, 0)] });
  ok("receive-then-burn in one transaction passes with the burned amount", v(recvBurn, MINT, VICTIM).burnedRaw === 40000000000n);

  // Retention: tier 0 (house) > tier 1 (valued) > tier 2 (junk); newest first inside a tier.
  const store = {};
  for (let k = 0; k < 10; k++) store["junk" + k] = { at: 1000 + k, wallet: COSIGNER, usdValue: null };
  store.house = { at: 1, wallet: TREASURY, usdValue: 1.7 };
  store.valued = { at: 2, wallet: VICTIM, usdValue: 50 };
  const tierOf = (r) => (r.wallet === TREASURY ? 0 : (r.usdValue >= 10 ? 1 : 2));
  const ev = bv.pruneBurnReceipts(store, { cap: 5, tierOf });
  ok("prune keeps the house burn and the valued receipt, evicting the OLDEST junk", store.house && store.valued && Object.keys(store).length === 5 && store.junk9 && store.junk7 && !store.junk0 && ev.length === 7, JSON.stringify(Object.keys(store)));
  ok("prune is a no-op under the cap", bv.pruneBurnReceipts({ a: { at: 1 } }, { cap: 5, tierOf }).length === 0);
}

// ── e2e: the real route ───────────────────────────────────────────────────────────────────────
async function boot(port, seedState) {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-burn-"));
  if (seedState) fs.writeFileSync(path.join(DIR, "app-state.json"), JSON.stringify(seedState));
  const fixFile = path.join(DIR, "fixtures.json");
  fs.writeFileSync(fixFile, JSON.stringify(FIXTURES));
  const env = { ...process.env, PORT: String(port), DATA_DIR: DIR, SEC_BURN_PRELOAD: "1", SEC_BURN_FIXTURES: fixFile,
    HELIUS_API_KEY: "offline-test", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", CF_ORIGIN_SECRET: "", STAGING: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", CUNA_BURN_SECRET: "", FALLBACK_RPC_URL: "http://127.0.0.1:9",
    X_API_KEY: "", X_API_SECRET: "", X_ACCESS_TOKEN: "", X_ACCESS_SECRET: "", BURN_BROADCAST_MIN_USD: "" };
  const srv = spawn(process.execPath, ["-r", __filename, "server.js"], { cwd: path.join(__dirname, ".."), env, stdio: ["ignore", "ignore", "pipe"] });
  let errOut = ""; srv.stderr.on("data", (d) => { errOut += d; if (errOut.length > 20000) errOut = errOut.slice(-20000); });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 120; i++) { try { const r = await fetch(`${base}/healthz`); if (r.ok) { up = true; break; } } catch (_) {} await sleep(500); }
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, "app-state.json"), "utf8")); } catch (_) { return {}; } };
  const stop = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  if (!up) { stop(); throw new Error("server did not come up on " + port + "\n" + errOut.slice(-2000)); }
  return { base, stop, state };
}
async function post(base, body) {
  const r = await fetch(base + "/api/burn-receipt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { status: r.status, body: j };
}
const gateCount = (s) => (s.burnBroadcastGate && s.burnBroadcastGate.hourCount) || 0;
const receipts = (s) => s.burnReceipts || {};

async function e2e() {
  const port = Number(process.env.SEC_BURN_TEST_PORT || 4305);
  console.log("\n/api/burn-receipt (real server, fetch stubbed, port " + port + ")\n");
  // Seed: 4,999 cheap junk receipts NEWER than one house burn and one valued receipt, so the next
  // stored receipt takes the store over its 5,000 cap.
  const seed = { burnReceipts: {} };
  for (let k = 0; k < 4998; k++) {
    const s = "J" + String(k).padStart(6, "a").replace(/0/g, "b") + "x".repeat(81);
    seed.burnReceipts[s] = { sig: s, mint: MINT, wallet: COSIGNER, symbol: "JUNK", burned: 0.000000001, burnedRaw: "1", usdValue: null, at: 1794000000000 + k };
  }
  const HOUSE_OLD = "H".repeat(88), VALUED_OLD = "V".repeat(88);
  seed.burnReceipts[HOUSE_OLD] = { sig: HOUSE_OLD, mint: CUNA, wallet: TREASURY, symbol: "CUNA", burned: 690000, burnedRaw: "690000000000000", usdValue: 1.7, at: 1700000000000 };
  seed.burnReceipts[VALUED_OLD] = { sig: VALUED_OLD, mint: MINT, wallet: VICTIM, symbol: "TST", burned: 50, burnedRaw: "50000000000", usdValue: 50, at: 1700000000001 };
  const S = await boot(port, seed);
  try {
    let r = await post(S.base, { sig: SWAP, mint: MINT, wallet: VICTIM });
    ok("a victim's swap submitted by a stranger is refused (400, no receipt)", r.status === 400 && r.body && r.body.success === false, JSON.stringify(r.body));
    r = await post(S.base, { sig: XFER, mint: MINT, wallet: VICTIM });
    ok("a plain transfer out is refused", r.status === 400, JSON.stringify(r.body));
    r = await post(S.base, { sig: DUSTPLUS, mint: MINT, wallet: VICTIM });
    ok("a dust burn beside a 400-token transfer is refused, not receipted as 400 burned", r.status === 400, JSON.stringify(r.body));
    r = await post(S.base, { sig: COSIGN, mint: MINT, wallet: COSIGNER });
    ok("a co-signer who burned nothing is refused", r.status === 400, JSON.stringify(r.body));
    await sleep(300);
    let st = S.state();
    ok("none of the refused submissions is stored", !receipts(st)[SWAP] && !receipts(st)[XFER] && !receipts(st)[DUSTPLUS] && !receipts(st)[COSIGN]);
    ok("none of them counted against the broadcast caps", gateCount(st) === 0, JSON.stringify(st.burnBroadcastGate || null));

    // The loopback announce of the real daily CUNA burn: same body cunaBurnTick posts.
    r = await post(S.base, { sig: CUNA_SIG, mint: CUNA, wallet: TREASURY });
    ok("the real daily CUNA burn (loopback body) still gets its receipt", r.status === 200 && r.body && r.body.success && r.body.receipt && r.body.receipt.burnedRaw === "690000000000000" && r.body.receipt.burned === 690000, JSON.stringify(r.body));
    r = await post(S.base, { sig: INNER, mint: MINT, wallet: VICTIM });
    ok("a Token-2022 burn inside a CPI gets its receipt with the instruction's amount", r.status === 200 && r.body && r.body.receipt && r.body.receipt.burnedRaw === "250000000000", JSON.stringify(r.body));
    r = await post(S.base, { sig: FRESH_BURN, mint: MINT, wallet: VICTIM });
    ok("a real valued burn posted into a full store gets its receipt", r.status === 200 && r.body && r.body.success, JSON.stringify(r.body));
    await sleep(400);
    st = S.state();
    const rs = receipts(st);
    ok("the store stays at its 5,000 cap", Object.keys(rs).length === 5000, String(Object.keys(rs).length));
    ok("junk did not evict the house's own (old, sub-floor) CUNA burn", !!rs[HOUSE_OLD]);
    ok("junk did not evict an old valued receipt", !!rs[VALUED_OLD]);
    ok("the new receipts are on record", !!rs[CUNA_SIG] && !!rs[INNER] && !!rs[FRESH_BURN]);
    // CUNA (690,000 × the stub's $1) and the inner burn passed the floor; the third valued burn is
    // the same wallet:mint as the inner one, so its 10-minute cooldown skipped it before the count.
    ok("only verified burns reached the broadcast gate (2 counted)", gateCount(st) === 2, JSON.stringify(st.burnBroadcastGate || null));
    const feed = await (await fetch(S.base + "/api/for-projects/burn-check?mint=" + CUNA)).json();
    ok("/api/for-projects/burn-check still lists the house CUNA burn", feed && feed.ok && feed.receipts.some((x) => x.sig === HOUSE_OLD) && feed.receipts.some((x) => x.sig === CUNA_SIG), JSON.stringify(feed).slice(0, 300));
    r = await post(S.base, { sig: CUNA_SIG, mint: CUNA, wallet: TREASURY });
    ok("a re-post of a stored signature is idempotent (already:true)", r.status === 200 && r.body && r.body.already === true);
  } finally { S.stop(); }
}

(async () => {
  unit();
  try { await e2e(); } catch (e) { failures++; console.log("  ✗ e2e crashed: " + (e && e.stack || e)); }
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})();
