#!/usr/bin/env node
"use strict";
// The web pages' side of the Helius proxy's round-3 rework (review of round 2):
//
//   · R2-LEGIT-03 — Project Burn's "Check transaction status" said "dropped and never landed. Safe to
//     retry." on the FIRST missing status, while the burn's blockhash could still be live and the burn
//     still landing; and a status read that lags the slot proving the blockhash dead can miss a burn
//     that landed in its last blocks. "Dropped" now needs isBlockhashValid === false (with its slot)
//     and a null status read at or after that slot (judgePendingBurn).
//   · R2-LEGIT-04 — the Airdropper: Reconcile used to open Retry even when every one of its checks had
//     been refused (busy proxy) — so a batch that had landed could be paid again. Retry now stays off
//     until a Reconcile actually reached every signature. And a proxy refusal ("not forwarded",
//     Retry-After) is waited out instead of failing a batch's blockhash read or spending a confirm poll.
//
// The functions are lifted out of the shipped pages (public/project-burn.html, public/airdrop.html,
// public/airdrop-engine.js) and run against a scripted fake RPC — no browser, no network.
//
// Usage: node scripts/sec-helius-client-patience-test.cjs

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  let r = false, err = null;
  try { r = typeof cond === "function" ? cond() : cond; } catch (e) { err = e; }
  if (r) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (err ? "\n      threw: " + err.message : detail !== undefined ? "\n      " + (typeof detail === "function" ? detail() : typeof detail === "string" ? detail : JSON.stringify(detail)) : "")); }
};

// The source of `header`'s function: from the header to its matching closing brace.
function lift(src, header) {
  const at = src.indexOf(header);
  if (at < 0) return null;
  let i = src.indexOf("{", at), depth = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return src.slice(at, i + 1); }
  }
  return null;
}

const refusal = (sec) => { const e = new Error("Too many chain reads from this connection — try again in " + sec + "s."); e.rpcError = true; e.notForwarded = true; e.retryAfterSec = sec; e.httpStatus = 429; return e; };

(async () => {
  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nProject Burn — 'dropped, safe to retry' needs proof (R2-LEGIT-03)\n");
  {
    const html = fs.readFileSync(path.join(ROOT, "public", "project-burn.html"), "utf8");
    const parts = [
      (html.match(/var DROP_AFTER_MS = [^;]+;/) || [""])[0],
      lift(html, "async function judgePendingBurn("),
      lift(html, "async function checkPendingStatus("),
    ].filter(Boolean);
    ok("the page's checkPendingStatus() is found", parts.some((p) => p.startsWith("async function checkPendingStatus(")));
    // A sandbox standing in for the page: the hold on the burn button is `released`.
    function run(pending, script) {
      const calls = [];
      const els = {};
      const ctx = {
        released: false, finalized: false, statusText: "",
        pendingBurn: pending,
        $: (id) => (els[id] = els[id] || { disabled: false, textContent: "" }),
        setStatus: (_el, msg) => { ctx.statusText = msg; },
        clearUnresolved: () => { ctx.released = true; },
        finalizeConfirmedBurn: async () => { ctx.finalized = true; },
        rpc: async (m, p) => { calls.push(m); const step = script.shift(); if (!step) throw new Error("script exhausted at " + m); if (step.m && step.m !== m) throw new Error("expected " + step.m + ", got " + m); if (step.throws) throw step.throws; return step.r; },
        Date, Math, isFinite, Array, Number,
      };
      vm.createContext(ctx);
      vm.runInContext(parts.join("\n") + "\nthis.__check = checkPendingStatus;", ctx);
      return ctx.__check().then(() => ({ released: ctx.released, finalized: ctx.finalized, text: ctx.statusText, calls }));
    }
    const SIG = "5".repeat(87), BH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    const st = (v, slot) => ({ m: "getSignatureStatuses", r: slot == null ? { value: [v] } : { context: { slot }, value: [v] } });
    const valid = (v, slot) => ({ m: "isBlockhashValid", r: slot == null ? { value: v } : { context: { slot }, value: v } });

    let r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [st(null, 500), valid(true, 501)]);
    ok("no status yet, blockhash still LIVE → the hold stays (it can still land) — the old page said 'dropped, safe to retry'", !r.released && /still live/i.test(r.text), r);
    r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [st(null, 500), valid(false, 510), st(null, 505)]);
    ok("no status read at slot 500/505, blockhash proved dead at 510 → the hold stays (the status view lags the proof)", !r.released, r);
    r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [st(null, 500), valid(false, 510), st({ err: null, confirmationStatus: "confirmed" }, 511)]);
    ok("…and when the re-read finds it confirmed, it is finalised as burned, never 'dropped'", r.finalized && !r.released, r);
    r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [st(null, 500), valid(false, 510), st(null, 512)]);
    ok("null status read at slot 512 ≥ the proof's 510, blockhash dead → dropped: hold released, says it can no longer land", r.released && /can no longer land/i.test(r.text), r);
    r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [st(null, 520), valid(false, 510)]);
    ok("null status at 520 after a proof at 510 → dropped with no re-read", r.released && r.calls.length === 2, r);
    r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [st(null, 500), valid(false, null)]);
    ok("a dead-blockhash answer with no slot proves nothing → hold stays", !r.released, r);
    r = await run({ sig: SIG, amt: 1, blockhash: null, sentAt: Date.now() - 60e3 }, [st(null, 500)]);
    ok("no blockhash known (the wallet signed-and-sent) and only a minute since → hold stays", !r.released, r);
    r = await run({ sig: SIG, amt: 1, blockhash: null, sentAt: Date.now() - 6 * 60e3 }, [st(null, 500)]);
    ok("…six minutes on, a null status → dropped (no blockhash outlives that)", r.released, r);
    r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [st({ err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" }, 500)]);
    ok("landed and FAILED → released as nothing burned (unchanged)", r.released && /FAILED/.test(r.text), r);
    r = await run({ sig: SIG, amt: 1, blockhash: BH, sentAt: Date.now() }, [{ m: "getSignatureStatuses", throws: refusal(5) }]);
    ok("a refused (busy) check → the hold stays, says try again", !r.released && /try again/i.test(r.text), r);
    ok("doBurn records the blockhash and time with the pending burn", /pendingBurn = \{ sig: sig, amt: amt, sentAt: Date\.now\(\),[\s\S]{0,200}blockhash:/.test(html));
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nAirdropper — Reconcile opens Retry only when it reached every signature (R2-LEGIT-04)\n");
  {
    const html = fs.readFileSync(path.join(ROOT, "public", "airdrop.html"), "utf8");
    const fn = lift(html, "async function reconcileStatus(");
    ok("the page's reconcileStatus() is found", !!fn);
    const engineSrc = fs.readFileSync(path.join(ROOT, "public", "airdrop-engine.js"), "utf8");
    async function run(rows, rpcFn) {
      const ctx = {
        window: { _airdropResults: rows }, reconcileDone: false, errors: [], recorded: [],
        // The accessible page marks the button aria-busy, announces progress and may move focus.
        document: { getElementById: () => { const a = {}; return { disabled: false, textContent: "", innerHTML: "", offsetParent: {}, setAttribute(k, v) { a[k] = String(v); }, getAttribute(k) { return k in a ? a[k] : null; }, removeAttribute(k) { delete a[k]; } }; } },
        CluckUtil: { announce() {}, focusAfter() {} },
        renderResultGroups: () => {}, showError: (m) => ctx.errors.push(m), recordDropRows: async (r) => { ctx.recorded.push(...r); },
        rpc: rpcFn, setTimeout: (f, ms) => setTimeout(f, 0), console, JSON, Math, isFinite, Number, Array, Set, Object, String, Error, Promise, Date, Uint8Array,
      };
      vm.createContext(ctx);
      // The engine exposes CluckAirdrop (rpcPatient) the way the page loads it.
      vm.runInContext(engineSrc, ctx);   // sets globalThis.CluckAirdrop (the sandbox)
      vm.runInContext("var reconcileDone = false;\n" + fn + "\nthis.__run = async () => { await reconcileStatus(); return reconcileDone; };", ctx);
      const done = await ctx.__run();
      return { done, errors: ctx.errors, recorded: ctx.recorded, rows };
    }
    const mk = (n) => Array.from({ length: n }, (_, i) => ({ status: "unconfirmed", sig: "SIG" + (i >> 1), addr: "A" + i, amount: 1 }));
    let r = await run(mk(6), async () => { throw refusal(0.25); });
    ok("every check refused (busy proxy, past its wait) → Retry stays OFF (reconcileDone false) — the old page opened it", r.done === false, r.done);
    ok("…and the operator is told to run Reconcile again", r.errors.some((m) => /could not be checked/i.test(m) && /Reconcile/.test(m)), r.errors);
    ok("…and no row changed state", r.rows.every((x) => x.status === "unconfirmed"));
    let n = 0;
    r = await run(mk(6), async (m, p) => { n++; if (p[0][0] === "SIG1") throw new Error("Failed to fetch"); return { context: { slot: 9 }, value: [null] }; });
    ok("ONE signature's check failed, the rest answered → Retry still stays off", r.done === false, r.done);
    let k = 0;
    r = await run(mk(6), async () => { k++; if (k <= 2) throw refusal(0.25); return { context: { slot: 9 }, value: [{ err: null, confirmationStatus: "confirmed" }] }; });
    ok("a refusal that clears after Retry-After is waited out: the checks complete, rows confirmed, Retry may open", r.done === true && r.rows.every((x) => x.status === "sent") && r.recorded.length === 6, r);
    r = await run(mk(4), async () => ({ context: { slot: 9 }, value: [null] }));
    ok("every check answered (nothing found) → reconcileDone (Retry may include the still-unresolved rows, as before)", r.done === true, r.done);
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nAirdropper engine — a busy refusal is waited out, not a failed batch or a spent poll (R2-LEGIT-04)\n");
  {
    const engineSrc = fs.readFileSync(path.join(ROOT, "public", "airdrop-engine.js"), "utf8");
    const ctx = { setTimeout: (f) => setTimeout(f, 0), console, JSON, Math, isFinite, Number, Array, Set, Object, String, Error, Promise, Date, Uint8Array, DataView, ArrayBuffer, TextEncoder, window: {} };
    vm.createContext(ctx);
    vm.runInContext(engineSrc, ctx);   // sets globalThis.CluckAirdrop (the sandbox)
    const A = ctx.CluckAirdrop;
    ok("CluckAirdrop.rpcPatient exists", A && typeof A.rpcPatient === "function");
    if (!A || typeof A.rpcPatient !== "function") { fail += 4; console.log("  ✗ (the remaining 4 engine checks cannot run without it)"); }
    else {
    let c = 0;
    const bh = await A.rpcPatient(async () => { c++; if (c < 4) throw refusal(1); return { value: { blockhash: "BH" } }; }, "getLatestBlockhash", [{}]).catch((e) => e);
    ok("a blockhash read refused three times then answered → the answer (not a failed batch)", bh && bh.value && bh.value.blockhash === "BH" && c === 4, { bh: String(bh), c });
    const other = await A.rpcPatient(async () => { throw new Error("Failed to fetch"); }, "getLatestBlockhash", [{}]).catch((e) => e);
    ok("…a transport failure is NOT waited out (it is not the proxy saying 'later')", other instanceof Error || (other && other.message === "Failed to fetch"));
    let polls = 0;
    const confirmed = await A.confirmTransaction("SIG", async () => { polls++; if (polls <= 40) throw refusal(1); return { value: [{ err: null, confirmationStatus: "confirmed" }] }; });
    ok("40 refused status polls (more than the 30-poll loop) then confirmed → confirmTransaction returns true", confirmed === true, { confirmed, polls });
    let p2 = 0;
    const never = await A.confirmTransaction("SIG", async () => { p2++; throw refusal(15); });
    ok("…and a proxy that never stops refusing still ends (bounded extra wait) → false, not a hang", never === false && p2 <= 40, { never, p2 });
    }
  }

  console.log(`\n${fail ? fail + " FAILED, " : ""}${pass} passed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
