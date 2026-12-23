#!/usr/bin/env node
"use strict";
// Token Lock (public/token-lock.html) may only tell someone their transaction was "dropped —
// nothing changed" with PROOF, the same rule as sign.js checkPendingSwap and Project Burn: the chain
// is past the transaction's lastValidBlockHeight (round 5, R3-PX-05: a lagging node answers
// isBlockhashValid=false for a blockhash it never saw) — the height and the slot from ONE answer
// (getEpochInfo) — and a status read at or after that slot still finds no such signature. Anything
// less ("the polls came back empty for 90 s", a proxy refusal, an expiry answer with no slot, a
// lagging status read, a blockhash still valid, a height not yet past, or no lastValidBlockHeight at
// all) says "couldn't confirm — check Solscan before building it again", because rebuilding a lock
// that did land is a second, irreversible on-chain change.
//
// Part 1 runs the page's own awaitConfirmation (and lifetimeFor) in a vm with a fake clock and a
// scripted RPC. Part 2 boots the real server with an offline stub for the chain and checks that
// /api/token-authority/prepare and /api/token-metadata/prepare return the blockhash the transaction
// was built with AND its lastValidBlockHeight (the page had no height to prove with before). No network.
//
// Usage: node scripts/sec-token-lock-dropped-test.cjs   (SEC_TOKEN_LOCK_PORT moves the server; default 4695)
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// ── preload mode: the offline chain inside the spawned server ────────────────────────────────
if (process.env.SEC_TOKEN_LOCK_PRELOAD === "1") {
  const realFetch = global.fetch;
  const local = (host) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
  for (const mod of [require("http"), require("https")]) {
    for (const fn of ["request", "get"]) {
      const orig = mod[fn];
      mod[fn] = function (a, b, c) {
        const o = typeof a === "string" || a instanceof URL ? new URL(String(a)) : (a || {});
        const host = String(o.host || o.hostname || "");
        if (!local(host)) throw new Error("offline test stub: refused " + host);
        return orig.call(this, a, b, c);
      };
    }
  }
  const META = fs.readFileSync(path.join(__dirname, "fixtures", "rose-metadata-account.b64"), "utf8").trim();
  const AUTH = process.env.SEC_TOKEN_LOCK_AUTH;
  global.fetch = async (url, init) => {
    const u = String(url && url.url ? url.url : url);
    let host = ""; try { host = new URL(u).host; } catch (_) {}
    if (local(host)) return realFetch(url, init);
    let body = null; try { body = JSON.parse((init && init.body) || "null"); } catch (_) {}
    const one = (c) => {
      const m = c && c.method, slot = 5000;
      let result = null;
      if (m === "getLatestBlockhash") result = { context: { slot }, value: { blockhash: process.env.SEC_TOKEN_LOCK_BH, lastValidBlockHeight: 4242 } };
      else if (m === "getAccountInfo") {
        const enc = c.params && c.params[1] && c.params[1].encoding;
        if (enc === "jsonParsed") result = { context: { slot }, value: { executable: false, lamports: 1461600, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 82,
          data: { program: "spl-token", space: 82, parsed: { type: "mint", info: { decimals: 6, freezeAuthority: null, isInitialized: true, mintAuthority: AUTH, supply: "1000000000" } } } } };
        else result = { context: { slot }, value: { executable: false, lamports: 5616720, owner: "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", rentEpoch: 0, space: 679, data: [META, "base64"] } };
      } else return { jsonrpc: "2.0", id: c && c.id, error: { code: -32601, message: "stub: no " + m } };
      return { jsonrpc: "2.0", id: c && c.id, result };
    };
    const out = Array.isArray(body) ? body.map(one) : one(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  return;
}

const html = fs.readFileSync(path.join(__dirname, "..", "public", "token-lock.html"), "utf8");
const a = html.indexOf("  function pastLastValid(");   // the one-answer expiry check, then awaitConfirmation
const b = html.indexOf("  function signAndSend(");
if (a < 0 || b < a) { console.error("could not find awaitConfirmation in token-lock.html"); process.exit(1); }
const src = html.slice(a, b);

let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (info !== undefined ? "\n      " + JSON.stringify(info).slice(0, 300) : "")); } };

// script: { status(n) → JSON-RPC body for the n-th getSignatureStatuses poll (or a thrown error),
//           valid → body for isBlockhashValid, final → body for the proof status read }
// `lvbh` — the lastValidBlockHeight the page passes (undefined = the default 1000; null = unknown);
// script.height → getBlockHeight's body (default: height 1001, past it), or an Error.
function run(script, blockhash = "BH1111", lvbh = 1000) {
  let now = 1_000_000;
  const timers = [];
  const calls = [];
  let polls = 0;
  const rpc = (method, params) => {
    calls.push(method);
    // getEpochInfo: the height and the slot from one node. script.height is the height body (or an
    // Error); script.epochSlot the slot it reports (default 505; the proof status read must be at or after it).
    if (method === "getEpochInfo") {
      // The scenarios written against isBlockhashValid map onto the one-answer check: "still valid" is a
      // height not yet past it, "expired at slot S" is a height past it at slot S, a refusal or a throw
      // stays one, and an answer with no slot has no slot.
      const v = script.valid;
      if (script.height === undefined && v !== undefined) {
        if (v instanceof Error) return Promise.reject(v);
        const vr = v && v.result;
        if (!vr) return Promise.resolve(v);
        return Promise.resolve({ jsonrpc: "2.0", result: { blockHeight: vr.value === false ? 1001 : 990, absoluteSlot: vr.context && vr.context.slot } });
      }
      const h = script.height === undefined ? { jsonrpc: "2.0", result: 1001 } : script.height;
      if (h instanceof Error) return Promise.reject(h);
      const vs = v && v.result && v.result.context && v.result.context.slot;
      return Promise.resolve(h.result === undefined ? h : { jsonrpc: "2.0", result: { blockHeight: h.result,
        absoluteSlot: script.epochSlot !== undefined ? script.epochSlot : (vs !== undefined ? vs : 505) } });
    }
    if (method === "getSignatureStatuses") {
      polls++;
      const body = polls > script.pollsBeforeProof && script.final !== undefined ? script.final : script.status(polls);
      return body instanceof Error ? Promise.reject(body) : Promise.resolve(body);
    }
    return Promise.reject(new Error("unexpected " + method));
  };
  const ctx = {
    rpc, Promise, Error, JSON, isFinite, Math, Array,
    Date: { now: () => now },
    setTimeout: (fn, ms) => { timers.push({ fn, at: now + ms }); },
  };
  vm.createContext(ctx);
  vm.runInContext(src + "\nthis.awaitConfirmation = awaitConfirmation;", ctx);
  const p = ctx.awaitConfirmation("SIG1111", null, blockhash, lvbh);
  return (async () => {
    let outcome = null;
    p.then((v) => { outcome = { ok: v }; }, (e) => { outcome = { err: e.message }; });
    for (let i = 0; i < 200 && !outcome; i++) {
      await new Promise((r) => setImmediate(r));
      if (outcome) break;
      const t = timers.shift();
      if (t) { now = t.at; t.fn(); }
    }
    for (let i = 0; i < 20 && !outcome; i++) await new Promise((r) => setImmediate(r));
    return { outcome, calls };
  })();
}

const empty = (slot = 100) => ({ jsonrpc: "2.0", result: { context: { slot }, value: [null] } });
const refused = { jsonrpc: "2.0", error: { code: 429, message: "busy" } };
const N = 31;   // 3 s polls → the 90 s mark is reached on poll 31

(async () => {
  let r;
  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: false } }, final: empty(510) });
  ok("blockhash expired at slot 500 + a status read at slot 510 still empty → 'dropped — nothing changed'", r.outcome && /dropped — nothing changed/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: true } }, final: empty(510) });
  ok("blockhash STILL VALID after 90 s → never 'dropped' (it can still land); says check Solscan first", r.outcome && !/dropped/.test(r.outcome.err || "") && /Solscan BEFORE/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { value: false } }, final: empty(510) });
  ok("an expiry answer with no context slot is not proof → not 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: false } }, final: empty(490) });
  ok("the proof status read comes from a node BEHIND the expiry slot → not 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: refused, final: empty(510) });
  ok("the proxy refuses the expiry check → not 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: new Error("network"), final: empty(510) });
  ok("the expiry check throws (network) → not 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: false } }, final: refused });
  ok("the proof status read is refused → not 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: false } },
    final: { result: { context: { slot: 510 }, value: [{ err: null, confirmationStatus: "confirmed" }] } } });
  ok("the proof read finds it CONFIRMED after all → resolves as confirmed, never an error", r.outcome && r.outcome.ok && r.outcome.ok.confirmationStatus === "confirmed", r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: false } },
    final: { result: { context: { slot: 510 }, value: [{ err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" }] } } });
  ok("the proof read finds it landed and FAILED → says so", r.outcome && /landed but FAILED/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: false } }, final: empty(510) }, null);
  ok("no blockhash known → never 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || "") && !r.calls.includes("isBlockhashValid"), r.outcome);

  r = await run({ status: (n) => n % 2 ? refused : empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: true } }, final: empty(510) });
  ok("refused polls are named in the message ('the chain was busy')", r.outcome && /chain was busy/.test(r.outcome.err || ""), r.outcome);

  r = await run({ status: (n) => n === 4 ? { result: { context: { slot: 200 }, value: [{ err: null, confirmationStatus: "finalized" }] } } : empty(), pollsBeforeProof: 999 });
  ok("a poll that sees it finalized resolves straight away (no expiry check needed)", r.outcome && r.outcome.ok && !r.calls.includes("isBlockhashValid"), r.outcome);

  r = await run({ status: (n) => n === 2 ? { result: { context: { slot: 200 }, value: [{ err: { Custom: 1 }, confirmationStatus: "confirmed" }] } } : empty(), pollsBeforeProof: 999 });
  ok("a poll that sees an on-chain failure rejects with it at once", r.outcome && /landed but FAILED/.test(r.outcome.err || "") && r.calls.filter((c) => c === "getSignatureStatuses").length === 2, r.outcome);

  // Both send paths go through sendAndConfirm(signed, blockhash, lastValid, btn), which hands that
  // pair to awaitConfirmation (sec-token-lock-send-test.cjs covers what it does with the send's answer).
  const handsPair = /function sendAndConfirm\(signed, blockhash, lastValid, btn\)/.test(html) && /awaitConfirmation\(x\.sig, [^\n]*, blockhash, lastValid\)/.test(html);
  ok("both send paths pass the signed transaction's blockhash", handsPair && /sendAndConfirm\(x\.signed, x\.signed\.recentBlockhash, /.test(html) && /sentBlockhash = signed\.recentBlockhash/.test(html) && /sendAndConfirm\(signed, sentBlockhash, /.test(html));

  console.log("\nround 5 (R3-PX-05) — 'dropped' also needs the chain past the transaction's lastValidBlockHeight\n");
  const lagging = { status: () => empty(), pollsBeforeProof: N, valid: { result: { context: { slot: 500 }, value: false } }, final: empty(510) };
  r = await run({ ...lagging, height: { jsonrpc: "2.0", result: 990 } });
  ok("height 990 ≤ lastValidBlockHeight 1000 while a lagging node calls the blockhash dead → NOT 'dropped' (it was), 'check Solscan first'",
    r.outcome && !/dropped/.test(r.outcome.err || "") && /Solscan BEFORE/.test(r.outcome.err || ""), r.outcome);
  ok("…and it never asked isBlockhashValid (the height already says it can still land)", !r.calls.includes("isBlockhashValid"), r.calls.slice(-3));
  r = await run({ ...lagging, height: { jsonrpc: "2.0", result: 1000 } });
  ok("height exactly 1000 (= lastValidBlockHeight: the last block it can land in) → NOT 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);
  r = await run({ ...lagging, height: { jsonrpc: "2.0", result: 1001 } });
  ok("height 1001 > 1000, blockhash dead at 500, empty status at 510 → 'dropped' (the proof still works)", r.outcome && /dropped — nothing changed/.test(r.outcome.err || "") && r.calls.includes("getEpochInfo"), r.outcome);
  r = await run({ ...lagging, height: { jsonrpc: "2.0", result: 1001 }, epochSlot: 600 });
  ok("a status read from BEFORE the slot the expiry was seen at (510 < 600) is not proof → NOT 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);
  r = await run({ ...lagging, height: { jsonrpc: "2.0", result: 1001 }, epochSlot: 0 });
  ok("an expiry answer with no usable slot → NOT 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);
  ok("the expiry is read in ONE answer (getEpochInfo: height and slot together), never getBlockHeight + isBlockhashValid from two nodes",
    !r.calls.includes("getBlockHeight") && !r.calls.includes("isBlockhashValid"), r.calls);
  r = await run(lagging, "BH1111", null);
  ok("no lastValidBlockHeight known → never 'dropped', whatever isBlockhashValid says (it was 'dropped')", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);
  r = await run({ ...lagging, height: { jsonrpc: "2.0", error: { code: 429, message: "busy" } } });
  ok("the height read is refused → not 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);
  r = await run({ ...lagging, height: new Error("network") });
  ok("the height read throws → not 'dropped'", r.outcome && !/dropped/.test(r.outcome.err || ""), r.outcome);

  // lifetimeFor: the prepare's height applies only to the blockhash the prepare built with.
  const lf = (() => { const i = html.indexOf("  function lifetimeFor("); const j = html.indexOf("\n  }\n", i); return i >= 0 && j > i ? html.slice(i, j + 4) : null; })();
  ok("the page has lifetimeFor()", !!lf);
  if (lf) {
    const c2 = { isFinite }; vm.createContext(c2); vm.runInContext(lf + "\nthis.lifetimeFor = lifetimeFor;", c2);
    const L = c2.lifetimeFor;
    ok("lifetimeFor: the wallet signed the prepare's blockhash → its lastValidBlockHeight", L({ blockhash: "BHA", lastValidBlockHeight: 4242 }, { recentBlockhash: "BHA" }) === 4242);
    ok("lifetimeFor: the wallet swapped the blockhash → null (that transaction's lifetime is unknown)", L({ blockhash: "BHA", lastValidBlockHeight: 4242 }, { recentBlockhash: "BHB" }) === null);
    ok("lifetimeFor: an older server with no blockhash / no height → null", L({ lastValidBlockHeight: 4242 }, { recentBlockhash: "BHA" }) === null && L({ blockhash: "BHA" }, { recentBlockhash: "BHA" }) === null);
  } else fail += 3;
  ok("both send paths pass lastValidBlockHeight through lifetimeFor (revoke and metadata)",
    handsPair && /sendAndConfirm\(x\.signed, x\.signed\.recentBlockhash, lifetimeFor\(x\.d, x\.signed\), btn\)/.test(html) && /sentLastValid = lifetimeFor\(signing, signed\)/.test(html) && /sendAndConfirm\(signed, sentBlockhash, sentLastValid, btn\)/.test(html));

  // ── part 2: the prepare routes return the pair ────────────────────────────────────────────────
  console.log("\nround 5 — /api/token-authority/prepare and /api/token-metadata/prepare return blockhash + lastValidBlockHeight\n");
  await routes();

  console.log(`\n${fail === 0 ? "all passed" : fail + " FAILED"} (${pass} passed)`);
  process.exit(fail ? 1 : 0);
})();

async function routes() {
  const { spawn } = require("child_process");
  const os = require("os");
  let web3, Transaction, Keypair;
  try { web3 = require("@solana/web3.js"); Transaction = web3.Transaction; Keypair = web3.Keypair; }
  catch (e) { fail++; console.log("  ✗ @solana/web3.js did not load: " + e.message); return; }
  const PORT = Number(process.env.SEC_TOKEN_LOCK_PORT || 4695);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec-token-lock-"));
  const BH = Keypair.generate().publicKey.toBase58(), AUTH = Keypair.generate().publicKey.toBase58();
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dir, CF_ORIGIN_SECRET: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "",
    HELIUS_API_KEY: "stubkey1", HELIUS_API_KEY_2: "", FALLBACK_RPC_URL: "", ANTHROPIC_API_KEY: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "",
    SEC_TOKEN_LOCK_PRELOAD: "1", SEC_TOKEN_LOCK_BH: BH, SEC_TOKEN_LOCK_AUTH: AUTH };
  const srv = spawn(process.execPath, ["-r", __filename, path.join(__dirname, "..", "server.js")], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok; } catch (_) {} if (!up) await new Promise((r) => setTimeout(r, 500)); }
    if (!up) { fail++; console.log("  ✗ server on " + PORT + " did not come up"); return; }
    const post = async (p, body) => { const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); let j = null; try { j = await r.json(); } catch (_) {} return { status: r.status, j }; };
    const txBh = (b64) => { try { return Transaction.from(Buffer.from(b64, "base64")).recentBlockhash; } catch (_) { return null; } };
    const MINT = "So11111111111111111111111111111111111111112";
    const a = await post("/api/token-authority/prepare", { mint: MINT, authorityType: 0 });
    ok("token-authority/prepare builds the revoke (control)", a.status === 200 && a.j && a.j.ok === true && typeof a.j.unsignedBase64 === "string", a);
    ok("…and returns the blockhash it was built with (= the transaction's) and its lastValidBlockHeight",
      a.j && a.j.blockhash === BH && txBh(a.j.unsignedBase64) === BH && a.j.lastValidBlockHeight === 4242, a.j && { blockhash: a.j.blockhash, lvbh: a.j.lastValidBlockHeight, tx: a.j.unsignedBase64 && txBh(a.j.unsignedBase64) });
    const tmLib = require("../lib/token-metadata");
    const meta = tmLib.decodeMetadata(Buffer.from(fs.readFileSync(path.join(__dirname, "fixtures", "rose-metadata-account.b64"), "utf8").trim(), "base64"));
    const m = await post("/api/token-metadata/prepare", { mint: meta.mint, makeImmutable: false, newUri: "https://arweave.net/round5-test" });
    ok("token-metadata/prepare builds the update (control)", m.status === 200 && m.j && m.j.ok === true && typeof m.j.unsignedBase64 === "string", m.j && { ok: m.j.ok, error: m.j.error });
    ok("…and returns the blockhash it was built with and its lastValidBlockHeight (it returned neither: the page could not prove 'dropped' by height)",
      m.j && m.j.blockhash === BH && txBh(m.j.unsignedBase64) === BH && m.j.lastValidBlockHeight === 4242, m.j && { blockhash: m.j.blockhash, lvbh: m.j.lastValidBlockHeight });
  } finally { done(); }
}
