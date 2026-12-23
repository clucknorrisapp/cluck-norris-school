#!/usr/bin/env node
"use strict";
// Token Lock (public/token-lock.html) follows the send-outcome rule every money page follows
// (CluckUtil.sendOutcome): only a refusal the node or our proxy ANSWERED below HTTP 500 proves a
// transaction never went out. A 5xx, a non-JSON body or a dropped connection may have landed, so
// the page keeps the wallet's own signature on screen, keeps checking the chain with it, and holds
// every signing button until the token is re-loaded. It never says "send failed" and offers SIGN
// again while the first one may still land (that is a second irreversible change, or a fee).
//
// Runs the page's own sendAndConfirm / settle / awaitConfirmation in a vm with the REAL
// public/cluck-util.js, a scripted fetch for the send, a scripted RPC for the reads and a fake
// clock. No network, no server, no port.
//
// Usage: node scripts/sec-token-lock-send-test.cjs
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "public", "token-lock.html"), "utf8");
const util = fs.readFileSync(path.join(ROOT, "public", "cluck-util.js"), "utf8");
const a = html.indexOf("  function pastLastValid(");   // the one-answer expiry check, then awaitConfirmation
const b = html.indexOf("  function signAndSend(");
if (a < 0 || b < a) { console.error("could not find awaitConfirmation … signAndSend in token-lock.html"); process.exit(1); }
const src = html.slice(a, b);
// The page's own button-label helper (it also announces the label to a screen reader).
const setBtnSrc = (html.match(/  function setBtn\(btn, text\)\{[^\n]*\}/) || [""])[0];
// A whole function of the page by its header (brace-matched), for the flows outside the send span.
function lift(header) {
  const at = html.indexOf(header);
  if (at < 0) return "";
  for (let i = html.indexOf("{", at), d = 0; i < html.length; i++) {
    if (html[i] === "{") d++; else if (html[i] === "}" && --d === 0) return html.slice(at, i + 1);
  }
  return "";
}

let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (info !== undefined ? "\n      " + JSON.stringify(info).slice(0, 400) : "")); } };

const empty = (slot = 100) => ({ jsonrpc: "2.0", result: { context: { slot }, value: [null] } });
const READS = {
  confirmed: { status: () => ({ jsonrpc: "2.0", result: { context: { slot: 100 }, value: [{ confirmationStatus: "confirmed", err: null }] } }) },
  never: { status: () => empty(), valid: { jsonrpc: "2.0", result: { context: { slot: 500 }, value: true } } },
  confirmLater: { status: (n) => (n < 3 ? empty() : { jsonrpc: "2.0", result: { context: { slot: 100 }, value: [{ confirmationStatus: "confirmed", err: null }] } }), valid: { jsonrpc: "2.0", result: { context: { slot: 500 }, value: true } } },
  failed: { status: () => ({ jsonrpc: "2.0", result: { context: { slot: 100 }, value: [{ confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } }] } }) },
  dropped: { status: () => empty(), pollsBeforeProof: 31, valid: { jsonrpc: "2.0", result: { context: { slot: 500 }, value: false } }, final: empty(510) },
};
const json = (status, body) => ({ status, json: async () => (typeof body === "string" ? JSON.parse(body) : body) });
const SENDS = {
  ok: () => Promise.resolve(json(200, { jsonrpc: "2.0", id: 1, result: "NODESIG" })),
  network: () => Promise.reject(new TypeError("Failed to fetch")),
  ambiguous502: () => Promise.resolve(json(502, { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "upstream unavailable", data: { ambiguous: true } } })),
  route500: () => Promise.resolve(json(500, { error: "fetch failed" })),
  nonJson: () => Promise.resolve(json(200, "<html>oops")),
  refused200: () => Promise.resolve(json(200, { jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Transaction simulation failed" } })),
  proxyNotForwarded: () => Promise.resolve(json(429, { jsonrpc: "2.0", id: 1, error: { code: 429, message: "busy", data: { notForwarded: true, retryAfterSec: 2 } } })),
  notAccepted: () => Promise.resolve(json(429, { jsonrpc: "2.0", id: 1, error: { code: 429, message: "rate limited", data: { notAccepted: true, retryAfterSec: 1 } } })),
};

function makeSigned(withSig = true) {
  const sig = new Uint8Array(64); if (withSig) sig.fill(7);
  return { recentBlockhash: "BH1111", signatures: [{ signature: sig }], serialize: () => Uint8Array.of(1, 2, 3) };
}

function load(send, reads, extra) {
  let now = 1_000_000;
  const timers = [], calls = [], els = {};
  let polls = 0;
  const rpc = (method) => {
    calls.push(method);
    // The expiry from one node: past the last valid height only where the scenario's blockhash is dead.
    if (method === "getEpochInfo") return Promise.resolve({ jsonrpc: "2.0", result: { blockHeight: reads.valid && reads.valid.result && reads.valid.result.value === false ? 1001 : 990, absoluteSlot: 505 } });
    if (method === "getSignatureStatuses") {
      polls++;
      return Promise.resolve(reads.final !== undefined && polls > reads.pollsBeforeProof ? reads.final : reads.status(polls));
    }
    return Promise.reject(new Error("unexpected read " + method));
  };
  const ctx = {
    rpc, Promise, Error, TypeError, JSON, isFinite, Math, Array, Number, String, Uint8Array, URL,
    Date: { now: () => now },
    setTimeout: (fn, ms) => { timers.push({ fn, at: now + (ms || 0) }); },
    fetch: (url, init) => { calls.push("send"); return send(url, init); },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    encodeURIComponent,
    $: (id) => (els[id] = els[id] || { id, innerHTML: "", textContent: "", disabled: false, dataset: {} }),
    CluckWallet: { b58encode: () => "LOCALSIG111" },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(util, ctx);
  const focus = [];
  ctx.CluckUtil.focusAfter = (t) => { focus.push(t); };   // the vm has no document; record where focus goes
  vm.runInContext("var esc = CluckUtil.esc; var held = null, sending = false, sendPhase = null, flowSeq = 0, rebuilding = false, rebuildSeq = 0, loadSeq = 0, revokedNow = {}, metaDone = false, lockRefreshers = [], loaded = null, buildSeq = 0, building = false, shownPlan = null; function mintMismatch(){ return false; } function planSignable(){ return true; }\n" + setBtnSrc + "\n" + src + "\n" + (extra || "") +
    "\nthis.__f = { sendAndConfirm: typeof sendAndConfirm === 'function' ? sendAndConfirm : null, settle: typeof settle === 'function' ? settle : null };", ctx);
  return { ctx, els, calls, focus, tick: async () => { const t = timers.shift(); if (t) { now = t.at; t.fn(); } return !!t; } };
}

// Drive one sign-and-send the way the page does: sendAndConfirm(...).then(done, e => settle(e, btn, idle)).
async function drive(sendKey, readKey, opts = {}) {
  const h = load(SENDS[sendKey], READS[readKey || "never"]);
  const btn = { disabled: true, textContent: "SIGNING…" };
  if (!h.ctx.__f.sendAndConfirm || !h.ctx.__f.settle) return { missing: true };
  let outcome = null;
  vm.runInContext("sending = true", h.ctx);   // what revoke()/signAndSend() do before they build
  h.ctx.__f.sendAndConfirm(makeSigned(opts.withSig !== false), "BH1111", 1000, btn)
    .then((sig) => { outcome = { ok: sig }; }, (e) => { h.ctx.__f.settle(e, btn, "IDLE"); outcome = { settled: true, err: e && e.message }; });
  for (let i = 0; i < 400 && !outcome; i++) {
    await new Promise((r) => setImmediate(r));
    if (outcome) break;
    await h.tick();
  }
  for (let i = 0; i < 20 && !outcome; i++) await new Promise((r) => setImmediate(r));
  const out = (h.els.out && h.els.out.innerHTML) || "";
  return { outcome, btn, held: h.ctx.held, out, calls: h.calls, focus: h.focus, sendingAfter: h.ctx.sending, loadOff: !!(h.els.load && h.els.load.disabled) };
}
const heldWith = (r, sig) => r.held && r.btn.disabled === true && /MAY HAVE LANDED/.test(r.out) && (sig ? r.out.includes("solscan.io/tx/" + sig) : !/solscan\.io\/tx\//.test(r.out));
const released = (r) => !r.held && r.btn.disabled === false && r.btn.textContent === "IDLE";

(async () => {
  console.log("\nToken Lock — the send outcome decides whether SIGN comes back\n");
  let r = await drive("ok", "confirmed");
  if (r.missing) { ok("token-lock.html defines sendAndConfirm() and settle() in the send span", false); }
  else {
    ok("answered + confirmed → resolves with the node's signature", r.outcome && r.outcome.ok === "NODESIG", r.outcome);

    r = await drive("ok", "never");
    ok("answered, never confirmed → HELD: signature link kept, button off, page-wide hold set", heldWith(r, "NODESIG"), { held: r.held, btn: r.btn, out: r.out.slice(0, 200) });
    ok("  and the message still says to check Solscan before building again", /Solscan BEFORE/.test(r.out), r.out.slice(0, 300));
    ok("  and the held card is a heading that takes focus (its button stays off, so focus must go somewhere useful)", /<h2 class="k">NOT CONFIRMED/.test(r.out) && r.focus.includes("#out h2"), { focus: r.focus, out: r.out.slice(0, 120) });
    ok("  and the flow's page lock is released into the hold: LOAD comes back (re-loading is how a hold is cleared)", r.sendingAfter === false && r.loadOff === false, { sending: r.sendingAfter, loadOff: r.loadOff });

    r = await drive("ok", "failed");
    ok("answered, landed and FAILED on-chain → released, with the signature link kept", released(r) && r.out.includes("solscan.io/tx/NODESIG") && /FAILED on-chain/.test(r.out), { btn: r.btn, out: r.out.slice(0, 200) });

    r = await drive("ok", "dropped");
    ok("answered, PROVEN dropped (expired at a slot, null status after it, height past) → released", released(r) && /dropped — nothing changed/.test(r.out), { btn: r.btn, out: r.out.slice(0, 200) });

    for (const k of ["network", "ambiguous502", "route500", "nonJson"]) {
      r = await drive(k, "never");
      ok(`send ${k} (no clear answer) + never confirmed → HELD on the wallet's own signature, never "send failed"`, heldWith(r, "LOCALSIG111") && !/send failed/i.test(r.out), { held: r.held, btn: r.btn, out: r.out.slice(0, 200) });
      ok(`  and it kept checking the chain with that signature`, r.calls.includes("getSignatureStatuses"), r.calls.slice(0, 5));
    }
    r = await drive("network", "confirmed");
    ok("send dropped its connection but the transaction LANDED → confirmed on the wallet's signature", r.outcome && r.outcome.ok === "LOCALSIG111", r.outcome);

    r = await drive("network", "never", { withSig: false });
    ok("no clear answer AND no signature to check with → HELD blind (re-load the token), no link", heldWith(r, null) && /Re-load the token/.test(r.out), { held: r.held, btn: r.btn, out: r.out.slice(0, 200) });

    r = await drive("refused200", "never");
    ok("the node REFUSED it (200 JSON-RPC error) → released with the node's reason, nothing polled", released(r) && /simulation failed/.test(r.out) && !r.calls.includes("getSignatureStatuses"), { btn: r.btn, out: r.out.slice(0, 200), calls: r.calls });

    r = await drive("proxyNotForwarded", "never");
    ok("our proxy refused it before forwarding (429 notForwarded) → released, nothing polled", released(r) && !r.calls.includes("getSignatureStatuses"), { btn: r.btn, calls: r.calls });

    r = await drive("notAccepted", "never");
    ok("the RPC node's own rate limit (429 notAccepted) → released, says nothing was sent", released(r) && /nothing was sent/.test(r.out), { btn: r.btn, out: r.out.slice(0, 200) });
    ok("  and the page lock is released with it", r.sendingAfter === false && r.loadOff === false, { sending: r.sendingAfter, loadOff: r.loadOff });

    // An error before anything was sent (a wallet decline) is the answer: try again freely.
    {
      const h = load(SENDS.ok, READS.never), btn = { disabled: true, textContent: "SIGNING…" };
      h.ctx.__f.settle(new Error("User rejected the request."), btn, "IDLE");
      ok("a wallet decline (before any send) → released, no hold", !h.ctx.held && btn.disabled === false && btn.textContent === "IDLE", { held: h.ctx.held, btn });
    }
  }

  console.log("\nToken Lock — the hold covers the whole page\n");
  const sa = html.slice(html.indexOf("  function signAndSend("), html.indexOf("  function signAndSend(") + 400);
  const rv = html.slice(html.indexOf("  function revoke(type, btn, title){"), html.indexOf("  function revoke(type, btn, title){") + 300);
  ok("signAndSend() refuses to start while a transaction may still land", /\n\s*if \(held\) \{/.test(sa), sa.slice(0, 200));
  ok("revoke() refuses to start while a transaction may still land", /\n\s*if \(held\) \{/.test(rv), rv.slice(0, 200));
  ok("re-loading the token clears the hold only on evidence about the held transaction (holdSettled), checked before a read pinned to it (minSlot / contextSlot)", /\$\('load'\)\.addEventListener\('click'[\s\S]{0,3000}holdSettled\(h\)[\s\S]{0,600}token-metadata\/read[\s\S]{0,1600}Number\(d\.contextSlot\) >= ev\.slot\) \{\s*held = null;/.test(html));
  ok("LOAD refuses once a send is handed to the network (re-loading wiped the card with the signature link, and a confirmed send then read as an error)", /\$\('load'\)\.addEventListener\('click', function\(\)\{[\s\S]{0,300}if \(sending && sendPhase === 'sent'\) return;/.test(html));
  ok("SHOW RAW TX writes into the plan card, never over #out (it erased a held send's signature link)", /\$\('showraw'\)\.addEventListener\('click', function\(\)\{\s*\$\('rawtx'\)\.innerHTML/.test(html));
  const rawSends = (html.match(/[^.]rpc\('sendTransaction'/g) || []).length;
  ok("no send goes through the page's raw rpc() (which ignores the HTTP status) — only CluckUtil.rpc", rawSends === 0 && /CluckUtil\.rpc\('sendTransaction'/.test(html), { rawSends });

  // ── the page's own wiring and flows, run for real ──────────────────────────────────────────────────
  const FLOW_SRC = ["  function wireRevoke(", "  function revoke(type, btn, title){", "  function signAndSend(", "  function prepare(makeImmutable){", "  function lifetimeFor(", "  function metaKey(", "  function planFingerprint("]
    .map(lift).join("\n");
  const REVOKE = [{ key: "mintAuthority", type: 0, title: "MINT AUTHORITY" }, { key: "freezeAuthority", type: 1, title: "FREEZE AUTHORITY" }];
  const AUTH = { mintAuthority: "AUTH", freezeAuthority: "AUTH", defaultAccountStateFrozen: false };
  const PLAN = { ok: true, irreversible: true, unsignedBase64: "AAAA", blockhash: "BH1111", lastValidBlockHeight: 1000,
    changes: { uri: { changed: false, from: "u", to: "u" } }, preserved: { name: "N", symbol: "S", sellerFeeBasisPoints: 0, updateAuthority: "AUTH", creators: null } };
  function page(sendKey, readKey) {
    const h = load(SENDS[sendKey], READS[readKey], FLOW_SRC);
    const apiCalls = [], boxes = {};
    Object.assign(h.ctx, {
      REVOKE, wallet: "AUTH", loaded: { mint: "MINT" }, prepared: PLAN, preparedBody: { mint: "MINT", makeImmutable: true },
      provider: { signTransaction: async () => makeSigned() },
      api: (p) => { apiCalls.push(p); return Promise.resolve(/token-authority/.test(p) ? { ok: true, unsignedBase64: "AAAA", label: "Mint authority", consequence: "No one can mint more.", blockhash: "BH1111", lastValidBlockHeight: 1000 } : PLAN); },
      solanaWeb3: { Transaction: { from: () => ({}) } }, atob: (x) => Buffer.from(x, "base64").toString("binary"),
      CluckWallet: { b58encode: () => "LOCALSIG111", asTransaction: (x) => x },
      document: { querySelector: (sel) => boxes[sel] || (boxes[sel] = { checked: true, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } }) },
    });
    const el = (id) => h.ctx.$(id);
    ["rv0", "rv1", "sign", "load"].forEach((id) => { const e = el(id); e.addEventListener = () => {}; });
    const run = (code) => vm.runInContext(code, h.ctx);
    const settleAll = async (until) => { for (let i = 0; i < 600 && !until(); i++) { await new Promise((r) => setImmediate(r)); if (!until()) await h.tick(); } };
    return { h, el, run, apiCalls, boxes, settleAll };
  }

  console.log("\nToken Lock — REVOKE turns on for the real authority (a shadowed `held` kept it off forever)\n");
  {
    const p = page("ok", "confirmed");
    p.run("wireRevoke(" + JSON.stringify(AUTH) + ")");
    ok("the authority's wallet, box ticked, nothing held → REVOKE is ON (it stayed off: revocation was unreachable)", p.el("rv0").disabled === false && p.el("rv1").disabled === false, { rv0: p.el("rv0").disabled, rv1: p.el("rv1").disabled });
    p.run("held = { sig: 'X' }; applyLock()");
    ok("…a hold turns both off", p.el("rv0").disabled === true && p.el("rv1").disabled === true);
    p.run("held = null; sending = true; applyLock()");
    ok("…a send in flight turns both off", p.el("rv0").disabled === true && p.el("rv1").disabled === true);
    p.run("sending = false; applyLock()");
    ok("…and both come back when it is over", p.el("rv0").disabled === false && p.el("rv1").disabled === false);
    p.boxes['.rvx[data-t="0"]'].checked = false; p.boxes['.rvx[data-t="0"]'].listeners.change();
    ok("…unticking the box turns that one off", p.el("rv0").disabled === true && p.el("rv1").disabled === false);
    const q = page("ok", "confirmed"); q.h.ctx.wallet = "SOMEONE_ELSE"; q.run("wireRevoke(" + JSON.stringify(AUTH) + ")");
    ok("…and a wallet that is not the authority never turns it on", q.el("rv0").disabled === true && q.el("rv1").disabled === true);
  }

  console.log("\nToken Lock — while one send runs, nothing else on the page can start another\n");
  {
    const p = page("network", "never");
    p.run("wireRevoke(" + JSON.stringify(AUTH) + ")");
    p.run("revoke(0, $('rv0'), 'MINT AUTHORITY')");
    ok("the moment a revoke starts: the OTHER revoke and SIGN are off; LOAD still abandons it (nothing is signed yet)", p.h.ctx.sending === true && p.el("rv1").disabled === true && p.el("sign").disabled === true && p.el("load").disabled === false,
      { sending: p.h.ctx.sending, rv1: p.el("rv1").disabled, sign: p.el("sign").disabled, load: p.el("load").disabled });
    p.run("revoke(1, $('rv1'), 'FREEZE AUTHORITY'); prepare(true); signAndSend()");
    ok("…pressing them anyway builds nothing: no second revoke, no new plan, no metadata send", p.apiCalls.length === 1 && p.h.ctx.prepared === PLAN, p.apiCalls);
    await p.settleAll(() => p.h.ctx.sending === false);
    ok("no clear answer → held: the flow is over, LOAD is back, every signing control stays off", p.h.ctx.held && p.h.ctx.sending === false && p.el("load").disabled === false && p.el("rv0").disabled === true && p.el("rv1").disabled === true && p.el("sign").disabled === true,
      { held: p.h.ctx.held, sending: p.h.ctx.sending, load: p.el("load").disabled, rv0: p.el("rv0").disabled, rv1: p.el("rv1").disabled, sign: p.el("sign").disabled });
    p.run("revoke(1, $('rv1'), 'FREEZE AUTHORITY'); prepare(false); signAndSend()");
    ok("…and while held, nothing builds either", p.apiCalls.length === 1, p.apiCalls);
  }
  {
    const p = page("ok", "confirmLater");
    p.run("signAndSend()");
    ok("a metadata send being rebuilt: the flow runs and LOAD still abandons it (nothing is signed yet)", p.el("load").disabled === false && p.h.ctx.sending === true);
    let nulled = false, loadWhileConfirming = null;
    await p.settleAll(() => { if (!nulled && p.el("sign").textContent === "CONFIRMING…") { loadWhileConfirming = p.el("load").disabled; p.run("prepared = null"); nulled = true; } return p.h.ctx.sending === false; });
    ok("…once it is handed to the network, LOAD is off until it settles", loadWhileConfirming === true, { loadWhileConfirming });
    const out = p.el("out").innerHTML;
    ok("a LOCK that confirms is reported as the lock it was, even if the page's plan changed meanwhile (it threw on null and read as 'not sent')",
      nulled && /CONFIRMED ON-CHAIN/.test(out) && /already immutable/.test(out) && out.includes("solscan.io/tx/NODESIG") && !p.h.ctx.held, { nulled, out: out.slice(0, 200), held: p.h.ctx.held });
    p.run("applyLock()");
    ok("…its SIGN stays done (CONFIRMED, off) and LOAD comes back", p.el("sign").textContent === "CONFIRMED" && p.el("sign").disabled === true && p.el("load").disabled === false,
      { sign: p.el("sign").textContent, off: p.el("sign").disabled, load: p.el("load").disabled });
  }

  console.log(`\n${fail ? fail + " FAILED" : "all passed"} (${pass} passed)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
