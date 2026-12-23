#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, P1-006 / P1-007 (verified P1): the unauthenticated /api/airdrop-handoff
// wrote ~100 KB per call into app-state.json — the single kv blob every kv.set re-serialises and
// that holds the money journals — kept 6 h, no global cap, 30/min per IP. This pins the fix:
//   • hand-offs live in their own store (lib/airdrop-handoff-store.js), never the kv blob;
//   • a GLOBAL count and byte cap evict the oldest; one entry has a hard size;
//   • expiry is pruned on read and on a timer, not only on write;
//   • writes are 6/min per IP; only the list field the airdrop page reads is kept;
//   • hand-offs the old route left in kv are moved out at boot, so a link minted before the
//     deploy still opens, and the kv key is emptied.
// Offline: the store half runs on a temp dir; the route half boots the real server with every
// non-loopback fetch stubbed. Port: SEC_HANDOFF_TEST_PORT (default 4305).
if (process.env.SEC_HANDOFF_PRELOAD === "1") {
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
const { spawn } = require("child_process");

const MINT = "4yro2xbCxMFVvygCsj5FZMgZnVCb8EqcbPGTbSGCgDBc";
const W = "2nAYWqxLN9P5HKRxgbcPVKrboWZiTNncfvUhPNYXzWtv";
let failures = 0;
const t = async (name, f) => { try { await f(); console.log("  ✓ " + name); } catch (e) { failures++; console.log("  ✗ " + name + "\n      " + String((e && e.message) || e).split("\n").slice(0, 4).join("\n      ")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const walletLines = (n) => Array.from({ length: n }, () => W).join("\n");

async function store() {
  console.log("\nlib/airdrop-handoff-store.js\n");
  let S;
  try { S = require("../lib/airdrop-handoff-store"); } catch (e) { failures++; console.log("  ✗ lib/airdrop-handoff-store.js loads\n      " + e.message); return; }
  const mk = (extra) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec-handoff-lib-"));
    let clock = 1_800_000_000_000;
    const st = S.createHandoffStore({ dir, ttlMs: 60_000, maxEntries: 5, maxBytes: 50_000, maxEntryBytes: 20_000, now: () => clock, ...extra });
    return { st, dir, tick: (ms) => { clock += ms; }, files: () => fs.readdirSync(dir).filter((n) => n.endsWith(".json")) };
  };
  await t("put → get round-trips; a wrong token or a malformed id is not_found", async () => {
    const { st } = mk();
    const r = st.put({ mint: MINT, wallets: W });
    assert.ok(r.ok && /^ah_[0-9a-f]{10}$/.test(r.id) && /^[0-9a-f]{24}$/.test(r.t), JSON.stringify(r));
    assert.deepStrictEqual(st.get(r.id, r.t), { ok: true, payload: { mint: MINT, wallets: W } });
    assert.strictEqual(st.get(r.id, r.t.replace(/.$/, "0") === r.t ? r.t.replace(/.$/, "1") : r.t.replace(/.$/, "0")).ok, false);
    assert.strictEqual(st.get("../../app-state", r.t).ok, false);
    assert.strictEqual(st.get(r.id, "").ok, false);
  });
  await t("the GLOBAL count cap evicts the oldest; the newest survive", async () => {
    const { st, tick, files } = mk();
    const ids = [];
    for (let i = 0; i < 8; i++) { ids.push(st.put({ n: i })); tick(10); }
    assert.strictEqual(files().length, 5);
    for (let i = 0; i < 3; i++) assert.strictEqual(st.get(ids[i].id, ids[i].t).ok, false, "old #" + i + " evicted");
    for (let i = 3; i < 8; i++) assert.strictEqual(st.get(ids[i].id, ids[i].t).ok, true, "new #" + i + " kept");
  });
  await t("the GLOBAL byte cap evicts the oldest", async () => {
    const { st, tick } = mk();
    const big = "x".repeat(15_000);
    const a = st.put({ b: big }); tick(10); const b = st.put({ b: big }); tick(10); const c = st.put({ b: big }); tick(10); const d = st.put({ b: big });
    assert.strictEqual(st.get(a.id, a.t).ok, false, "oldest evicted once bytes passed 50,000");
    assert.ok(st.get(b.id, b.t).ok && st.get(c.id, c.t).ok && st.get(d.id, d.t).ok);
    assert.ok(st.stats().bytes <= 50_000, JSON.stringify(st.stats()));
  });
  await t("one hand-off over the per-entry size is refused (413), nothing written", async () => {
    const { st, files } = mk();
    const r = st.put({ b: "x".repeat(25_000) });
    assert.strictEqual(r.ok, false); assert.strictEqual(r.status, 413);
    assert.strictEqual(files().length, 0);
  });
  await t("expiry is enforced on READ (and the file removed), and pruned without a write", async () => {
    const { st, tick, files } = mk();
    const a = st.put({ a: 1 }); const b = st.put({ b: 1 });
    tick(61_000);
    assert.deepStrictEqual(st.get(a.id, a.t), { ok: false, error: "expired" });
    assert.strictEqual(files().length, 1, "the expired file read was removed");
    st.prune(null);
    assert.strictEqual(files().length, 0, "a prune with no write clears the rest");
    assert.strictEqual(st.get(b.id, b.t).ok, false);
  });
  await t("legacy kv hand-offs import (unexpired, well-formed only) and stay readable with their own token", async () => {
    const { st } = mk();
    const now = 1_800_000_000_000;
    const legacy = {
      ah_0123456789: { t: "a".repeat(24), createdAt: now - 1000, payload: { mint: MINT, recipients: W + ", 1" } },
      ah_aaaaaaaaaa: { t: "b".repeat(24), createdAt: now - 120_000, payload: { mint: MINT } },   // expired
      "../evil": { t: "c".repeat(24), createdAt: now, payload: {} },                              // bad id
    };
    assert.strictEqual(st.importLegacy(legacy), 1);
    assert.deepStrictEqual(st.get("ah_0123456789", "a".repeat(24)), { ok: true, payload: { mint: MINT, recipients: W + ", 1" } });
    assert.strictEqual(st.get("ah_aaaaaaaaaa", "b".repeat(24)).ok, false);
  });
  await t("with no writable directory it runs in memory under the same caps", async () => {
    const { st } = mk({ dir: null });
    const ids = []; for (let i = 0; i < 7; i++) ids.push(st.put({ i }));
    assert.strictEqual(st.stats().disk, false);
    assert.strictEqual(st.stats().count, 5);
    assert.strictEqual(st.get(ids[6].id, ids[6].t).ok, true);
  });
}

async function route() {
  const port = Number(process.env.SEC_HANDOFF_TEST_PORT || 4305);
  console.log("\n/api/airdrop-handoff (real server, offline, port " + port + ")\n");
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-handoff-"));
  // A hand-off the OLD route left in the kv blob, minted a minute before this "deploy".
  const LEG_ID = "ah_00000000aa", LEG_T = "f".repeat(24);
  fs.writeFileSync(path.join(DIR, "app-state.json"), JSON.stringify({ airdropHandoffs: { [LEG_ID]: { t: LEG_T, createdAt: Date.now() - 60_000, payload: { mint: MINT, mode: "manual", recipients: W + ", 5", wallets: "", source: "Cluck Norris Buy Comp" } } } }));
  const env = { ...process.env, PORT: String(port), DATA_DIR: DIR, SEC_HANDOFF_PRELOAD: "1", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", CF_ORIGIN_SECRET: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9" };
  const srv = spawn(process.execPath, ["-r", __filename, "server.js"], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  const kvBytes = () => { try { return fs.statSync(path.join(DIR, "app-state.json")).size; } catch (_) { return 0; } };
  const kvState = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, "app-state.json"), "utf8")); } catch (_) { return {}; } };
  const post = async (body) => { const r = await fetch(base + "/api/airdrop-handoff", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const get = async (id, tok) => { const r = await fetch(`${base}/api/airdrop-handoff?id=${encodeURIComponent(id)}&t=${encodeURIComponent(tok)}`); return { status: r.status, body: await r.json().catch(() => null) }; };
  try {
    let up = false;
    for (let i = 0; i < 120; i++) { try { if ((await fetch(base + "/healthz")).ok) { up = true; break; } } catch (_) {} await sleep(500); }
    if (!up) throw new Error("server did not come up");

    await t("a hand-off minted by the old kv route before the deploy still opens", async () => {
      const r = await get(LEG_ID, LEG_T);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.recipients, W + ", 5");
    });
    await t("…and the kv blob no longer carries it", async () => {
      const h = kvState().airdropHandoffs;
      assert.ok(!h || Object.keys(h).length === 0, JSON.stringify(h).slice(0, 200));
    });

    const before = kvBytes();
    const lines = walletLines(2000);   // ≈90 KB: the size a real holders snapshot hand-off is
    const made = [];
    for (let i = 0; i < 6; i++) made.push(await post({ mint: MINT, mode: "equal", wallets: lines, recipients: W + ", 1", source: "Cluck Holders", tokenName: "CUNA" }));
    await t("six ~90 KB hand-offs are accepted", async () => assert.ok(made.every((m) => m.status === 200 && m.body && m.body.ok), JSON.stringify(made.map((m) => m.status))));
    await sleep(200);
    await t("…and NONE of them landed in app-state.json (the shared kv blob)", async () => {
      const grew = kvBytes() - before;
      assert.ok(grew < 20_000, `app-state.json grew ${grew} bytes`);
      assert.ok(!JSON.stringify(kvState()).includes(made[0].body.id), "the hand-off id is not in the kv blob");
    });
    await t("they are files under DATA_DIR/airdrop-handoffs/", async () => {
      const files = fs.readdirSync(path.join(DIR, "airdrop-handoffs")).filter((n) => n.endsWith(".json"));
      assert.ok(files.includes(made[5].body.id + ".json"), files.join(","));
    });
    await t("the airdrop page reads one back — only the field its mode uses is kept", async () => {
      const r = await get(made[5].body.id, made[5].body.t);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body).slice(0, 200));
      assert.strictEqual(r.body.mode, "equal"); assert.strictEqual(r.body.wallets, lines); assert.strictEqual(r.body.recipients, "");
      assert.strictEqual(r.body.source, "Cluck Holders"); assert.strictEqual(r.body.tokenName, "CUNA");
    });
    await t("a seventh write inside the minute is rate-limited (6/min per IP)", async () => {
      const r = await post({ mint: MINT, mode: "manual", recipients: W + ", 1" });
      assert.strictEqual(r.status, 429, String(r.status));
    });
    await t("a wrong token is still a 404", async () => {
      const r = await get(made[0].body.id, "0".repeat(24));
      assert.strictEqual(r.status, 404);
    });
  } finally { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} }
}

(async () => {
  await store();
  try { await route(); } catch (e) { failures++; console.log("  ✗ route half crashed: " + ((e && e.message) || e)); }
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})();
