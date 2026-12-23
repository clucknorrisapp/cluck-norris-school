#!/usr/bin/env node
"use strict";
// Send outcomes on the client: "refused" vs "may have landed" (security review round 3, R3-PX-01,
// R3-PX-02, R3-PX-05, and the sweep of every page that sends).
//
// The rule every send path now follows: a send provably did NOT happen only when the node or our
// proxy ANSWERED below HTTP 500 with an error (Solana refuses with 200; the proxy refuses a send with a
// 4xx/429 carrying data.notForwarded). Every 5xx — whatever its body says — every non-JSON body, every
// network error and every wallet error after the person approved MAY have landed, so a page keeps the
// signature (or says it has none), holds the button, and lets the chain decide.
//
//   · R3-PX-01 — CluckUtil.rpc tagged any JSON error `rpcError` whatever the status, so the route's
//     500 {"error":"fetch failed"} (its upstream fetch threw after the send may have left) reached the
//     Seeker signing seam as a refusal: "nothing landed, retry is safe".
//   · R3-PX-02 — Project Burn re-enabled Burn after any send failure.
//   · R3-PX-05 — a "dropped" proof must also see getBlockHeight > lastValidBlockHeight where the page
//     knows it (a lagging node answers isBlockhashValid false for a blockhash it never saw).
//   · Sweep — the Airdropper page and engine, the payout desks, CUNA lock-to-earn, the Buy Special
//     dashboard, Hub pay, the swap desk page, Firepit and the Seeker Hatchery.
//   · Round 5 — a THIRD outcome: the RPC node's own rate limit (Helius's 429, relayed by the route with
//     error.data.notAccepted + retryAfterSec) means NOT accepted — the SAME signed bytes are resent
//     after the wait, never re-signed; CluckUtil.sendOutcome keeps refused / notAccepted / ambiguous
//     apart. And Project Burn keeps its hold when the balance re-read comes back without a balance.
//
// Everything is lifted out of the shipped files and run against a scripted fake fetch / RPC: no
// browser, no network, no wallet, no transaction.
//
// Usage: node scripts/sec-send-outcome-test.cjs

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  let r = false, err = null;
  try { r = typeof cond === "function" ? cond() : cond; } catch (e) { err = e; }
  if (r) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (err ? "\n      threw: " + err.message : detail !== undefined ? "\n      " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : "")); }
};

// The source of `header`'s function (or call): from the header to its matching closing brace.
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
// A section that throws (on code from before the fix, a lifted function can be missing or call an RPC the
// script does not expect) is ONE failure, and the run goes on to the next section.
async function guard(fn) {
  try { await fn(); }
  catch (e) { fail++; console.log("  ✗ this section threw before finishing: " + ((e && e.message) || e)); }
}
const tick = () => new Promise((r) => setImmediate(r));
async function settle(pred, max) { for (let i = 0; i < (max || 400); i++) { if (pred()) return true; await tick(); } return pred(); }

// A Response-shaped answer for the fake fetch.
const resp = (status, body) => ({
  status, ok: status >= 200 && status < 300,
  json: async () => { if (typeof body === "string") throw new SyntaxError("Unexpected token < in JSON"); return body; },
});
// What the real proxy route answers (lib/helius-proxy-guard.js + server.js /api/helius-rpc).
const ANS = {
  nodeRefusal: () => resp(200, { jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Transaction simulation failed: Blockhash not found" } }),
  proxy429: () => resp(429, { error: { code: -32005, message: "Too many sends — try again in 20s.", data: { notForwarded: true, retryAfterSec: 20 } }, retryAfterSec: 20 }),
  route500: () => resp(500, { error: "fetch failed" }),                         // rpcFetch threw: the send may have left
  route502: () => resp(502, { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "upstream unavailable", data: { ambiguous: true } } }),
  tagged503: () => resp(503, { error: { code: -32005, message: "busy", data: { notForwarded: true, retryAfterSec: 5 } } }),
  html502: () => resp(502, "<html>Bad gateway</html>"),
  empty500: () => resp(500, {}),
  // Helius's own 429, as the route relays it (lib/helius-proxy-guard.js notAcceptedAnswer).
  helius429: (ra) => resp(429, { jsonrpc: "2.0", id: 1, error: { code: -32429, message: "The RPC node is rate-limiting transactions — this one was NOT accepted. Send the same signed transaction again in " + (ra || 1) + "s.", data: { notAccepted: true, retryAfterSec: ra || 1 } }, retryAfterSec: ra || 1 }),
  helius429raw: () => resp(429, { jsonrpc: "2.0", id: 1, error: { code: -32429, message: "rate limited" } }),   // an older server: Helius's body as it was
  tagged503na: () => resp(503, { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "upstream unavailable", data: { notAccepted: true, retryAfterSec: 1 } } }),
  tagged200na: () => resp(200, { jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Transaction simulation failed", data: { notAccepted: true, retryAfterSec: 1 } } }),
  ok: (result) => resp(200, { jsonrpc: "2.0", id: 1, result }),
};

// The real CluckUtil from public/cluck-util.js, over a fake fetch: answer(method, params) -> Response or throws.
function loadCluckUtil(answer) {
  const ctx = {
    fetch: async (url, init) => { const b = JSON.parse(init.body); return answer(b.method, b.params); },
    JSON, Math, Number, String, Error, Promise, isFinite, Object, Array, TypeError, SyntaxError,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read("public/cluck-util.js"), ctx);
  return ctx.CluckUtil;
}
const sendRefusedOf = (CU) => (CU && typeof CU.sendRefused === "function") ? CU.sendRefused : null;
const sigBytes = (n) => new Uint8Array(64).fill(n);
// A fake element with the attribute and class methods the accessible pages call: busy buttons are
// aria-disabled (they keep focus), progress bars carry aria-valuenow. A button is OFF when it is
// disabled OR aria-disabled; it LOOKS off when it is disabled, or aria-disabled with the theme's
// grey `ck-busy` class (theme.css only greys `button.ck-busy[aria-disabled="true"]`).
function fakeEl(props) {
  const attrs = {}, classes = new Set();
  return Object.assign({
    disabled: false, innerHTML: "", textContent: "", style: {},
    setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return k in attrs ? attrs[k] : null; }, removeAttribute(k) { delete attrs[k]; },
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => ((on === undefined ? !classes.has(c) : on) ? classes.add(c) : classes.delete(c)) },
  }, props);
}
const isOff = (b) => !!b && (b.disabled === true || (typeof b.getAttribute === "function" && b.getAttribute("aria-disabled") === "true"));
const looksOff = (b) => !!b && (b.disabled === true || (isOff(b) && b.classList.contains("ck-busy")));
const b58stub = (b) => "LOCALSIG" + b.length + "_" + b[0];

(async () => {
  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nCluckUtil.rpc — a 5xx is a transport failure, never a refusal (R3-PX-01)\n");
  await guard(async () => {
    async function thrown(answer, method) {
      const CU = loadCluckUtil(() => answer());
      try { await CU.rpc(method || "sendTransaction", ["AAAA", {}]); return { returned: true, CU }; }
      catch (e) { return { e, CU }; }
    }
    let r = await thrown(ANS.nodeRefusal);
    ok("a 200 JSON-RPC error (the node refused) → rpcError, status 200", r.e && r.e.rpcError === true && r.e.httpStatus === 200);
    ok("…and CluckUtil.sendRefused says refused", sendRefusedOf(r.CU) && sendRefusedOf(r.CU)(r.e) === true);
    r = await thrown(ANS.proxy429);
    ok("the proxy's 429 notForwarded on a send → rpcError + notForwarded + retryAfterSec (a real refusal keeps its retry)", r.e && r.e.rpcError === true && r.e.notForwarded === true && r.e.retryAfterSec === 20);
    r = await thrown(ANS.route500);
    ok("the route's 500 {\"error\":\"fetch failed\"} on a send → NOT rpcError (it was: the review's P1)", r.e && r.e.rpcError !== true, r.e && { rpcError: r.e.rpcError, httpStatus: r.e.httpStatus });
    ok("…tagged ambiguous, with its status", r.e && r.e.ambiguous === true && r.e.httpStatus === 500);
    ok("…and sendRefused says NOT refused", sendRefusedOf(r.CU) && sendRefusedOf(r.CU)(r.e) === false);
    r = await thrown(ANS.route502);
    ok("the route's 502 {data.ambiguous} → NOT rpcError, ambiguous", r.e && r.e.rpcError !== true && r.e.ambiguous === true);
    r = await thrown(ANS.tagged503);
    ok("a 503 tagged notForwarded on a SEND → neither rpcError nor notForwarded (the tag is never believed at 5xx)", r.e && r.e.rpcError !== true && r.e.notForwarded !== true);
    r = await thrown(ANS.tagged503, "getBalance");
    ok("…the same 503 on a READ keeps notForwarded + retryAfterSec (a busy read still waits, nothing to send twice)", r.e && r.e.notForwarded === true && r.e.retryAfterSec === 5 && r.e.rpcError !== true);
    r = await thrown(ANS.html502);
    ok("a non-JSON 502 → throws, not rpcError", r.e && r.e.rpcError !== true);
    r = await thrown(ANS.empty500);
    ok("a 500 with a JSON body and no error → THROWS (ambiguous), never returned as an empty result", r.e && r.e.ambiguous === true && r.e.rpcError !== true, r.returned ? "returned a result" : r.e && r.e.message);
    r = await thrown(() => { throw new TypeError("Failed to fetch"); });
    ok("a network error → throws untagged", r.e && r.e.rpcError !== true && /Failed to fetch/.test(r.e.message));
    const sr = sendRefusedOf(loadCluckUtil(ANS.nodeRefusal));
    ok("sendRefused refuses an OLD-style tag on a 5xx (an older cached copy tagged 5xx too)", sr && sr({ rpcError: true, httpStatus: 503 }) === false && sr({ rpcError: true, httpStatus: 429 }) === true && sr(new TypeError("x")) === false);
    const src = read("public/cluck-util.js");
    ok("cluck-util.js still names nothing from the wallet app (it ships in the education-only store bundles)", !/CluckWallet|CluckGate|CluckMWA|signTransaction|src\/seeker/.test(src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")));
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nCluckUtil — the THREE outcomes of a send: refused / notAccepted / ambiguous (round 5)\n");
  await guard(async () => {
    async function thrown(answer, method) {
      const CU = loadCluckUtil(() => answer());
      try { await CU.rpc(method || "sendTransaction", ["AAAA", {}]); return { returned: true, CU }; }
      catch (e) { return { e, CU }; }
    }
    const outcomeOf = (r) => (r.CU && typeof r.CU.sendOutcome === "function") ? r.CU.sendOutcome(r.e) : "(no CluckUtil.sendOutcome)";
    let r = await thrown(() => ANS.helius429(1));
    ok("Helius's 429 relayed with data.notAccepted → e.notAccepted, retryAfterSec 1, httpStatus 429 (never notForwarded)",
      r.e && r.e.notAccepted === true && r.e.retryAfterSec === 1 && r.e.httpStatus === 429 && r.e.notForwarded !== true, r.e && { notAccepted: r.e.notAccepted, ra: r.e.retryAfterSec, st: r.e.httpStatus });
    ok("…sendOutcome says 'notAccepted' — resend the same bytes", outcomeOf(r) === "notAccepted", outcomeOf(r));
    ok("…and sendRefused is true (it did not land — a page that does not resend may say 'not sent')", sendRefusedOf(r.CU) && sendRefusedOf(r.CU)(r.e) === true);
    r = await thrown(() => ANS.helius429(4));
    ok("…Retry-After 4 → retryAfterSec 4", r.e && r.e.retryAfterSec === 4, r.e && r.e.retryAfterSec);
    r = await thrown(ANS.nodeRefusal);
    ok("a 200 node refusal → 'refused' (not notAccepted: the same bytes would be refused again)", outcomeOf(r) === "refused" && r.e.notAccepted !== true, outcomeOf(r));
    r = await thrown(ANS.proxy429);
    ok("the proxy's own 429 notForwarded → 'refused' (notForwarded: it never left our server)", outcomeOf(r) === "refused" && r.e.notForwarded === true && r.e.notAccepted !== true, outcomeOf(r));
    for (const [name, a] of [["route 500", ANS.route500], ["route 502 ambiguous", ANS.route502], ["HTML 502", ANS.html502], ["empty 500", ANS.empty500], ["network error", () => { throw new TypeError("Failed to fetch"); }]]) {
      r = await thrown(a);
      ok("a " + name + " → 'ambiguous' (it may have landed)", outcomeOf(r) === "ambiguous", outcomeOf(r));
    }
    r = await thrown(ANS.tagged503na);
    ok("a 503 that carries notAccepted → 'ambiguous', the tag NOT believed (only a 429 is 'not accepted')", outcomeOf(r) === "ambiguous" && r.e.notAccepted !== true, r.e && { o: outcomeOf(r), na: r.e.notAccepted });
    r = await thrown(ANS.tagged200na);
    ok("a 200 refusal that carries notAccepted → 'refused', the tag NOT believed", outcomeOf(r) === "refused" && r.e.notAccepted !== true, r.e && { o: outcomeOf(r), na: r.e.notAccepted });
    r = await thrown(ANS.helius429raw);
    ok("an untagged 429 (an older server relaying Helius's body as it was) stays a plain 'refused'", outcomeOf(r) === "refused" && r.e.notAccepted !== true, outcomeOf(r));
    r = await thrown(() => ANS.helius429(1), "getSignatureStatuses");
    ok("…on a READ the tag is kept too (a poll to wait out, not an answer)", r.e && r.e.notAccepted === true && r.e.retryAfterSec === 1);
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nSeeker submitSigned + the real CluckUtil.rpc — Helius's 429 resends the SAME bytes after Retry-After (round 5)\n");
  await guard(async () => {
    globalThis.window = globalThis;
    globalThis.CluckWallet = { b58encode: b58stub };
    const { submitSigned, rpcFn } = await import(pathToFileURL(path.join(ROOT, "src", "seeker", "sign.js")).href);
    let serialized = 0;
    const realTx = () => ({ signatures: [{ signature: sigBytes(7) }], signature: sigBytes(7), serialize: () => { serialized++; return new Uint8Array([1, 2, 3]); } });
    // submitSigned sleeps with setTimeout; record each wait and run it at once.
    const realSetTimeout = globalThis.setTimeout;
    async function viaRoute(answers, opts) {
      const bodies = [], waits = [];
      let i = 0; serialized = 0;
      globalThis.CluckUtil = loadCluckUtil((m, p) => { if (m !== "sendTransaction") throw new Error("unexpected " + m); bodies.push(p[0]); const a = answers[Math.min(i++, answers.length - 1)]; return a(); });
      globalThis.setTimeout = (f, ms) => { waits.push(ms); return realSetTimeout(f, 0); };
      const realRandom = Math.random; Math.random = () => (opts && opts.rand != null ? opts.rand : 0);   // the resend jitter, pinned
      try { const out = await submitSigned(rpcFn(), realTx(), { skipPreflight: false, ...(opts || {}) }); return { out, bodies, waits }; }
      finally { globalThis.setTimeout = realSetTimeout; Math.random = realRandom; }
    }
    const okSig = () => ANS.ok("NODESIG");
    let r = await viaRoute([() => ANS.helius429(1), () => ANS.helius429(1), okSig]);
    ok("Helius 429s the send twice, then takes it → { sig } (round 4: { error } and a new signature asked for)", r.out.sig === "NODESIG" && !r.out.error && !r.out.transportFailed, r.out);
    ok("…three sends, every one the SAME signed bytes, serialized once (never re-signed, never rebuilt)", r.bodies.length === 3 && new Set(r.bodies).size === 1 && serialized === 1, { n: r.bodies.length, distinct: new Set(r.bodies).size, serialized });
    ok("…each resend waited Helius's Retry-After (1 s each)", r.waits.length === 2 && r.waits.every((w) => w === 1000), r.waits);
    r = await viaRoute([() => ANS.helius429(3), okSig]);
    ok("…Retry-After 3 → it waits 3 s, then the same bytes go again", r.out.sig === "NODESIG" && r.waits.length === 1 && r.waits[0] === 3000 && r.bodies.length === 2, { out: r.out, waits: r.waits });
    r = await viaRoute([() => ANS.helius429(1)], { notSentWaitMs: 2500 });
    ok("never accepted inside the wait budget → { error, sig, notAccepted: true }: a clean 'not sent', no transportFailed",
      r.out.error && r.out.notAccepted === true && !r.out.transportFailed && r.out.sig === b58stub(sigBytes(7)), r.out);
    ok("…after a bounded number of resends (2.5 s budget at 1 s each → 3 sends)", r.bodies.length === 3, r.bodies.length);
    r = await viaRoute([ANS.tagged503na, okSig]);
    ok("a 503 carrying notAccepted on a send → transportFailed, sent ONCE (the tag is only believed at 429)", r.out.transportFailed === true && r.bodies.length === 1 && !r.out.notAccepted, { out: r.out, n: r.bodies.length });
    r = await viaRoute([ANS.nodeRefusal, okSig]);
    ok("a 200 node refusal is not resent (the same bytes would be refused again) — control", r.bodies.length === 1 && r.out.error && !r.out.notAccepted && !r.out.transportFailed, { out: r.out, n: r.bodies.length });
    r = await viaRoute([ANS.helius429raw, okSig]);
    ok("an untagged 429 is not resent either (only the route's notAccepted says 'not accepted') — control", r.bodies.length === 1 && r.out.error, { out: r.out, n: r.bodies.length });
    r = await viaRoute([() => ANS.helius429(1), okSig], { rand: 0.999 });
    ok("…the resend waits Retry-After plus jitter under 400 ms (clients told '1 s' do not stay phase-locked)", r.waits.length === 1 && r.waits[0] > 1000 && r.waits[0] < 1400, r.waits);
    const already = () => resp(200, { jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Transaction simulation failed: This transaction has already been processed" } });
    r = await viaRoute([() => ANS.helius429(1), already]);
    ok("Helius 429, then the resend is refused 'already processed' → transportFailed (may have landed), never 'failed'", r.out.transportFailed === true && r.out.sig === b58stub(sigBytes(7)) && r.bodies.length === 2, r.out);
    r = await viaRoute([() => ANS.helius429(1), ANS.nodeRefusal]);
    ok("…a late 'Blockhash not found' after a notAccepted resend → transportFailed too (checked before the status cache)", r.out.transportFailed === true && r.bodies.length === 2, r.out);
    r = await viaRoute([ANS.proxy429, ANS.nodeRefusal]);
    ok("…but after OUR proxy's notForwarded (it never reached a node) a node refusal is still a clean 'failed' — control", !r.out.transportFailed && r.out.error && r.bodies.length === 2, r.out);
    const sign5 = await import(pathToFileURL(path.join(ROOT, "src", "seeker", "sign.js")).href);
    let bhn = 0; const bhWaits = []; globalThis.setTimeout = (f, ms) => { bhWaits.push(ms); return realSetTimeout(f, 0); };
    const naErr = () => Object.assign(new Error("rate limited"), { rpcError: true, notAccepted: true, retryAfterSec: 1, httpStatus: 429 });
    let bhOut; try { bhOut = await sign5.latestBlockhashInfo(async (m) => { bhn++; if (bhn <= 2) throw naErr(); return { value: { blockhash: "BH5", lastValidBlockHeight: 77 } }; }); } finally { globalThis.setTimeout = realSetTimeout; }
    ok("latestBlockhashInfo: a notAccepted blockhash read is asked again after Retry-After (round 5: thrown at once)", bhOut && bhOut.blockhash === "BH5" && bhn === 3 && bhWaits.length === 2, { bhOut, bhn, bhWaits });
    let bhErr = null; bhn = 0; try { await sign5.latestBlockhashInfo(async () => { bhn++; throw new Error("boom"); }); } catch (e) { bhErr = e; }
    ok("…any other error is thrown at once — control", bhErr && bhn === 1, { bhn });
    delete globalThis.CluckUtil; delete globalThis.CluckWallet;
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nSeeker confirm poll + Airdropper engine — a not-accepted poll is waited out, not counted (round 5)\n");
  await guard(async () => {
    globalThis.window = globalThis;
    const sign = await import(pathToFileURL(path.join(ROOT, "src", "seeker", "sign.js")).href);
    const na = Object.assign(new Error("The RPC node is rate-limiting requests — try again in 2s."), { rpcError: true, notAccepted: true, retryAfterSec: 2, httpStatus: 429 });
    ok("sign.js notSentRetryMs: a notAccepted 429 → its Retry-After (2 s)", sign.notSentRetryMs(na) === 2000, sign.notSentRetryMs(na));
    ok("…a notAccepted tag at 503, or with no status, → null (not believed)", sign.notSentRetryMs({ ...na, httpStatus: 503 }) === null && sign.notSentRetryMs({ notAccepted: true }) === null);
    const engineSrc = read("public/airdrop-engine.js");
    const ctx = { setTimeout: (f) => setImmediate(f), console, JSON, Math, isFinite, Number, Array, Set, Object, String, Error, Promise, Date, Uint8Array, DataView, ArrayBuffer, TextEncoder, BigInt, window: {} };
    vm.createContext(ctx);
    vm.runInContext(engineSrc, ctx);
    const A = ctx.CluckAirdrop;
    ok("CluckAirdrop.notForwardedWaitMs: a notAccepted 429 → 2000 ms; at 503 → null", A.notForwardedWaitMs(na) === 2000 && A.notForwardedWaitMs({ ...na, httpStatus: 503 }) === null, [A.notForwardedWaitMs(na), A.notForwardedWaitMs({ ...na, httpStatus: 503 })]);
    // confirmTransaction: 40 not-accepted polls, then confirmed. A poll Helius 429'd is not an attempt.
    let polls = 0;
    const rpc = async (m) => { if (m !== "getSignatureStatuses") throw new Error("unexpected " + m); polls++; if (polls <= 40) throw na; return { context: { slot: 9 }, value: [{ err: null, confirmationStatus: "confirmed" }] }; };
    const confirmed = await A.confirmTransaction("SIG", rpc);
    ok("confirmTransaction: 40 not-accepted polls do not use up its 30 attempts — it still sees the confirmation (round 4: 'unconfirmed')", confirmed === true && polls === 41, { confirmed, polls });
    let bhCalls = 0;
    const bh = await A.rpcPatient(async (m) => { bhCalls++; if (bhCalls <= 2) throw na; return { value: { blockhash: "BH" } }; }, "getLatestBlockhash", [{}]);
    ok("rpcPatient: a not-accepted blockhash read is asked again after the wait (round 4: the batch failed)", bh && bh.value.blockhash === "BH" && bhCalls === 3, { bhCalls });
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nSeeker submitSigned + the real CluckUtil.rpc — the route's 5xx is transportFailed (R3-PX-01)\n");
  await guard(async () => {
    globalThis.window = globalThis;
    globalThis.CluckWallet = { b58encode: b58stub };
    const { submitSigned, rpcFn } = await import(pathToFileURL(path.join(ROOT, "src", "seeker", "sign.js")).href);
    const realTx = () => ({ signatures: [{ signature: sigBytes(7) }], signature: sigBytes(7), serialize: () => new Uint8Array([1, 2, 3]) });
    async function viaRoute(answer) {
      let sends = 0;
      globalThis.CluckUtil = loadCluckUtil((m) => { if (m === "sendTransaction") sends++; return answer(); });
      const out = await submitSigned(rpcFn(), realTx(), { skipPreflight: false, notSentWaitMs: 0 });
      return { out, sends };
    }
    let r = await viaRoute(ANS.route500);
    ok("route 500 {\"error\":\"fetch failed\"} → { sig: local, transportFailed } — 'may have landed', never 'failed, retry'", r.out.transportFailed === true && r.out.sig === b58stub(sigBytes(7)), r.out);
    ok("…and sent exactly once (no automatic resend)", r.sends === 1, r.sends);
    r = await viaRoute(ANS.route502);
    ok("route 502 {data.ambiguous} → transportFailed", r.out.transportFailed === true, r.out);
    r = await viaRoute(ANS.tagged503);
    ok("a 503 tagged notForwarded → transportFailed, not notForwarded", r.out.transportFailed === true && r.out.notForwarded !== true, r.out);
    r = await viaRoute(ANS.html502);
    ok("a non-JSON 502 → transportFailed", r.out.transportFailed === true, r.out);
    r = await viaRoute(ANS.nodeRefusal);
    ok("a 200 node refusal → a refusal (no transportFailed): nothing landed, retry is safe", !r.out.transportFailed && r.out.error, r.out);
    r = await viaRoute(ANS.proxy429);
    ok("the proxy's 429 notForwarded (past its wait budget) → a refusal tagged notForwarded", !r.out.transportFailed && r.out.notForwarded === true, r.out);
    const old = await submitSigned(async () => { const e = new Error("RPC error"); e.rpcError = true; e.httpStatus = 500; throw e; }, realTx(), { notSentWaitMs: 0 });
    ok("an OLD-style tagged 5xx (rpcError + httpStatus 500, from a stale cached cluck-util.js) → transportFailed", old.transportFailed === true, old);
    delete globalThis.CluckUtil; delete globalThis.CluckWallet;
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nProject Burn — an unclear send holds the burn instead of re-enabling it (R3-PX-02)\n");
  await guard(async () => {
    const html = read("public/project-burn.html");
    const src = (() => { const i = html.indexOf("function openConfirm(){"); const j = html.indexOf("// Shared tail for", i); return i >= 0 && j > i ? html.slice(i, j) : null; })();
    ok("doBurn is found in the page", !!src && /async function doBurn\(/.test(src));
    function page(opts) {
      const els = {};
      const el = (id) => els[id] || (els[id] = { id, disabled: false, value: "", textContent: "", style: {}, classList: { add() {}, remove() {} } });
      const st = { statuses: [], sends: 0, signs: 0, bh: 0, unresolved: [] };
      const CU = loadCluckUtil((m) => {
        if (m === "getLatestBlockhash") { st.bh++; return ANS.ok({ context: { slot: 100 }, value: { blockhash: "BH" + st.bh, lastValidBlockHeight: 5000 + st.bh } }); }
        if (m === "sendTransaction") { st.sends++; return opts.sendAnswer(); }
        throw new Error("unexpected " + m);
      });
      const ctx = {
        $: el, console, Date, Math, Number, String, JSON, Error, Promise, isFinite, Uint8Array, setTimeout: (f) => setImmediate(f),
        setStatus: (e, m) => st.statuses.push(m), clearStatus() {}, fmtNum: String, fmtUsd: String, fmtPctSupply: String, esc: String,
        scaleToRaw: () => "1000", bytesToB64: () => "AAAA",
        tok: { mint: "M", walletBalance: "100", walletBalanceRaw: "100000", decimals: 3, program: "P", tokenAccount: "ATA", supply: 1000, symbol: "X" },
        wPubkey: "OWNER", pendingBurn: null,
        solanaWeb3: { PublicKey: function (s) { this.s = s; }, Transaction: function () { this.add = () => {}; } },
        splToken: { createBurnCheckedInstruction: () => ({}) },
        wProvider: opts.provider(st),
        rpc: CU.rpc, CluckUtil: CU, CluckWallet: { b58encode: b58stub },
        finalizeConfirmedBurn: async () => {}, judgePendingBurn: async () => ({ kind: "pending" }),
      };
      vm.createContext(ctx);
      vm.runInContext(src + "\nthis.doBurn = doBurn;", ctx);
      return { ctx, el, st, pending: () => vm.runInContext("pendingBurn", ctx) };
    }
    const signer = (st) => ({ signTransaction: async (tx) => { st.signs++; return { recentBlockhash: tx.recentBlockhash, signatures: [{ signature: sigBytes(9) }], serialize: () => new Uint8Array([1]) }; } });
    if (src) {
      let p = page({ provider: signer, sendAnswer: ANS.route500 });
      p.el("amt").value = "10";
      await p.ctx.doBurn();
      const pb = p.pending();
      ok("route 500 on the burn's send → pendingBurn is set with the wallet's own signature and the blockhash", pb && pb.sig === b58stub(sigBytes(9)) && pb.blockhash === "BH1", pb);
      ok("…carrying the burn's lastValidBlockHeight (for the R3-PX-05 height check)", pb && pb.lastValidBlockHeight === 5001, pb);
      ok("…Burn and Go stay disabled (they were re-enabled: 'Burn failed: RPC error')", p.el("m-go").disabled === true && p.el("burn-btn").disabled === true, { go: p.el("m-go").disabled, burn: p.el("burn-btn").disabled });
      ok("…and the page says it may have landed", p.st.statuses.some((m) => /may have landed/i.test(m)), p.st.statuses.slice(-1));
      await p.ctx.doBurn();
      ok("a second doBurn while held builds nothing: one sign prompt, one send, one blockhash in total", p.st.signs === 1 && p.st.sends === 1 && p.st.bh === 1, { signs: p.st.signs, sends: p.st.sends, bh: p.st.bh });

      p = page({ provider: signer, sendAnswer: ANS.nodeRefusal });
      p.el("amt").value = "10";
      await p.ctx.doBurn();
      ok("a 200 node refusal (nothing sent) → no hold, Go re-enabled (a real refusal must stay retryable)", !p.pending() && p.el("m-go").disabled === false, { pending: p.pending(), go: p.el("m-go").disabled });

      p = page({ provider: (st) => ({ signAndSendTransaction: async () => { st.signs++; throw new Error("WalletSendTransactionError: bridge closed"); } }), sendAnswer: ANS.ok });
      p.el("amt").value = "10";
      await p.ctx.doBurn();
      ok("a wallet that signs-and-sends and then throws → pendingBurn with NO signature (sig null), button held", p.pending() && p.pending().sig === null && p.el("m-go").disabled === true, p.pending());

      p = page({ provider: (st) => ({ signAndSendTransaction: async () => { const e = new Error("User rejected the request."); e.code = 4001; throw e; } }), sendAnswer: ANS.ok });
      p.el("amt").value = "10";
      await p.ctx.doBurn();
      ok("…a decline (4001) is not held: Go re-enabled", !p.pending() && p.el("m-go").disabled === false, p.pending());
    } else { fail += 8; console.log("  ✗ (8 burn checks cannot run without doBurn)"); }
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nProject Burn — 'dropped' also needs the chain past the burn's last valid height (R3-PX-05)\n");
  await guard(async () => {
    const html = read("public/project-burn.html");
    const parts = [(html.match(/var DROP_AFTER_MS = [^;]+;/) || [""])[0], lift(html, "async function judgePendingBurn(")].filter(Boolean);
    const judge = (pending, answers) => {
      const calls = [];
      const ctx = { rpc: async (m, p) => { calls.push(m); const a = answers[m]; if (a === undefined) throw new Error("unexpected " + m); return typeof a === "function" ? a(p) : a; }, Date, Math, isFinite, Array, Number };
      vm.createContext(ctx);
      vm.runInContext(parts.join("\n") + "\nthis.__j = judgePendingBurn;", ctx);
      return ctx.__j(ctx.rpc, pending).then((v) => ({ kind: v.kind, calls }));
    };
    const SIG = "5".repeat(87), BH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    // A lagging failover node: it never saw the blockhash, so isBlockhashValid says false at ITS slot 590,
    // while a current node shows no status yet at slot 600 — the burn is in flight and can still land.
    const lagging = { getSignatureStatuses: { context: { slot: 600 }, value: [null] }, isBlockhashValid: { context: { slot: 590 }, value: false } };
    let r = await judge({ sig: SIG, amt: 1, blockhash: BH, lastValidBlockHeight: 1000, sentAt: Date.now() }, { ...lagging, getBlockHeight: 990 });
    ok("height 990 ≤ lastValidBlockHeight 1000, a lagging node says the blockhash is dead → NOT dropped (it was)", r.kind !== "dropped", r);
    ok("…it is 'pending' (the burn can still land)", r.kind === "pending", r);
    r = await judge({ sig: SIG, amt: 1, blockhash: BH, lastValidBlockHeight: 1000, sentAt: Date.now() }, { ...lagging, getBlockHeight: 1001 });
    ok("height 1001 > 1000, blockhash dead, null status at a later slot → dropped (the proof still works)", r.kind === "dropped", r);
    r = await judge({ sig: null, amt: 1, blockhash: BH, sentAt: Date.now() }, {});
    ok("a hold with no signature (the wallet errored after approval) → 'unproven' within the drop window", r.kind === "unproven", r);
    r = await judge({ sig: null, amt: 1, blockhash: BH, sentAt: Date.now() - 6 * 60e3 }, {});
    ok("…and past it 'expired-unknown' — never 'dropped' (only the balance can say whether it burned)", r.kind === "expired-unknown", r);
    const cps = lift(html, "async function checkPendingStatus(");
    ok("checkPendingStatus re-reads the balance before releasing an expired-unknown hold", !!cps && /expired-unknown/.test(cps) && /burn-token-info/.test(cps));
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nProject Burn — an expired-unknown hold stays held when the balance re-read has no balance (round 5)\n");
  await guard(async () => {
    // /api/burn-token-info catches a failed inner getTokenAccountsByOwner and still answers success:true
    // with walletBalance:null. The page took that as a read, rendered it as "0" and released the hold.
    const html = read("public/project-burn.html");
    const i = html.indexOf("var DROP_AFTER_MS"), j = html.indexOf("function showReceipt", i);
    const fmtA = html.indexOf("function fmtNum"), fmtB = html.indexOf("\n", fmtA);
    const clr = lift(html, "function clearUnresolved(");
    ok("the page's judgePendingBurn / checkPendingStatus / clearUnresolved are found", i >= 0 && j > i && fmtA >= 0 && !!clr);
    async function check(answer) {
      const els = {};
      const el = (id) => els[id] || (els[id] = { id, disabled: true, textContent: "", style: {}, classList: { add() {}, remove() {} } });
      const statuses = [];
      const ctx = { console, Date, Math, Number, String, JSON, isFinite, Array, Promise, Error, $: el, setStatus: (e, m) => statuses.push(m), updateLiveVal() {}, renderToken() { ctx.rendered = (ctx.rendered || 0) + 1; },
        tok: { mint: "M", walletBalance: 100, symbol: "X" }, wPubkey: "OWNER", encodeURIComponent,
        pendingBurn: { sig: null, amt: 10, sentAt: Date.now() - 6 * 60e3, blockhash: null, lastValidBlockHeight: null },
        rpc: async () => { throw new Error("no rpc expected"); }, finalizeConfirmedBurn: async () => {},
        fetch: async () => ({ json: async () => answer }) };
      vm.createContext(ctx);
      vm.runInContext(html.slice(fmtA, fmtB) + "\n" + clr + "\n" + html.slice(i, j) + "\nthis.__check = checkPendingStatus;", ctx);
      await ctx.__check();
      return { pending: vm.runInContext("pendingBurn", ctx), tok: vm.runInContext("tok", ctx), last: statuses[statuses.length - 1] || "", el };
    }
    let r = await check({ success: true, mint: "M", symbol: "X", walletBalance: null, walletBalanceRaw: null });
    ok("success:true with walletBalance:null → the hold STAYS (pendingBurn kept; it was released with 'balance now reads 0')", r.pending && r.pending.amt === 10, r.pending);
    ok("…the page says the balance could not be read, and never shows it as 0", /could not (re-)?read your balance/i.test(r.last) && !/reads 0\b/.test(r.last), r.last);
    ok("…the token on screen keeps the last balance it knew (100), not null", r.tok && r.tok.walletBalance === 100, r.tok);
    r = await check({ success: true, mint: "M", symbol: "X", walletBalance: "not a number", walletBalanceRaw: null });
    ok("…a balance that is not a number is the same: held", r.pending && r.pending.amt === 10, r.pending);
    r = await check({ success: true, mint: "M", symbol: "X", walletBalance: 90, walletBalanceRaw: "90000" });
    ok("control: a real balance (90) releases the hold and says what it reads", r.pending === null && /reads 90/.test(r.last), { pending: r.pending, last: r.last });
    r = await check({ success: false });
    ok("control: a failed route keeps the hold (as before)", r.pending && r.pending.amt === 10, r.pending);
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nAirdropper engine — a wallet error after approval is 'unconfirmed', and a re-check proves expiry\n");
  await guard(async () => {
    const engineSrc = read("public/airdrop-engine.js");
    const ctx = { setTimeout: (f) => setImmediate(f), console, JSON, Math, isFinite, Number, Array, Set, Object, String, Error, Promise, Date, Uint8Array, DataView, ArrayBuffer, TextEncoder, BigInt, window: {} };
    vm.createContext(ctx);
    vm.runInContext(engineSrc, ctx);
    const A = ctx.CluckAirdrop;
    const has = (k) => A && typeof A[k] === "function";
    ok("CluckAirdrop.walletMayHaveSent exists", has("walletMayHaveSent"));
    if (has("walletMayHaveSent")) {
      const w = A.walletMayHaveSent;
      const e4001 = Object.assign(new Error("User rejected the request."), { code: 4001 });
      ok("a decline (4001 / 'user rejected' / 'cancelled by user') → nothing was sent", !w(e4001) && !w(new Error("Transaction declined")) && !w(new Error("Request cancelled by user")));
      ok("an answered refusal below 500 → nothing was sent", !w(Object.assign(new Error("Blockhash not found"), { rpcError: true, httpStatus: 200 })));
      ok("a bridge/network error, an ambiguous 5xx, an old-style tagged 5xx → MAY have sent", w(new TypeError("Failed to fetch")) && w(Object.assign(new Error("x"), { ambiguous: true, httpStatus: 500 })) && w(Object.assign(new Error("x"), { rpcError: true, httpStatus: 502 })) && w(new Error("Wallet returned no signature")));
    } else { fail += 3; }

    // The full driver, native SOL so no token accounts are read; the transaction builder is stubbed.
    async function drive(provider) {
      const reports = [];
      const B = Object.create(A);
      B.buildTransaction = () => ({ stub: true });
      B.confirmTransaction = async () => true;
      const rpc = async (m) => { if (m === "getLatestBlockhash") return { context: { slot: 10 }, value: { blockhash: "BHX", lastValidBlockHeight: 777 } }; throw new Error("unexpected " + m); };
      const out = await B.send.call(B, { provider, walletPubkey: "OWNER", rpc, native: true, recipients: [{ addr: "R1", amount: "0.1" }, { addr: "R2", amount: "0.2" }], onResult: (r) => reports.push(r) });
      return { out, reports };
    }
    let d = await drive({ signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } });
    ok("send(): the wallet throws after approval → every row 'unconfirmed' (it was 'failed', which the desks resend)", d.reports.length === 2 && d.reports.every((x) => x.status === "unconfirmed"), d.reports.map((x) => x.status));
    ok("…with no signature, and the batch's blockhash + lastValidBlockHeight to prove its expiry later", d.reports.length === 2 && d.reports.every((x) => x.sig == null && x.blockhash === "BHX" && x.lastValidBlockHeight === 777), d.reports[0]);
    d = await drive({ signAndSendTransaction: async () => ({}) });
    ok("send(): a wallet that hands back NO signature → 'unconfirmed', not 'failed'", d.reports.length === 2 && d.reports.every((x) => x.status === "unconfirmed"), d.reports.map((x) => x.status));
    d = await drive({ signAndSendTransaction: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } });
    ok("send(): a decline → 'failed' as before (nothing was signed; retry is safe)", d.reports.length === 2 && d.reports.every((x) => x.status === "failed"), d.reports.map((x) => x.status));

    ok("CluckAirdrop.judgeUnconfirmed exists", has("judgeUnconfirmed"));
    if (has("judgeUnconfirmed")) {
      const J = (row, answers) => A.judgeUnconfirmed(async (m, p) => { const a = answers[m]; if (a === undefined) throw new Error("unexpected " + m); if (a instanceof Error) throw a; return Array.isArray(a) ? a.shift() : a; }, row);
      const row = { sig: "SIG1", blockhash: "BHX", lastValidBlockHeight: 777 };
      let v = await J(row, { getSignatureStatuses: { context: { slot: 50 }, value: [{ err: null, confirmationStatus: "confirmed" }] } });
      ok("judgeUnconfirmed: confirmed → 'sent'", v.kind === "sent", v);
      v = await J(row, { getSignatureStatuses: { context: { slot: 50 }, value: [{ err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" }] } });
      ok("judgeUnconfirmed: landed-and-failed → 'failed'", v.kind === "failed", v);
      v = await J(row, { getSignatureStatuses: { context: { slot: 600 }, value: [null] }, getBlockHeight: 770, isBlockhashValid: { context: { slot: 590 }, value: false } });
      ok("judgeUnconfirmed: no status, height 770 ≤ 777 (a lagging node calls the blockhash dead) → 'pending', never 'dropped'", v.kind === "pending", v);
      v = await J(row, { getSignatureStatuses: { context: { slot: 600 }, value: [null] }, getBlockHeight: 778, isBlockhashValid: { context: { slot: 590 }, value: false } });
      ok("judgeUnconfirmed: height 778 > 777, blockhash dead at 590, null status at 600 → 'dropped'", v.kind === "dropped", v);
      v = await J(row, { getSignatureStatuses: [{ context: { slot: 500 }, value: [null] }, { context: { slot: 505 }, value: [null] }], getBlockHeight: 778, isBlockhashValid: { context: { slot: 590 }, value: false } });
      ok("judgeUnconfirmed: the status view lags the proof even after a re-read → 'pending'", v.kind === "pending", v);
      v = await J({ sig: null, blockhash: "BHX", lastValidBlockHeight: 777 }, { getBlockHeight: 778, isBlockhashValid: { context: { slot: 590 }, value: false } });
      ok("judgeUnconfirmed: no signature, batch provably expired → 'expired-unknown' (never 'dropped')", v.kind === "expired-unknown", v);
      v = await J({ sig: null, blockhash: "BHX", lastValidBlockHeight: 777 }, { getBlockHeight: 700 });
      ok("judgeUnconfirmed: no signature, batch still live → 'pending'", v.kind === "pending", v);
      v = await J({ sig: "SIG1" }, { getSignatureStatuses: { context: { slot: 600 }, value: [null] } });
      ok("judgeUnconfirmed: no lifetime recorded → 'unprovable'", v.kind === "unprovable", v);
      v = await J(row, { getSignatureStatuses: new TypeError("Failed to fetch") });
      ok("judgeUnconfirmed: an RPC error is never an answer → 'pending'", v.kind === "pending", v);
    } else { fail += 9; }
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nAirdropper page — a wallet error after approval is UNRESOLVED, not FAILED (Retry would repay it)\n");
  await guard(async () => {
    const html = read("public/airdrop.html");
    const fn = lift(html, "async function runSendBatches(");
    ok("the page's runSendBatches() is found", !!fn);
    async function run(provider) {
      const results = [];
      const ctx = {
        activeWallet: { provider }, walletPubkey: "OWNER", currentMint: "MINT", currentDecimals: 9, currentTokenProgram: null,
        rpc: async (m) => {
          if (m === "getTokenAccountsByOwner") return { value: [{ pubkey: "SRC", account: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { parsed: { info: { tokenAmount: { decimals: 9 } } } } } }] };
          if (m === "getLatestBlockhash") return { context: { slot: 10 }, value: { blockhash: "BHP", lastValidBlockHeight: 4242 } };
          throw new Error("unexpected " + m);
        },
        setProgress() {}, checkRecipientAtas: async () => {}, planBatches: (a) => [a], toBaseUnits: () => "1",
        getAssociatedTokenAddress: async () => "ATA", buildTransaction: async () => ({}), confirmTransaction: async () => true,
        addResult: (addr, amount, status, sig, errMsg, recipient, extra) => results.push({ addr, status, sig, errMsg, skip: recipient && recipient.skip, extra }),
        recordDropRows: async () => {}, showError() {},
        setTimeout: (f) => setImmediate(f), console: { log() {}, warn() {}, error() {} }, JSON, Math, isFinite, Number, Array, Set, Object, String, Error, Promise, Date, Uint8Array, DataView, ArrayBuffer, TextEncoder, BigInt, window: {},
        errors: [],
      };
      ctx.showError = (m) => ctx.errors.push(m);
      vm.createContext(ctx);
      vm.runInContext(read("public/airdrop-engine.js"), ctx);
      vm.runInContext(fn + "\nthis.__run = runSendBatches;", ctx);
      const rows = [{ addr: "R1", amount: 1, ataAddress: "A1" }, { addr: "R2", amount: 2, ataAddress: "A2" }];
      await ctx.__run(rows);
      return { results, rows, errors: ctx.errors };
    }
    if (fn) {
      let r = await run({ signAndSendTransaction: async () => { throw new Error("Wallet disconnected"); } });
      ok("the wallet throws after approval → rows 'unconfirmed' (they were 'failed')", r.results.length === 2 && r.results.every((x) => x.status === "unconfirmed"), { statuses: r.results.map((x) => x.status), errors: r.errors });
      ok("…and marked handled (skip) so Retry does not resend them blind", r.rows.every((x) => x.skip === true), r.rows.map((x) => x.skip));
      ok("…with no signature, the wallet-activity warning, and the batch lifetime for Reconcile", r.results.length === 2 && r.results.every((x) => x.sig == null && /check your wallet/i.test(x.errMsg) && x.extra && x.extra.lastValidBlockHeight === 4242), r.results[0]);
      r = await run({ signAndSendTransaction: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } });
      ok("a decline → 'failed' as before (retryable)", r.results.length === 2 && r.results.every((x) => x.status === "failed"), r.results.map((x) => x.status));
    } else { fail += 4; }
    const rec = lift(html, "async function reconcileStatus(");
    ok("Reconcile asks judgeUnconfirmed about rows with no signature before Retry can open", !!rec && /CluckAirdrop\.judgeUnconfirmed\(/.test(rec) && /expired-unknown/.test(rec));
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nPayout desks (/cuna-payout, Hub desk) — UNCONFIRMED rows are held out of the next send and of Close\n");
  for (const file of ["public/cuna-payout.html", "public/hub-desk.html"]) await guard(async () => {
    const html = read(file);
    const parts = [lift(html, "function unrecordedSent("), lift(html, "function heldRows("), lift(html, "async function send(")].filter(Boolean);
    const closeSrc = lift(html, '$("close").addEventListener("click", function () ');
    ok(file + ": send() is found", parts.some((p) => p.startsWith("async function send(")) && !!closeSrc);
    function desk() {
      const els = {};
      const el = (id) => els[id] || (els[id] = fakeEl({ id, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } }));
      const st = { recipients: null, asked: [], notices: [] };
      const ctx = {
        $: el, esc: String, BATCH: { id: "B1", remainingCount: 3, remainingRaw: "3", rows: [{ wallet: "WA" }, { wallet: "WB" }, { wallet: "WC" }], remainingLines: "WA,1\nWB,1\nWC,1" },
        ROW_STATUS: { WA: { status: "unconfirmed", sig: "S1", blockhash: "BH", lastValidBlockHeight: 9 }, WB: { status: "failed", error: "x" } },
        SENDING: false, ABORT: false, MINT: "M", SYM: "CUNA", WALLET: "OWNER", PROVIDER: {}, rpc: async () => null,
        saveStatus() {}, refreshSendButton() {}, renderRows() {}, recordRows: async () => ({}), loadBatch: async () => {}, fail() {},
        load: async () => {}, api: async () => ({}), payout: async () => ({}), readWalletBal: async () => null,
        notice: (m) => st.notices.push(m), askConfirm: (m) => { st.asked.push(m); return Promise.resolve(false); },
        CluckAirdrop: { send: async (o) => { st.recipients = o.recipients.map((x) => x.addr); return { sent: 0, failed: 0 }; } },
        CluckUtil: { focusAfter() {}, announce() {}, esc: String },
        Date, Math, String, Promise, Object, Array, JSON,
      };
      vm.createContext(ctx);
      vm.runInContext(parts.join("\n") + "\nthis.__send = send;\n" + (closeSrc ? closeSrc + ");" : ""), ctx);
      return { ctx, el, st };
    }
    if (parts.length >= 2) {
      let d = desk();
      await d.ctx.__send();
      ok(file + ": SEND leaves the UNCONFIRMED row out of the recipients (it was resent: paid twice)", Array.isArray(d.st.recipients) && !d.st.recipients.includes("WA") && d.st.recipients.includes("WB") && d.st.recipients.includes("WC"), d.st.recipients);
      ok(file + ": …and keeps its UNCONFIRMED status (it was deleted)", d.ctx.ROW_STATUS.WA && d.ctx.ROW_STATUS.WA.status === "unconfirmed", d.ctx.ROW_STATUS.WA);
      d = desk();
      const close = d.el("close").listeners.click;
      if (close) close();
      await tick();
      ok(file + ": Close is refused while a row is UNCONFIRMED (closing returns it to owed and pays it twice)", close && d.st.asked.length === 0, d.st.asked);
      d = desk();
      d.ctx.BATCH.remainingLines = "WA,1"; d.ctx.BATCH.rows = [{ wallet: "WA" }];
      await d.ctx.__send();
      ok(file + ": a batch whose only remaining row is UNCONFIRMED sends nothing", d.st.recipients === null, d.st.recipients);
    } else { fail += 4; }
    // The re-check, with the real engine's judgeUnconfirmed.
    const re = lift(html, "async function recheckRow(");
    ok(file + ": each held row has a re-check driven by CluckAirdrop.judgeUnconfirmed", !!re && /CluckAirdrop\.judgeUnconfirmed\(/.test(re) && /data-recheck/.test(html));
    if (re) {
      const ectx = { setTimeout: (f) => setImmediate(f), console, JSON, Math, isFinite, Number, Array, Set, Object, String, Error, Promise, Date, Uint8Array, DataView, ArrayBuffer, TextEncoder, BigInt, window: {} };
      vm.createContext(ectx); vm.runInContext(read("public/airdrop-engine.js"), ectx);
      async function recheck(row, answers, confirmAnswer) {
        const asked = [];
        const ctx = {
          $: () => ({ innerHTML: "" }), esc: String, ROW_STATUS: { WA: row }, saveStatus() {}, renderRows() {}, refreshSendButton() {},
          askConfirm: (m) => { asked.push(m); return Promise.resolve(!!confirmAnswer); },
          rpc: async (m) => { const a = answers[m]; if (a === undefined) throw new Error("unexpected " + m); return a; },
          CluckAirdrop: ectx.CluckAirdrop, Date, Math, String, Promise, Object, Array, JSON,
        };
        vm.createContext(ctx);
        vm.runInContext(re + "\nthis.__re = recheckRow;", ctx);
        await ctx.__re("WA", { disabled: false });
        return { status: ctx.ROW_STATUS.WA, asked };
      }
      let r = await recheck({ status: "unconfirmed", sig: "S1", blockhash: "BH", lastValidBlockHeight: 9 }, { getSignatureStatuses: { context: { slot: 5 }, value: [{ err: null, confirmationStatus: "finalized" }] } });
      ok(file + ": re-check finds it landed → SENT — NOT RECORDED (record it; never resent)", r.status.status === "sent" && r.status.sig === "S1", r.status);
      r = await recheck({ status: "unconfirmed", sig: "S1", blockhash: "BH", lastValidBlockHeight: 9 }, { getSignatureStatuses: { context: { slot: 5 }, value: [null] }, getBlockHeight: 5 });
      ok(file + ": re-check while it can still land → still held", r.status.status === "unconfirmed", r.status);
      r = await recheck({ status: "unconfirmed", sig: null, blockhash: "BH", lastValidBlockHeight: 9 }, { getBlockHeight: 10, isBlockhashValid: { context: { slot: 7 }, value: false } }, false);
      ok(file + ": no signature, expired → the operator is asked, and a 'no' keeps it held", r.asked.length === 1 && r.status.status === "unconfirmed", r);
    } else { fail += 3; }
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nCUNA lock-to-earn — an unclear send holds like a confirm timeout\n");
  await guard(async () => {
    const html = read("public/cuna-staking.html");
    const fn = lift(html, "function signLock(");
    ok("signLock() is found", !!fn);
    async function run(sendAnswer) {
      const els = {};
      const el = (id) => els[id] || (els[id] = { id, disabled: false, innerHTML: "", textContent: "", hidden: false, insertAdjacentHTML(_, h) { this.innerHTML += h; } });
      const CU = loadCluckUtil((m) => {
        if (m === "getLatestBlockhash") return ANS.ok({ value: { blockhash: "BHL" } });
        if (m === "sendTransaction") return sendAnswer();
        throw new Error("unexpected " + m);
      });
      const signed = { signatures: [{ signature: sigBytes(4) }], partialSign() {}, serialize: () => new Uint8Array([1, 2]) };
      const ctx = {
        $: el, esc: String, CFG: {}, LOCK_UNRESOLVED: null, PROVIDER: { signTransaction: async () => signed },
        window: { solanaWeb3: { Transaction: { from: () => ({}) }, Keypair: { fromSecretKey: () => ({}) } } },
        atob: (s) => Buffer.from(s, "base64").toString("binary"), btoa: (s) => Buffer.from(s, "binary").toString("base64"),
        CluckUtil: CU, CluckWallet: { asTransaction: (s) => s, b58encode: b58stub },
        confirmSig: async () => { throw Object.assign(new Error("not confirmed yet"), { timeout: true }); },
        refreshPlan() {}, showLockShare() {}, loadMine() {}, readBalance: async () => null, showBalance() {}, fetch: async () => ({}),
        Uint8Array, String, Promise, Error, encodeURIComponent,
      };
      vm.createContext(ctx);
      vm.runInContext(fn + "\nthis.__sign = signLock;", ctx);
      ctx.__sign({ txBase64: "AAAA", baseSecret: "AAAA" });
      await settle(() => /RELOAD|SIGN IN YOUR WALLET/.test(el("sign").textContent));
      return { btn: el("sign"), plan: el("plan").innerHTML, held: vm.runInContext("LOCK_UNRESOLVED", ctx) };
    }
    if (fn) {
      let r = await run(ANS.route500);
      ok("route 500 on the lock's send → SIGN stays off with 'reload the page to retry' (it was re-enabled)", r.btn.disabled === true && /RELOAD/.test(r.btn.textContent), { disabled: r.btn.disabled, text: r.btn.textContent });
      ok("…the lock is held (LOCK_UNRESOLVED) so REVIEW cannot build a second one, and its signature is linked", !!r.held && /solscan\.io\/tx\/LOCALSIG64_4/.test(r.plan), { held: r.held });
      r = await run(ANS.nodeRefusal);
      ok("a 200 node refusal → SIGN re-enabled (nothing was sent)", r.btn.disabled === false && /SIGN IN YOUR WALLET/.test(r.btn.textContent), { disabled: r.btn.disabled, text: r.btn.textContent });
    } else { fail += 3; }
    ok("REVIEW refuses to build while a lock is unresolved", /\$\("build"\)\.disabled = !!LOCK_UNRESOLVED/.test(html) && /if \(\$\("build"\)\.disabled \|\| LOCK_UNRESOLVED\) return;/.test(html));
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nBuy Special dashboard — an unclear lock send is UNCONFIRMED and holds the button\n");
  await guard(async () => {
    const html = read("public/buyspecial-dashboard.html");
    const handler = lift(html, "$('#doDistribute').addEventListener('click',function()");
    const helpers = [lift(html, "function b64ToBytes("), lift(html, "function bytesToB64("), lift(html, "function confirmSig(")].filter(Boolean);
    ok("the distribute handler is found", !!handler && helpers.length === 3);
    async function run(sendAnswer) {
      const els = {};
      const el = (sel) => els[sel] || (els[sel] = { sel, disabled: false, innerHTML: "", textContent: "", className: "", style: {}, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } });
      let sends = 0;
      const CU = loadCluckUtil((m) => {
        if (m === "getLatestBlockhash") return ANS.ok({ value: { blockhash: "BHD" } });
        if (m === "sendTransaction") { sends++; return sendAnswer(); }
        if (m === "getSignatureStatuses") return ANS.ok({ value: [{ err: null, confirmationStatus: "confirmed" }] });
        throw new Error("unexpected " + m);
      });
      const rowSt = { textContent: "", innerHTML: "", style: {} };
      const tr = { getAttribute: () => "WINNER", querySelector: (q) => (q === ".rstat" ? rowSt : { value: "5" }) };
      const ctx = {
        $: el, opProvider: { signTransaction: async () => ({ signatures: [{ signature: sigBytes(3) }], partialSign() {}, serialize: () => new Uint8Array([1]) }) },
        opPubkey: "OP", curCampaign: { mint: "M", vest: { months: 12, interval: "month", cliffDays: 0 } }, eligibleRows: () => [tr],
        shortAddr: String, CluckUtil: CU, CluckWallet: { asTransaction: (s) => s, b58encode: b58stub },
        window: { solanaWeb3: { Transaction: { from: () => ({}) }, Keypair: { fromSecretKey: () => ({}) } }, _distArmedAt: Date.now() },
        fetch: async () => ({ json: async () => ({ ok: true, txBase64: "AAAA", baseSecret: "AAAA" }) }),
        atob: (s) => Buffer.from(s, "base64").toString("binary"), btoa: (s) => Buffer.from(s, "binary").toString("base64"),
        setTimeout: (f) => setImmediate(f), Date, Math, String, Promise, Error, JSON, Uint8Array, encodeURIComponent, parseFloat,
      };
      vm.createContext(ctx);
      vm.runInContext("const rpc = CluckUtil.rpc;\n" + helpers.join("\n") + "\n" + handler + ");", ctx);
      el("#doDistribute").listeners.click();
      await settle(() => /^Done/.test(el("#distMsg").textContent));
      return { btn: el("#doDistribute"), msg: el("#distMsg").textContent, row: rowSt, sends };
    }
    if (handler) {
      let r = await run(ANS.route500);
      ok("route 500 on a lock's send → that row is UNCONFIRMED with its Solscan link (it was '✗ failed')", /unconfirmed/i.test(r.row.innerHTML) && /LOCALSIG64_3/.test(r.row.innerHTML), r.row);
      ok("…and 'Create vested locks' stays OFF after the run (a re-run creates every lock again)", r.btn.disabled === true && /UNCONFIRMED/.test(r.msg), { disabled: r.btn.disabled, msg: r.msg });
      r = await run(ANS.nodeRefusal);
      ok("a 200 node refusal → '✗' failed and the button comes back (nothing was sent)", /✗/.test(r.row.textContent) && r.btn.disabled === false, { row: r.row.textContent, disabled: r.btn.disabled });
    } else { fail += 3; }
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nHub pay — verify a payment whose send answer was lost; hold a wallet error\n");
  await guard(async () => {
    const html = read("public/hub-pay.html");
    const fn = lift(html, "async function payNow(");
    const buttons = lift(html, "function payButtons(");
    // The accessible page says results through showStatus/showErr/showErrHtml and greys buttons with busy().
    const helpers = ["function showStatus(", "function showErr(", "function showErrHtml(", "function busy(", "function refreshPay("].map((h) => lift(html, h)).filter(Boolean).join("\n");
    ok("pay() is found", !!fn);
    ok("payButtons() is found (every pay button moves together)", !!buttons);
    async function run(provider, sendAnswer, opts = {}) {
      const els = {};
      const el = (id) => els[id] || (els[id] = fakeEl({ id }));
      const st = { submitted: null, remembered: null, forgot: 0 };
      const CU = loadCluckUtil((m) => {
        if (m === "getLatestBlockhash") return ANS.ok({ value: { blockhash: "BHH", lastValidBlockHeight: 1 } });
        if (m === "sendTransaction") return sendAnswer();
        throw new Error("unexpected " + m);
      });
      const PK = function (s) { this.s = s; };
      const ctx = {
        $: el, esc: String, WALLET: "OWNER", PROJECT: { operatorWallets: ["OWNER"] }, PAYTO: { sol: "PAYTO" }, QUOTE: { id: "Q1", lamports: 1 }, PROVIDER: provider,
        pending: () => null, otherRecord: () => false, asSig: (v) => (typeof v === "string" && v ? v : null), ensureLibs: async () => {}, remember: (x) => { st.remembered = x; }, forget: () => { st.forgot++; }, forgetIf: () => { st.forgot++; }, STORED: true,
        inFlight: () => false, quoteStale: () => false, forgetHold: () => { st.forgotHold = (st.forgotHold || 0) + 1; }, watchHold: () => {}, setTimeout: () => 0,
        submit: async (sig) => { st.submitted = sig; }, b58enc: b58stub, bytesToB64: () => "AAAA",
        __seen: [],
        solanaWeb3: { PublicKey: PK, Transaction: function () { this.add = () => {}; } }, splToken: { createSolTransferInstruction: () => ({}) },
        CluckUtil: CU, CluckWallet: { asTransaction: (s) => s }, String, Promise, Error, BigInt,
      };
      vm.createContext(ctx);
      vm.runInContext("var payHeld = false, paying = false;\n" + helpers + "\n" + (buttons || "") + "\n" + fn + "\nthis.__pay = payNow;", ctx);
      // While the wallet is being asked, is the OTHER pay button off? (it was live: two payments at once)
      if (provider.signAndSendTransaction) { const orig = provider.signAndSendTransaction; provider.signAndSendTransaction = async (t) => { st.clknOffMidPay = isOff(el("payClkn")); return orig(t); }; }
      if (provider.signTransaction) { const orig = provider.signTransaction; provider.signTransaction = async (t) => { st.clknOffMidPay = isOff(el("payClkn")); return orig(t); }; }
      await ctx.__pay("sol");
      const r = { st, btn: el("paySol"), clkn: el("payClkn"), out: el("out").innerHTML, held: vm.runInContext("payHeld", ctx) };
      if (opts.thenPayClkn) {
        let asked = 0; ctx.PROVIDER = { signAndSendTransaction: async () => { asked++; return { signature: "SECOND" }; }, signTransaction: async () => { asked++; throw new Error("x"); } };
        await ctx.__pay("clkn");
        r.second = { asked, out: el("out").innerHTML, submitted: st.submitted };
      }
      return r;
    }
    const signer = { signTransaction: async () => ({ signatures: [{ signature: sigBytes(5) }], serialize: () => new Uint8Array([1]) }) };
    if (fn) {
      let r = await run(signer, ANS.route500);
      ok("route 500 on the payment's send → it goes on to VERIFY the signature it holds (it showed an error and stopped)", r.st.submitted === b58stub(sigBytes(5)) && r.st.forgot === 0, r.st);
      r = await run(signer, ANS.nodeRefusal);
      ok("a 200 node refusal → forgotten, error shown, PAY back (nothing was sent; the next payment is not blocked)", r.st.submitted === null && r.st.forgot === 1 && !isOff(r.btn), r.st);
      ok("…and PAY IN CLKN is off while the SOL payment waits on the wallet (two payments could run at once)", r.st.clknOffMidPay === true, r.st);
      r = await run({ signAndSendTransaction: async () => { throw new Error("WalletSendTransactionError: bridge closed"); } }, ANS.ok, { thenPayClkn: true });
      ok("a sign-and-send wallet that throws after approval → PAY stays off and says it may have sent (it was re-enabled)", isOff(r.btn) && /may have sent/i.test(r.out), { off: isOff(r.btn), out: r.out });
      ok("…and PAY IN CLKN stays off too — the hold covers every pay button (it stayed live: a second month)", isOff(r.clkn) && r.held === true, { clkn: isOff(r.clkn), held: r.held });
      ok("…and both LOOK off while held: grey, not the live orange (an aria-disabled button without ck-busy keeps its live colour)", looksOff(r.btn) && looksOff(r.clkn), { sol: looksOff(r.btn), clkn: looksOff(r.clkn) });
      ok("…and pressing PAY IN CLKN anyway asks the wallet for nothing and says a payment may already have been sent", r.second && r.second.asked === 0 && /may already have been sent/i.test(r.second.out), r.second);
      r = await run({ signAndSendTransaction: async () => { throw Object.assign(new Error("User rejected the request."), { code: 4001 }); } }, ANS.ok);
      ok("…a decline → PAY back", !isOff(r.btn) && !looksOff(r.btn), { off: isOff(r.btn) });
      ok("…a decline → PAY IN CLKN back too, and no hold", !isOff(r.clkn) && r.held === false, { clkn: isOff(r.clkn), held: r.held });
    } else { fail += 9; }

    // The payment being verified holds the page: the buttons are off (pressing them was refused while they
    // looked live), and that holds even in a browser that cannot save it (the guard read only localStorage,
    // so after "still not final" PAY came back and a second month could be paid).
    const store = ["function remember(", "function pending(", "function forget(", "function forgetIf(", "function inFlight(", "function forgetHold(", "function quoteStale(", "function offerClear(", "function refreshPay(", "function provenNeverLands("].map((h) => lift(html, h));
    const submitSrc = lift(html, "async function submit(");
    ok("remember / pending / forget / refreshPay / submit are found", store.every(Boolean) && !!submitSrc);
    if (store.every(Boolean) && submitSrc && fn) {
      const blocked = () => ({ getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("SecurityError"); }, removeItem() { throw new Error("SecurityError"); } });
      const working = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
      async function storeRun(storage, verify) {
        const els = {}; const el = (id) => els[id] || (els[id] = fakeEl({ id, value: "", querySelector: () => null }));
        let asked = 0;
        const CU = loadCluckUtil((m) => {
          if (m === "getLatestBlockhash") return ANS.ok({ value: { blockhash: "BHH", lastValidBlockHeight: 1 } });
          if (m === "sendTransaction") return ANS.route500();   // no clear answer: the page verifies the signature it holds
          throw new Error("unexpected " + m);
        });
        // The accessible page also calls the shared screen-reader helpers; this vm has no document, and
        // their DOM work is not under test.
        for (const k of ["announce", "focusAfter", "fieldError", "clearFieldError"]) CU[k] = () => {};
        const PK = function (s) { this.s = s; };
        const ctx = {
          $: el, esc: String, WALLET: "OWNER", PID: "proj", PROJECT: { symbol: "P", operatorWallets: ["OWNER"] }, PAYTO: { sol: "PAYTO" }, QUOTE: { id: "Q1", lamports: 1 },
          PROVIDER: { signTransaction: async () => { asked++; return { signatures: [{ signature: sigBytes(5) }], serialize: () => new Uint8Array([1]) }; } },
          localStorage: storage, ensureLibs: async () => {}, b58enc: b58stub, bytesToB64: () => "AAAA",
          fetch: async () => ({ json: async () => verify }), setTimeout: (f) => setImmediate(f),
          solanaWeb3: { PublicKey: PK, Transaction: function () { this.add = () => {}; } }, splToken: { createSolTransferInstruction: () => ({}) },
          CluckUtil: CU, CluckWallet: { asTransaction: (x) => x }, String, Promise, Error, BigInt, JSON, Date, encodeURIComponent,
        };
        vm.createContext(ctx);
        vm.runInContext("var payHeld = false, paying = false, MEM = null, STORED = true, KEY = 'hubpay:proj', QUOTE_AT = Date.now(), lastUnjudged = false, lastAbsent = false, pastedPaid = false;\n" + store.join("\n") + "\nfunction otherRecord(){ return inFlight(); }\nfunction asSig(v){ return typeof v === 'string' && v ? v : null; }" + "\n" + helpers + "\n" + (buttons || "") + "\n" + submitSrc + "\n" + fn + "\nthis.__pay = payNow;", ctx);
        await ctx.__pay("sol");
        const first = { sol: isOff(el("paySol")), clkn: isOff(el("payClkn")), out: el("out").innerHTML, sigIn: el("sigIn").value };
        await ctx.__pay("clkn");
        return { first, asked, out2: el("out").innerHTML };
      }
      const notFinal = { ok: false, retry: true, error: "not_final_yet" };
      let r = await storeRun(blocked(), notFinal);
      ok("storage blocked, payment still not final → BOTH pay buttons stay off (PAY came back: a second month)", r.first.sol && r.first.clkn, r.first);
      ok("…the page says a reload would forget it, and leaves the signature in the SUBMIT box", /could not save the payment/.test(r.first.out) && r.first.sigIn === b58stub(sigBytes(5)), { out: r.first.out.slice(0, 160), sigIn: r.first.sigIn });
      ok("…and pressing PAY anyway asks the wallet for nothing", r.asked === 1 && /still being verified/.test(r.out2), { asked: r.asked, out: r.out2.slice(0, 120) });
      r = await storeRun(working(), notFinal);
      ok("storage working, payment still not final → both off too (they looked live while every press was refused)", r.first.sol && r.first.clkn && /Reload this page in a minute/.test(r.first.out) && r.asked === 1, { first: r.first, asked: r.asked });
      r = await storeRun(working(), { ok: true, access: { state: "active", paidThroughUnix: 2e9 } });
      ok("…and once it verifies, both come back (paying again is a real next month)", !r.first.sol && !r.first.clkn && /Paid\./.test(r.first.out), r.first);
    } else { fail += 5; }
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nSwap desk page — a lost answer after the signed swap was handed over holds the button\n");
  await guard(async () => {
    const html = read("public/swap.html");
    const handler = lift(html, "$('#swapBtn').addEventListener('click', function()");
    const gate = lift(html, "function gate(");
    ok("the swap handler and gate() are found", !!handler && !!gate);
    async function run(submitAnswer) {
      const els = {};
      const el = (sel) => els[sel] || (els[sel] = { sel, disabled: false, innerHTML: "", textContent: "", className: "", value: "1", dataset: { bal: "10" }, style: {}, listeners: {}, addEventListener(t, f) { this.listeners[t] = f; } });
      let submits = 0;
      const ctx = {
        $: el, esc: String, busy: false, curQuote: { quote: "Q", outUi: 1 }, connected: true, quoteTimer: 0,
        provider: { signTransaction: async () => ({ signatures: [{ signature: sigBytes(6) }], serialize: () => new Uint8Array([1]) }) },
        solanaWeb3: { Transaction: { from: () => ({}) } }, CluckWallet: { b58encode: b58stub },
        fetch: async (u) => {
          if (u === "/api/swap/build") return { status: 200, json: async () => ({ ok: true, txBase64: "AAAA", buildToken: "T" }) };
          submits++; return submitAnswer();
        },
        say: (t) => { el("#msg").textContent = t; }, refreshQuote() {}, loadBalance() {}, loadInventory() {}, grp: String, symOf: String, inMint: () => "A", outMint: () => "B",
        clearInterval() {}, atob: (s) => Buffer.from(s, "base64").toString("binary"), btoa: (s) => Buffer.from(s, "binary").toString("base64"),
        Uint8Array, String, Promise, Error, JSON, parseFloat, isFinite, encodeURIComponent,
      };
      vm.createContext(ctx);
      vm.runInContext("var swapHeld = false;\n" + gate + "\n" + handler + ");", ctx);
      el("#swapBtn").listeners.click();
      await settle(() => vm.runInContext("busy", ctx) === false);
      return { btn: el("#swapBtn"), msg: el("#msg"), submits };
    }
    if (handler && gate) {
      let r = await run(() => { throw new TypeError("Failed to fetch"); });
      ok("a dropped connection on /api/swap/submit → Swap stays off ('check your wallet, then reload') — it was re-armed", r.btn.disabled === true && /reload/i.test(r.btn.textContent), { disabled: r.btn.disabled, text: r.btn.textContent });
      ok("…and the page says it may have gone through, linking the wallet's signature", /may have/i.test(r.msg.innerHTML) && /LOCALSIG64_6/.test(r.msg.innerHTML), r.msg.innerHTML);
      r = await run(() => ({ status: 500, json: async () => ({ ok: false, error: "internal" }) }));
      ok("a 500 from the desk → held", r.btn.disabled === true && /reload/i.test(r.btn.textContent), { text: r.btn.textContent });
      r = await run(() => ({ status: 200, json: async () => ({ ok: false, error: "the network didn't confirm the send — check your wallet before retrying" }) }));
      ok("the desk's own 'didn't confirm the send' answer → held", r.btn.disabled === true && /reload/i.test(r.btn.textContent), { text: r.btn.textContent });
      r = await run(() => ({ status: 409, json: async () => ({ ok: false, error: "the price moved while you were signing — nothing was traded, grab a fresh quote" }) }));
      ok("a definitive refusal ('nothing was traded') → not held", !/reload/i.test(r.btn.textContent), { text: r.btn.textContent });
    } else { fail += 5; }
  });

  // ════════════════════════════════════════════════════════════════════════════════════════════
  console.log("\nFirepit + Seeker Hatchery — honest outcomes after signing\n");
  await guard(async () => {
    const html = read("public/firepit.html");
    const fn = lift(html, "function sendMayHaveLanded(");
    ok("Firepit has sendMayHaveLanded()", !!fn);
    if (fn) {
      const CU = loadCluckUtil(ANS.nodeRefusal);
      const ctx = { CluckUtil: CU, String };
      vm.createContext(ctx); vm.runInContext(fn + "\nthis.__f = sendMayHaveLanded;", ctx);
      const f = ctx.__f;
      ok("Firepit: an ambiguous 5xx on its own send may have landed; an answered refusal did not", f("send", { ambiguous: true, httpStatus: 500 }) === true && f("send", { rpcError: true, httpStatus: 200 }) === false);
      ok("Firepit: a wallet error after approval may have landed; a decline or an error before the send did not", f("wallet-send", new Error("bridge closed")) === true && f("wallet-send", Object.assign(new Error("User rejected"), { code: 4001 })) === false && f(null, new Error("x")) === false);
    } else { fail += 2; }
    ok("Firepit: both jobs report an unclear send as 'we couldn't tell', not 'failed'", (html.match(/sendMayHaveLanded\(sendStage, e\)/g) || []).length === 2);
    const hx = read("src/seeker/tools/Hatchery.jsx");
    ok("Seeker Hatchery: 'offline' after signing is the plain retry card ONLY when the device was offline before /submit", /const offlineBefore = typeof navigator !== "undefined" && navigator\.onLine === false;/.test(hx) && /subRes\.kind === "offline" && offlineBefore/.test(hx));
  });

  console.log(`\n${fail ? fail + " FAILED, " : ""}${pass} passed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
