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
const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("async function payNow("));
if (!inline) { console.error("could not find hub-pay.html's inline script"); process.exit(1); }

let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (info !== undefined ? "\n      " + JSON.stringify(info).slice(0, 500) : "")); } };
const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 80) => { for (let i = 0; i < n; i++) await tick(); };
// A real signature's shape: base58 of 64 bytes (here all equal to the character's code), so the page's
// own format check accepts it.
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (buf) => { let n = BigInt("0x" + Buffer.from(buf).toString("hex")), o = ""; while (n > 0n) { o = B58[Number(n % 58n)] + o; n /= 58n; } for (const x of buf) { if (x) break; o = "1" + o; } return o; };
const SIG = (c) => b58(Buffer.alloc(64, c.charCodeAt(0)));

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
  const log = { wallet: 0, sends: [], verifies: [], storedAtSend: [], heights: 0 };
  const clock = opts.clock || { off: 0, now() { return Date.now() + this.off; } };
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(clock.now()); } static now() { return clock.now(); } }
  const gates = [];
  const timers = [];
  const ctx = {
    console, Promise, JSON, Date: FakeDate, Math, String, Error, TypeError, BigInt, Uint8Array, Number, Object, Array, RegExp, encodeURIComponent, isFinite,
    setTimeout: (f, ms) => { if ((ms || 0) >= 10000) timers.push(f); else setImmediate(f); return 0; }, clearTimeout() {},
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    location: { pathname: "/hub/proj/pay", search: "" },
    localStorage: storage,
    document: { getElementById: (id) => reg[id] || null, createElement: () => mk(null), head: { appendChild() {} }, body: mk("body"), readyState: "complete", addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    fetch: async (url, init) => {
      url = String(url);
      if (/\/api\/hub\/proj\/access$/.test(url) && !(init && init.method === "POST")) {
        const at = clock.now();
        return { status: 200, json: async () => ({ ok: true, project: { symbol: "PRJ", operatorWallets: opts.operators || ["OWNER"] }, access: { state: "unpaid", tier: "starter" },
          quote: { id: "Q1", sol: 1, lamports: 1e9, clknRaw: "1000", clknUi: "1", clknDecimals: 6, solPerClkn: 0.001, validForMin: 30, atMs: at, expiresMs: at + 30 * 60e3 },
          payTo: { sol: "PAYTOSOL", clkn: "PAYTOCLKN", clknMint: "MINT" } }) };
      }
      const v = url.match(/access\?sig=([^&]+)/);
      if (v) {
        const sig = decodeURIComponent(v[1]); log.verifies.push(sig);
        const ans = await (opts.verify ? opts.verify(sig) : { ok: false, retry: true, error: "not_final_yet" });
        return { status: ans.__status || (ans.ok ? 200 : 202), json: async () => { if (ans.__text !== undefined) throw new SyntaxError("Unexpected token"); return ans; } };
      }
      if (url === "/api/helius-rpc") {
        const body = JSON.parse(init.body);
        if (body.method === "getLatestBlockhash") { if (opts.bhGate) await opts.bhGate; } if (body.method === "getLatestBlockhash") return { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: { value: { blockhash: "BH", lastValidBlockHeight: 9 } } }) };
        if (body.method === "getBlockHeight") { log.heights++; return { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: typeof opts.height === "function" ? opts.height() : (opts.height || 0) }) }; }
        if (body.method === "getEpochInfo") { log.heights++; return { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: { blockHeight: typeof opts.height === "function" ? opts.height() : (opts.height || 0), absoluteSlot: opts.epochSlot === undefined ? 100 : opts.epochSlot } }) }; }
        if (body.method === "isBlockhashValid") return { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 100 }, value: opts.valid === undefined ? true : opts.valid } }) };
        if (body.method === "getSignatureStatuses") return { status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: opts.statusSlot || 100 }, value: [opts.status === undefined ? null : opts.status] } }) };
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
  ctx.addEventListener = (t, f) => { if (t === "storage") (ctx.__storageListeners = ctx.__storageListeners || []).push(f); };
  ctx.navigator = opts.locks ? { locks: opts.locks } : {};   // a browser always has one; locks only where a scenario gives them
  vm.createContext(ctx);
  vm.runInContext(util, ctx);
  // The accessible page also calls the shared screen-reader helpers; their DOM work is not under test.
  for (const k of ["announce", "focusAfter", "watchStatus", "liveRegion", "fieldError", "clearFieldError"]) if (ctx.CluckUtil && typeof ctx.CluckUtil[k] === "function") ctx.CluckUtil[k] = () => {};
  ctx.solanaWeb3 = { PublicKey: function (s) { this.s = s; }, Transaction: function () { this.add = () => {}; } };
  ctx.splToken = { createSolTransferInstruction: () => ({}), getAssociatedTokenAddressSync: () => ({}), createAssociatedTokenAccountIdempotentInstruction: () => ({}), createTransferCheckedInstruction: () => ({}) };
  let n = opts.k0 || 0;   // a second tab gets its own signatures
  const signed = (k) => ({ recentBlockhash: opts.walletBlockhash || "BH", signatures: [{ signature: new Uint8Array(64).fill(k) }], serialize: () => new Uint8Array([1]) });
  const provider = opts.provider || {
    signTransaction: () => { log.wallet++; const k = ++n; return opts.gated ? new Promise((res) => gates.push(() => res(signed(k)))) : Promise.resolve(signed(k)); },
  };
  if (opts.provider) {   // count the wallet asks of a custom provider too
    for (const m of ["signTransaction", "signAndSendTransaction"]) if (typeof provider[m] === "function") { const f = provider[m]; provider[m] = (...a) => { log.wallet++; return f(...a); }; }
  }
  ctx.CluckWallet = { available: () => [{ id: "w", name: "W" }], connect: async () => ({ pubkey: "OWNER", provider, name: "W" }), asTransaction: (s) => s, disconnect() {}, isMobile: () => false, b58encode: (b) => "S" + b[0] };
  vm.runInContext(inline, ctx);
  const $ = (id) => reg[id] || null;
  const runTimers = async () => { const t = timers.splice(0); t.forEach((f) => f()); await settle(); };
  return { $, reg, ctx, storage, log, gates, clock, runTimers, connect: async () => { $("connect").click(); await settle(); } };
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

  console.log("\nHub pay page — a final refusal that may have moved money keeps PAY off until the person clears it\n");
  const REFUSALS = {
    outside: { __status: 400, verdict: true, ok: false, retry: false, error: "payment landed outside the window of every quote this project still holds — nothing consumed. Do not pay again: keep this signature and send it to the platform owner, who can apply the month by hand.", detail: { reason: "outside_quote_window" } },
    used: { __status: 409, verdict: true, ok: false, error: "this payment signature was already used for something else" },
    payer: { __status: 403, verdict: true, ok: false, error: "the payment must come from one of this project's operator wallets — it was sent by X; nothing consumed, the SOL stays where it landed" },
    quoteGone: { __status: 400, verdict: true, ok: false, error: "unknown or expired quote — nothing consumed. If you have not paid yet, request a new quote with GET and pay against it; if you already paid, do not pay again — keep this signature for the platform owner." },
  };
  for (const [name, ans] of Object.entries(REFUSALS)) {
    const storage = mapStorage();
    const w = world({ storage, verify: () => ans });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(300);
    const sig = w.log.verifies[0];
    ok(`[${name}] the refusal leaves both off, the record kept and the signature on screen (PAY came back on)`, bothOff(w) && storage.m.has("hubpay:proj") && outText(w).includes(sig || "∅"), { sol: off(w.$("paySol")), kept: storage.m.has("hubpay:proj"), out: outText(w).slice(0, 160) });
    w.$("paySol").click(); w.$("payClkn").click(); await settle();
    ok(`[${name}] …pressing PAY asks the wallet for nothing`, w.log.wallet === 1, { wallet: w.log.wallet });
    ok(`[${name}] …and leaves the signature to keep and its clear on screen (an off button's press overwrote them)`, outText(w).includes(sig || "∅") && !!w.$("clearRec"), { out: outText(w).slice(0, 120) });
    const r2 = world({ storage, verify: () => ans }); await settle(200); await r2.connect();
    ok(`[${name}] …a reload re-checks it and still holds, offering an explicit clear`, bothOff(r2) && !!r2.$("clearRec"), { sol: off(r2.$("paySol")), clear: !!r2.$("clearRec") });
    if (r2.$("clearRec")) r2.$("clearRec").click(); await settle();
    ok(`[${name}] …and only that clear brings PAY back`, bothOn(r2) && !storage.m.has("hubpay:proj"), { sol: off(r2.$("paySol")), kept: storage.m.has("hubpay:proj") });
  }
  {
    const storage = mapStorage();
    const w = world({ storage, verify: () => ({ __status: 400, verdict: true, ok: false, error: "the payment failed on chain — no funds moved and nothing was consumed", detail: { reason: "failed_on_chain" } }) });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(300);
    ok("a payment that FAILED on chain (nothing moved) is dropped and PAY comes back", bothOn(w) && !storage.m.has("hubpay:proj"), { sol: off(w.$("paySol")), kept: storage.m.has("hubpay:proj") });
  }

  console.log("\nHub pay page — refused before the wallet is asked\n");
  {
    const w = world({ operators: ["SOMEONE_ELSE"] });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();
    ok("a wallet that is not one of the project's operator wallets: nothing is asked of it (its payment could never be applied)", w.log.wallet === 0 && /operator wallets/.test(outText(w)), { wallet: w.log.wallet, out: outText(w).slice(0, 120) });
  }
  {
    const w = world();
    await settle(); await w.connect();
    w.clock.off = 26 * 60e3;   // the 30-minute quote, read 26 minutes ago
    w.$("paySol").click(); await settle();
    ok("a quote within 5 minutes of expiring: nothing is asked of the wallet, the page says to reload for a fresh one", w.log.wallet === 0 && /Reload the page for a fresh quote/.test(outText(w)), { wallet: w.log.wallet, out: outText(w).slice(0, 120) });
  }
  {
    const w = world({ gated: true });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();
    w.clock.off = 26 * 60e3;   // the person left the wallet prompt open
    w.gates.shift()(); await settle(200);
    ok("a quote that expired while the wallet was open: the signed payment is NOT sent, and PAY comes back for a fresh quote", w.log.sends.length === 0 && !w.storage.m.has("hubpay:proj") && /quote expired/.test(outText(w)), { sends: w.log.sends.length, out: outText(w).slice(0, 120) });
  }

  console.log("\nHub pay page — a wallet error after approval holds across a reload until it can no longer land\n");
  {
    const storage = mapStorage();
    let height = 5;
    const w = world({ storage, height: () => height, provider: { signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();
    ok("the hold is kept as a record before the wallet may broadcast (a reload dropped it and PAY came back)", bothOff(w) && storage.m.has("hubpay:proj") && JSON.parse(storage.m.get("hubpay:proj")).hold === true && JSON.parse(storage.m.get("hubpay:proj")).lvbh === 9, storage.m.get("hubpay:proj"));
    const r2 = world({ storage, height: () => height });
    await settle(); await r2.connect();
    ok("…a reload keeps both off while the transaction can still land (height 5 ≤ 9), with no clear offered", bothOff(r2) && !r2.$("clearRec") && r2.log.heights >= 1, { sol: off(r2.$("paySol")), clear: !!r2.$("clearRec"), heights: r2.log.heights });
    r2.$("sigGo").click(); await settle();
    ok("…a SUBMIT-box check does not lift it", bothOff(r2));
    height = 12; await r2.runTimers();
    ok("…once its last valid height has passed (12 > 9), a clear is offered, and PAY is still off until it is pressed", bothOff(r2) && !!r2.$("clearRec"), { sol: off(r2.$("paySol")), clear: !!r2.$("clearRec") });
    if (r2.$("clearRec")) r2.$("clearRec").click(); await settle();
    ok("…and pressing it brings PAY back", bothOn(r2) && !storage.m.has("hubpay:proj"));
  }
  {
    const storage = mapStorage();
    const w = world({ storage, provider: { signAndSendTransaction: async () => { const e = new Error("User rejected the request."); e.code = 4001; throw e; } } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();
    ok("a clear decline in the wallet leaves no hold behind (nothing was sent)", bothOn(w) && !storage.m.has("hubpay:proj"), { sol: off(w.$("paySol")), kept: storage.m.get("hubpay:proj") });
  }

  console.log("\nHub pay page — a payment that never lands is proven dead, not held for a day\n");
  {
    const storage = mapStorage();
    const NV = { ok: false, retry: true, error: "payment not visible on chain yet", detail: { reason: "not_visible_yet" } };
    const w = world({ storage, height: 500, verify: () => NV });   // the wallet took so long the blockhash expired (lvbh 9)
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    ok("a signed payment whose blockhash already expired is NOT sent (it was sent and could never land)", w.log.sends.length === 0 && /nothing was sent/i.test(outText(w)), { sends: w.log.sends.length, out: outText(w).slice(0, 120) });
    ok("…its record is dropped and PAY is back", storage.m.get("hubpay:proj") === undefined && bothOn(w), { rec: storage.m.get("hubpay:proj") });
  }
  {
    const storage = mapStorage();
    const NV = { ok: false, retry: true, error: "payment not visible on chain yet", detail: { reason: "not_visible_yet" } };
    let h = 5;
    const w = world({ storage, height: () => h, verify: () => NV, valid: false });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    const rec = JSON.parse(storage.m.get("hubpay:proj") || "null");
    ok("a payment sent in time is kept with its blockhash and last valid height", w.log.sends.length === 1 && rec && rec.bh === "BH" && rec.lvbh === 9, rec);
    ok("…while the chain is not past that height, it stays kept and PAY stays off", bothOff(w) && !!storage.m.get("hubpay:proj"));
    h = 50;
    const r = world({ storage, height: () => h, verify: () => NV, valid: false });
    await settle(400); await r.connect();
    ok("…once the chain is past it, the blockhash is expired and no status exists, a reload drops it and says nothing was charged (it held PAY off for ~24 h)",
      storage.m.get("hubpay:proj") === undefined && /never landed/i.test(outText(r)) && bothOn(r), { rec: storage.m.get("hubpay:proj"), out: outText(r).slice(0, 120) });
  }
  {
    const storage = mapStorage();
    const NV = { ok: false, retry: true, error: "payment not visible on chain yet", detail: { reason: "not_visible_yet" } };
    const w = world({ storage, height: 5, verify: () => NV });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    for (const [name, o] of Object.entries({ "the expiry answer has no slot": { epochSlot: 0 }, "the chain is only AT the last valid height": { height: 9 }, "a status exists": { valid: false, status: { confirmationStatus: "processed", err: null } }, "the status read is from an older slot": { valid: false, statusSlot: 99 } })) {
      const r = world({ storage, height: 50, verify: () => NV, ...o });
      await settle(400); await r.connect();
      ok(`…no proof, no drop: ${name}`, !!storage.m.get("hubpay:proj") && bothOff(r), { rec: !!storage.m.get("hubpay:proj") });
    }
  }
  {
    const storage = mapStorage();
    const NV = { ok: false, retry: true, error: "payment not visible on chain yet", detail: { reason: "not_visible_yet" } };
    const w = world({ storage, height: 5, verify: () => NV, walletBlockhash: "SWAPPED" });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    const rec = JSON.parse(storage.m.get("hubpay:proj") || "null");
    ok("a wallet that swapped the blockhash: the record carries no lifetime, so it is never called dead", rec && rec.bh === null && rec.lvbh === null && w.log.sends.length === 1, rec);
    const r = world({ storage, height: 50, verify: () => NV, valid: false });
    await settle(400); await r.connect();
    ok("…and a reload past the page's height keeps it", !!storage.m.get("hubpay:proj") && bothOff(r));
  }

  console.log("\nHub pay page — only a verdict on THIS payment offers to clear it\n");
  for (const [name, ans] of Object.entries({
    "429 rate limit": { __status: 429, ok: false, error: "Rate limit exceeded — slow down.", retryAfterSec: 1 },
    "500": { __status: 500, ok: false, error: "internal error" },
    "503 not configured": { __status: 503, ok: false, error: "platform payments are not configured on this server" },
    "409 not approved now": { __status: 409, ok: false, error: "this project is no longer approved — nothing consumed" },
    "404 no such project (the project not approved right now)": { __status: 404, ok: false, error: "no such project" },
    "403 from the edge (not our JSON)": { __status: 403, __text: "Forbidden" },
    "200 captive-portal page": { __status: 200, __text: "<html><body>Sign in to Wi-Fi</body></html>" },
    "400 bad payment signature (about the string, not the payment)": { __status: 400, ok: false, error: "bad payment signature" },
  })) {
    const storage = mapStorage();
    const w = world({ storage, height: 5, verify: () => ans });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(600);
    ok(`${name}: the payment stays kept, PAY stays off, and no clear is offered (one was: the payment could still verify)`, !!storage.m.get("hubpay:proj") && bothOff(w) && !w.$("clearRec"), { rec: !!storage.m.get("hubpay:proj"), clear: !!w.$("clearRec"), out: outText(w).slice(0, 100) });
  }
  for (const [name, ans] of Object.entries({
    "403 wrong payer": { __status: 403, verdict: true, ok: false, error: "the payment must come from one of this project's operator wallets" },
    "409 replay": { __status: 409, verdict: true, ok: false, error: "this payment signature was already used for something else" },
    "400 short": { __status: 400, verdict: true, ok: false, error: "payment does not cover the quoted amount", detail: { reason: "short" } },
  })) {
    const storage = mapStorage();
    const w = world({ storage, height: 5, verify: () => ans });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(300);
    ok(`${name}: a verdict — the signature stays on screen with a clear button`, !!w.$("clearRec") && /Signature/.test(outText(w)), { out: outText(w).slice(0, 100) });
  }

  console.log("\nHub pay page — the smaller fixes\n");
  {
    const w = world({ provider: { signAndSendTransaction: async () => { throw Object.assign(new Error("W cannot sign a transaction here."), { code: "WALLET_NO_SIGN_FEATURE" }); } } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    ok("a wallet bridge that cannot sign transactions refuses before anything is asked: no hold, PAY back", bothOn(w) && !/may have sent/i.test(outText(w)) && w.storage.m.get("hubpay:proj") === undefined, { out: outText(w).slice(0, 100) });
  }
  {
    const w = world({ provider: { signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } }, storage: blockedStorage() });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    ok("a hold this browser could not save says so, and says not to pay again for two minutes", bothOff(w) && /could not save this/i.test(outText(w)), { out: outText(w).slice(0, 200) });
  }
  {
    const storage = mapStorage();
    let h = 5;
    const w = world({ storage, provider: { signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } }, verify: () => ({ ok: true, access: { state: "active", paidThroughUnix: 2e9 } }), height: () => h });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    w.$("sigIn").value = SIG("Y"); w.$("sigGo").click(); await settle(200);
    h = 50;   // the held attempt can no longer land
    await w.runTimers();
    ok("a pasted payment that verified while a hold was set: the hold's clear says 'that was the held payment', not 'it did not go through'", !!w.$("clearRec") && /THAT WAS THE HELD PAYMENT/.test(w.$("clearRec").textContent || outText(w)), { out: outText(w).slice(0, 160) });
  }
  {
    const w = world({ height: 5, verify: () => ({ __status: 403, verdict: true, ok: false, error: "wrong payer" }) });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(300);
    ok("every signature on screen is marked translate=\"no\" (the one string the person must keep went to machine translation)", /<span class="mono" translate="no">/.test(outText(w)) && !/<span class="mono">/.test(outText(w)));
  }


  console.log("\nHub pay page — round 7: a record is dropped or cleared only on evidence about it\n");
  {
    // The server never judged it (every answer a 503): even a full chain proof drops nothing.
    const storage = mapStorage();
    const w = world({ storage, height: 5, verify: () => ({ __status: 503, ok: false, error: "platform payments are not configured on this server" }) });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    const r = world({ storage, height: 50, valid: false, verify: () => ({ __status: 503, ok: false, error: "platform payments are not configured on this server" }) });
    await settle(600); await r.connect();
    ok("a record the server never judged (all 503) is not dropped on the chain proof alone (it was: one status read decided it)", !!storage.m.get("hubpay:proj") && bothOff(r), { rec: !!storage.m.get("hubpay:proj"), out: outText(r).slice(0, 100) });
  }
  {
    // Two tabs, no Web Locks: tab B's approval lands after tab A already recorded and sent its payment.
    const storage = mapStorage();
    const NV = { ok: false, retry: true, error: "payment not visible on chain yet", detail: { reason: "not_visible_yet" } };
    const A = world({ storage, height: 5, verify: () => NV, gated: true });
    const B = world({ storage, height: 5, verify: () => NV, gated: true, k0: 10 });
    await settle(); await A.connect(); await B.connect();
    A.$("paySol").click(); B.$("paySol").click(); await settle();
    A.gates.shift()(); await settle(300);
    const recA = storage.m.get("hubpay:proj");
    B.gates.shift()(); await settle(300);
    ok("two tabs: the second approval does not replace the first tab's record (a reload would only ever check one)", !!recA && storage.m.get("hubpay:proj") === recA && JSON.parse(recA).sig === b58(Buffer.alloc(64, 1)), { a: recA, now: storage.m.get("hubpay:proj") });
    ok("…and the second tab sends nothing", B.log.sends.length === 0 && /Another tab/.test(outText(B)), { sends: B.log.sends.length, out: outText(B).slice(0, 100) });
  }
  {
    // Two tabs WITH Web Locks: the second PAY asks the wallet for nothing while the first is in it.
    const held = new Set();
    const locks = { request: async (name, o, cb) => { if (held.has(name)) return cb(null); held.add(name); try { return await cb({ name }); } finally { held.delete(name); } } };
    const storage = mapStorage();
    const A = world({ storage, height: 5, gated: true, locks });
    const B = world({ storage, height: 5, gated: true, locks });
    await settle(); await A.connect(); await B.connect();
    A.$("paySol").click(); await settle();
    B.$("paySol").click(); await settle();
    ok("with Web Locks, a second tab's PAY asks the wallet for nothing while the first is in it", A.log.wallet === 1 && B.log.wallet === 0 && /another tab/i.test(outText(B)), { a: A.log.wallet, b: B.log.wallet, out: outText(B).slice(0, 80) });
  }
  {
    // A hold whose pasted payment verified, cleared; then a NEW hold — its clear must not claim a pasted payment.
    const storage = mapStorage();
    let h = 5, n = 0;
    const w = world({ storage, provider: { signAndSendTransaction: async () => { n++; throw new Error("WalletSendTransactionError: bridge closed"); } }, verify: () => ({ ok: true, access: { state: "active", paidThroughUnix: 2e9 } }), height: () => h });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    w.$("sigIn").value = SIG("Y"); w.$("sigGo").click(); await settle(200);
    h = 50; await w.runTimers();
    if (w.$("clearRec")) w.$("clearRec").click(); await settle();
    h = 5;
    w.$("paySol").click(); await settle(200);
    h = 50; await w.runTimers();
    ok("a second hold's clear does not inherit the first one's 'that was the held payment' (the warning to check first was lost)", n === 2 && !!w.$("clearRec") && /DID NOT GO THROUGH/.test(w.$("clearRec").textContent || outText(w)), { n, out: outText(w).slice(0, 120) });
  }
  {
    // A wallet's own error that happens to contain the bridge's phrase is NOT the bridge's refusal.
    const w = world({ provider: { signAndSendTransaction: async () => { throw new Error("Transaction sent, but the wallet cannot sign a transaction confirmation right now"); } } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    ok("a wallet error after a send that happens to contain 'cannot sign a transaction' keeps the hold (it dropped it)", bothOff(w) && /may have sent/i.test(outText(w)), { out: outText(w).slice(0, 100) });
  }
  {
    // A sign-and-send wallet that answers in base64: converted, kept and verified as base58.
    const storage = mapStorage();
    const raw = Buffer.alloc(64, 77);
    const w = world({ storage, height: 5, provider: { signAndSendTransaction: async () => ({ signature: raw.toString("base64") }) } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(300);
    const rec = JSON.parse(storage.m.get("hubpay:proj") || "null");
    ok("a base64 signature from the wallet is kept and checked as base58 (the server refused the string and a clear was offered)", rec && rec.sig === b58(raw) && w.log.verifies[0] === b58(raw), { rec, v: w.log.verifies[0] });
  }
  {
    // An answer this page cannot read at all: the hold stays.
    const w = world({ provider: { signAndSendTransaction: async () => ({ signature: "not-a-signature" }) } });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    ok("an unreadable signature from a wallet that may have sent keeps every pay button off", bothOff(w) && /may have sent/i.test(outText(w)) && !!JSON.parse(w.storage.m.get("hubpay:proj") || "{}").hold, { out: outText(w).slice(0, 100) });
  }
  {
    // A pasted typo is caught on the page, before eight rounds of checking.
    const w = world({});
    await settle(); await w.connect();
    w.$("sigIn").value = "5xYz-not-a-sig"; w.$("sigGo").click(); await settle();
    ok("a pasted string that is not a signature is refused on the page (it was checked eight times as a payment)", w.log.verifies.length === 0 && /not a transaction signature/.test(outText(w, "out2")), { v: w.log.verifies.length });
  }

  console.log("\nHub pay page — pressing an OFF pay button (still focusable) only says why; the message box is kept\n");
  {
    // This browser cannot save the payment and it is not final yet: the "keep this page open" warning must stay.
    const w = world({ storage: blockedStorage(), height: 5, verify: () => ({ ok: false, retry: true, error: "not_final_yet" }) });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    const said = []; w.ctx.CluckUtil.announce = (m) => said.push(String(m));
    const before = outText(w);
    w.$("paySol").click(); w.$("payClkn").click(); await settle();
    ok("storage blocked, not final: pressing the off PAY keeps 'could not save … keep this page open' (it was replaced by 'Reload if it has settled' — a reload then forgot the payment)", /could not save the payment/.test(before) && outText(w) === before, { out: outText(w).slice(0, 120) });
    ok("…and the press is answered out loud instead", said.some((m) => /Paying is off/.test(m)), said);
  }
  {
    // A hold that can no longer land is offered for clearing: pressing the off PAY must not take the offer away.
    let h = 5;
    const w = world({ provider: { signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } }, height: () => h });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    h = 50; await w.runTimers();
    const had = !!w.$("clearRec");
    w.$("paySol").click(); await settle();
    ok("a hold offered for clearing keeps its clear button when the off PAY is pressed (the offer was overwritten and never came back)", had && !!w.$("clearRec") && /DID NOT GO THROUGH/.test(outText(w)), { had, out: outText(w).slice(0, 120) });
  }
  {
    // With Web Locks, a second press in the SAME tab while its payment runs is not "another tab".
    const held = new Set();
    const locks = { request: async (name, o, cb) => { if (held.has(name)) return cb(null); held.add(name); try { return await cb({ name }); } finally { held.delete(name); } } };
    const w = world({ height: 5, gated: true, locks });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();
    w.$("paySol").click(); await settle();
    ok("a second press in the same tab while its own payment is in the wallet does not say 'another tab' (it did, assertively)", !/another tab/i.test(outText(w)) && w.log.wallet === 1, { out: outText(w).slice(0, 100), wallet: w.log.wallet });
    w.gates.shift()(); await settle(300);
  }

  console.log("\nHub pay page — what an off press SAYS is true in every off state\n");
  {
    // A final refusal keeps the record on purpose: nothing is "being checked" any more.
    const w = world({ height: 5, verify: () => ({ __status: 409, verdict: true, ok: false, error: "That payment was already used." }) });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    const said = []; w.ctx.CluckUtil.announce = (m) => said.push(String(m));
    w.$("paySol").click(); await settle();
    ok("after a final refusal the off press does not say the payment is 'still being checked'", said.length === 1 && !/being checked|being verified/i.test(said[0]) && /has not been applied/.test(said[0]), said);
  }
  {
    // Buttons turned off by ANOTHER tab's record: this tab has no message about it to point to.
    const storage = mapStorage();
    const w = world({ storage, height: 5 });
    await settle(); await w.connect();
    storage.setItem("hubpay:proj", JSON.stringify({ hold: true, quote: "Q1", lvbh: 9 }));
    (w.ctx.__storageListeners || []).forEach((f) => f({ key: "hubpay:proj" })); await settle();
    const said = []; w.ctx.CluckUtil.announce = (m) => said.push(String(m));
    w.$("paySol").click(); await settle();
    ok("an off press in a tab whose PAY another tab turned off does not point at a 'message below' it does not have", bothOff(w) && said.length === 1 && !/message below/i.test(said[0]) && /wallet’s activity/.test(said[0]), { said, off: bothOff(w) });
  }
  console.log("\nHub pay page — a Web Lock that refuses outright does not leave PAY dead\n");
  {
    const locks = { request: () => Promise.reject(Object.assign(new Error("Access to the Locks API is denied in this context"), { name: "SecurityError" })) };
    const w = world({ height: 5, locks });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(400);
    ok("PAY still asks the wallet once when the lock request is refused (it did nothing, with no message)", w.log.wallet === 1 && w.log.sends.length === 1, { wallet: w.log.wallet, sends: w.log.sends.length });
  }
  console.log("\nHub pay page — the wallet checked as an operator is the one that pays\n");
  {
    let release; const bhGate = new Promise((r) => (release = r));
    const w = world({ height: 5, bhGate });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle();   // waiting on the blockhash
    let strangerAsked = 0;
    const stranger = { signTransaction: async () => { strangerAsked++; return { recentBlockhash: "BH", signatures: [{ signature: new Uint8Array(64).fill(7) }], serialize: () => new Uint8Array([1]) }; } };
    w.ctx.CluckWallet.connect = async () => ({ pubkey: "STRANGER", provider: stranger, name: "S" });
    w.$("disconnect").click(); await settle(); w.$("connect").click(); await settle();
    release(); await settle(400);
    ok("a wallet swapped in while the payment was being prepared is never asked to sign it", strangerAsked === 0 && w.log.wallet === 0 && w.log.sends.length === 0, { strangerAsked, wallet: w.log.wallet, sends: w.log.sends.length });
    ok("…and the page says nothing was sent", /wallet changed/i.test(outText(w)) && /nothing was sent/.test(outText(w)), { out: outText(w).slice(0, 140) });
  }
  console.log("\nHub pay page — a hold this browser could not save keeps saying so\n");
  {
    const w = world({ storage: blockedStorage(), provider: { signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } }, height: 5 });
    await settle(); await w.connect();
    w.$("paySol").click(); await settle(200);
    const first = /could not save this/.test(outText(w));
    await w.runTimers();   // the 15 s wait rewrites the box; the chain is not past the last valid height yet
    ok("the 'could not save, keep this page open' warning survives the 15 s rewrite (it was replaced, and a reload then forgot the hold)", first && /could not save this/.test(outText(w)) && /keep this page open/.test(outText(w)), { first, out: outText(w).slice(0, 160) });
  }

  console.log(`\n${fail ? fail + " FAILED" : "all passed"} (${pass} passed)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
