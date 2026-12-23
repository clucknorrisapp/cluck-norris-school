#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, group G15 (P1-015, P1-024): the CUNA lock-to-earn payout desk
// (POST /api/cuna-stake/payout) double-paid in two ways.
//   P1-024  two overlapping requests (two "record on server" clicks, a record beside a sweep or a
//           run) each wrote the batch/paid maps from their own start-of-request snapshot, so the
//           later write erased the earlier row and the next send paid it again.
//   P1-015  a server-signed run that outlived the fixed 10-minute lock let a retry in beside it;
//           onPaid wrote a stale snapshot and never refused a row already recorded, so both runs
//           broadcast the same tail rows and the ledger showed each once.
//
// Boots the REAL server.js with a throwaway DATA_DIR and key, no secrets. A preload (written to the
// temp dir below) blocks every non-loopback request, answers getTransaction from fixtures, and
// replaces ONLY the chain half of vault.payoutSpl (sign / broadcast / confirm) while running the
// REAL runPayoutLoop with the server's own onPaid — the same rig the verifiers reproduced both bugs
// on. Nothing here can reach a chain, a wallet, X or Telegram.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const bs58 = require("bs58");

const PORT = Number(process.env.SEC_CUNA_DESK_PORT || 4302);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = "sec-cuna-desk-" + crypto.randomBytes(8).toString("hex");
const ROOT = process.env.SEC_TEST_DATA_ROOT || os.tmpdir();
fs.mkdirSync(ROOT, { recursive: true });
const DIR = fs.mkdtempSync(path.join(ROOT, "sec-cuna-desk-"));
const DATA = path.join(DIR, "data");
fs.mkdirSync(DATA, { recursive: true });
const MINT = "4yro2xbCxMFVvygCsj5FZMgZnVCb8EqcbPGTbSGCgDBc";   // SUPPLY_FEEDS.cuna.mint
const addr = () => bs58.encode(crypto.randomBytes(32));
const sigOf = () => bs58.encode(crypto.randomBytes(64));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + String(detail).slice(0, 600) : "")); } };

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────
const now = Math.floor(Date.now() / 1000);
const mkBatch = (id, wallets) => {
  const amounts = {}; wallets.forEach((w, i) => { amounts[w] = String((i + 1) * 1000000000); });
  return { id, state: "pending", at: now - 120, amounts, skippedBelowFloor: {}, skippedExcluded: {},
    totalRaw: Object.values(amounts).reduce((a, v) => a + BigInt(v), 0n).toString(), count: wallets.length };
};
const WA = addr(), WB = addr();
const R = Array.from({ length: 6 }, addr);    // b2: the TTL-expiry run
const S = Array.from({ length: 4 }, addr);    // b3: a normal run with one stalled confirm
const D = Array.from({ length: 2 }, addr);    // b4: the desk lock while a run is in flight
const batches = { b1: mkBatch("b1", [WA, WB]), b2: mkBatch("b2", R), b3: mkBatch("b3", S), b4: mkBatch("b4", D) };
const credits = Object.assign({}, ...Object.values(batches).map((b) => b.amounts));
fs.writeFileSync(path.join(DATA, "app-state.json"), JSON.stringify({ cunaStakeBatches: batches, cunaStakePaid: {}, cunaStakeDays: { "2026-12-20T00": { distributedRaw: "0", credits } } }));
const SA = sigOf(), SB = sigOf();
const fx = { mint: MINT, txs: { [SA]: { wallet: WA, raw: batches.b1.amounts[WA], delay: 300 }, [SB]: { wallet: WB, raw: batches.b1.amounts[WB], delay: 1500 } } };
fs.writeFileSync(path.join(DIR, "fixtures.json"), JSON.stringify(fx));
const CTL = path.join(DIR, "ctl.json");
const setCtl = (c) => fs.writeFileSync(CTL, JSON.stringify(c));
setCtl({});

// ── the preload ────────────────────────────────────────────────────────────────────────────────
const PRELOAD = path.join(DIR, "preload.cjs");
fs.writeFileSync(PRELOAD, `"use strict";
const fs = require("fs"), path = require("path"), Module = require("module"), http = require("http"), https = require("https"), crypto = require("crypto");
const DIR = ${JSON.stringify(DIR)};
const ctl = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, "ctl.json"), "utf8")); } catch (_) { return {}; } };
const fx = JSON.parse(fs.readFileSync(path.join(DIR, "fixtures.json"), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A controllable clock, so a 10-minute TTL can be crossed without waiting.
const realNow = Date.now.bind(Date); let off = 0; Date.now = () => realNow() + off;
// No outbound network: loopback only. fetch answers getTransaction from fixtures; http(s) requests
// to anywhere else are pointed at a closed local port (an async ECONNREFUSED, never a real host).
const isLoop = (h) => /^(127\\.0\\.0\\.1|localhost|::1|\\[::1\\])$/.test(String(h || ""));
for (const mod of [http, https]) for (const fn of ["request", "get"]) {
  const orig = mod[fn];
  mod[fn] = function (a0, ...rest) {
    let host = null;
    if (typeof a0 === "string" || a0 instanceof URL) { try { host = new URL(String(a0)).hostname; } catch (_) {} }
    else if (a0 && typeof a0 === "object") host = a0.hostname || String(a0.host || "").split(":")[0];
    if (host && !isLoop(host)) return http[fn]({ hostname: "127.0.0.1", port: 9, path: "/", method: "GET" }, ...rest.filter((x) => typeof x === "function"));
    return orig.call(mod, a0, ...rest);
  };
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url && url.url ? url.url : url);
  let host = null; try { host = new URL(u).hostname; } catch (_) {}
  if (isLoop(host)) return realFetch(url, init);
  let body = null; try { body = init && init.body ? JSON.parse(init.body) : null; } catch (_) {}
  if (body && body.method === "getTransaction") {
    const f = fx.txs[body.params[0]];
    await sleep(f ? f.delay : 0);
    const t = Math.floor(realNow() / 1000) - 5;
    const tx = f ? { blockTime: t, slot: 1, meta: { err: null, preTokenBalances: [], postTokenBalances: [{ accountIndex: 1, mint: fx.mint, owner: f.wallet, uiTokenAmount: { amount: f.raw, decimals: 9 } }] },
      transaction: { message: { accountKeys: [{ pubkey: "11111111111111111111111111111111" }, { pubkey: "Ata1111111111111111111111111111111111111111" }] } } } : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: tx }), { status: 200, headers: { "content-type": "application/json" } });
  }
  throw new TypeError("test stub: outbound network blocked");
};
// vault.payoutSpl: the REAL runPayoutLoop and the server's own onPaid; only sign/broadcast/confirm faked.
const target = path.resolve(process.cwd(), "lib/whirlpool-vault.js");
const origLoad = Module._load; let patched = false, runN = 0, lastBarrier = null;
Module._load = function (request, parent, isMain) {
  const out = origLoad.apply(this, arguments);
  if (!patched) {
    let resolved = null; try { resolved = Module._resolveFilename(request, parent, isMain); } catch (_) {}
    if (resolved === target) {
      patched = true;
      const bs58 = require(path.resolve(process.cwd(), "node_modules/bs58"));
      out.payoutSpl = async (o = {}) => {
        const list = (o.recipients || []).map((r) => ({ wallet: String(r.wallet), amountUi: Number(r.amountUi), amountRaw: r.amountRaw != null ? BigInt(String(r.amountRaw)) : null }));
        if (o.dryRun !== false) return { action: "would-pay", count: list.length };
        const run = ++runN; const c0 = ctl();
        const barrier = c0.barrier && c0.barrier.id !== lastBarrier ? c0.barrier : null;
        if (barrier) lastBarrier = barrier.id;
        const walletOf = {}; let confirms = 0;
        const loop = await out.runPayoutLoop({
          list,
          prepareOne: async (r) => { await sleep(5); const sig = bs58.encode(crypto.randomBytes(64)); walletOf[sig] = r.wallet;
            return { sig, submit: async () => { fs.appendFileSync(path.join(DIR, "broadcasts.jsonl"), JSON.stringify({ run, wallet: r.wallet, sig }) + "\\n"); return sig; } }; },
          confirmOne: async (sig) => {
            const c = ctl(); await sleep(c.confirmMs || 20); confirms++;
            if (barrier && confirms === barrier.afterConfirms) {
              off += barrier.bumpMs || 0;
              fs.writeFileSync(path.join(DIR, "paused"), String(run));
              while (!fs.existsSync(path.join(DIR, "release"))) await sleep(25);
              try { fs.unlinkSync(path.join(DIR, "release")); } catch (_) {}
              try { fs.unlinkSync(path.join(DIR, "paused")); } catch (_) {}
            }
            if ((c.stall || []).includes(walletOf[sig])) throw new Error("confirm timed out");
            return sig;
          },
          onPaid: o.onPaid,
        });
        return { from: "TEST", ...loop };
      };
    }
  }
  return out;
};
`);

// ── helpers ────────────────────────────────────────────────────────────────────────────────────
async function api(method, params) {
  const opts = { method, headers: { "x-premium-key": KEY } };
  let url = BASE + "/api/cuna-stake/payout";
  if (method === "POST") { opts.headers["content-type"] = "application/json"; opts.body = JSON.stringify(params || {}); }
  else if (params) url += "?" + new URLSearchParams(params).toString();
  const r = await fetch(url, opts);
  let body = null; try { body = await r.json(); } catch (_) {}
  return { status: r.status, body };
}
const batchView = async (id) => (await api("GET", { batch: id })).body.batch;
const broadcasts = () => { try { return fs.readFileSync(path.join(DIR, "broadcasts.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch (_) { return []; } };
const perWallet = (wallets) => Object.fromEntries(wallets.map((w) => [w.slice(0, 6), broadcasts().filter((b) => b.wallet === w).length]));
async function waitFile(name, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fs.existsSync(path.join(DIR, name))) return true; await sleep(25); } return false; }

(async () => {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PREMIUM_ACCESS_KEY: KEY, HELIUS_API_KEY: "test-not-a-key",
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", ANTHROPIC_API_KEY: "",
    FALLBACK_RPC_URL: "http://127.0.0.1:9", HUB_ENGINE_OFF: "1" };
  const srv = spawn(process.execPath, ["-r", PRELOAD, "server.js"], { cwd: path.join(__dirname, ".."), env, stdio: ["ignore", "ignore", "pipe"] });
  let errTail = ""; srv.stderr.on("data", (d) => { errTail = (errTail + d).slice(-2000); });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 120; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { up = true; break; } } catch (_) {} await sleep(500); }
  if (!up) { console.error("  server did not come up\n" + errTail); process.exit(1); }

  console.log("\nP1-024 — two overlapping &sent= records never erase each other\n");
  {
    const pA = api("POST", { batch: "b1", sent: [{ wallet: WA, sig: SA }] });
    await sleep(100);
    const pB = api("POST", { batch: "b1", sent: [{ wallet: WB, sig: SB }] });
    const [ra, rb] = await Promise.all([pA, pB]);
    let rows = (await batchView("b1")).rows;
    const sentNow = new Set(rows.filter((r) => r.sent).map((r) => r.wallet));
    const claimed = [ra, rb].filter((r) => r.status === 200).flatMap((r) => (r.body.sentReport && r.body.sentReport.recorded) || []);
    ok("every row a 200 response reported as recorded is still recorded on disk", claimed.every((w) => sentNow.has(w)),
      `responses ${ra.status}/${rb.status}, claimed ${claimed.map((w) => w.slice(0, 6))}, on disk ${[...sentNow].map((w) => w.slice(0, 6))}`);
    ok("the overlapping request is refused with 409 and records nothing", rb.status === 409 && !sentNow.has(WB), `B: ${rb.status} ${JSON.stringify(rb.body).slice(0, 200)}`);
    if (rb.status === 409) await api("POST", { batch: "b1", sent: [{ wallet: WB, sig: SB }] });
    rows = (await batchView("b1")).rows;
    const b1 = await batchView("b1");
    ok("after the refused one is retried, both rows are recorded and nothing is left to send", rows.every((r) => r.sent) && b1.remainingCount === 0 && b1.state === "sent", JSON.stringify(b1).slice(0, 300));
  }

  console.log("\nP1-015 — a retry admitted after the lock TTL never broadcasts a row twice\n");
  {
    setCtl({ confirmMs: 30, barrier: { id: "ttl", afterConfirms: 3, bumpMs: 11 * 60 * 1000 } });
    const run1 = api("POST", { send: "b2", run: "1", from: "treasury" });
    const paused = await waitFile("paused");
    ok("run 1 is mid-batch when the clock passes the 10-minute TTL", paused);
    const run2 = await api("POST", { send: "b2", run: "1", from: "treasury" });
    fs.writeFileSync(path.join(DIR, "release"), "1");
    const r1 = await run1;
    const counts = perWallet(R);
    ok("each wallet in the batch was broadcast exactly once", Object.values(counts).every((n) => n === 1), `broadcasts per wallet ${JSON.stringify(counts)}; run1 ${r1.status} ${JSON.stringify(r1.body && r1.body.sendReport && { action: r1.body.sendReport.action, recordError: r1.body.sendReport.recordError })}; run2 ${run2.status}`);
    const b2 = await batchView("b2");
    ok("every row is recorded once and the batch is complete", b2.rows.every((r) => r.sent) && b2.remainingCount === 0, JSON.stringify(b2.rows.map((r) => [r.wallet.slice(0, 6), r.sent])));
    const sigsOnDisk = new Set(b2.rows.map((r) => r.sig));
    ok("the recorded signatures are the ones that were actually broadcast", broadcasts().filter((x) => R.includes(x.wallet)).every((x) => sigsOnDisk.has(x.sig)));
  }

  console.log("\nThe normal run still works: pending -> confirmed is not mistaken for a second transfer\n");
  {
    setCtl({ confirmMs: 20, stall: [S[1]] });
    const r = await api("POST", { send: "b3", run: "1", from: "treasury" });
    const rep = r.body && r.body.sendReport;
    ok("a 4-row run pays 3 and leaves the stalled confirm pending, without stopping after it", r.status === 200 && rep && rep.paid.length === 3 && rep.pending.length === 1 && !rep.recordError, JSON.stringify(rep).slice(0, 400));
    ok("each wallet broadcast once", Object.values(perWallet(S)).every((n) => n === 1), JSON.stringify(perWallet(S)));
    const b3 = await batchView("b3");
    ok("all four rows are journaled (the stalled one as pending, blocking a re-send)", b3.rows.every((x) => x.sent) && b3.remainingCount === 0, JSON.stringify(b3.rows));
  }

  console.log("\nThe desk lock covers every mutating branch while a run is in flight\n");
  {
    setCtl({ confirmMs: 20, barrier: { id: "desk", afterConfirms: 1, bumpMs: 0 } });
    const run = api("POST", { send: "b4", run: "1", from: "treasury" });
    await waitFile("paused");
    const ex = await api("POST", { export: "1" });
    ok("an &export= during a server-signed run is refused with 409", ex.status === 409, `${ex.status} ${JSON.stringify(ex.body).slice(0, 200)}`);
    const sw = await api("POST", { sweep: "1", batch: "b3" });
    ok("so is a &sweep= on another batch", sw.status === 409, `${sw.status}`);
    const g = await api("GET", { batch: "b4" });
    ok("a GET read is never blocked", g.status === 200 && g.body && g.body.batch, `${g.status}`);
    fs.writeFileSync(path.join(DIR, "release"), "1");
    const r = await run;
    ok("the run finishes and pays each row once", r.status === 200 && Object.values(perWallet(D)).every((n) => n === 1), JSON.stringify(perWallet(D)));
    const ex2 = await api("POST", { export: "1" });
    ok("the desk is free again afterwards", ex2.status === 200, `${ex2.status}`);
  }

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  done();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
