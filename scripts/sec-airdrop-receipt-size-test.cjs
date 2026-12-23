#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, P1-005 (verified P1): a verified airdrop-receipt row kept the caller's
// amount string verbatim, and toRaw accepts any number of leading zeros or commas — a one-raw-unit
// transfer posted as "000…0001" (≈99 KB) verified and sat forever in the single app-state.json
// blob every money journal shares. This pins the fix (lib/airdrop-receipt.js + the route):
//   • an over-long amount string, or one that is not a string/number, is "invalid amount";
//   • the STORED amount is canonical (rawToUi), never the caller's spelling;
//   • a drop's stored size is capped (MAX_DROP_BYTES) — a row that would pass it is refused;
//   • rows stored before the fix are served canonicalised (publicDrop / publicRow / the echo);
//   • the route refuses more than MAX_ROWS_PER_CALL rows in one call.
// Offline: the lib half runs on memoryKv + a mocked getTx; the route half boots the real server
// with every non-loopback fetch stubbed to fail. Port: SEC_RECEIPT_TEST_PORT (default 4305).
if (process.env.SEC_RECEIPT_PRELOAD === "1") {
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    const u = String(url && url.url ? url.url : url);
    if (/^http:\/\/127\.0\.0\.1[:/]/.test(u)) return realFetch(url, init);
    return new Response(JSON.stringify({ error: "offline test stub" }), { status: 503, headers: { "content-type": "application/json" } });
  };
  return;
}

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const bs58 = require("bs58");
const { spawn } = require("child_process");
const { memoryKv } = require("../lib/hub/store");
const AR = require("../lib/airdrop-receipt");

const MINT = "4yro2xbCxMFVvygCsj5FZMgZnVCb8EqcbPGTbSGCgDBc";
const A = "2nAYWqxLN9P5HKRxgbcPVKrboWZiTNncfvUhPNYXzWtv";
const B = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const PAYER = "2zMCUkE9pBjcC7ihtLqm28EsCoEHVmCdJYr5262EuPy8";
const NOW = 1_800_000_000_000;
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MAX_DROP_BYTES = AR.MAX_DROP_BYTES || 2000 * 512;   // the old module exports none; same figure

let failures = 0;
const t = async (name, f) => { try { await f(); console.log("  ✓ " + name); } catch (e) { failures++; console.log("  ✗ " + name + "\n      " + String((e && e.message) || e).split("\n").slice(0, 4).join("\n      ")); } };

let sc = 0;
function fakeSig() { sc++; const b = Buffer.alloc(64, 7); b.writeUInt32BE(sc, 0); return bs58.encode(b); }
// PAYER pays `to` `amt` raw of MINT — the shape the airdropper emits (lib test's paid()).
function paid(to, amt) {
  const keys = [PAYER, to];
  const pre = [{ accountIndex: 0, owner: PAYER, mint: MINT, uiTokenAmount: { amount: String(amt * 2n) } }, { accountIndex: 1, owner: to, mint: MINT, uiTokenAmount: { amount: "0" } }];
  const post = [{ accountIndex: 0, owner: PAYER, mint: MINT, uiTokenAmount: { amount: String(amt) } }, { accountIndex: 1, owner: to, mint: MINT, uiTokenAmount: { amount: String(amt) } }];
  const ix = { programId: TOKEN, program: "spl-token", parsed: { type: "transferChecked", info: { source: PAYER, destination: to, authority: PAYER, mint: MINT, tokenAmount: { amount: String(amt) } } } };
  return { blockTime: Math.floor(NOW / 1000), meta: { err: null, preTokenBalances: pre, postTokenBalances: post }, transaction: { message: { accountKeys: keys, instructions: [ix] } } };
}
const byMap = (m) => async (s) => { if (m[s]) return m[s]; throw new Error("unmocked sig"); };
const record = (kv, extra) => AR.recordDrop({ kv, mint: MINT, decimals: 9, createdAt: NOW, operator: PAYER, now: NOW, ...extra });

async function lib() {
  console.log("\nlib/airdrop-receipt.js — what a row may make the store hold\n");
  const PAD = "0".repeat(99000) + "1";

  await t("a 99 KB zero-padded amount is refused as invalid — nothing stored", async () => {
    const kv = memoryKv(); const sig = fakeSig();
    const r = await record(kv, { rows: [{ wallet: A, amount: PAD, sig }], getTx: byMap({ [sig]: paid(A, 1n) }) });
    assert.strictEqual(r.ok, false, "the call must not succeed: " + JSON.stringify(r).slice(0, 200));
    assert.strictEqual(r.results[0].verified, false);
    assert.strictEqual(r.results[0].reason, "invalid amount");
    assert.ok(!Object.keys(kv.dump()).some((k) => k.startsWith("airdropDrop:")), "no drop was written");
  });

  await t("a comma-padded amount (\"0,0,0,…,1\") is refused the same way", async () => {
    const kv = memoryKv(); const sig = fakeSig();
    const r = await record(kv, { rows: [{ wallet: A, amount: "0,".repeat(30) + "0.000000001", sig }], getTx: byMap({ [sig]: paid(A, 1n) }) });   // = 1 raw unit, verifies on its own
    assert.strictEqual(r.ok, false); assert.strictEqual(r.results[0].reason, "invalid amount");
  });

  await t("an array or object amount is refused (String([…]) used to pass the regex)", async () => {
    const kv = memoryKv(); const s1 = fakeSig(), s2 = fakeSig();
    const r = await record(kv, { rows: [{ wallet: A, amount: ["1"], sig: s1 }, { wallet: B, amount: { toString: () => "1" }, sig: s2 }], getTx: byMap({ [s1]: paid(A, 1_000_000_000n), [s2]: paid(B, 1_000_000_000n) }) });
    assert.strictEqual(r.ok, false); assert.ok(r.results.every((x) => x.reason === "invalid amount"), JSON.stringify(r.results));
  });

  await t("the STORED amount is canonical, not the caller's spelling (\"1,000.000000000\" → \"1000\")", async () => {
    const kv = memoryKv(); const sig = fakeSig();
    const r = await record(kv, { rows: [{ wallet: A, amount: "1,000.000000000", sig }], getTx: byMap({ [sig]: paid(A, 1_000_000_000_000n) }) });
    assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 300));
    const stored = Object.values(AR.loadDrop(kv, r.dropId).rows)[0];
    assert.strictEqual(stored.amount, "1000");
  });

  await t("a 40-character real amount still records (\"0.000000001\" padded to the limit with trailing zeros)", async () => {
    const kv = memoryKv(); const sig = fakeSig();
    const amt = "0.000000001" + "0".repeat(29);   // 40 chars, = 1 raw unit at 9 decimals
    assert.strictEqual(amt.length, 40);
    const r = await record(kv, { rows: [{ wallet: A, amount: amt, sig }], getTx: byMap({ [sig]: paid(A, 1n) }) });
    assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 300));
    assert.strictEqual(Object.values(AR.loadDrop(kv, r.dropId).rows)[0].amount, "0.000000001");
  });

  // A drop stored BEFORE the fix, carrying one padded row (what production may already hold).
  function legacyDrop(kv) {
    const sig = fakeSig(), dropId = "legacyDrop000001";
    const drop = { dropId, mint: MINT, decimals: 9, createdAt: NOW, operator: PAYER, updatedAt: NOW,
      rows: { [sig + ":" + A]: { wallet: A, amount: PAD, sig, verified: true, reason: null, deltaRaw: "1000000000", recordedAt: NOW } } };
    kv.set(AR.kvKey(dropId), drop); kv.set(AR.sigKey(sig), dropId);
    return { drop, sig, dropId };
  }

  await t("publicDrop serves an old padded row as its real value, never the padding", async () => {
    const kv = memoryKv(); const { dropId } = legacyDrop(kv);
    const pub = AR.publicDrop(AR.loadDrop(kv, dropId), { symbol: "CUNA" });
    const body = JSON.stringify(pub);
    assert.ok(body.length < 2000, "public body is " + body.length + " bytes");
    assert.strictEqual(pub.rows[0].amount, "1");   // "000…0001" at 9 decimals is one whole token
    assert.strictEqual(pub.total, "1");
  });

  await t("publicRow (the single-wallet route) serves it canonical too", async () => {
    const kv = memoryKv(); const { drop } = legacyDrop(kv);
    const row = Object.values(drop.rows)[0];
    assert.strictEqual(AR.publicRow(row, drop.decimals).amount, "1");
  });

  await t("re-posting an old padded row echoes the canonical amount, not 99 KB", async () => {
    const kv = memoryKv(); const { sig, dropId } = legacyDrop(kv);
    const r = await record(kv, { dropId, rows: [{ wallet: A, amount: "1", sig }], getTx: async () => { throw new Error("must not re-read the chain"); } });
    assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 300));
    assert.strictEqual(r.results[0].alreadyRecorded, true);
    assert.strictEqual(r.results[0].amount, "1");
  });

  await t("a drop at its byte cap refuses the next verified row, and stores nothing for it", async () => {
    const kv = memoryKv(); const { dropId } = legacyDrop(kv);
    // Pad the legacy drop to just under the cap with old rows (the shape a pre-fix drop can have).
    const d = AR.loadDrop(kv, dropId);
    const big = "0".repeat(Math.max(0, MAX_DROP_BYTES - JSON.stringify(d).length - 400)) + "1";
    const s0 = fakeSig(); d.rows[s0 + ":" + B] = { wallet: B, amount: big, sig: s0, verified: true, reason: null, deltaRaw: "1", recordedAt: NOW };
    kv.set(AR.kvKey(dropId), d);
    const sig = fakeSig();
    const r = await record(kv, { dropId, rows: [{ wallet: A, amount: "1", sig }], getTx: byMap({ [sig]: paid(A, 1_000_000_000n) }) });
    assert.strictEqual(r.ok, false, "must refuse: " + JSON.stringify(r).slice(0, 300));
    assert.match(String(r.results[0].reason), /size cap/);
    assert.ok(!AR.rowOnDrop(AR.loadDrop(kv, dropId), sig, A), "the row was not stored");
    assert.strictEqual(AR.receiptOfSig(kv, sig), null, "nor its signature claimed");
  });

  await t("2,000 canonical worst-case rows fit inside the byte cap (the row cap still binds first)", async () => {
    const row = { wallet: A, amount: "18446744073.709551615", sig: fakeSig(), verified: true, reason: null, deltaRaw: "18446744073709551615", recordedAt: NOW };
    const per = JSON.stringify(row.sig + ":" + A).length + 1 + JSON.stringify(row).length + 1;
    assert.ok(per * AR.MAX_ROWS_PER_DROP + 300 < MAX_DROP_BYTES, `${per} B/row × ${AR.MAX_ROWS_PER_DROP} vs ${MAX_DROP_BYTES}`);
  });
}

// ── the route ────────────────────────────────────────────────────────────────────────────────
function makeWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { pub: bs58.encode(raw), sign: (msg) => crypto.sign(null, Buffer.from(msg, "utf8"), privateKey).toString("base64") };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function route() {
  const port = Number(process.env.SEC_RECEIPT_TEST_PORT || 4305);
  console.log("\nPOST /api/airdrop/record — rows per call (real server, offline, port " + port + ")\n");
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-receipt-"));
  const env = { ...process.env, PORT: String(port), DATA_DIR: DIR, SEC_RECEIPT_PRELOAD: "1", PREMIUM_ACCESS_KEY: "sec-receipt-test-key",
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", CF_ORIGIN_SECRET: "", TOOLGATE_OFF: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9" };
  const srv = spawn(process.execPath, ["-r", __filename, "server.js"], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 120; i++) { try { if ((await fetch(base + "/healthz")).ok) { up = true; break; } } catch (_) {} await sleep(500); }
    if (!up) throw new Error("server did not come up");
    const w = makeWallet();
    const ch = await (await fetch(`${base}/api/tool-gate/challenge?wallet=${w.pub}&purpose=receipt`)).json();
    const sess = await (await fetch(base + "/api/tool-gate/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: w.pub, message: ch.message, signature: w.sign(ch.message) }) })).json();
    await t("a receipt sign-in is issued (test setup)", async () => assert.ok(/^t:/.test(String(sess && sess.pass)), JSON.stringify(sess)));
    const send = async (count) => {
      const rows = []; for (let i = 0; i < count; i++) rows.push({ wallet: A, amount: "1", sig: fakeSig() });
      const r = await fetch(base + "/api/airdrop/record", { method: "POST", headers: { "content-type": "application/json", "x-clkn-pass": sess.pass }, body: JSON.stringify({ mint: MINT, decimals: 9, createdAt: Date.now(), rows }) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const over = await send(251);
    await t("251 rows in one call are refused at the door (400, per-call cap)", async () => {
      assert.strictEqual(over.status, 400, JSON.stringify(over.body).slice(0, 200));
      assert.match(String(over.body && over.body.error), /at most 250 rows per call/);
    });
    const within = await send(100);
    await t("100 rows (what both clients send) pass the per-call cap and reach verification", async () => {
      assert.notStrictEqual(within.status, 400, JSON.stringify(within.body).slice(0, 200));
      assert.ok(Array.isArray(within.body && within.body.recorded) && within.body.recorded.length === 100, JSON.stringify(within.body).slice(0, 200));
    });
  } finally { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} }
}

(async () => {
  await lib();
  try { await route(); } catch (e) { failures++; console.log("  ✗ route half crashed: " + ((e && e.message) || e)); }
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})();
