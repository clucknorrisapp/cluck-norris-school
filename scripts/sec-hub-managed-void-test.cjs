#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, P1-025 (group G19): a Project Hub OPERATOR could void a row our managed
// payer had already signed and broadcast, and the owner's next &send= then signed the same amount
// again from our key. Also the root cause the verifiers found: &send='s journal pass reads at
// `finalized` right after a `confirmed` confirm, so landed rows were routinely left unjournaled
// (and so voidable) with nothing ever retrying them.
//
// Offline, no keys: the REAL lib/hub/routes.js closures on an in-memory kv, driven through a tiny
// Express stand-in, with a fake vault whose payoutSpl runs the REAL runPayoutLoop from
// lib/whirlpool-vault.js (so onPaid sees exactly the pending -> confirmed protocol production sees).
const os = require("os");
const fs = require("fs");
const path = require("path");
// lib/whirlpool-vault.js loads lib/kvstore.js, which reads DATA_DIR (default /data) at require time.
// Point it at a throwaway directory so this test can never read or touch a real volume.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-hub-void-"));
const assert = require("assert");
const store = require("../lib/hub/store");
const proj = require("../lib/hub/project");
const attempts = require("../lib/hub/attempts");
const pay = require("../lib/cuna-payout");
const routes = require("../lib/hub/routes");
const operator = require("../lib/hub/operator");
const { runPayoutLoop } = require("../lib/whirlpool-vault");

const W = {
  A: "4Gccq9pESbfNeKiW7M7qi587pYYiaQ4T4zLv3LcriGPs", B: "5WKKoF7LcDRsSfTYxccSEj7hejh9U5ZqcX74C7E5X7HG",
  OP: "8kQTLwvxJd8ZoEHVEmz8AzE5cVQyMYccUFEbEg5xJ5CY", FUND: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  VAULT: "6uGpiHY7VfCryFvcz1QQg7oDG1cUuXTRVvzXBqRQqXpJ", MINT1: "4yro2xbCxMFVvygCsj5FZMgZnVCb8EqcbPGTbSGCgDBc",
};
const TOK = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const NOW = 1_800_000_000, SECRET = "sec-test-secret";
const SIG = (n) => "5" + Array.from({ length: 87 }, (_, i) => "abcdefghjkmnpqrstuvwxyz"[(i * 7 + n) % 23]).join("");
const URL = "/api/hub/:project/payout";
const OWNER = { "x-owner": "1" };

let pass = 0, failN = 0;
const queue = [];
const t = (n, f) => queue.push([n, f]);

function fakeApp() { const h = new Map(); const reg = (p, ...f) => h.set(p, f); return { get: reg, all: reg, post: reg, handlers: h }; }
function fakeRes() { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => {}; return r; }
async function call(app, p, { method = "POST", params = {}, query = {}, headers = {} } = {}) {
  const fns = app.handlers.get(p); const req = { method, params, query, body: {}, headers, cluckDirect: false }; const res = fakeRes();
  for (const fn of fns) { let n = false; await fn(req, res, () => { n = true; }); if (!n) break; }
  return res;
}

// One recipient, one top-level SPL transfer — the shape payoutSpl's prepareOne builds.
const SRC_ATA = "SrcAta1111111111111111111111111111111";
const bal = (accountIndex, owner, amount) => ({ accountIndex, mint: W.MINT1, owner, uiTokenAmount: { amount: String(amount) } });
function txSingle({ wallet, amountRaw, sourceOwner, err = null }) {
  return {
    slot: 42, blockTime: NOW,
    meta: { err, preTokenBalances: [bal(0, sourceOwner, "999999999999999"), bal(1, wallet, 0)], postTokenBalances: [bal(1, wallet, amountRaw)] },
    transaction: { message: { accountKeys: [SRC_ATA, W.B], instructions: [{ program: "spl-token", parsed: { type: "transfer", info: { source: SRC_ATA, destination: W.B, authority: sourceOwner, amount: String(amountRaw) } } }] } },
  };
}

// A managed-payer vault: the REAL runPayoutLoop, with the chain half faked. `outcome(wallet)` is
// "land" (confirm ok) or "stall" (confirm times out — the row stays pending, the transfer may land).
function managedVault(outcome = () => "land") {
  const v = { broadcasts: [], n: 0 };
  v.operatorPubkey = (id) => (id === "hubvault" ? W.VAULT : null);
  v.payoutSpl = async ({ recipients, dryRun, onPaid }) => {
    if (dryRun) return { action: "would-pay", recipients };
    const loop = await runPayoutLoop({
      list: recipients,
      prepareOne: async (r) => { const sig = SIG(300 + (++v.n)); return { sig, submit: async () => { v.broadcasts.push({ wallet: r.wallet, sig, amountRaw: r.amountRaw }); return sig; } }; },
      confirmOne: async (sig) => { const b = v.broadcasts.find((x) => x.sig === sig); if (outcome(b.wallet) === "stall") throw new Error("confirm timed out"); return sig; },
      onPaid,
    });
    return { from: W.VAULT, ...loop };
  };
  return v;
}

function setup({ id, wallets = [W.A], vault, getTx = async () => null, statuses = null }) {
  const kv = store.memoryKv();
  const p = proj.validateProject({ id, label: id.toUpperCase(), symbol: id.toUpperCase().slice(0, 6), mint: W.MINT1, fundingWallet: W.FUND, operatorWallets: [W.OP] }, { decimals: 9, tokenProgram: TOK, extensions: [] });
  store.writeRegistry(kv, proj.approveProject({}, p, { nowUnix: NOW }));
  store.write(kv, id, "state", proj.createVersion({}, store.readRegistry(kv)[id], { poolDailyRaw: "1000000000000" }, { effectiveFrom: "2026-09-17", todayKey: "2026-09-17" }));
  store.write(kv, id, "days", { "2026-09-17T00": { credits: Object.fromEntries(wallets.map((w) => [w, "1000000000"])), at: NOW - 3600 } });
  const alerts = [];
  const app = fakeApp();
  const st = { statuses };
  routes.mount(app, {
    kv, adminAuthOK: (req) => req.headers["x-owner"] === "1", publicErrMsg: (e) => (e && e.message) || String(e), secret: SECRET, vault,
    connection: () => ({ getSignatureStatuses: async (sigs) => ({ value: sigs.map((s) => (st.statuses ? st.statuses(s) : null)) }), getParsedTokenAccountsByOwner: async () => ({ value: [] }) }),
    scanDeps: async () => ({ scan: async () => [] }), getTx: (s) => getTx(s), alert: (m) => alerts.push(m), nowUnix: () => NOW,
  });
  const OPER = { "x-clkn-operator": operator.issueToken(SECRET, { projectId: id, wallet: W.OP }) };
  return { kv, app, alerts, OPER, st, P: { project: id } };
}
const batchOf = (kv, id, bid) => store.read(kv, id, "batches", {})[bid];

t("an OPERATOR cannot void a managed-payer row whose confirm stalled (pending) — and the owner's next &send= pays nobody twice", async () => {
  const vault = managedVault(() => "stall");
  const { kv, app, OPER, P } = setup({ id: "va1", vault });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  const s1 = await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.strictEqual(s1.statusCode, 200, JSON.stringify(s1.body));
  const row = batchOf(kv, "va1", bid).sent[W.A];
  assert.ok(row && row.pending, JSON.stringify(row));
  const v = await call(app, URL, { params: P, query: { void: W.A, batch: bid, sig: row.sig }, headers: OPER });
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.strictEqual(vault.broadcasts.filter((x) => x.wallet === W.A).length, 1, "exactly one transfer to the wallet: " + JSON.stringify(vault.broadcasts));
  assert.strictEqual(v.statusCode, 403, "operator void of our broadcast row is refused: " + JSON.stringify(v.body));
  assert.ok(batchOf(kv, "va1", bid).sent[W.A], "the row is still recorded");
  assert.ok(row.managed === true && row.payer === "hubvault", "the managed row is marked on the row itself: " + JSON.stringify(row));
});

t("an OPERATOR cannot void a CONFIRMED-but-unjournaled managed row (the finalized-lag case)", async () => {
  const vault = managedVault(() => "land");
  const { kv, app, OPER, P } = setup({ id: "va2", vault, getTx: async () => null });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  const s1 = await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.strictEqual(s1.body.send.journal[0].journaled, false, "getTx at finalized returned nothing yet");
  const row = batchOf(kv, "va2", bid).sent[W.A];
  assert.ok(row && !row.pending, "confirmed: " + JSON.stringify(row));
  const v = await call(app, URL, { params: P, query: { void: W.A, batch: bid, sig: row.sig }, headers: OPER });
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.strictEqual(vault.broadcasts.length, 1, "the landed row is not paid again: " + JSON.stringify(vault.broadcasts));
  assert.strictEqual(v.statusCode, 403, JSON.stringify(v.body));
});

t("the OWNER is refused too without force=1; with force=1 the row is voided, its attempt retired, and a resend carries the new signature", async () => {
  const vault = managedVault(() => "stall");
  const { kv, app, P } = setup({ id: "va3", vault });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  const sig1 = batchOf(kv, "va3", bid).sent[W.A].sig;
  const noForce = await call(app, URL, { params: P, query: { void: W.A, batch: bid, sig: sig1 }, headers: OWNER });
  assert.strictEqual(noForce.body.void.ok, false); assert.strictEqual(noForce.body.void.error, "managed_payer_row");
  assert.ok(batchOf(kv, "va3", bid).sent[W.A], "still recorded");
  const forced = await call(app, URL, { params: P, query: { void: W.A, batch: bid, sig: sig1, force: "1" }, headers: OWNER });
  assert.strictEqual(forced.body.void.ok, true, JSON.stringify(forced.body.void));
  const bt = batchOf(kv, "va3", bid);
  assert.ok(!bt.sent[W.A], "voided"); assert.strictEqual(attempts.isLive(bt, W.A), false, "the stale stamp left the live set");
  assert.strictEqual(bt.voided[bt.voided.length - 1].reason, "owner_void_managed");
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  const bt2 = batchOf(kv, "va3", bid);
  assert.strictEqual(vault.broadcasts.length, 2, "the owner's deliberate resend went out");
  assert.strictEqual(bt2.attempts[W.A].sig, bt2.sent[W.A].sig, "the attempt names the NEW signature, not the voided one");
  assert.ok((bt2.attempts[W.A].failed || []).some((a) => a.sig === sig1), "the retired attempt is kept on record");
});

t("an operator may still void a SELF-SIGNED row that never journaled (unchanged)", async () => {
  const vault = managedVault();
  // An ambiguous transaction: two transfers to the wallet in one signature — recorded, not journaled.
  const amb = { slot: 45, blockTime: NOW, meta: { err: null, preTokenBalances: [bal(0, W.FUND, "999999999999999"), bal(1, W.A, 0), bal(2, W.A, 0)], postTokenBalances: [bal(1, W.A, "500000000"), bal(2, W.A, "500000000")] },
    transaction: { message: { accountKeys: [SRC_ATA, W.B, W.OP], instructions: [
      { program: "spl-token", parsed: { type: "transfer", info: { source: SRC_ATA, destination: W.B, authority: W.FUND, amount: "500000000" } } },
      { program: "spl-token", parsed: { type: "transfer", info: { source: SRC_ATA, destination: W.OP, authority: W.FUND, amount: "500000000" } } }] } } };
  const { kv, app, OPER, P } = setup({ id: "va4", vault, getTx: async () => amb });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OPER })).body.created.id;
  const sent = await call(app, URL, { params: P, query: { sent: JSON.stringify([{ wallet: W.A, sig: SIG(77) }]), batch: bid }, headers: OPER });
  assert.deepStrictEqual(sent.body.sent.recorded, [W.A], JSON.stringify(sent.body));
  const v = await call(app, URL, { params: P, query: { void: W.A, batch: bid, sig: SIG(77) }, headers: OPER });
  assert.strictEqual(v.statusCode, 200); assert.strictEqual(v.body.void.ok, true, JSON.stringify(v.body.void));
  assert.ok(!batchOf(kv, "va4", bid).sent[W.A]);
});

t("&send= skips a wallet that still has a live attempt but no sent row (a void from before the guard); owner force=1 clears it", async () => {
  const vault = managedVault(() => "stall");
  const { kv, app, P } = setup({ id: "va5", vault });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  // What the OLD void left on disk: the sent row gone, the `submitted` stamp still live.
  const bt = batchOf(kv, "va5", bid); const sig1 = bt.sent[W.A].sig;
  const old = pay.voidSent({ batch: bt, paid: store.read(kv, "va5", "paid", {}), wallet: W.A, sig: sig1, nowUnix: NOW });
  store.writeManyVerified(kv, "va5", { batches: { ...store.read(kv, "va5", "batches", {}), [bid]: old.batch }, paid: old.paid });
  const s2 = await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.deepStrictEqual(s2.body.send.skippedLive, [W.A], JSON.stringify(s2.body.send));
  assert.strictEqual(vault.broadcasts.length, 1, "not paid a second time");
  const forced = await call(app, URL, { params: P, query: { void: W.A, batch: bid, sig: sig1, force: "1" }, headers: OWNER });
  assert.strictEqual(forced.body.void.ok, true, JSON.stringify(forced.body.void));
  assert.strictEqual(attempts.isLive(batchOf(kv, "va5", bid), W.A), false);
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.strictEqual(vault.broadcasts.length, 2, "the owner's explicit clear lets the row be paid");
});

t("&sweep= re-journals a confirmed managed row the &send= pass could not read yet (root cause)", async () => {
  const vault = managedVault(() => "land");
  let finalized = false;
  const getTx = async () => (finalized ? txSingle({ wallet: W.A, amountRaw: "1000000000", sourceOwner: W.VAULT }) : null);
  const { kv, app, P } = setup({ id: "va6", vault, getTx });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  const s1 = await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.strictEqual(s1.body.send.journal[0].journaled, false);
  assert.strictEqual(Object.keys(store.readJournal(kv)).length, 0);
  finalized = true;
  const sw = await call(app, URL, { params: P, query: { sweep: "1", batch: bid }, headers: OWNER });
  assert.strictEqual(sw.statusCode, 200, JSON.stringify(sw.body));
  assert.strictEqual(sw.body.sweep.rechecked, 1, JSON.stringify(sw.body.sweep));
  assert.strictEqual(sw.body.sweep.journal[0].journaled, true, JSON.stringify(sw.body.sweep.journal));
  assert.strictEqual(Object.keys(store.readJournal(kv)).length, 1, "the receipt now exists");
  assert.strictEqual(batchOf(kv, "va6", bid).attempts[W.A].state, "settled");
  const again = await call(app, URL, { params: P, query: { sweep: "1", batch: bid }, headers: OWNER });
  assert.strictEqual(again.body.sweep.checked, 0); assert.strictEqual(Object.keys(store.readJournal(kv)).length, 1, "idempotent");
});

t("a sweep's not-found note no longer tells whoever ran it to void the row", async () => {
  const vault = managedVault(() => "stall");
  const { app, OPER, P } = setup({ id: "va7", vault });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  const sw = await call(app, URL, { params: P, query: { sweep: "1", batch: bid }, headers: OPER });
  const note = sw.body.sweep.stillPending[0].note;
  assert.ok(/do NOT void/.test(note) && /owner/.test(note) && !/^[^]*only if it truly never landed, POST &void=/.test(note), note);
});

t("a sweep that finds the transfer FAILED on chain retires the attempt, so the next &send= pays the wallet", async () => {
  const vault = managedVault(() => "stall");
  const { kv, app, st, P } = setup({ id: "va8", vault });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  st.statuses = () => ({ err: { InstructionError: [1, "Custom"] }, confirmationStatus: "finalized" });
  const sw = await call(app, URL, { params: P, query: { sweep: "1", batch: bid }, headers: OWNER });
  assert.strictEqual(sw.body.sweep.voided.length, 1, JSON.stringify(sw.body.sweep));
  assert.strictEqual(attempts.isLive(batchOf(kv, "va8", bid), W.A), false);
  const s2 = await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.ok(!s2.body.send.skippedLive, JSON.stringify(s2.body.send));
  assert.strictEqual(vault.broadcasts.length, 2, "a definitively failed transfer is paid again");
});

t("a managed run that loses the project's payout lock stops before its next broadcast", async () => {
  const vault = managedVault(() => "land");
  const { kv, app, P } = setup({ id: "va9", wallets: [W.A, W.B], vault });
  const bid = (await call(app, URL, { params: P, query: { export: "1" }, headers: OWNER })).body.created.id;
  // After the first broadcast, another request takes the lock (as one could once a fixed TTL lapsed).
  const realPayout = vault.payoutSpl;
  vault.payoutSpl = async (o) => realPayout({ ...o, onPaid: (row) => { o.onPaid(row); if (!row.pending) kv.set("hublock:va9:payout", { at: Date.now(), token: "someone-else" }); } });
  const s1 = await call(app, URL, { params: P, query: { send: bid, from: "hubvault", run: "1" }, headers: OWNER });
  assert.strictEqual(vault.broadcasts.length, 1, "the second row was never broadcast: " + JSON.stringify(s1.body.send));
  assert.ok(/lock/.test(String(s1.body.send.recordError || "")), JSON.stringify(s1.body.send));
});

t("the heartbeat keeps a long managed run's lock fresh", async () => {
  const kv = store.memoryKv();
  const L = store.lockAcquire(kv, "k", 1000);
  assert.ok(L.ok);
  assert.strictEqual(store.lockRefresh(kv, "k", L.token, 1000 + 9 * 60 * 1000), true);
  assert.strictEqual(store.lockAcquire(kv, "k", 1000 + 15 * 60 * 1000).ok, false, "refreshed at +9 min, so still held at +15 min");
  assert.strictEqual(store.lockRefresh(kv, "k", "not-mine"), false, "a foreign token never refreshes");
  store.lockRelease(kv, "k", L.token);
  assert.strictEqual(store.lockRefresh(kv, "k", L.token), false, "a released lock is not revived");
});

(async () => {
  for (const [n, f] of queue) {
    try { await f(); console.log("  ✓ " + n); pass++; }
    catch (e) { console.log("  ✗ " + n + "\n      " + (e.stack || e.message).split("\n").slice(0, 5).join("\n      ")); failN++; }
  }
  try { fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); } catch (_) {}
  console.log(`\n${failN === 0 ? "all passed" : failN + " FAILED"} (${pass} passed)`);
  process.exit(failN ? 1 : 0);
})();
