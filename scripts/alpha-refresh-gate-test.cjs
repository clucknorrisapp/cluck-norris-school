#!/usr/bin/env node
"use strict";
// GET /api/alpha?refresh=1 used to force a fresh Sonnet "Daily Alpha" brief for anyone, with no
// key and outside every daily AI budget (2026-12-23 cost review). Now only the owner key forces a
// rebuild; a public refresh=1 is served the cache. This boots the real server on a throwaway data
// dir seeded with a FRESH cached brief, so the public half needs no network at all: if the gate
// held, the seeded brief comes back byte for byte; if it did not, the server would try to rebuild.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.ALPHA_TEST_PORT || 3231);
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "alpha-gate-test-"));
const KEY = "alpha-test-owner-key";
let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log("  ✓ " + name);
  else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SEEDED = { generatedAt: Date.now(), date: new Date().toISOString().slice(0, 10), data: { seeded: true }, brief: "seeded brief" };
fs.writeFileSync(path.join(DIR, "app-state.json"), JSON.stringify({ dailyAlpha: SEEDED }));

(async () => {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, PREMIUM_ACCESS_KEY: KEY,
    ANTHROPIC_API_KEY: "test-not-a-key", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9" };
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 80; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { up = true; break; } } catch (_) {} await sleep(500); }
  if (!up) { console.error("  server did not come up"); process.exit(1); }

  console.log("\nDaily Alpha: refresh=1 needs the owner key\n");

  const plain = await fetch(`${BASE}/api/alpha`);
  const pj = await plain.json();
  ok("a plain read serves the cached brief", pj.success === true && pj.brief === SEEDED.brief && pj.generatedAt === SEEDED.generatedAt, JSON.stringify(pj).slice(0, 200));
  ok("a plain read stays publicly cacheable", plain.headers.get("cache-control") === "public, max-age=600", plain.headers.get("cache-control"));

  for (const [label, url, headers] of [
    ["refresh=1 with no key", "/api/alpha?refresh=1", {}],
    ["refresh=1 with a wrong header key", "/api/alpha?refresh=1", { "x-premium-key": "wrong" }],
    ["refresh=1 with a wrong ?key=", "/api/alpha?refresh=1&key=wrong", {}],
  ]) {
    const r = await fetch(BASE + url, { headers });
    const j = await r.json();
    ok(`${label}: served the cache, no rebuild`, r.status === 200 && j.success === true && j.brief === SEEDED.brief && j.generatedAt === SEEDED.generatedAt, JSON.stringify(j).slice(0, 200));
    ok(`${label}: still publicly cacheable`, r.headers.get("cache-control") === "public, max-age=600", r.headers.get("cache-control"));
  }

  // The owner-key half (refresh=1 + x-premium-key forces a rebuild) is not exercised here: a real
  // rebuild reaches price APIs and Claude, and this test must not need the network. The route
  // computes force as `refresh === "1" && adminAuthOK(req)`; /api/alpha-test is the admin rebuild.

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("FAILED:", e && e.stack || e); process.exit(1); });
