#!/usr/bin/env node
"use strict";
// Security review 2026-12-22, round 2 (R2-MONEY-2 / R2-MONEY-4): Hub platform-access verification
// (POST /api/hub/:project/access?sig=&quote=) took lib/buycomp-payout.js's lockAcquire as if it
// were a per-signature lock. It is not: that module has ONE store key for every caller
// ("buyCompPayoutLock"), whatever id is passed. So
//   - a buy-comp payout run, which now heartbeats that key for its whole length, refused every
//     access verification for the whole run (409 "already being verified"); once the run outlived
//     the quote, the reload pruned the quote and the page told the operator to pay again;
//   - anyone could hold the global payout lock through this unauthenticated route (any 80-100
//     character "signature" and a free quote id) for as long as its getTx took (no timeout), so the
//     owner's buy-comp run=1, the CUNA weekly payout and Hub managed sends answered 409.
// Pinned here:
//   1. a payout run holding the global payout lock does not block an access verification;
//   2. an access verification in flight never holds (or touches) the global payout lock;
//   3. the same signature verified twice at once: one waits (409 retry), one grants, one payment;
//   4. two different payments for one project verify side by side and both count (no lost month);
//   5. a chain read that never answers gives up within the timeout, nothing consumed, and the
//      signature can be verified again;
//   6. a quote that a verification was attempted against is kept past the prune, so a reload does
//      not strand the payment; a quote nobody tried to redeem is still pruned as before;
//   7. a payment already recorded is reported back even after its quote was pruned;
//   8. a signature another process recorded while this request waited on the chain is not granted
//      a second time;
//   9. the per-signature locks leave nothing behind in the store.
// Review round 3 (R3-MONEY-2 / -3 / -5 / -7). Also pinned here:
//  10. a payment the node does not return yet (getTx -> null, it reads at `finalized`) is a
//      retryable 202 "not visible yet", never a definitive 400; only meta.err is definitive;
//  11. getTx's JSON-RPC reply: an error body throws (-> the retryable 503), never "not found";
//  12. a hand payment submitted after a reload (the page now holds a newer quote) is checked
//      against the quote in the SAME project's book whose window holds its block time — even
//      more than 40 minutes later — and never against another project's; when no quote fits, the
//      answer does not say "request a new quote";
//  13. a POST refused by the busy lock still marks its quote attempted, and the per-project cap
//      evicts unattempted quotes before attempted ones;
//  14. a registry write that did not reach the volume leaves nothing in memory, so the retry
//      verifies afresh instead of answering "recovered" for a month a restart would drop.
//
// Offline, no keys: the REAL lib/hub/routes.js closures on an in-memory kv, driven through a tiny
// Express stand-in. The chain read (getTx) is a function this test controls.
const os = require("os");
const fs = require("fs");
const path = require("path");
// lib/buycomp-payout.js is pure, but other requires in lib/hub/routes.js may load lib/kvstore.js,
// which reads DATA_DIR at require time. Point it at a throwaway directory.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-hub-access-"));
const assert = require("assert");
const store = require("../lib/hub/store");
const proj = require("../lib/hub/project");
const access = require("../lib/hub/access");
const accessPay = require("../lib/hub/access-pay");
const routes = require("../lib/hub/routes");
const bp = require("../lib/buycomp-payout");

const W = {
  OP: "8kQTLwvxJd8ZoEHVEmz8AzE5cVQyMYccUFEbEg5xJ5CY", FUND: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  PAYSOL: "7LHBcRYosycMBwBqxBHeRiDQohYzpppDALKYVT4TNY5H", PAYCLKN: "2zMCUkE9pBjcC7ihtLqm28EsCoEHVmCdJYr5262EuPy8",
  CLKN: "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS",
  MINT_A: "4yro2xbCxMFVvygCsj5FZMgZnVCb8EqcbPGTbSGCgDBc", MINT_B: "J75JNYoDjz8HnpkuGA43zZK5WA8v1Xk34ogKybRnBthZ",
};
const TOK = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
// A distinct 88-character base58 string per n (the route only checks its shape; the chain read is ours).
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIG = (n) => { let s = "", x = n + 1; while (x > 0) { s = B58[x % 58] + s; x = Math.floor(x / 58); } return ("5" + s.padStart(6, "1") + "k".repeat(88)).slice(0, 88); };
const URL = "/api/hub/:project/access";
const TX_TIMEOUT_MS = 300;

// A controllable clock (the quote book prunes on Date.now()).
const realNow = Date.now.bind(Date);
let clockOff = 0;
Date.now = () => realNow() + clockOff;

let pass = 0, failN = 0;
const queue = [];
const t = (n, f) => queue.push([n, f]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function within(p, ms, what) {
  let timer; const to = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what}: no answer within ${ms} ms (the route hung)`)), ms); });
  return Promise.race([p, to]).finally(() => clearTimeout(timer));
}
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }

function fakeApp() { const h = new Map(); const reg = (p, ...f) => h.set(p, f); return { get: reg, all: reg, post: reg, handlers: h }; }
function fakeRes() { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => {}; return r; }
async function call(app, p, { method = "POST", params = {}, query = {}, headers = {} } = {}) {
  const fns = app.handlers.get(p); const req = { method, params, query, body: {}, headers, cluckDirect: false }; const res = fakeRes();
  for (const fn of fns) { let n = false; await fn(req, res, () => { n = true; }); if (!n) break; }
  return res;
}

// A landed SOL payment from the operator wallet to the platform wallet, at `blockTimeMs`.
function solTx({ payer = W.OP, lamports = 500_000_000, blockTimeMs = Date.now() } = {}) {
  return {
    slot: 42, blockTime: Math.floor(blockTimeMs / 1000),
    meta: { err: null, preBalances: [10_000_000_000, 1_000_000], postBalances: [10_000_000_000 - lamports - 5000, 1_000_000 + lamports], preTokenBalances: [], postTokenBalances: [] },
    transaction: { message: { accountKeys: [payer, W.PAYSOL] } },
  };
}

function setup({ wrapKv } = {}) {
  const kv = wrapKv ? wrapKv(store.memoryKv()) : store.memoryKv();
  const mk = (id, mint) => proj.validateProject({ id, label: id.toUpperCase(), symbol: id.toUpperCase(), mint, fundingWallet: W.FUND, operatorWallets: [W.OP] }, { decimals: 9, tokenProgram: TOK, extensions: [] });
  let reg = proj.approveProject({}, mk("pa", W.MINT_A), { nowUnix: Math.floor(Date.now() / 1000) });
  reg = proj.approveProject(reg, mk("pb", W.MINT_B), { nowUnix: Math.floor(Date.now() / 1000) });
  store.writeRegistry(kv, reg);
  const used = new Set();
  const sigStore = { has: (s) => used.has(s), add: (s) => { if (used.has(s)) return false; used.add(s); return true; } };
  const ctl = { getTx: async () => null, calls: [] };
  const app = fakeApp();
  routes.mount(app, {
    kv, adminAuthOK: () => false, publicErrMsg: (e) => (e && e.message) || String(e), secret: "sec-test-secret",
    vault: {}, connection: () => ({}), scanDeps: async () => ({ scan: async () => [] }), alert: () => {},
    sigStore, clknPriceInSol: async () => 0, payTo: () => ({ sol: W.PAYSOL, clkn: W.PAYCLKN }), clknMint: W.CLKN, clknDecimals: 9,
    getTx: (s) => { ctl.calls.push(s); return ctl.getTx(s); },
    accessTxTimeoutMs: TX_TIMEOUT_MS,
  });
  const quote = async (project = "pa") => {
    const r = await call(app, URL, { method: "GET", params: { project } });
    assert.strictEqual(r.statusCode, 200, "GET quote: " + JSON.stringify(r.body));
    return r.body.quote;
  };
  const post = (project, sig, q) => call(app, URL, { params: { project }, query: { sig, quote: q.id } });
  const payments = (project) => ((store.readRegistry(kv)[project].access || {}).payments || []);
  const untilCalls = async (n) => { for (let i = 0; i < 200 && ctl.calls.length < n; i++) await sleep(5); return ctl.calls.length >= n; };
  return { kv, app, ctl, sigStore, quote, post, payments, untilCalls };
}

t("1. a buy-comp payout run holding the global payout lock does not block an access verification", async () => {
  const { kv, ctl, quote, post, payments } = setup();
  const q = await quote();
  const run = bp.lockAcquire(kv, "bc_long_run");
  assert.ok(run.ok, "the payout run took the lock");
  assert.ok(bp.lockRefresh(kv, run.token), "and heartbeats it");
  ctl.getTx = async () => solTx({ lamports: q.lamports });
  const r = await within(post("pa", SIG(1), q), 3000, "access POST");
  assert.strictEqual(r.statusCode, 200, "the payment verifies while the run holds its lock: " + JSON.stringify(r.body));
  assert.strictEqual(payments("pa").length, 1);
  const L = bp.lockState(kv);
  assert.ok(L && L.token === run.token, "the payout run still holds its own lock, untouched: " + JSON.stringify(L));
});

t("2. an access verification in flight never holds the global payout lock (a stranger cannot block the owner's payout)", async () => {
  const { kv, ctl, quote, post, untilCalls } = setup();
  const q = await quote();
  const d = deferred();
  ctl.getTx = () => d.promise;
  const p = post("pa", SIG(2), q);   // any 80-100 character signature reaches the chain read
  assert.ok(await untilCalls(1), "the verification is waiting on the chain");
  const owner = bp.lockAcquire(kv, "bc_owner_run");
  const ok = owner.ok;
  if (owner.token) bp.lockRelease(kv, owner.token);
  d.resolve(null);
  await within(p, 3000, "access POST");
  assert.ok(ok, "the owner's payout run could take the payout lock while the access verification waited: " + JSON.stringify(owner));
});

t("3. the same signature verified twice at once: one waits (409 retry), one grants, one payment", async () => {
  const { ctl, quote, post, payments, untilCalls } = setup();
  const q = await quote();
  const d = deferred();
  ctl.getTx = () => d.promise;
  const p1 = post("pa", SIG(3), q);
  assert.ok(await untilCalls(1));
  const r2 = await within(post("pa", SIG(3), q), 3000, "second POST");
  assert.strictEqual(r2.statusCode, 409, JSON.stringify(r2.body));
  assert.strictEqual(r2.body.retry, true, "the second one is told to retry");
  assert.strictEqual(r2.body.verdict, undefined, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(r2.body));
  d.resolve(solTx({ lamports: q.lamports }));
  const r1 = await within(p1, 3000, "first POST");
  assert.strictEqual(r1.statusCode, 200, JSON.stringify(r1.body));
  assert.strictEqual(payments("pa").filter((x) => x.sig === SIG(3)).length, 1, "one payment row");
  assert.strictEqual(ctl.calls.length, 1, "one chain read");
});

t("4. two different payments for one project verify side by side and both count (no lost month)", async () => {
  const { ctl, quote, post, payments, untilCalls } = setup();
  const q1 = await quote(), q2 = await quote();
  const d1 = deferred(), d2 = deferred();
  ctl.getTx = (s) => (s === SIG(41) ? d1.promise : d2.promise);
  const p1 = post("pa", SIG(41), q1);
  const p2 = post("pa", SIG(42), q2);
  const both = await untilCalls(2);
  d2.resolve(solTx({ lamports: q2.lamports }));   // the second lands first
  const r2 = await within(p2, 3000, "POST 2");
  d1.resolve(solTx({ lamports: q1.lamports }));
  const r1 = await within(p1, 3000, "POST 1");
  assert.ok(both, "both payments reached the chain read: " + JSON.stringify({ r2: r2.statusCode, body: r2.body }));
  assert.strictEqual(r1.statusCode, 200, JSON.stringify(r1.body));
  assert.strictEqual(r2.statusCode, 200, JSON.stringify(r2.body));
  const pays = payments("pa");
  assert.deepStrictEqual(pays.map((x) => x.sig).sort(), [SIG(41), SIG(42)].sort(), "both payments are on the ledger: " + JSON.stringify(pays));
  const last = pays[pays.length - 1];
  assert.ok(last.coversUntilUnix - pays[0].atUnix >= 2 * access.MONTH_DAYS * 86400 - 5, "two months, stacked: " + JSON.stringify(pays));
});

t("5. a chain read that never answers gives up within the timeout — nothing consumed, the signature can be verified again", async () => {
  const { ctl, sigStore, quote, post, payments } = setup();
  const q = await quote();
  ctl.getTx = () => new Promise(() => {});   // a node that never answers
  const t0 = Date.now();
  const r = await within(post("pa", SIG(5), q), 3000, "access POST with a hung chain read");
  assert.strictEqual(r.statusCode, 503, JSON.stringify(r.body));
  assert.strictEqual(r.body.verdict, undefined, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(r.body));
  assert.strictEqual(r.body.retry, true);
  assert.ok(Date.now() - t0 < 2000, "answered near the timeout");
  assert.strictEqual(payments("pa").length, 0, "nothing granted");
  assert.ok(!sigStore.has("hub-access:" + SIG(5)), "nothing consumed");
  ctl.getTx = async () => solTx({ lamports: q.lamports });
  const r2 = await within(post("pa", SIG(5), q), 3000, "retry");
  assert.strictEqual(r2.statusCode, 200, "the lock was released, so the retry verifies: " + JSON.stringify(r2.body));
});

t("6. a quote that a verification was attempted against outlives the prune, so a reload does not strand the payment", async () => {
  const { ctl, quote, post, payments } = setup();
  clockOff = 0;
  const T0 = Date.now();
  const q = await quote();
  const qIdle = await quote();
  ctl.getTx = async () => null;   // not final at this read yet
  const r1 = await within(post("pa", SIG(6), q), 3000, "first attempt");
  assert.notStrictEqual(r1.statusCode, 200, "nothing to grant yet: " + JSON.stringify(r1.body));
  clockOff = (accessPay.QUOTE_TTL_MIN * 60e3) + accessPay.QUOTE_LATE_MS + 60e3;   // past expiry + the late grace
  await quote();   // the reload: issuing a new quote prunes the book
  ctl.getTx = async () => solTx({ lamports: q.lamports, blockTimeMs: T0 + 60e3 });   // landed inside the quote's window
  const r2 = await within(post("pa", SIG(6), q), 3000, "after the reload");
  const rIdle = await within(post("pa", SIG(66), qIdle), 3000, "the idle quote");
  clockOff = 0;
  assert.strictEqual(r2.statusCode, 200, "the attempted quote still redeems its in-window payment: " + JSON.stringify(r2.body));
  // Review round 3 (R3-MONEY-2): a quote nobody tried to redeem yet is kept too, inside the
  // one-day ceiling — a hand payment made against it before a reload must still verify. (Round 2
  // pinned that it was pruned; that prune is what stranded the hand payment.)
  assert.strictEqual(rIdle.statusCode, 200, "an unattempted quote still redeems its in-window payment: " + JSON.stringify(rIdle.body));
  assert.strictEqual(payments("pa").length, 2);
});

t("7. a payment already recorded is reported back even after its quote was pruned", async () => {
  const { ctl, quote, post, payments } = setup();
  clockOff = 0;
  const q = await quote();
  ctl.getTx = async () => solTx({ lamports: q.lamports });
  const r1 = await within(post("pa", SIG(7), q), 3000, "pay");
  assert.strictEqual(r1.statusCode, 200, JSON.stringify(r1.body));
  clockOff = 3 * 86400e3;   // days later: every quote is long gone from the book
  await quote();
  const r2 = await within(post("pa", SIG(7), q), 3000, "recover");
  clockOff = 0;
  assert.strictEqual(r2.statusCode, 200, "the same signature reports the period it bought: " + JSON.stringify(r2.body));
  assert.strictEqual(r2.body.recovered, true);
  assert.strictEqual(payments("pa").length, 1, "and is not counted twice");
  // the one-day ceiling still prunes a quote nobody redeemed
  clockOff = 0;
  const qOld = await quote();
  clockOff = 2 * 86400e3;
  await quote();
  const r3 = await within(post("pa", SIG(77), qOld), 3000, "a quote past the ceiling");
  clockOff = 0;
  assert.strictEqual(r3.statusCode, 400, JSON.stringify(r3.body));
  assert.ok(/unknown or expired quote/.test(String(r3.body.error)), JSON.stringify(r3.body));
  assert.strictEqual(r3.body.verdict, true, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(r3.body));
  assert.ok(/do not pay again/.test(String(r3.body.error)), "…and never just 'pay against a new one': " + JSON.stringify(r3.body));
});

t("8. a signature another process recorded while this request waited on the chain is not granted a second time", async () => {
  const { kv, ctl, quote, post, payments, untilCalls } = setup();
  const q = await quote();
  const d = deferred();
  ctl.getTx = () => d.promise;
  const p = post("pa", SIG(8), q);
  assert.ok(await untilCalls(1));
  // Another Railway process verified the same signature for project pb meanwhile.
  const reg = store.readRegistry(kv);
  reg.pb = { ...reg.pb, access: access.applyPayment(reg.pb.access, { sig: SIG(8), atUnix: Math.floor(Date.now() / 1000), kind: "sol", lamports: q.lamports }) };
  store.writeRegistry(kv, reg);
  d.resolve(solTx({ lamports: q.lamports }));
  const r = await within(p, 3000, "access POST");
  assert.strictEqual(r.statusCode, 409, "refused, not granted twice: " + JSON.stringify(r.body));
  assert.strictEqual(r.body.verdict, true, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(r.body));
  assert.strictEqual(payments("pa").length, 0, "project pa got nothing");
  assert.strictEqual(payments("pb").length, 1, "pb keeps its one");
});

t("9. the per-signature locks leave nothing behind in the store", async () => {
  const { kv, ctl, quote, post } = setup();
  const q = await quote();
  ctl.getTx = async () => null;
  const sigs = Array.from({ length: 25 }, (_, i) => SIG(100 + i));
  for (const s of sigs) await within(post("pa", s, q), 3000, "POST " + s.slice(0, 10));
  // A lock keyed "…:" + sig would leave one kv key per random signature for good (the kv has no
  // delete). Nothing in the store may still name any of these signatures.
  const dump = JSON.stringify(kv.dump());
  const left = sigs.filter((s) => dump.includes(s));
  assert.deepStrictEqual(left, [], "the store still names " + left.length + " of the signatures");
  assert.strictEqual(bp.lockState(kv), null, "the global payout lock was never taken");
});

t("10. a payment the node does not return yet is a retryable 202 'not visible yet'; only meta.err is definitive", async () => {
  const { ctl, sigStore, quote, post, payments } = setup();
  clockOff = 0;
  const q = await quote();
  ctl.getTx = async () => null;   // just sent: a `finalized` read answers null for ~13 s
  const r1 = await within(post("pa", SIG(10), q), 3000, "first check");
  assert.strictEqual(r1.statusCode, 202, "retryable, not a refusal: " + JSON.stringify(r1.body));
  assert.strictEqual(r1.body.verdict, false, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(r1.body));
  assert.strictEqual(r1.body.retry, true, JSON.stringify(r1.body));
  assert.ok(/not visible on chain yet/.test(String(r1.body.error)) && /nothing consumed/.test(String(r1.body.error)), JSON.stringify(r1.body));
  assert.strictEqual(payments("pa").length, 0);
  assert.ok(!sigStore.has("hub-access:" + SIG(10)), "nothing consumed");
  ctl.getTx = async () => solTx({ lamports: q.lamports });
  const r2 = await within(post("pa", SIG(10), q), 3000, "once final");
  assert.strictEqual(r2.statusCode, 200, JSON.stringify(r2.body));
  // a transaction that failed on chain: definitive, and said as such
  const failed = solTx({ lamports: q.lamports }); failed.meta.err = { InstructionError: [0, "Custom"] };
  ctl.getTx = async () => failed;
  const r3 = await within(post("pa", SIG(11), q), 3000, "failed tx");
  assert.strictEqual(r3.statusCode, 400, JSON.stringify(r3.body));
  assert.strictEqual(r3.body.verdict, true, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(r3.body));
  assert.strictEqual(r3.body.retry, false);
  assert.ok(/failed on chain/.test(String(r3.body.error)), JSON.stringify(r3.body));
  // a chain read that THROWS (what getTx now does on a JSON-RPC error body) is the retryable 503
  ctl.getTx = async () => { throw new Error("the chain read failed: 429 rate limited"); };
  const r4 = await within(post("pa", SIG(12), q), 3000, "rpc error");
  assert.strictEqual(r4.statusCode, 503, JSON.stringify(r4.body));
  assert.strictEqual(r4.body.verdict, undefined, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(r4.body));
  assert.strictEqual(r4.body.retry, true);
});

t("11. getTx's JSON-RPC reply: an error body throws, null is 'not there yet', a result is the transaction; server.js uses it", async () => {
  assert.strictEqual(typeof accessPay.txFromRpcReply, "function", "lib/hub/access-pay.js exports txFromRpcReply");
  assert.throws(() => accessPay.txFromRpcReply({ jsonrpc: "2.0", id: "hub-access", error: { code: 429, message: "rate limited" } }), /429/);
  assert.throws(() => accessPay.txFromRpcReply({ jsonrpc: "2.0", id: "hub-access", error: { code: -32603, message: "internal" } }));
  assert.throws(() => accessPay.txFromRpcReply(null));
  assert.throws(() => accessPay.txFromRpcReply("Too Many Requests"));
  assert.throws(() => accessPay.txFromRpcReply({ jsonrpc: "2.0", id: 1 }), /no result/);
  assert.strictEqual(accessPay.txFromRpcReply({ jsonrpc: "2.0", id: 1, result: null }), null);
  const tx = solTx({});
  assert.strictEqual(accessPay.txFromRpcReply({ jsonrpc: "2.0", id: 1, result: tx }), tx);
  const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const m = src.match(/\n  getTx: async \(sig\) => \{([\s\S]*?)\n  \},/);
  assert.ok(m, "server.js mounts the Hub with a getTx closure");
  assert.ok(/txFromRpcReply\(r\)/.test(m[1]) && !/return r && r\.result/.test(m[1]), "the Hub's getTx passes the reply through txFromRpcReply: " + m[1].slice(-200));
});

t("12. a hand payment submitted after a reload is checked against the quote it was paid against, in the same project's book only", async () => {
  const { ctl, quote, post, payments } = setup();
  clockOff = 0;
  const T0 = Date.now();
  // (a) the reviewer's case: paid against q1 at +1 min, the tab reloaded at +6 min and holds q2
  const q1 = await quote("pa");
  clockOff = 6 * 60e3;
  const q2 = await quote("pa");
  ctl.getTx = async () => solTx({ lamports: q1.lamports, blockTimeMs: T0 + 60e3 });
  const r = await within(post("pa", SIG(120), q2), 3000, "submit with the page's current quote");
  assert.strictEqual(r.statusCode, 200, "verified against q1: " + JSON.stringify(r.body));
  assert.strictEqual(payments("pa").length, 1);
  // (b) the same, but the operator came back 45 minutes later (q1 was never attempted)
  clockOff = 0;
  const q3 = await quote("pa");
  const T3 = Date.now();
  clockOff = 45 * 60e3;
  const q4 = await quote("pa");   // this reload used to prune q3
  ctl.getTx = async () => solTx({ lamports: q3.lamports, blockTimeMs: T3 + 60e3 });
  const rb = await within(post("pa", SIG(121), q4), 3000, "45 minutes later");
  assert.strictEqual(rb.statusCode, 200, "q3 is still in the book and its window holds the payment: " + JSON.stringify(rb.body));
  assert.strictEqual(payments("pa").length, 2);
  // (c) never another project's quote: pb holds the only quote whose window fits
  clockOff = 0;
  const TB = Date.now();
  await quote("pb");
  clockOff = 3 * 86400e3;   // pa's own quotes are all past the one-day ceiling by now
  const qa = await quote("pa");
  ctl.getTx = async () => solTx({ lamports: qa.lamports, blockTimeMs: TB + 60e3 });
  const rc = await within(post("pa", SIG(122), qa), 3000, "another project's quote");
  clockOff = 0;
  assert.strictEqual(rc.statusCode, 400, "pb's quote is never used for pa: " + JSON.stringify(rc.body));
  assert.strictEqual(rc.body.verdict, true, "verdict flag (the pay page offers a clear only on a verdict): " + JSON.stringify(rc.body));
  assert.strictEqual(rc.body.detail && rc.body.detail.reason, "outside_quote_window", JSON.stringify(rc.body));
  assert.ok(!/request a new quote/.test(String(rc.body.error)) && /do not pay again/i.test(String(rc.body.error)), "not 'request a new quote': " + JSON.stringify(rc.body.error));
  assert.strictEqual(payments("pa").length, 2);
  assert.strictEqual(payments("pb").length, 0);
});

t("13. a POST refused by the busy lock still marks its quote attempted", async () => {
  const { kv, ctl, quote, post } = setup();
  clockOff = 0;
  const q = await quote("pa");
  // a full lock row (a flood of slow random-signature POSTs)
  const full = {}; for (let i = 0; i < 1000; i++) full["f" + i] = { at: Date.now(), token: "x" + i };
  kv.set("hub-access-verify-locks", full);
  ctl.getTx = async () => null;
  const r = await within(post("pa", SIG(130), q), 3000, "busy");
  assert.strictEqual(r.statusCode, 503, JSON.stringify(r.body));
  const marked = (kv.get("hub:quotes:pa", {}) || {})[q.id];
  assert.ok(marked && Number(marked.verifyAttemptMs) > 0, "the quote is marked attempted even though the lock was busy: " + JSON.stringify(marked));
  kv.set("hub-access-verify-locks", {});
});

t("13b. the per-project cap evicts unattempted quotes before a quote a verification was attempted against", async () => {
  const { kv, ctl, quote, post } = setup();
  clockOff = 0;
  const q = await quote("pa");
  ctl.getTx = async () => null;   // an ordinary first check: not visible yet, the quote gets marked
  await within(post("pa", SIG(131), q), 3000, "first check");
  assert.ok(Number(((kv.get("hub:quotes:pa", {}) || {})[q.id] || {}).verifyAttemptMs) > 0, "marked by the first check");
  // the cap: 999 fresh unattempted quotes beside the attempted (and oldest) one
  const book = kv.get("hub:quotes:pa", {}) || {};
  const now = Date.now();
  for (let i = 0; i < 999; i++) book["q_fill" + i] = { id: "q_fill" + i, tier: q.tier, atMs: now + 1000 + i, expiresMs: now + 1000 + i + 30 * 60e3, lamports: q.lamports, clknRaw: null, clknDecimals: 9 };
  kv.set("hub:quotes:pa", book);
  await quote("pa");   // over the cap: one quote must go
  const after = kv.get("hub:quotes:pa", {}) || {};
  assert.ok(after[q.id], "the attempted quote survives the cap (an unattempted one went instead)");
  assert.ok(Object.keys(after).length <= 1000, "the cap still holds: " + Object.keys(after).length);
  ctl.getTx = async () => solTx({ lamports: q.lamports, blockTimeMs: q.atMs + 60e3 });
  const r2 = await within(post("pa", SIG(131), q), 3000, "after the cap");
  assert.strictEqual(r2.statusCode, 200, JSON.stringify(r2.body));
});

t("14. a registry write that did not reach the volume leaves nothing in memory; the retry verifies afresh", async () => {
  // lib/kvstore.js setVerified assigns the value in memory, THEN persists, and answers false on a
  // failed persist without undoing the assignment. This kv does exactly that for the registry, once.
  let failNext = false;
  const wrapKv = (base) => ({ ...base, setVerified: (k, v) => { if (k === store.REGISTRY_KEY && failNext) { failNext = false; base.set(k, v); return false; } return base.setVerified(k, v); } });
  const { kv, ctl, sigStore, quote, post, payments } = setup({ wrapKv });
  clockOff = 0;
  const q = await quote("pa");
  ctl.getTx = async () => solTx({ lamports: q.lamports });
  failNext = true;
  const r1 = await within(post("pa", SIG(140), q), 3000, "volume full");
  assert.strictEqual(r1.statusCode, 503, JSON.stringify(r1.body));
  assert.ok(/nothing consumed/.test(String(r1.body.error)), JSON.stringify(r1.body));
  assert.strictEqual(payments("pa").length, 0, "nothing left in memory: " + JSON.stringify(store.readRegistry(kv).pa.access));
  assert.ok(!sigStore.has("hub-access:" + SIG(140)));
  const r2 = await within(post("pa", SIG(140), q), 3000, "retry");
  assert.strictEqual(r2.statusCode, 200, JSON.stringify(r2.body));
  assert.strictEqual(r2.body.recovered, false, "verified and recorded afresh, not 'Already applied' from memory: " + JSON.stringify(r2.body));
  assert.strictEqual(payments("pa").length, 1);
});

(async () => {
  console.log("\nHub access verification has its own per-signature lock (review 2026-12-22 R2-MONEY-2 / R2-MONEY-4)\n");
  for (const [n, f] of queue) {
    try { await f(); pass++; console.log("  ✓ " + n); }
    catch (e) { failN++; console.log("  ✗ " + n + "\n      " + String((e && e.message) || e).slice(0, 600)); }
  }
  console.log(`\n${pass} passed, ${failN} failed`);
  try { fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(failN ? 1 : 0);
})();
