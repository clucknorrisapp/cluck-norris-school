#!/usr/bin/env node
// /api/burn-token-info: a FAILED balance read is walletBalance null (unknown), never 0.
// Project Burn keeps an unresolved burn on hold only while the balance is unknown; a read that errored and
// came back as 0 told the person "your balance now reads 0" and re-enabled Burn (round-5 verifier).
// Boots the real server.js with an offline fetch stub (scripts/fixtures/burn-balance-stub.cjs).
"use strict";
const { spawn } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const ROOT = path.resolve(__dirname, "..");
const PORT0 = Number(process.env.PORT_BASE || 4841);
let fails = 0;
const ok = (name, cond, extra) => { console.log((cond ? "  ✓ " : "  ✗ ") + name + (cond ? "" : "  " + JSON.stringify(extra))); if (!cond) fails++; };
async function run(mode, port) {
  try { await fetch("http://127.0.0.1:" + port + "/healthz"); throw new Error("port " + port + " is already in use — set PORT_BASE"); }
  catch (e) { if (/already in use/.test(e.message)) throw e; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "burnbal-"));
  const env = { ...process.env, PORT: String(port), DATA_DIR: dir, BAL_MODE: mode, CF_ORIGIN_SECRET: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "dummykey", HELIUS_API_KEY_2: "", ANTHROPIC_API_KEY: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "" };
  const srv = spawn(process.execPath, ["-r", path.join(__dirname, "fixtures", "burn-balance-stub.cjs"), path.join(ROOT, "server.js")], { cwd: ROOT, env, stdio: ["ignore", "ignore", "ignore"] });
  try {
    const base = "http://127.0.0.1:" + port; let up = false;
    for (let i = 0; i < 160 && !up; i++) { try { up = (await fetch(base + "/healthz")).ok; } catch (_) {} if (!up) await new Promise((r) => setTimeout(r, 500)); }
    if (!up) throw new Error("server did not start on " + port);
    const r = await fetch(base + "/api/burn-token-info?mint=DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS&wallet=2zMCUkE9pBjcC7ihtLqm28EsCoEHVmCdJYr5262EuPy8");
    return { status: r.status, j: await r.json() };
  } finally { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
}
(async () => {
  console.log("\n/api/burn-token-info — an unreadable balance is unknown, not zero\n");
  let r = await run("rpcError200", PORT0);
  ok("getTokenAccountsByOwner answers an RPC error at HTTP 200 → walletBalance null (it was 0)", r.j.success === true && r.j.walletBalance === null && r.j.walletBalanceRaw === null, r.j);
  r = await run("429", PORT0 + 1);
  ok("…a rate-limited balance read → walletBalance null", r.j.success === true && r.j.walletBalance === null, r.j);
  r = await run("empty", PORT0 + 2);
  ok("a real empty answer (no token account) → walletBalance 0 — control", r.j.walletBalance === 0 && r.j.walletBalanceRaw === "0", r.j);
  r = await run("one", PORT0 + 3);
  ok("one account holding 2.5 TST → walletBalance 2.5 — control", r.j.walletBalance === 2.5 && r.j.walletBalanceRaw === "2500000", r.j);
  console.log(fails ? "\n" + fails + " FAILED" : "\nall passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
