#!/usr/bin/env node
"use strict";
// SECURITY_SCAN_2026-12-22 G17 (P1-020): every Meteora DLMM scan called pool.getLbPairLockInfo(), which in
// SDK 1.9.14 downloads and decodes EVERY position in the pool (SOL-USDC: ~4,900 accounts, ~40 MB, ~0.6 GB of
// heap) — on the paid RPC, for an anonymous GET, and again in the withdrawal builder. Nothing capped how many
// ran at once, how long one could run, or how many positions an owner scan could decode. And the lock it did
// read was compared against wall-clock seconds even for slot-activated pools.
//
// Now: the lock comes from the ONE position's own account against the pool's own clock (slot or timestamp
// by activation type), the builder fails closed when it cannot read it, owner scans count positions first
// (keys only, public node) and refuse above LP_RESCUE_MAX_POSITIONS, and every scan/build runs through a
// process-wide gate with a deadline (lib/lp-rescue/guard.js).
//
// Part 1 stubs the SDK and the RPC in-process. Part 2 boots the real server with every outbound fetch held
// open (a preloaded stub), so the gate is what answers. No network, no keys.
//
// Round 3 (review F2, F3, F4): past its deadline the caller is answered but the slot and the client's
// in-flight entry stay held until the work really ends (or holdMs); every catch in the adapters passes
// SCAN_TIMEOUT on; and the one-request-per-client rule is per lane, so a scan never blocks a build.
//
// Usage: node scripts/sec-lp-rescue-dlmm-test.cjs      (SEC_LP_RESCUE_PORT to move the port)
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PublicKey, Keypair, Transaction, Connection } = require("@solana/web3.js");
const BN = require("bn.js");
const DLMM = require("@meteora-ag/dlmm");
const rpc = require("../lib/rpc");
const meteora = require("../lib/lp-rescue/meteora-dlmm");
const lp = require("../lib/lp-rescue");
const { createGate, checkDeadline } = require("../lib/lp-rescue/guard");

let failures = 0, finished = false;
// A harness that stops half-way (an awaited promise nothing can settle) must never read as a pass.
process.on("exit", (c) => { if (!finished && c === 0) { console.log("\n  ✗ harness exited before finishing"); process.exitCode = 1; } });
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };
const codeOf = async (fn) => { try { await fn(); return "resolved"; } catch (e) { return (e && e.code) || ("threw: " + (e && e.message)); } };
const kp = () => Keypair.generate().publicKey;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {   // offline: the indexer probe reads "unknown"; only our own booted server is reachable
  if (/^http:\/\/127\.0\.0\.1:/.test(String(url))) return realFetch(url, init);
  throw new Error("offline test: no network");
};

const DLMM_PID = new PublicKey(meteora.DLMM_PROGRAM_ID);
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const program = DLMM.createProgram(new Connection("http://127.0.0.1:9"));
const owner = kp(), mintX = kp(), mintY = kp();

// A real PositionV2 account (the SDK's own decoder reads it): lb_pair @8, owner @40, bins @7912/7916,
// lock_release_point @7992 — offsets checked against DLMM.wrapPosition.
function positionAccount(poolPk, lock) {
  const b = Buffer.alloc(8 + DLMM.POSITION_MIN_SIZE);
  Buffer.from(DLMM.getAccountDiscriminator("positionV2")).copy(b, 0);
  poolPk.toBuffer().copy(b, 8); owner.toBuffer().copy(b, 40);
  b.writeInt32LE(0, 7912); b.writeInt32LE(9, 7916);
  b.writeBigUInt64LE(BigInt(lock), 7992);
  return { owner: DLMM_PID, data: b, lamports: 0, executable: false };
}

function world({ activationType = 0, slot = 1000, unix = 1700000000 } = {}) {
  const poolPk = kp();
  const w = { poolPk, accounts: new Map(), lockInfoCalls: 0, ownerSdkScans: 0, built: 0, readFails: false, ownerPositions: [] };
  w.accounts.set(poolPk.toBase58(), { owner: DLMM_PID, data: Buffer.alloc(8), lamports: 0, executable: false });
  w.pool = {
    pubkey: poolPk, program,
    lbPair: { activationType, binStep: 10, status: 0, activeId: 5 },
    clock: { slot: new BN(slot), unixTimestamp: new BN(unix) },
    tokenX: { publicKey: mintX, owner: TOKEN, mint: { decimals: 6 } },
    tokenY: { publicKey: mintY, owner: TOKEN, mint: { decimals: 9 } },
    rewards: [],
    getActiveBin: async () => ({ binId: 5, price: "1.0" }),
    getLbPairLockInfo: async () => { w.lockInfoCalls++; return { positions: [] }; },
    getPosition: async (k) => ({ publicKey: k, version: 1, positionData: { owner, lowerBinId: 0, upperBinId: 9, totalXAmount: "10", totalYAmount: "0", feeX: new BN(0), feeY: new BN(0), rewardOne: new BN(0), rewardTwo: new BN(0) } }),
    getPositionsByUserAndLbPair: async () => { w.ownerSdkScans++; return { userPositions: w.ownerPositions.map((k) => ({ publicKey: k, version: 1, positionData: { owner, lowerBinId: 0, upperBinId: 9, totalXAmount: "10", totalYAmount: "0", feeX: new BN(0), feeY: new BN(0) } })) }; },
    refetchStates: async () => {},
    removeLiquidity: async () => { w.built++; return [new Transaction()]; },
  };
  w.connection = {
    getAccountInfo: async (k) => { if (w.readFails) throw new Error("429"); return w.accounts.get(k.toBase58()) || null; },
    getMultipleAccountsInfo: async (keys) => { if (w.readFails) throw new Error("429"); return keys.map((k) => w.accounts.get(k.toBase58()) || null); },
  };
  w.addPosition = (lock, inPool = poolPk) => { const k = kp(); w.accounts.set(k.toBase58(), positionAccount(inPool, lock)); return k; };
  return w;
}

const real = { create: DLMM.create, all: DLMM.getAllLbPairPositionsByUser, byToken: DLMM.getPositionsByUserAndTokenAddress, conn: rpc.connection };
function enter(w) { DLMM.create = async () => w.pool; rpc.connection = () => w.connection; }
function leave() { DLMM.create = real.create; DLMM.getAllLbPairPositionsByUser = real.all; DLMM.getPositionsByUserAndTokenAddress = real.byToken; rpc.connection = real.conn; if (meteora._setProgramScanConnection) meteora._setProgramScanConnection(null); }
const setCount = (n, seen, fail) => {
  if (typeof meteora._setProgramScanConnection !== "function") return;
  meteora._setProgramScanConnection(() => ({ getProgramAccounts: async (pid, cfg) => {
    if (seen) seen.push({ pid: pid.toBase58(), cfg });
    if (fail) throw new Error("public node down");
    return Array.from({ length: n }, () => ({ pubkey: kp(), account: null }));
  } }));
};

(async () => {
  console.log("\nlock read: the one position's own account, against the pool's own clock\n");
  try {
    let w = world(); enter(w); setCount(0);
    const r = await lp.scanRescue({ pool: w.poolPk.toBase58() });
    ok("a pool-only scan never asks for the whole pool's lock info (getLbPairLockInfo)", r.success && w.lockInfoCalls === 0, "calls: " + w.lockInfoCalls);

    w = world({ activationType: 0, slot: 1000 }); enter(w);
    let pos = w.addPosition(2000);
    let s = await meteora.scanRescue({ pool: w.poolPk.toBase58(), position: pos.toBase58() });
    let p = s.positions && s.positions[0];
    ok("a slot-activated pool's lock is compared with the SLOT (2000 > slot 1000 = LOCKED; wall-clock seconds would say open)",
      p && p.status === "LOCKED" && p.withdrawable === false && String(p.lockReleasePoint) === "2000" && p.lockUnit === "slot", JSON.stringify(p && { status: p.status, lrp: p.lockReleasePoint, unit: p.lockUnit }));
    ok("…read from the position account, not getLbPairLockInfo", w.lockInfoCalls === 0);
    pos = w.addPosition(500);
    p = (await meteora.scanRescue({ pool: w.poolPk.toBase58(), position: pos.toBase58() })).positions[0];
    ok("a lock point already passed on the slot clock is open, and reports no lock", p.status !== "LOCKED" && p.lockReleasePoint === 0, p.status);

    w = world({ activationType: 1, unix: 1700000000 }); enter(w);
    pos = w.addPosition(1700000000 + 3600);
    p = (await meteora.scanRescue({ pool: w.poolPk.toBase58(), position: pos.toBase58() })).positions[0];
    ok("a timestamp-activated pool's lock is compared with the pool clock's unix time", p.status === "LOCKED" && p.lockUnit === "timestamp", p.status);

    w = world(); enter(w); setCount(3);
    w.ownerPositions = [w.addPosition(0), w.addPosition(5000), w.addPosition(10)];
    s = await meteora.scanRescue({ pool: w.poolPk.toBase58(), owner: owner.toBase58() });
    ok("pool + wallet: each position's own lock (one of three locked), still no pool-wide lock read",
      s.positions.map((q) => q.status).join(",") === "RECOVERABLE,LOCKED,RECOVERABLE" && w.lockInfoCalls === 0, s.positions.map((q) => q.status).join(","));
    w.readFails = false; const w2 = world(); enter(w2); setCount(1);
    w2.ownerPositions = [kp()];                                                   // no account behind it: unreadable lock
    s = await meteora.scanRescue({ pool: w2.poolPk.toBase58(), owner: owner.toBase58() });
    ok("a scan that cannot read a lock says so instead of guessing", /Lock state could not be read/.test(s.positions[0].diagnostics.join(" ")), s.positions[0].diagnostics.join(" | "));

    console.log("\nwithdrawal builder: lock checked on-chain, fail closed\n");
    w = world({ activationType: 0, slot: 1000 }); enter(w);
    const build = (k, poolPk = w.poolPk) => meteora.buildFullWithdrawal({ pool: poolPk.toBase58(), position: k.toBase58(), owner: owner.toBase58() });
    ok("an unlocked position builds", (await codeOf(() => build(w.addPosition(0)))) === "resolved" && w.built === 1);
    ok("a slot-locked position is refused (POSITION_LOCKED) without reading the pool's lock info",
      (await codeOf(() => build(w.addPosition(2000)))) === "POSITION_LOCKED" && w.built === 1 && w.lockInfoCalls === 0);
    ok("a lock that cannot be read is NOT assumed open: nothing is built", (await codeOf(() => build(kp()))) === "RPC_SCAN_FAILED" && w.built === 1, "built " + w.built);
    ok("a position from another pool is refused (POOL_MISMATCH)", (await codeOf(() => build(w.addPosition(0, kp())))) === "POOL_MISMATCH" && w.built === 1);

    console.log("\nposition cap: counted (keys only) before anything is decoded\n");
    const seen = [];
    w = world(); enter(w); setCount(101, seen);
    w.ownerPositions = [w.addPosition(0)];
    ok("pool + wallet above the cap (101 > 100) is TOO_MANY_POSITIONS and the SDK owner scan never runs",
      (await codeOf(() => meteora.scanRescue({ pool: w.poolPk.toBase58(), owner: owner.toBase58() }))) === "TOO_MANY_POSITIONS" && w.ownerSdkScans === 0, "sdk scans " + w.ownerSdkScans);
    const f = seen[0] && seen[0].cfg;
    ok("…counted keys-only on the DLMM program, filtered by owner (offset 40) and this pool (offset 8)",
      !!f && seen[0].pid === meteora.DLMM_PROGRAM_ID && f.dataSlice && f.dataSlice.length === 0
      && f.filters.some((x) => x.memcmp && x.memcmp.offset === 40 && x.memcmp.bytes === owner.toBase58())
      && f.filters.some((x) => x.memcmp && x.memcmp.offset === 8 && x.memcmp.bytes === w.poolPk.toBase58()), JSON.stringify(f));
    let walletSdk = 0;
    DLMM.getAllLbPairPositionsByUser = async () => { walletSdk++; return new Map(); };
    DLMM.getPositionsByUserAndTokenAddress = async () => { walletSdk++; return new Map(); };
    ok("wallet-wide above the cap is refused before the SDK reads anything", (await codeOf(() => meteora.scanRescue({ owner: owner.toBase58() }))) === "TOO_MANY_POSITIONS" && walletSdk === 0);
    ok("wallet + token too (the SDK reads every position first and filters after)", (await codeOf(() => meteora.scanRescue({ owner: owner.toBase58(), mint: mintX.toBase58() }))) === "TOO_MANY_POSITIONS" && walletSdk === 0);
    setCount(0, null, true);
    ok("a failed count is a failed scan, never an uncapped one", (await codeOf(() => meteora.scanRescue({ owner: owner.toBase58() }))) === "RPC_SCAN_FAILED" && walletSdk === 0);
    setCount(3);
    ok("under the cap the scan runs as before", (await codeOf(() => meteora.scanRescue({ owner: owner.toBase58() }))) === "resolved" && walletSdk === 1);
  } finally { leave(); }

  console.log("\nprocess-wide gate\n");
  {
    const g = createGate({ maxActive: 2, maxQueued: 2, deadlineMs: 300, holdMs: 1000 });
    let running = 0, peak = 0;
    const job = (ms) => () => { running++; peak = Math.max(peak, running); return sleep(ms).then(() => { running--; return "done"; }); };
    const res = await Promise.allSettled([1, 2, 3, 4, 5].map(() => g.run(job(50))));
    ok("at most 2 run at once; 2 wait and are handed a slot; the 5th is BUSY at once",
      peak === 2 && res.filter((r) => r.status === "fulfilled").length === 4 && res[4].status === "rejected" && res[4].reason.code === "BUSY", "peak " + peak + " " + res.map((r) => r.status).join(","));
    const t0 = Date.now();
    const hung = await Promise.allSettled([g.run(() => new Promise(() => {})), g.run(() => new Promise(() => {})), g.run(job(10))]);
    ok("work past its (admission) deadline is SCAN_TIMEOUT for its caller",
      hung[0].status === "rejected" && hung[0].reason.code === "SCAN_TIMEOUT" && hung[1].status === "rejected" && hung[1].reason.code === "SCAN_TIMEOUT" && Date.now() - t0 < 900,
      hung.map((r) => r.reason && r.reason.code).join(","));
    // review F2: releasing the slot at the deadline let hung work run on while new work was admitted on top of it
    ok("…but its slot stays HELD while that work still runs: the request queued behind it is BUSY at its queue cap, never admitted on top",
      hung[2].status === "rejected" && hung[2].reason.code === "BUSY" && g.state().active === 2 && g.state().overdue === 2,
      hung.map((r) => r.status + (r.reason ? ":" + r.reason.code : "")).join(",") + " " + JSON.stringify(g.state()));
    await sleep(Math.max(0, 1150 - (Date.now() - t0)));
    ok("…and holdMs releases a slot whose work never returns, so a hung read cannot wedge the gate",
      g.state().active === 0 && g.state().overdue === 0 && g.stats.forcedRelease === 2, JSON.stringify(g.state()) + " forced " + g.stats.forcedRelease);
    {
      const gs = createGate({ maxActive: 1, maxQueued: 1, deadlineMs: 150, holdMs: 5000 });
      let release; const slow = new Promise((r) => { release = r; });
      const first = gs.run(() => slow, { key: "9.9.9.9" });
      const firstCode = await codeOf(() => first);
      const sameClient = await codeOf(() => gs.run(job(1), { key: "9.9.9.9" }));
      const heldWhileRunning = gs.state().active === 1 && gs.state().inflight === 0;   // R3-2: the SLOT stays held, the client's key does not
      release("late"); await sleep(20);
      const afterSettle = gs.state();
      const again = await codeOf(() => gs.run(job(1), { key: "9.9.9.9" }));
      ok("work that outlives its deadline keeps its SLOT until it settles but frees its CLIENT key at the deadline (R3-2): the retry is queued/BUSY, never CLIENT_BUSY",
        firstCode === "SCAN_TIMEOUT" && sameClient === "BUSY" && heldWhileRunning && afterSettle.active === 0 && afterSettle.inflight === 0 && again === "resolved" && gs.stats.settledAfterDeadline === 1,
        JSON.stringify({ firstCode, sameClient, heldWhileRunning, afterSettle, again }));
    }
    {   // R3-2: one long SDK read is bounded by the request's deadline, so the slot frees near it (not at holdMs)
      const { raceDeadline } = require("../lib/lp-rescue/guard");
      const gr = createGate({ maxActive: 1, maxQueued: 0, deadlineMs: 150, holdMs: 5000 });
      const t0 = Date.now();
      const code = await codeOf(() => gr.run(async () => { await raceDeadline(new Promise(() => {})); return "never"; }, { key: "7.7.7.7" }));
      await sleep(30);
      ok("a single read that never returns is raced against the deadline: the caller gets SCAN_TIMEOUT and the slot frees right after it, not at holdMs",
        code === "SCAN_TIMEOUT" && gr.state().active === 0 && gr.state().inflight === 0 && Date.now() - t0 < 1500, JSON.stringify({ code, state: gr.state() }));
      ok("raceDeadline outside a gate is a no-op", (await raceDeadline(Promise.resolve(5))) === 5);
      ok("the default holdMs is 60 s", require("../lib/lp-rescue/guard").gateConfig({}).holdMs === 60000);
    }
    {
      // the deadline starts at admission: a job that waited in the queue gets its FULL deadline once admitted
      const g2 = createGate({ maxActive: 1, maxQueued: 2, deadlineMs: 1000, holdMs: 5000 });
      const r2 = await Promise.allSettled([g2.run(job(600)), g2.run(job(600))]);
      ok("a queued request's deadline starts when it is admitted, not when it arrived", r2.every((r) => r.status === "fulfilled"), r2.map((r) => r.status + (r.reason ? ":" + r.reason.code : "")).join(","));
      // a timed-out scan stops issuing reads: checkDeadline() throws inside the work once expired
      let reads = 0, stopped = null;
      const g3 = createGate({ maxActive: 1, maxQueued: 0, deadlineMs: 1000, holdMs: 5000 });
      const p3 = g3.run(async () => { for (let i = 0; i < 30; i++) { checkDeadline(); reads++; await sleep(100); } });
      const c3 = await codeOf(() => p3);
      const at = reads; await sleep(400);
      ok("the caller gets SCAN_TIMEOUT and the sweep stops issuing reads (no new read after the deadline)", c3 === "SCAN_TIMEOUT" && reads <= at + 1 && reads < 15, `code ${c3} reads ${at}->${reads}`);
      ok("checkDeadline outside a gate is a no-op", (() => { try { checkDeadline(); return true; } catch (_) { return false; } })());
      // one in-flight request per client
      const g4 = createGate({ maxActive: 2, maxQueued: 2, deadlineMs: 1000, holdMs: 5000 });
      const a = g4.run(job(150), { key: "1.2.3.4" });
      const dup = await codeOf(() => g4.run(job(10), { key: "1.2.3.4" }));
      const other = g4.run(job(10), { key: "5.6.7.8" });
      await Promise.all([a, other]);
      ok("a second request from the same client is CLIENT_BUSY; another client is fine; the key frees afterwards", dup === "CLIENT_BUSY" && (await g4.run(job(1), { key: "1.2.3.4" })) === "done", dup);
    }
    ok("a failing job releases its slot and surfaces its own error", (await codeOf(() => g.run(() => Promise.reject(Object.assign(new Error("x"), { code: "RPC_SCAN_FAILED" }))))) === "RPC_SCAN_FAILED" && g.state().active === 0);
  }
  ok("the dispatcher's scans have a gate (default 2 at once, 8 waiting) and builds have their OWN lane",
    !!lp.gate && lp.gate.state().maxActive === 2 && lp.gate.state().maxQueued === 8 && !!lp.buildGate && lp.buildGate !== lp.gate, JSON.stringify(lp.gate && lp.gate.state()));
  {
    // review F4: one request per client PER LANE — a scan in flight from an address never makes its build CLIENT_BUSY
    const w = world(); enter(w);
    let releaseScan; const scanHeld = new Promise((r) => { releaseScan = r; });
    const realCreate = DLMM.create;
    DLMM.create = async () => { await scanHeld; return w.pool; };   // the scan waits here, in flight
    const pos = w.addPosition(0);
    const scanP = lp.scanRescue({ pool: w.poolPk.toBase58() }, { client: "203.0.113.9" });
    await sleep(20);
    const sameLaneAgain = await codeOf(() => lp.scanRescue({ pool: w.poolPk.toBase58() }, { client: "203.0.113.9" }));
    DLMM.create = async () => w.pool;   // the build's own pool read answers at once
    const buildCode = await codeOf(() => lp.buildFullWithdrawal({ pool: w.poolPk.toBase58(), position: pos.toBase58(), owner: owner.toBase58() }, { client: "203.0.113.9" }));
    DLMM.create = async () => { await scanHeld; return w.pool; };
    releaseScan(); await codeOf(() => scanP);
    DLMM.create = realCreate; leave();
    ok("a scan in flight from an address makes a second SCAN from it CLIENT_BUSY, but never its withdrawal BUILD (separate lanes)",
      sameLaneAgain === "CLIENT_BUSY" && buildCode !== "CLIENT_BUSY", JSON.stringify({ sameLaneAgain, buildCode }));
    const laneMsg = async (g, key) => { const a = g.run(() => sleep(50), { key }); let msg = ""; try { await g.run(() => 1, { key }); } catch (e) { msg = e.message; } await a; return msg; };
    const scanMsg = await laneMsg(lp.gate, "lane-scan"), buildMsg = await laneMsg(lp.buildGate, "lane-build");
    ok("…and each lane says which kind of request is still running, \"from this connection\" (not \"a scan from you\" on a build)",
      /^A scan from this connection is still running/.test(scanMsg) && /^A withdrawal build from this connection is still running/.test(buildMsg), JSON.stringify({ scanMsg, buildMsg }));
  }
  {
    // review F3: checkDeadline() throws SCAN_TIMEOUT inside try/catch blocks; every catch in the adapters must pass it on
    const dir = path.join(__dirname, "..", "lib", "lp-rescue");
    const bad = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js") && x !== "guard.js")) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      const re = /(?<![.\w])catch\s*(\((\w+)\))?\s*\{/g;
      let m;
      while ((m = re.exec(src))) {
        const after = src.slice(m.index + m[0].length, m.index + m[0].length + 60);
        if (!m[2] || !new RegExp("^\\s*rethrowTimeout\\(" + m[2] + "\\);").test(after)) bad.push(f + ":" + src.slice(0, m.index).split("\n").length);
      }
    }
    ok("every catch block in the LP Rescue adapters starts by passing SCAN_TIMEOUT on (rethrowTimeout)", bad.length === 0, bad.slice(0, 12).join(", ") + (bad.length > 12 ? " … (" + bad.length + ")" : ""));
    // behaviour: a timed-out pool+position scan whose position read tripped the deadline is NOT reported as "no position here"
    const w = world(); enter(w); setCount(0);
    const pos = w.addPosition(0);
    w.pool.getPosition = async () => { await sleep(250); checkDeadline(); return null; };   // a read that observed the deadline inside the try
    const gt = createGate({ maxActive: 1, maxQueued: 0, deadlineMs: 100, holdMs: 5000 });
    let workOutcome = null;
    const callerCode = await codeOf(() => gt.run(() => meteora.scanRescue({ pool: w.poolPk.toBase58(), position: pos.toBase58() })
      .then((v) => { workOutcome = "resolved: " + ((v && v.note) || "").slice(0, 40); return v; }, (e) => { workOutcome = e.code || e.message; throw e; })));
    for (let i = 0; i < 40 && workOutcome == null; i++) await sleep(25);
    leave();
    ok("…so a scan whose read tripped the deadline stops with SCAN_TIMEOUT instead of carrying on as 'no position was found'",
      callerCode === "SCAN_TIMEOUT" && workOutcome === "SCAN_TIMEOUT", JSON.stringify({ callerCode, workOutcome }));
  }

  // ---- part 2: the real routes -----------------------------------------------------------------------
  const PORT = Number(process.env.SEC_LP_RESCUE_PORT || 4663);
  const BASE = `http://127.0.0.1:${PORT}`;
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-lp-rescue-"));
  const STUB = path.join(DIR, "hold-fetch.cjs");
  fs.writeFileSync(STUB, `const real = globalThis.fetch;
globalThis.fetch = (url, init) => { const u = String(url && url.url ? url.url : url);
  if (/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)[:/]/.test(u)) return real(url, init);
  return new Promise(() => {}); };   // every chain read hangs: only the gate can answer
`);
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, NODE_OPTIONS: ((process.env.NODE_OPTIONS || "") + " --require " + STUB).trim(),
    LP_RESCUE_DEADLINE_MS: "1500", LP_RESCUE_HOLD_MS: "3500", LP_RESCUE_MAX_CONCURRENT: "", LP_RESCUE_MAX_QUEUED: "",
    CF_ORIGIN_SECRET: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", ANTHROPIC_API_KEY: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "" };
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(2000) }); if (r.ok) { up = true; break; } } catch (_) {}
    await sleep(500);
  }
  if (!up) { console.error("  server did not come up"); done(); process.exit(1); }

  console.log("\n/api/lp-rescue/* on a booted server (every chain read held open)\n");
  const hit = async (u, init) => {
    try {
      const r = await fetch(BASE + u, { ...init, signal: AbortSignal.timeout(8000) });
      let j = null; try { j = await r.json(); } catch (_) {}
      return { status: r.status, retryAfter: r.headers.get("retry-after"), body: j };
    } catch (e) { return { status: "no answer (" + ((e && e.name) || e) + ")" }; }
  };
  const P = Keypair.generate().publicKey.toBase58();
  const as = (n) => ({ headers: { "x-forwarded-for": "198.51.100." + n } });
  const scans = Array.from({ length: 11 }, (_, i) => hit(`/api/lp-rescue/scan?pool=${P}`, as(i + 1)));
  await sleep(300);
  const extra = await hit(`/api/lp-rescue/scan?pool=${P}`, as(50));
  ok("with 2 running and 8 waiting, the next scan is refused at once: 503 BUSY + Retry-After", extra.status === 503 && extra.body && extra.body.code === "BUSY" && extra.retryAfter === "5" && extra.body.positions === null, JSON.stringify(extra));
  const again = await hit(`/api/lp-rescue/scan?pool=${P}`, as(1));
  ok("a second scan from a client that already has one in flight is a 429 with a plain message",
    again.status === 429 && again.body && again.body.code === "CLIENT_BUSY" && /still running/i.test(String(again.body.error)) && again.body.positions === null, JSON.stringify(again));
  // review F4: the SAME address that has a scan in flight can still build its withdrawal (its own lane)
  const buildSame = hit("/api/lp-rescue/build-withdraw", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.1" }, body: JSON.stringify({ pool: P, position: Keypair.generate().publicKey.toBase58(), owner: owner.toBase58() }) });
  const build0 = await hit("/api/lp-rescue/build-withdraw", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" }, body: JSON.stringify({ pool: P, position: Keypair.generate().publicKey.toBase58(), owner: owner.toBase58() }) });
  ok("while the scan lane is full, a withdrawal build is NOT refused BUSY (its own lane): it runs and ends at its deadline",
    build0.body && build0.body.code === "SCAN_TIMEOUT" && build0.status === 503, JSON.stringify(build0));
  const bs = await buildSame;
  ok("a scan in flight from an address does not make that address's withdrawal build CLIENT_BUSY: the build runs in its own lane",
    bs.body && bs.body.code === "SCAN_TIMEOUT" && bs.status === 503, JSON.stringify(bs));
  const all = await Promise.all(scans);
  const codes = all.map((r) => (r.body && r.body.code) || r.status);
  ok("the admitted scans end at their deadline (503 SCAN_TIMEOUT) and waiting ones are told BUSY (the held slots are not handed on), positions null",
    codes.filter((c) => c === "SCAN_TIMEOUT").length >= 2 && codes.filter((c) => c === "BUSY").length >= 1
    && codes.every((c) => c === "SCAN_TIMEOUT" || c === "BUSY") && all.every((r) => r.status === 503 && r.body && r.body.positions === null), JSON.stringify(codes));
  const heldIp = codes.findIndex((c) => c === "SCAN_TIMEOUT") + 1;   // an address whose scan was admitted (its work still runs)
  const stillRunning = await hit(`/api/lp-rescue/scan?pool=${P}`, as(heldIp));
  ok("after its caller got SCAN_TIMEOUT, that address is NOT locked out by its own zombie work (R3-2): it is answered by the full gate (503 BUSY), never CLIENT_BUSY",
    stillRunning.status === 503 && stillRunning.body && stillRunning.body.code !== "CLIENT_BUSY", JSON.stringify(stillRunning));
  await sleep(2500);
  const build = await hit("/api/lp-rescue/build-withdraw", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.78" }, body: JSON.stringify({ pool: P, position: Keypair.generate().publicKey.toBase58(), owner: owner.toBase58() }) });
  ok("a withdrawal build on an idle server: SCAN_TIMEOUT is a 503 with nothing built", build.status === 503 && build.body && build.body.code === "SCAN_TIMEOUT", JSON.stringify(build));
  {
    const html = fs.readFileSync(path.join(__dirname, "..", "public", "lp-rescue.html"), "utf8");
    ok("the page shows the CLIENT_BUSY message plainly", /CLIENT_BUSY/.test(html) && /still running/.test(html));
    // review R2-LEGIT-06: a price-move change while a build is in flight started a second build, which the server
    // refused CLIENT_BUSY, and the page threw the good first build away. Drive the page's own openWithdraw() in a
    // sandbox (fake DOM, fake fetch) and watch what it sends.
    const vm = require("vm");
    const fnSrc = (name) => { const i = html.indexOf("function " + name + "("); if (i < 0) return ""; let d = 0; for (let k = html.indexOf("{", i); k < html.length; k++) { if (html[k] === "{") d++; else if (html[k] === "}" && --d === 0) return html.slice(i, k + 1); } return ""; };
    const sandbox = () => {
      const els = {};
      const fakeEl = () => { const c = new Set(); return { textContent: "", innerHTML: "", disabled: false, value: "100", className: "", style: {},
        classList: { add: (x) => c.add(x), remove: (x) => c.delete(x), contains: (x) => c.has(x), toggle: (x, on) => { if (on === undefined ? !c.has(x) : on) c.add(x); else c.delete(x); } } }; };
      const reqs = [], delays = []; let inflight = 0, peak = 0;
      const ctx = {
        $: (id) => els[id] || (els[id] = fakeEl()), goLabel: () => "WITHDRAW", console,
        // The accessible page opens the window as a dialog (focus trap, Escape); record open/closed only.
        CluckUtil: (() => { const open = new Set(); return { announce() {}, focusAfter() {}, dialog: { isOpen: (el) => open.has(el), open: (el) => { open.add(el); }, close: (el) => { open.delete(el); } } }; })(),
        setTimeout: (fn, ms) => { delays.push(ms); return setTimeout(fn, 0); }, clearTimeout,
        // like the server: one build per connection — a request that arrives while another is in flight is refused CLIENT_BUSY
        fetch: (url, init) => {
          const res = (j, h) => ({ json: async () => j, headers: { get: (k) => (h || {})[String(k).toLowerCase()] || null } });
          if (inflight > 0) { reqs.push({ url, body: JSON.parse(init.body), refused: true, answer: () => {} });
            return Promise.resolve(res({ success: false, code: "CLIENT_BUSY", error: "A withdrawal build from this connection is still running" }, { "retry-after": "10" })); }
          inflight++; peak = Math.max(peak, inflight);
          return new Promise((resolve) => { reqs.push({ url, body: JSON.parse(init.body), answer: (j, h) => { inflight--; resolve(res(j, h)); } }); }); },
      };
      vm.createContext(ctx);
      vm.runInContext("var signingLock = false, buildSeq = 0, activeWithdraw = null, lastOpenPosition = null, wPubkey = 'Owner1111', slipTouched = false, autoSlipTried = false, autoSlipNote = '', anyConfirmedTx = false, buildInFlight = false, pendingBuild = null;\n"
        + fnSrc("setStatus") + "\n" + fnSrc("slippageChoice") + "\nasync " + fnSrc("openWithdraw"), ctx);
      return { ctx, els: (id) => ctx.$(id), reqs, delays, peak: () => peak };
    };
    const ticks = async (n = 20) => { for (let i = 0; i < n; i++) { await new Promise((r) => setImmediate(r)); if (i % 10 === 9) await sleep(5); } };
    const P = { protocol: "orca-whirlpool", poolAddress: "Pool1111", positionAddress: "Pos11111", ownerAddress: "Owner1111" };
    {
      const sb = sandbox(); sb.ctx.P = P;
      vm.runInContext("openWithdraw(P)", sb.ctx); await ticks();
      sb.els("m-slip").value = "200";
      vm.runInContext("slipTouched = true; openWithdraw(lastOpenPosition)", sb.ctx); await ticks();   // what the selector's change handler does
      const whileBuilding = sb.reqs.length;
      if (sb.reqs[0]) sb.reqs[0].answer({ success: false, code: "BUILD_FAILED", error: "first build result" });
      await ticks();
      const secondBody = sb.reqs[1] && sb.reqs[1].body;
      const statusBetween = sb.els("m-status").textContent;
      if (sb.reqs[1]) sb.reqs[1].answer({ success: false, code: "BUILD_FAILED", error: "second build result" });
      await ticks();
      ok("a price-move change while a build is in flight sends NO second request until the first returns (one build per connection)",
        whileBuilding === 1 && sb.peak() === 1 && !sb.reqs.some((r) => r.refused), JSON.stringify({ whileBuilding, peak: sb.peak(), refused: sb.reqs.filter((r) => r.refused).length }));
      ok("…then rebuilds once with the NEW setting (2%) and ends on that build's own answer — never on a CLIENT_BUSY refusal, never on the stale first result",
        sb.reqs.length === 2 && !sb.reqs.some((r) => r.refused) && sb.reqs[0].body.slippageBps === 100 && secondBody && secondBody.slippageBps === 200
        && !/first build result/.test(statusBetween) && /second build result/.test(sb.els("m-status").textContent),
        JSON.stringify({ n: sb.reqs.length, bodies: sb.reqs.map((r) => r.body.slippageBps + (r.refused ? " (refused)" : "")), statusBetween, status: sb.els("m-status").textContent }));
    }
    {
      const sb = sandbox(); sb.ctx.P = P;
      vm.runInContext("openWithdraw(P)", sb.ctx); await ticks();
      sb.els("modal-bg").classList.add("show");
      if (sb.reqs[0]) sb.reqs[0].answer({ success: false, code: "CLIENT_BUSY", error: "A withdrawal build from this connection is still running" }, { "retry-after": "3" });
      await ticks(40);
      const retried = sb.reqs.length === 2, waited = sb.delays.includes(3000), shownAsFailure = /Could not build/.test(sb.els("m-status").textContent);
      for (let i = 1; i < 8 && sb.reqs[i]; i++) { sb.reqs[i].answer({ success: false, code: "CLIENT_BUSY", error: "still running" }, { "retry-after": "3" }); await ticks(40); }
      ok("a build answered CLIENT_BUSY waits the server's Retry-After and keeps trying (R3-2: six waits, ~a minute) instead of failing after one",
        retried && waited && !shownAsFailure && sb.reqs.length === 7 && /Could not build the withdrawal: still running/.test(sb.els("m-status").textContent),
        JSON.stringify({ n: sb.reqs.length, delays: sb.delays, status: sb.els("m-status").textContent }));
    }
    {   // R3-4: a fetch that never answers must not hold buildInFlight forever
      const sb = sandbox(); sb.ctx.P = P;
      sb.ctx.AbortController = AbortController;
      sb.ctx.fetch = (url, init) => new Promise((_, rej) => { init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))); });
      vm.runInContext("openWithdraw(P); slipTouched = true; openWithdraw(P)", sb.ctx); await ticks(40);   // the 2nd call queues behind the stalled one
      ok("a stalled build request is aborted after 70 s, buildInFlight clears, the queued choice runs and the window says what happened (R3-4)",
        sb.delays.includes(70000) && vm.runInContext("buildInFlight", sb.ctx) === false && /stalled|stopped after 70 seconds/.test(sb.els("m-status").textContent),
        JSON.stringify({ delays: sb.delays, status: sb.els("m-status").textContent }));
    }
  }

  done();
  finished = true;
  console.log("\n" + (failures ? failures + " FAILED" : "all passed") + "\n");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("\nharness error: " + ((e && e.stack) || e)); process.exit(1); });
