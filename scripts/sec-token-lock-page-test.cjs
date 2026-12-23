#!/usr/bin/env node
"use strict";
// Token Lock (public/token-lock.html), the WHOLE page: its own inline script runs in a vm with the
// real public/cluck-util.js, a small fake DOM, a fake wallet and scripted API/RPC answers, and is
// driven the way a person drives it — LOAD, CONNECT, tick the boxes, BUILD, SIGN, REVOKE, REBUILD.
//
// sec-token-lock-send-test.cjs lifts single functions; that is how a lock that threw on the page's
// second render (the immutable/no-metadata branch kept stale button rules), a wallet that never
// answers locking the page for good, and a rebuild for one token landing in another token's field
// all got past it. Every check here fails on the page before the fix that made it pass.
//
// No network, no server, no port. Usage: node scripts/sec-token-lock-page-test.cjs
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "public", "token-lock.html"), "utf8");
const util = fs.readFileSync(path.join(ROOT, "public", "cluck-util.js"), "utf8");
const pageSrc = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("function render(){"));
if (!pageSrc) { console.error("could not find token-lock.html's inline script"); process.exit(1); }

let pass = 0, fail = 0;
const ok = (name, cond, info) => { if (cond) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (info !== undefined ? "\n      " + JSON.stringify(info).slice(0, 600) : "")); } };
const text = (h) => String(h || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

function makePage(opts = {}) {
  const ids = {}, loose = [], errors = [], fetchLog = [], pending = [];
  function El(id, owner, tag, attrs) {
    attrs = attrs || "";
    const a = {}, cls = new Set(((attrs.match(/class="([^"]*)"/) || [, ""])[1]).split(/\s+/).filter(Boolean));
    const e = {
      id, owner, tag, disabled: /\sdisabled(\s|=|$)/.test(" " + attrs), hidden: /\shidden(\s|=|$)/.test(" " + attrs),
      textContent: "", value: (attrs.match(/\svalue="([^"]*)"/) || [, ""])[1], checked: /\schecked(\s|=|$)/.test(" " + attrs),
      dataset: {}, listeners: {}, _html: "", style: {},
      dataT: (attrs.match(/data-t="([^"]*)"/) || [])[1],
      className: [...cls].join(" "),
      classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => ((on === undefined ? !cls.has(c) : on) ? cls.add(c) : cls.delete(c)) },
      setAttribute(k, v) { a[k] = String(v); }, getAttribute(k) { return k in a ? a[k] : null; }, removeAttribute(k) { delete a[k]; },
      addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); },
      dispatch(t) { (this.listeners[t] || []).forEach((f) => f({ preventDefault() {} })); },
      // A browser fires no click on a disabled button; aria-disabled does not stop it.
      click() { if (this.disabled) return "ignored"; this.dispatch("click"); return "fired"; },
      focus() {}, scrollIntoView() {}, querySelector: () => null, querySelectorAll: () => [],
      get innerHTML() { return this._html; },
      set innerHTML(s) { this._html = String(s); reparent(this, this._html); },
      insertAdjacentHTML(_, s) { this._html += s; reparent(this, this._html); },
    };
    return e;
  }
  function removeOwned(owner) {
    for (const k of Object.keys(ids)) if (ids[k].owner === owner) { const c = ids[k]; delete ids[k]; removeOwned(c); }
    for (let i = loose.length - 1; i >= 0; i--) if (loose[i].owner === owner) loose.splice(i, 1);
  }
  function reparent(owner, s) {
    removeOwned(owner);
    const re = /<(\w+)([^>]*)>/g; let m;
    while ((m = re.exec(s))) {
      const attrs = m[2], idm = attrs.match(/\bid="([^"]*)"/);
      const el = El(idm ? idm[1] : null, owner, m[1], attrs);
      if (m[1] === "button") { const end = s.indexOf("</button>", m.index); el.textContent = text(s.slice(m.index + m[0].length, end)); }
      if (idm) ids[idm[1]] = el; else if (/class="[^"]*\b(rvx|cx)\b/.test(attrs)) loose.push(el);
    }
  }
  ["mint", "load", "connect", "disconnect", "walletLine", "state", "plan", "out"].forEach((id) => { ids[id] = El(id, null, "x", id === "disconnect" ? "hidden" : ""); });
  const document = {
    getElementById: (id) => ids[id] || null,
    querySelector: (sel) => { const m = sel.match(/^\.rvx\[data-t="(\d)"\]$/); if (!m) return null; return loose.find((e) => /\brvx\b/.test(e.className) && e.dataT === m[1]) || null; },
    querySelectorAll: (sel) => (sel === ".cx" ? loose.filter((e) => /\bcx\b/.test(e.className)) : []),
    addEventListener() {}, body: El("body", null, "body", ""), createElement: () => El(null, null, "div", ""),
  };
  const routes = opts.routes || {};
  function fetch(url, init) {
    const p = String(url).split("?")[0];
    let body = null; try { body = init && init.body ? JSON.parse(init.body) : null; } catch (_) {}
    fetchLog.push({ p, method: body && body.method, mint: body && body.mint });
    const key = p === "/api/helius-rpc" ? "rpc:" + (body && body.method) : p;
    const h = routes[key];
    if (h === "manual") return new Promise((res, rej) => pending.push({ key, body, res: (v) => res({ status: 200, ok: true, json: async () => v }), rej }));
    if (typeof h === "function") return Promise.resolve(h(body)).then((v) => ({ status: 200, ok: true, json: async () => v }));
    return Promise.reject(new Error("no route " + key));
  }
  const signed = () => ({ recentBlockhash: "BH", signatures: [{ signature: new Uint8Array(64).fill(7) }], serialize: () => Uint8Array.of(1, 2, 3) });
  const walletAsks = [];
  const provider = {
    signTransaction: (tx) => {
      if (opts.walletManual) return new Promise((res, rej) => walletAsks.push({ res: () => res(signed()), rej }));
      walletAsks.push(1); return Promise.resolve(signed());
    },
  };
  const ctx = {
    document, fetch, Promise, Error, TypeError, JSON, isFinite, Math, Array, Number, String, Uint8Array, Object, Date, RegExp,
    URLSearchParams, encodeURIComponent, decodeURIComponent, console,
    setTimeout: (fn) => { setImmediate(fn); return 0; }, clearTimeout() {},
    location: { search: "", pathname: "/token-lock" },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"), atob: (x) => Buffer.from(x, "base64").toString("binary"),
    solanaWeb3: { Transaction: { from: () => ({ tx: 1 }) } },
    CluckWallet: { connect: async () => ({ provider, pubkey: "AUTH", name: "Fake" }), disconnect: () => {}, asTransaction: (x) => x, b58encode: () => "LOCALSIG111" },
  };
  ctx.globalThis = ctx; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(util, ctx);
  // The accessible page also calls the shared screen-reader helpers; their DOM work is not under test.
  for (const k of ["announce", "focusAfter", "watchStatus", "liveRegion", "fieldError", "clearFieldError"]) if (ctx.CluckUtil && typeof ctx.CluckUtil[k] === "function") ctx.CluckUtil[k] = () => {};
  const peek = "\n  this.__peek = function(){ return { sending: typeof sending === 'undefined' ? undefined : sending }; };\n";
  const at = pageSrc.lastIndexOf("})();");
  vm.runInContext(pageSrc.slice(0, at) + peek + pageSrc.slice(at), ctx);
  const flush = async (n = 80) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
  // A click whose handler throws is how the page locks: record it instead of crashing the test.
  const click = (id) => { const el = ids[id]; if (!el) return "missing"; try { return el.click(); } catch (e) { errors.push(id + ": " + e.message); return "threw"; } };
  const tick = (el) => { el.checked = true; try { el.dispatch("change"); } catch (e) { errors.push("change: " + e.message); } };
  return { $: (id) => ids[id] || null, loose, document, ctx, peek: () => ctx.__peek(), flush, click, tick, fetchLog, pending, errors, walletAsks };
}

const off = (b) => !!b && (b.disabled === true || b.getAttribute("aria-disabled") === "true");
const tok = (mint, { mutable = true, md = true, mintAuth = "AUTH", freezeAuth = "AUTH", uri, slot = 1000 } = {}) => ({
  ok: true, mint, contextSlot: slot,
  metadata: md ? { name: "N-" + mint, symbol: "S", isMutable: mutable, updateAuthority: "AUTH", creators: null, uri: uri || "https://x/" + mint } : null,
  authorities: { mintAuthority: mintAuth, freezeAuthority: freezeAuth, defaultAccountStateFrozen: false },
});
// `current` is what the prepare route read from the chain; by default the token as tok() shows it.
const PLAN = (irreversible, mint, current) => {
  const cur = current || tok(mint).metadata;
  return {
    ok: true, irreversible, current: cur, unsignedBase64: "AAAA", blockhash: "BH", lastValidBlockHeight: 1000,
    // As the server builds it: a LOCK keeps the URI it read (to === from); an UPDATE changes it.
    changes: { uri: irreversible ? { changed: false, from: cur.uri, to: cur.uri } : { changed: true, from: cur.uri, to: "https://new" } },
    preserved: { name: cur.name, symbol: cur.symbol, sellerFeeBasisPoints: 0, updateAuthority: "AUTH", creators: null },
  };
};
const REVOKE_PLAN = { ok: true, unsignedBase64: "AAAA", label: "Mint authority", consequence: "No more can be minted.", blockhash: "BH", lastValidBlockHeight: 1000 };
const CONFIRMED = () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: [{ confirmationStatus: "confirmed", err: null }] } });
function routes(state, extra) {
  return Object.assign({
    "/api/token-metadata/read": () => state.token,
    "/api/token-metadata/prepare": (b) => PLAN(!!(b && b.makeImmutable), b && b.mint, state.token && state.token.metadata),
    "/api/token-authority/prepare": () => REVOKE_PLAN,
    "rpc:sendTransaction": () => ({ jsonrpc: "2.0", id: 1, result: "NODESIG" }),
    "rpc:getSignatureStatuses": CONFIRMED,
  }, extra || {});
}
const sentAfter = (P, n) => P.fetchLog.slice(n).filter((f) => f.method === "sendTransaction").length;
const box = (P, t) => P.document.querySelector('.rvx[data-t="' + t + '"]');
async function loadAndConnect(P, mint) { P.$("mint").value = mint; P.click("load"); await P.flush(); P.click("connect"); await P.flush(); }

(async () => {
  console.log("\nToken Lock page — LOCK, then re-load, then REVOKE (the page's own order) never jams\n");
  for (const variant of ["immutable", "no-metadata"]) {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINT");
    P.loose.filter((e) => /\bcx\b/.test(e.className)).forEach((b) => P.tick(b));
    P.click("doLock"); await P.flush();
    P.click("sign"); await P.flush(200);
    ok(`[${variant}] LOCK confirms`, /CONFIRMED/.test(P.$("sign").textContent) || /confirm/i.test(text(P.$("out").innerHTML)), { out: text(P.$("out").innerHTML).slice(0, 100) });
    state.token = variant === "immutable" ? tok("MINT", { mutable: false }) : tok("MINT", { md: false });
    P.click("load"); await P.flush();
    P.tick(box(P, 0));
    const n = P.fetchLog.length;
    const r = P.click("rv0"); await P.flush(200);
    ok(`[${variant}] REVOKE after the re-load runs: nothing throws (a stale BUILD-button rule threw and left the page locked for good)`, P.errors.length === 0 && r === "fired", { errors: P.errors, click: r });
    ok(`[${variant}] …it builds, sends and confirms the revocation`, P.fetchLog.slice(n).some((f) => f.p === "/api/token-authority/prepare") && sentAfter(P, n) === 1 && P.$("rv0").textContent === "REVOKED",
      { reqs: P.fetchLog.slice(n).map((f) => f.p + (f.method ? ":" + f.method : "")), label: P.$("rv0").textContent });
    ok(`[${variant}] …and the page is not left "sending"`, P.peek().sending === false && !off(P.$("load")), { sending: P.peek().sending, load: off(P.$("load")) });
  }

  console.log("\nToken Lock page — a wallet that never answers does not lock the page\n");
  {
    const state = { token: tok("MINTA") };
    const P = makePage({ routes: routes(state), walletManual: true });
    await loadAndConnect(P, "MINTA");
    P.tick(box(P, 0));
    P.click("rv0"); await P.flush();
    ok("REVOKE asks the wallet and turns the other signing controls off", P.walletAsks.length === 1 && off(P.$("rv1")) && off(P.$("doUpdate")), { asks: P.walletAsks.length, rv1: off(P.$("rv1")) });
    ok("…but LOAD stays usable while nothing has been signed (it was off, and a wallet that never answers locked the page)", !off(P.$("load")));
    state.token = tok("MINTB");
    P.$("mint").value = "MINTB";
    const n = P.fetchLog.length;
    P.click("load"); await P.flush();
    ok("…LOAD reads the token and abandons the stuck flow", P.fetchLog.slice(n).some((f) => f.p === "/api/token-metadata/read") && P.peek().sending === false, { reqs: P.fetchLog.slice(n).map((f) => f.p), sending: P.peek().sending });
    P.tick(box(P, 0));
    ok("…the new token's REVOKE is available", !off(P.$("rv0")));
    const n2 = P.fetchLog.length;
    P.walletAsks[0].res(); await P.flush(200);   // the old wallet prompt answers late
    ok("a signature the wallet returns after LOAD abandoned the flow is never sent", sentAfter(P, n2) === 0, P.fetchLog.slice(n2).map((f) => f.p + ":" + f.method));
    ok("…and nothing on the new token's page changes", P.$("out").innerHTML === "" && P.$("rv0").textContent !== "REVOKED" && !off(P.$("rv0")), { out: P.$("out").innerHTML, rv0: P.$("rv0").textContent });
  }
  {
    const state = { token: tok("MINTA") };
    const P = makePage({ routes: routes(state, { "rpc:sendTransaction": "manual" }) });
    await loadAndConnect(P, "MINTA");
    P.tick(box(P, 0));
    P.click("rv0"); await P.flush();
    ok("once the signed revocation is handed to the network, LOAD turns off (re-loading would wipe the card with its signature link)", P.pending.length === 1 && off(P.$("load")), { pending: P.pending.length, load: off(P.$("load")) });
    P.$("load").dispatch("click"); await P.flush();
    ok("…and a LOAD forced through does nothing", P.fetchLog.filter((f) => f.p === "/api/token-metadata/read").length === 1 && P.peek().sending === true);
    P.pending.shift().res({ jsonrpc: "2.0", id: 1, result: "NODESIG" }); await P.flush(200);
    ok("…until it confirms", P.$("rv0").textContent === "REVOKED" && !off(P.$("load")) && P.peek().sending === false);
  }

  console.log("\nToken Lock page — REBUILD JSON\n");
  {
    const state = { token: tok("MINTA") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/rebuild-json": "manual" }) });
    P.$("mint").value = "MINTA"; P.click("load"); await P.flush();
    P.click("rebuild"); await P.flush();
    const forMint = P.pending[0] && P.pending[0].body && P.pending[0].body.mint;
    state.token = tok("MINTB"); P.$("mint").value = "MINTB";
    P.click("load"); await P.flush();
    P.pending.shift().res({ ok: true, newUri: "https://arweave.net/JSON_OF_A", method: "arweave-mirror", newImage: "i", previousImage: "p", steps: [] });
    await P.flush();
    ok("a rebuild for token A that finishes after LOAD of token B does not land in B's URI field", forMint === "MINTA" && P.$("newUri").value !== "https://arweave.net/JSON_OF_A", { forMint, newUri: P.$("newUri").value });
    ok("…and B's REBUILD is usable", !off(P.$("rebuild")) && !/REBUILDING/.test(P.$("rebuild").textContent), { off: off(P.$("rebuild")), label: P.$("rebuild").textContent });
  }
  {
    const state = { token: tok("MINTA") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/rebuild-json": "manual" }) });
    await loadAndConnect(P, "MINTA");
    P.click("rebuild"); await P.flush();
    ok("while a rebuild runs, BUILD UPDATE and BUILD LOCK wait (a plan built now is replaced by the rebuild's card)", off(P.$("doUpdate")) && off(P.$("doLock")), { upd: off(P.$("doUpdate")), lock: off(P.$("doLock")) });
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();   // re-renders: a new REBUILD button
    P.pending.shift().res({ ok: true, newUri: "https://arweave.net/NEW", method: "arweave-mirror", newImage: "i", previousImage: "p", steps: [] });
    await P.flush();
    ok("the REBUILD button on screen comes back when it finishes, even after a re-render (only the replaced one did)", !off(P.$("rebuild")) && !/REBUILDING/.test(P.$("rebuild").textContent), { off: off(P.$("rebuild")), label: P.$("rebuild").textContent });
    ok("…its URI lands in the field, and BUILD UPDATE is back", P.$("newUri").value === "https://arweave.net/NEW" && !off(P.$("doUpdate")), { newUri: P.$("newUri").value, upd: off(P.$("doUpdate")) });
  }

  console.log("\nToken Lock page — a confirmed change is not offered again before a re-load\n");
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush(200);
    ok("REVOKE MINT confirms", P.$("rv0").textContent === "REVOKED");
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();
    P.tick(box(P, 0));
    const n = P.fetchLog.length;
    ok("after a reconnect (which re-renders from the stale read) REVOKE MINT stays done", off(P.$("rv0")) && P.$("rv0").textContent === "REVOKED", { off: off(P.$("rv0")), label: P.$("rv0").textContent });
    P.$("rv0").dispatch("click"); await P.flush(100);
    ok("…and pressing it anyway builds nothing (the confirmed card would be overwritten by the refusal)", !P.fetchLog.slice(n).some((f) => f.p === "/api/token-authority/prepare") && /REVOKED|revoked/.test(text(P.$("out").innerHTML)), { reqs: P.fetchLog.slice(n).map((f) => f.p), out: text(P.$("out").innerHTML).slice(0, 80) });
    ok("…while REVOKE FREEZE is still available", (P.tick(box(P, 1)), !off(P.$("rv1"))));
    state.token = tok("MINT", { mintAuth: null });
    P.click("load"); await P.flush();
    ok("LOAD reads the new state and the done mark goes", !P.$("rv0") || P.$("rv0").textContent !== "REVOKED");
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINT");
    P.$("newUri").value = "https://new";
    P.click("doUpdate"); await P.flush();
    P.click("sign"); await P.flush(200);
    ok("BUILD UPDATE → SIGN confirms", /CONFIRMED/.test(P.$("sign").textContent), { sign: P.$("sign").textContent });
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();
    ok("after a reconnect BUILD UPDATE / BUILD LOCK wait for a re-load (the page still shows the old URI)", off(P.$("doUpdate")) && off(P.$("doLock")), { upd: off(P.$("doUpdate")), lock: off(P.$("doLock")) });
    P.click("load"); await P.flush();
    ok("…and come back after LOAD", !off(P.$("doUpdate")));
  }

  console.log("\nToken Lock page — a plan built for a replaced token is dropped\n");
  {
    const state = { token: tok("MINTA") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/prepare": "manual" }) });
    await loadAndConnect(P, "MINTA");
    P.$("newUri").value = "https://new";
    P.click("doUpdate"); await P.flush();
    state.token = tok("MINTB"); P.$("mint").value = "MINTB";
    P.click("load"); await P.flush();
    P.pending.shift().res(PLAN(false, "MINTA")); await P.flush();
    ok("BUILD UPDATE for token A, then LOAD token B: A's plan and SIGN button never appear on B's page", !P.$("sign") && !/WHAT THIS TRANSACTION DOES/.test(P.$("plan").innerHTML), { plan: text(P.$("plan").innerHTML).slice(0, 80) });
  }

  console.log("\nToken Lock page — LOAD replaces the view only with its own, fresh read\n");
  {
    const state = { token: tok("MINTA") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/read": "manual" }) });
    P.$("mint").value = "MINTA"; P.click("load"); await P.flush();
    P.$("mint").value = "MINTB"; P.click("load"); await P.flush();
    const [ra, rb] = P.pending.splice(0);
    rb.res(tok("MINTB")); await P.flush();
    ra.res(tok("MINTA")); await P.flush();   // the older, slower read answers last
    P.click("connect"); await P.flush();
    P.tick(box(P, 0));
    const n = P.fetchLog.length;
    P.click("rv0"); await P.flush(200);
    const built = P.fetchLog.slice(n).filter((f) => f.p === "/api/token-authority/prepare").map((f) => f.mint);
    ok("an older LOAD's read that answers last is dropped: the page shows, and REVOKE acts on, the token typed last", /N-MINTB/.test(P.$("state").innerHTML) && !/N-MINTA/.test(P.$("state").innerHTML) && built.join() === "MINTB",
      { built, shows: text(P.$("state").innerHTML).slice(0, 80) });
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/read": "manual" }) });
    P.$("mint").value = "MINT"; P.click("load"); await P.flush();
    P.pending.shift().res(state.token); await P.flush();
    P.click("connect"); await P.flush();
    P.click("load"); await P.flush();   // re-reading
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();
    ok("while a re-read is in flight, a reconnect draws no controls from the read being replaced", !P.$("rv0") && !P.$("doLock") && !P.$("doUpdate") && !P.$("rebuild") && /Reading/.test(P.$("state").innerHTML),
      { rv0: !!P.$("rv0"), state: text(P.$("state").innerHTML).slice(0, 60) });
  }
  {
    const state = { token: tok("MINT") };
    let readFails = false, sends = 0, height = 10;
    const P = makePage({ routes: routes(state, {
      "/api/token-metadata/read": (b) => (readFails ? { ok: false, error: "rpc busy" } : state.token),
      "rpc:sendTransaction": () => { sends++; throw new TypeError("Failed to fetch"); },   // no clear answer
      "rpc:getSignatureStatuses": () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: [null] } }),
      "rpc:getEpochInfo": () => ({ jsonrpc: "2.0", id: 1, result: { blockHeight: height, absoluteSlot: 50 } }),
    }) });
    let clock = 1e12; P.ctx.Date = { now: () => clock }; P.ctx.setTimeout = (fn) => { clock += 3000; setImmediate(fn); return 0; };
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush(600);
    ok("a REVOKE with no clear answer holds the page", /IT MAY HAVE LANDED/.test(P.$("out").innerHTML), { out: text(P.$("out").innerHTML).slice(0, 100) });
    readFails = true;
    P.click("load"); await P.flush();
    ok("…a LOAD whose read FAILS keeps the hold and the card with the signature link", /rpc busy/.test(P.$("state").innerHTML) && /IT MAY HAVE LANDED/.test(P.$("out").innerHTML), { out: text(P.$("out").innerHTML).slice(0, 80) });
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();
    const n = P.fetchLog.length;
    if (P.$("rv0")) { P.tick(box(P, 0)); P.click("rv0"); await P.flush(200); }
    ok("…and a reconnect does not re-offer REVOKE from the stale read (it drew the old card, hold lifted, and sent it again)", (!P.$("rv0") || off(P.$("rv0"))) && sentAfter(P, n) === 0, { rv0: !!P.$("rv0"), sends: sentAfter(P, n) });
    readFails = false;
    P.click("load"); await P.flush();
    ok("…a LOAD whose read arrives while the transaction can still land (height 10 ≤ last valid 1000) keeps the hold and its signature (any read used to lift it)",
      /IT MAY HAVE LANDED/.test(P.$("out").innerHTML) && /LOCALSIG111/.test(P.$("out").innerHTML) && /Not settled yet/.test((P.$("heldNote") ? P.$("heldNote").innerHTML : "")) && /N-MINT/.test(P.$("state").innerHTML) && (!P.$("rv0") || off(P.$("rv0"))),
      { out: text(P.$("out").innerHTML).slice(0, 100), note: text((P.$("heldNote") ? P.$("heldNote").innerHTML : "")).slice(0, 100), rv0: !!P.$("rv0") && off(P.$("rv0")) });
    state.token = tok("MINTB"); P.$("mint").value = "MINTB";
    P.click("load"); await P.flush();
    ok("…a LOAD of ANOTHER token keeps the hold and the held card, and says which token it is for", /LOCALSIG111/.test(P.$("out").innerHTML) && /another token/.test((P.$("heldNote") ? P.$("heldNote").innerHTML : "")) && /N-MINTB/.test(P.$("state").innerHTML) && off(P.$("rv0")),
      { out: text(P.$("out").innerHTML).slice(0, 200) });
    height = 1001; state.token = tok("MINTB");
    P.click("load"); await P.flush();
    ok("…even once that transaction can no longer land, a read of another token is not evidence", /LOCALSIG111/.test(P.$("out").innerHTML) && off(P.$("rv0")));
    state.token = tok("MINT", { mintAuth: null }); P.$("mint").value = "MINT";
    P.click("load"); await P.flush();
    ok("…a LOAD of the held token once the chain is past its last valid height releases the hold, says why, and shows the fresh read",
      !/IT MAY HAVE LANDED/.test(P.$("out").innerHTML) && /can no longer land/.test(P.$("out").innerHTML) && /N-MINT/.test(P.$("state").innerHTML), { out: text(P.$("out").innerHTML).slice(0, 80) });
  }
  {
    const state = { token: tok("MINT") };
    let status = null;
    const P = makePage({ routes: routes(state, {
      "rpc:sendTransaction": () => { throw new TypeError("Failed to fetch"); },
      "rpc:getSignatureStatuses": () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: [status] } }),
      "rpc:getEpochInfo": () => ({ jsonrpc: "2.0", id: 1, result: { blockHeight: 10, absoluteSlot: 40 } }),
    }) });
    let clock = 1e12; P.ctx.Date = { now: () => clock }; P.ctx.setTimeout = (fn) => { clock += 3000; setImmediate(fn); return 0; };
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush(600);
    status = { confirmationStatus: "confirmed", err: null }; state.token = tok("MINT", { mintAuth: null });
    P.click("load"); await P.flush();
    ok("a hold whose transaction the chain now shows as confirmed is released by LOAD, and the read shows it landed",
      !/IT MAY HAVE LANDED/.test(P.$("out").innerHTML) && /landed/.test(P.$("out").innerHTML) && /revoked/.test(P.$("state").innerHTML), { out: text(P.$("out").innerHTML).slice(0, 80) });
  }

  console.log("\nToken Lock page — a revoke that confirms after a re-render marks the button on screen\n");
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state, { "rpc:sendTransaction": "manual" }) });
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush();
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();   // re-render mid-send
    P.tick(box(P, 0));
    P.pending.shift().res({ jsonrpc: "2.0", id: 1, result: "NODESIG" }); await P.flush(200);
    ok("the REVOKE button on screen reads REVOKED and is off (it looked live; only the replaced one was marked)", P.$("rv0").textContent === "REVOKED" && off(P.$("rv0")), { label: P.$("rv0").textContent, off: off(P.$("rv0")) });
  }

  console.log("\nToken Lock page — a BUILD never lands on another plan's card, and SIGN signs the plan it was drawn with\n");
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/prepare": "manual" }) });
    await loadAndConnect(P, "MINT");
    P.loose.filter((e) => /\bcx\b/.test(e.className)).forEach((b) => P.tick(b));
    P.$("newUri").value = "https://new";
    P.click("doUpdate"); await P.flush();
    const r = P.click("doLock"); await P.flush();
    ok("while BUILD UPDATE is building, BUILD LOCK is off and pressing it builds nothing (two builds answering out of order signed the LOCK under the update's card)",
      off(P.$("doLock")) && r === "ignored" && P.pending.length === 1, { lock: off(P.$("doLock")), click: r, pending: P.pending.length });
    P.$("doLock").dispatch("click"); await P.flush();
    ok("…and a BUILD LOCK forced through is refused too", P.pending.length === 1);
    P.pending.shift().res(PLAN(false, "MINT")); await P.flush();
    ok("the update's card is REVERSIBLE and names the mint", /REVERSIBLE/.test(P.$("plan").innerHTML) && /MINT/.test(text(P.$("plan").innerHTML)), { plan: text(P.$("plan").innerHTML).slice(0, 120) });
    P.click("sign"); await P.flush();
    const refresh = P.pending[0] && P.pending[0].body;
    P.$("doLock").dispatch("click"); await P.flush();
    ok("SIGN refreshes the plan its card shows (makeImmutable false), and a BUILD forced during the refresh is refused", refresh && refresh.makeImmutable === false && P.pending.length === 1, { refresh, pending: P.pending.length });
    P.pending.shift().res(PLAN(false, "MINT")); await P.flush(200);
    ok("…the wallet is asked once and the update confirms", P.walletAsks.length === 1 && /CONFIRMED/.test(P.$("sign").textContent), { asks: P.walletAsks.length, sign: P.$("sign").textContent });
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINT");
    P.$("newUri").value = "https://new";
    P.click("doUpdate"); await P.flush();
    P.click("sign"); await P.flush(200);
    ok("an UPDATE confirms", /CONFIRMED/.test(P.$("sign").textContent));
    ok("…then REBUILD is off (its card says 'still reversible', and it spent an upload on a finished change)", off(P.$("rebuild")));
    P.$("rebuild").dispatch("click"); await P.flush();
    ok("…and a REBUILD forced through uploads nothing", !P.fetchLog.some((f) => f.p === "/api/token-metadata/rebuild-json"));
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/rebuild-json": "manual", "/api/token-metadata/prepare": "manual" }) });
    await loadAndConnect(P, "MINT");
    P.$("newUri").value = "https://new";
    P.click("doUpdate"); await P.flush();
    P.click("rebuild"); await P.flush();
    const build = P.pending.find((x) => x.key === "/api/token-metadata/prepare");
    build.res(PLAN(false, "MINT")); await P.flush();
    ok("a BUILD that answers while a REBUILD runs is dropped — no SIGN is drawn (it drew a live-looking SIGN that did nothing)", !P.$("sign") || off(P.$("sign")), { sign: !!P.$("sign"), off: !!P.$("sign") && off(P.$("sign")) });
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINT");
    P.loose.filter((e) => /\bcx\b/.test(e.className)).forEach((b) => P.tick(b));
    P.click("doLock"); await P.flush();
    ok("BUILD LOCK draws the IRREVERSIBLE card", /IRREVERSIBLE/.test(P.$("plan").innerHTML) && !!P.$("sign"));
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();
    ok("a wallet change clears that plan and its SIGN (the Step 2 boxes are cleared, the LOCK stayed one click away)", P.$("plan").innerHTML === "" && !P.$("sign"), { plan: text(P.$("plan").innerHTML).slice(0, 60) });
  }

  console.log("\nToken Lock page — the mint box and the loaded token must match before anything is signed\n");
  {
    const state = { token: tok("MINTA") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINTA");
    ok("ON-CHAIN NOW shows the loaded mint (only name and symbol were shown)", /MINTA/.test(text(P.$("state").innerHTML).replace(/N-MINTA/g, "")));
    P.tick(box(P, 0));
    ok("REVOKE is live for the loaded token", !off(P.$("rv0")));
    P.$("mint").value = "MINTB"; P.$("mint").dispatch("input");
    const n = P.fetchLog.length;
    ok("typing another mint without LOAD turns REVOKE and BUILD off and says why", off(P.$("rv0")) && off(P.$("doUpdate")) && P.$("mintNote") && P.$("mintNote").hidden === false, { rv0: off(P.$("rv0")), note: P.$("mintNote") && P.$("mintNote").hidden });
    P.$("rv0").dispatch("click"); await P.flush(100);
    ok("…and a REVOKE forced through builds nothing for the old token", !P.fetchLog.slice(n).some((f) => f.p === "/api/token-authority/prepare"));
    P.$("mint").value = "MINTA"; P.$("mint").dispatch("input");
    ok("…putting the loaded mint back turns REVOKE back on", !off(P.$("rv0")) && P.$("mintNote").hidden === true);
  }

  console.log("\nToken Lock page — the signature is on screen as soon as the send is handed over\n");
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state, { "rpc:sendTransaction": "manual" }) });
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush();
    ok("while sendTransaction has not answered, #out already shows the wallet's signature (a send that never answers left nothing on screen)", P.pending.length === 1 && /LOCALSIG111/.test(P.$("out").innerHTML), { out: text(P.$("out").innerHTML).slice(0, 80) });
  }

  console.log("\nToken Lock page — a hold is lifted only by evidence the read reflects\n");
  for (const [name, status, expectHeld] of [
    ["an error seen only at 'processed' (a fork that can still be replaced)", { confirmationStatus: "processed", err: { InstructionError: [0, "x"] } }, true],
    ["'processed' with no error", { confirmationStatus: "processed", err: null }, true],
    ["'confirmed' with an error (landed and failed)", { confirmationStatus: "confirmed", err: { InstructionError: [0, "x"] } }, false],
  ]) {
    const state = { token: tok("MINT") };
    let st = null;
    const P = makePage({ routes: routes(state, {
      "rpc:sendTransaction": () => { throw new TypeError("Failed to fetch"); },
      "rpc:getSignatureStatuses": () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 300 }, value: [st] } }),
      "rpc:getEpochInfo": () => ({ jsonrpc: "2.0", id: 1, result: { blockHeight: 10, absoluteSlot: 40 } }),
    }) });
    let clock = 1e12; P.ctx.Date = { now: () => clock }; P.ctx.setTimeout = (fn) => { clock += 3000; setImmediate(fn); return 0; };
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush(600);
    st = status;
    P.click("load"); await P.flush();
    ok(`${name}: hold ${expectHeld ? "KEPT" : "lifted"}`, /IT MAY HAVE LANDED/.test(P.$("out").innerHTML) === expectHeld, { out: text(P.$("out").innerHTML).slice(0, 80) });
  }
  {
    const state = { token: tok("MINT") };
    let st = null;
    const P = makePage({ routes: routes(state, {
      "/api/token-metadata/read": () => state.token,
      "rpc:sendTransaction": () => { throw new TypeError("Failed to fetch"); },
      "rpc:getSignatureStatuses": () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 5000 }, value: [st] } }),
      "rpc:getEpochInfo": () => ({ jsonrpc: "2.0", id: 1, result: { blockHeight: 10, absoluteSlot: 40 } }),
    }) });
    let clock = 1e12; P.ctx.Date = { now: () => clock }; P.ctx.setTimeout = (fn) => { clock += 3000; setImmediate(fn); return 0; };
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush(600);
    st = { confirmationStatus: "confirmed", err: null };
    state.token = tok("MINT", { slot: 4000 });   // a lagging read: from before the slot the status was seen at
    const n = P.fetchLog.length;
    P.click("load"); await P.flush();
    const readReq = P.fetchLog.slice(n).find((f) => f.p === "/api/token-metadata/read");
    ok("the read after the evidence asks for a slot at or after it (minSlot)", !!readReq, P.fetchLog.slice(n).map((f) => f.p));
    ok("…a read from an older slot does not lift the hold (a lagging read re-offered REVOKE, and a second one went out)", /IT MAY HAVE LANDED/.test(P.$("out").innerHTML) && off(P.$("rv0")), { out: text(P.$("out").innerHTML).slice(0, 80) });
    state.token = tok("MINT", { slot: 5001, mintAuth: null });
    P.click("load"); await P.flush();
    ok("…a read from after it does", !/IT MAY HAVE LANDED/.test(P.$("out").innerHTML) && /landed/.test(P.$("out").innerHTML));
  }

  {
    const state = { token: tok("MINT") };
    let st = null, refusals = 0;
    const P = makePage({ routes: routes(state, {
      "/api/token-metadata/read": () => (st && refusals < 2 ? (refusals++, { ok: false, error: "Minimum context slot has not been reached" }) : tok("MINT", { slot: 5000, mintAuth: st ? null : "AUTH" })),
      "rpc:sendTransaction": () => { throw new TypeError("Failed to fetch"); },
      "rpc:getSignatureStatuses": () => ({ jsonrpc: "2.0", id: 1, result: { context: { slot: 5000 }, value: [st] } }),
    }) });
    let clock = 1e12; P.ctx.Date = { now: () => clock }; P.ctx.setTimeout = (fn) => { clock += 3000; setImmediate(fn); return 0; };
    await loadAndConnect(P, "MINT");
    P.tick(box(P, 0)); P.click("rv0"); await P.flush(600);
    st = { confirmationStatus: "confirmed", err: null };
    P.click("load"); await P.flush(200);
    ok("a pinned read refused by a node still behind the evidence is asked again, then lifts the hold", refusals === 2 && !/IT MAY HAVE LANDED/.test(P.$("out").innerHTML) && /landed/.test(P.$("out").innerHTML), { refusals, out: text(P.$("out").innerHTML).slice(0, 80) });
  }

  console.log("\nToken Lock page — a plan is signed only by the wallet it was built for, against what LOAD showed\n");
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state), walletManual: true });
    await loadAndConnect(P, "MINT");
    P.loose.filter((e) => /\bcx\b/.test(e.className)).forEach((b) => P.tick(b));
    P.click("doLock"); await P.flush();
    ok("the LOCK card names the URI it freezes (it said only 'unchanged — frozen as-is')", /https:\/\/x\/MINT/.test(text(P.$("plan").innerHTML)), { plan: text(P.$("plan").innerHTML).slice(0, 200) });
    P.tick(box(P, 0)); P.click("rv0"); await P.flush();   // a REVOKE is in the wallet
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();   // wallet change mid-flow
    P.walletAsks.shift().rej(Object.assign(new Error("User rejected the request."), { code: 4001 })); await P.flush(200);
    const n = P.walletAsks.length;
    ok("a wallet change while a REVOKE ran leaves the LOCK's SIGN off once the REVOKE ends (it came back live with the Step 2 boxes cleared)", !P.$("sign") || off(P.$("sign")), { sign: !!P.$("sign") && off(P.$("sign")) });
    ok("…and says why", !P.$("sign") || (P.$("planStale") && P.$("planStale").hidden === false));
    if (P.$("sign")) { P.$("sign").dispatch("click"); await P.flush(100); }
    ok("…and a SIGN forced through asks the wallet for nothing", P.walletAsks.length === n);
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINT");
    P.$("newUri").value = "https://new";
    P.click("doUpdate"); await P.flush();
    ok("an UPDATE plan's SIGN is live for the update authority", !off(P.$("sign")));
    P.ctx.CluckWallet.connect = async () => ({ provider: { signTransaction: async () => { throw new Error("should not be asked"); } }, pubkey: "OTHER", name: "Other" });
    P.click("disconnect"); await P.flush(); P.click("connect"); await P.flush();
    ok("connecting a wallet that is not the update authority leaves no live SIGN", !P.$("sign") || off(P.$("sign")));
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state) });
    await loadAndConnect(P, "MINT");
    P.loose.filter((e) => /\bcx\b/.test(e.className)).forEach((b) => P.tick(b));
    state.token = tok("MINT", { uri: "https://x/CHANGED-IN-ANOTHER-TAB" });   // the chain moved after LOAD
    P.click("doLock"); await P.flush();
    ok("a BUILD LOCK whose server read differs from what LOAD showed draws no plan and says so (it froze a URI the screen never showed)", !P.$("sign") && /changed on-chain since you loaded it/.test(text(P.$("plan").innerHTML)), { plan: text(P.$("plan").innerHTML).slice(0, 120) });
  }
  {
    const state = { token: tok("MINT") };
    const P = makePage({ routes: routes(state, { "/api/token-metadata/prepare": "manual" }) });
    await loadAndConnect(P, "MINT");
    P.$("newUri").value = "https://new";
    P.click("doUpdate"); await P.flush();
    P.tick(box(P, 0)); P.click("rv0"); await P.flush();
    ok("a REVOKE pressed while a BUILD runs leaves no 'Building…' card behind", !/Building/.test(P.$("plan").innerHTML), { plan: P.$("plan").innerHTML.slice(0, 60) });
  }

  console.log(`\n${fail ? fail + " FAILED" : "all passed"} (${pass} passed)`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
