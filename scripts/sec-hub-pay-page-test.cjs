#!/usr/bin/env node
"use strict";
// Hub pay (public/hub-pay.html), the WHOLE page: its own inline script runs in a vm with the real
// public/cluck-util.js, a small fake DOM, a fake wallet, scripted verification answers and a storage
// that works or throws. One payment is a month of platform access; a second one is a real loss, so
// every check here is "can a second payment start while the first may still land?".
//
// Unit tests of pay() alone (sec-send-outcome-test.cjs) missed wiring between the page's parts: a
// SUBMIT-box check finishing mid-payment turned PAY back on while the first payment waited in the
// wallet. This drives the page the way a person does — load, connect, press, paste — so that class
// of bug has somewhere to show.
//
// No network, no server, no port. Usage: node scripts/sec-hub-pay-page-test.cjs
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "public", "hub-pay.html"), "utf8");
const util = fs.readFileSync(path.join(ROOT, "public", "cluck-util.js"), "utf8");
const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("async function pay("));
if (!inline) { console.error("could not find hub-pay.html's inline script"); process.exit(1); }

let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (info !== undefined ? "\n      " + JSON.stringify(info).slice(0, 500) : "")); } };
const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 80) => { for (let i = 0; i < n; i++) await tick(); };
const SIG = (c) => c.repeat(88);   // signature-shaped: 88 base58 characters

// A button is OFF when disabled or aria-disabled (the accessible page keeps busy buttons focusable).
const off = (b) => !!b && (b.disabled === true || b.getAttribute("aria-disabled") === "true");

function world(opts = {}) {
  const reg = {};
  function mk(id, attrs) {
    const a = {}, cls = new Set(((attrs || "").match(/class="([^"]*)"/) || [, ""])[1].split(/\s+/).filter(Boolean));
    const e = {
      id, disabled: /\sdisabled(\s|>|=|$)/.test(attrs || ""), hidden: /\shidden(\s|>|=|$)/.test(attrs || ""), value: "", textContent: "", href: "", _html: "", listeners: {},
      style: {}, dataset: {},
      addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); },
      // A real browser fires no click on a disabled button; aria-disabled does not stop it.
      click() { if (this.disabled) return "ignored"; (this.listeners.click || []).forEach((f) => f({ preventDefault() {} })); return "fired"; },
      setAttribute(k, v) { a[k] = String(v); }, getAttribute(k) { return k in a ? a[k] : null; }, removeAttribute(k) { delete a[k]; },
      classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => ((on === undefined ? !cls.has(c) : on) ? cls.add(c) : cls.delete(c)) },
      querySelectorAll() { return []; }, querySelector() { return null; }, focus() {}, closest() { return null; },
      insertAdjacentHTML(_, h) { this._html += h; scan(h); },
    };
    Object.defineProperty(e, "innerHTML", { get() { return this._html; }, set(v) { this._html = String(v); scan(v); } });
    return e;
  }
  function scan(h) { for (const m of String(h).matchAll(/<(\w+)([^>]*\bid="([^"]+)"[^>]*)>/g)) reg[m[3]] = mk(m[3], m[2]); }
  ["app", "back", "title", "subtitle"].forEach((id) => (reg[id] = mk(id)));
  const storage = opts.storage || mapStorage();
  const log = { wallet: 0, sends: [], verifies: [], storedAtSend: [] };
  const gates = [];
  const ctx = {
    console, Promise, JSON, Date, Math, String, Error, TypeError, BigInt, Uint8Array, Number, Object, Array, RegExp, encodeURIComponent, isFinite,
    setTimeout: (f) => { setImmediate(f); return 0; }, clearTimeout() {},
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    location: { pathname: "/hub/proj/pay", search: "" },
    localStorage: storage,
    document: { getElementById: (id) => reg[id] || null, createElement: () => mk(null), head: { appendChild() {} }, body: mk("body"), readyState: "complete", addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    fetch: async (url, init) => {
      url = String(url);
      if (/\/api\/hub\/proj\/access$/.test(url) && !(init && init.method === "POST")) {
        return { status: 200, json: async () => ({ ok: true, project: { symbol: "PRJ" }, access: { state: "unpaid", tier: "starter" },
          quote: { id: "Q1", sol: 1, lamports: 1e9, clknRaw: "1000", clknUi: "1", clknDecimals: 6, solPerClkn: 0.001, validForMin: 30 },
          payTo: { sol: "PAYTOSOL", clkn: "PAYTOCLKN", clknMint: "MINT" } }) };
      }
      const v = url.match(/access\?sig=([^&]+)/);
      if (v) {
        const sig = decodeURIComponent(v[1]); log.verifies.push(sig);
        const ans = await (opts.verify ? opts.verify(sig) : { ok: false, retry: true, error: "not_final_yet" });
        return { status: ans.ok ? 200 : 202, json: async () => ans };
      }
      if (url === "/api/helius-rpc") {
        const body = JSON.parse(init.body);
        if (body.method === "getLatestBlockhash") return { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: { value: { blockhash: "BH", lastValidBlockHeight: 9 } } }) };
        if (body.method === "sendTransaction") {
          log.sends.push(1);
          let stored = false; try { stored = !!storage.getItem("hubpay:proj"); } catch (_) {}
          log.storedAtSend.push(stored);
          return opts.send ? opts.send() : { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: "NODESIG" }) };
        }
      }
      throw new Error("unexpected fetch " + url);
    },
  };
  ctx.window = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(util, ctx);
  // The accessible page also calls the shared screen-reader helpers; their DOM work is not under test.
  for (const k of ["announce", "focusAfter", "watchStatus", "liveRegion", "fieldError", "clearFieldError"]) if (ctx.CluckUtil && typeof ctx.CluckUtil[k] === "function") ctx.CluckUtil[k] = () => {};
  ctx.solanaWeb3 = { PublicKey: function (s) { this.s = s; }, Transaction: function () { this.add = () => {}; } };
  ctx.splToken = { createSolTransferInstruction: () => ({}), getAssociatedTokenAddressSync: () => ({}), createAssociatedTokenAccountIdempotentInstruction: () => ({}), createTransferCheckedInstruction: () => ({}) };
  let n = 0;
  const signed = (k) => ({ signatures: [{ signature: new Uint8Array(64).fill(k) }], serialize: () => new Uint8Array([1]) });
  const provider = opts.provider || {
    signTransaction: () => { log.wallet++; const k = ++n; return opts.gated ? new Promise((res) => gates.push(() => res(signed(k)))) : Promise.resolve(signed(k)); },
  };
  if (opts.provider) {   // count the wallet asks of a custom provider too
    for (const m of ["signTransaction", "signAndSendTransaction"]) if (typeof provider[m] === "function") { const f = provider[m]; provider[m] = (...a) => { log.wallet++; return f(...a); }; }
  }
  ctx.CluckWallet = { available: () => [{ id: "w", name: "W" }], connect: async () => ({ pubkey: "OWNER", provider, name: "W" }), asTransaction: (s) => s, disconnect() {}, isMobile: () => false, b58encode: (b) => "S" + b[0] };
  vm.runInContext(inline, ctx);
  const $ = (id) => reg[id] || null;
  return { $, reg, ctx, storage, log, gates, connect: async () => { $("connect").click(); await settle(); } };
}
function mapStorage() { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; }
const blockedStorage = () => ({ getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("SecurityError"); }, removeItem() { throw new Error("SecurityError"); } });
const bothOff = (w) => off(w.$("paySol")) && off(w.$("payClkn"));
const bothOn = (w) => !off(w.$("paySol")) && !off(w.$("payClkn"));
const outText = (w, id = "out") => (w.$(id) ? w.$(id).innerHTML : "");

(async () => {
  console.log("\nHub pay page — a SUBMIT-box check never turns PAY back on mid-payment\n");
  {
    const w = world({ gated: true });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();
    ok("PAY IN SOL asks the wallet once and turns both buttons off", w.log.wallet === 1 && bothOff(w), { wallet: w.log.wallet, sol: off(w.$("paySol")), clkn: off(w.$("payClkn")) });
    w.$("sigGo").click(); await settle();   // empty box: submit() answers at once
    ok("…pressing SUBMIT (empty) while the wallet is open leaves both off (it turned them on: a second payment could start)", bothOff(w), { sol: off(w.$("paySol")), clkn: off(w.$("payClkn")) });
    w.$("sigIn").value = SIG("Z"); w.$("sigGo").click(); await settle();   // a pasted signature the server refuses
    ok("…and so does a pasted signature the server answers", bothOff(w));
    w.$("payClkn").click(); await settle();
    ok("…PAY IN CLKN asks the wallet for nothing", w.log.wallet === 1, { wallet: w.log.wallet });
    w.gates.shift()(); await settle(200);
    ok("the first payment goes on (signed, sent, checked) and, still not final, keeps both off", w.log.sends.length === 1 && bothOff(w), { sends: w.log.sends.length, sol: off(w.$("paySol")) });
  }

  console.log("\nHub pay page — the payment is kept before it is sent, and a reload picks it up\n");
  {
    const storage = mapStorage();
    const w = world({ storage });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(300);
    ok("the payment is saved in this browser BEFORE it is sent (a tab closed mid-send kept nothing, and PAY came back)", w.log.storedAtSend[0] === true, w.log.storedAtSend);
    ok("still not final → both off, the page says a reload picks it up", bothOff(w) && /Reload this page in a minute/.test(outText(w)), { out: outText(w).slice(0, 120) });
    let release; const gate = new Promise((r) => (release = r));
    const r2 = world({ storage, verify: () => gate.then(() => ({ ok: true, access: { state: "active", paidThroughUnix: 2e9 } })) });
    await settle();
    ok("a reload resumes checking that same payment, with both buttons off meanwhile", r2.log.verifies.length >= 1 && bothOff(r2), { verifies: r2.log.verifies.length, sol: off(r2.$("paySol")) });
    release(); await settle(200);
    ok("…and once it verifies, both come back and it is no longer kept", bothOn(r2) && !storage.m.has("hubpay:proj"), { sol: off(r2.$("paySol")), kept: storage.m.has("hubpay:proj") });
  }
  {
    const storage = mapStorage();
    const w = world({ storage, provider: { signAndSendTransaction: async () => ({ signature: SIG("A") }) } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(300);
    ok("a sign-and-send wallet: its payment is kept too, and both stay off while it is not final", storage.m.has("hubpay:proj") && JSON.parse(storage.m.get("hubpay:proj")).sig === SIG("A") && bothOff(w),
      { kept: storage.m.get("hubpay:proj"), sol: off(w.$("paySol")) });
  }

  console.log("\nHub pay page — a browser that cannot save the payment\n");
  {
    const Y = "S1";   // the fake wallet's signature for the first payment (b58enc of bytes filled with 1)
    let answers = {};
    const w = world({ storage: blockedStorage(), verify: (sig) => answers[sig] || { ok: false, retry: true, error: "not_final_yet" } });
    await settle(); await w.connect();
    const X = SIG("X");
    answers[X] = { ok: true, recovered: true, access: { state: "active", paidThroughUnix: 2e9 } };
    w.$("sigIn").value = X; w.$("sigGo").click(); await settle();   // an earlier hand payment, checked first: X stays in the box
    w.$("paySol").click(); await settle(300);
    const ySig = w.log.verifies[w.log.verifies.length - 1];
    ok("still not final, storage blocked → both off, and the SUBMIT box holds THIS payment's signature (it kept the old one)", bothOff(w) && w.$("sigIn").value === ySig && ySig !== X && /could not save the payment/.test(outText(w)),
      { box: w.$("sigIn").value, y: ySig, out: outText(w).slice(0, 140) });
    w.$("sigIn").value = X; w.$("sigGo").click(); await settle();
    ok("checking an unrelated signature does not clear the payment still in flight (PAY came back on)", bothOff(w), { sol: off(w.$("paySol")) });
    answers[ySig] = { ok: true, access: { state: "active", paidThroughUnix: 2e9 } };
    w.$("sigIn").value = ySig; w.$("sigGo").click(); await settle();
    ok("…and checking THAT payment, once final, brings both back", bothOn(w), { sol: off(w.$("paySol")) });
    void Y;
  }

  console.log("\nHub pay page — holds and pasted signatures\n");
  {
    const w = world({ provider: { signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();
    ok("a wallet error after approval holds both", bothOff(w) && /may have sent/.test(outText(w)));
    w.$("sigGo").click(); await settle();
    ok("…and a SUBMIT-box check does not lift the hold", bothOff(w));
  }
  {
    const storage = mapStorage();
    const w = world({ storage });
    await settle(); await w.connect();
    w.$("sigIn").value = SIG("H"); w.$("sigGo").click(); await settle(200);
    ok("a pasted signature that is still not final: the page says it does not keep it (it promised a reload would pick it up)", /not kept by this page/.test(outText(w, "out2")) && !/Reload this page in a minute/.test(outText(w, "out2")),
      { out2: outText(w, "out2").slice(0, 160) });
  }

  console.log(`\n${fail ? fail + " FAILED" : "all passed"} (${pass} passed)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
