"use strict";
// LP Rescue — process-wide admission gate (SECURITY_SCAN_2026-12-22 G17 / P1-020).
//
// A scan or a withdrawal build is a burst of RPC reads plus SDK decoding, and a wallet-wide scan fans out
// across four protocols at once. The only guard used to be a per-IP ARRIVAL limit (20/min), with no cap on
// how many ran at the same time and no deadline, so a handful of concurrent anonymous requests could hold
// the whole process's memory and the RPC quota. Every LP Rescue scan and build now runs through one gate:
//   • at most `maxActive` run at once, process-wide;
//   • at most `maxQueued` wait for a slot (handed over directly when one frees); beyond that a request is
//     refused straight away with BUSY, which the route answers 503 + Retry-After;
//   • every request has a deadline from arrival (queue wait included): past it the caller gets
//     SCAN_TIMEOUT. The work itself cannot be cancelled (the SDKs take no AbortSignal), so its slot stays
//     held until it settles — or until `holdMs`, after which the slot is released anyway, so a hung RPC
//     read can never wedge the gate shut for everyone.
//
// Review follow-up (availability): the deadline starts at ADMISSION (queue wait has its own cap, same
// length). When it fires the CALLER is answered SCAN_TIMEOUT and the running work is told to stop:
// `checkDeadline()` (an AsyncLocalStorage lookup, so the protocol sweeps need no extra argument) throws
// SCAN_TIMEOUT inside their per-position loops once the deadline has passed, and every catch in the adapters
// passes it on (`rethrowTimeout`) instead of reading it as an ordinary failed read.
// Round 3 (review F2): the SLOT is NOT released at the deadline — it stays held until the work actually settles,
// or until `holdMs` after admission (default 60 s), whichever comes first. (Round 4, R3-2: the CLIENT's entry IS
// released at the deadline, so a timed-out user can retry; and long single reads are bounded by `raceDeadline`.) Releasing
// them at the deadline let a hung read or one long SDK call (which never reaches a checkDeadline) run on
// while new work was admitted on top of it, so the gate stopped bounding real upstream load in exactly the
// hung-RPC case it exists for. holdMs is the backstop that keeps a read that never returns from wedging the
// gate for good. `run(work, { key })` refuses a second request with the same key (the client) while one is
// in flight or queued IN THIS GATE: CLIENT_BUSY. Each lane (scans, builds) is its own gate, so a scan never
// makes a build CLIENT_BUSY (review F4).
// Env: LP_RESCUE_MAX_CONCURRENT (2), LP_RESCUE_MAX_QUEUED (8), LP_RESCUE_DEADLINE_MS (30000),
//      LP_RESCUE_HOLD_MS (60000), LP_RESCUE_BUILD_CONCURRENT (2) / LP_RESCUE_BUILD_QUEUED (4) for the build lane. Pure apart from timers; scripts/sec-lp-rescue-dlmm-test.cjs drives it.

const { AsyncLocalStorage } = require("async_hooks");
const als = new AsyncLocalStorage();
// Called from inside a scan's per-position loops: throws once the running request's deadline has passed.
// A no-op outside a gate (direct adapter calls, unit tests).
// Round 4 (R3-2): bounds ONE long read (a wallet-wide SDK fetch, a getProgramAccounts) by the request's own
// deadline. The read itself cannot be cancelled (no AbortSignal on these SDK calls), but the awaiting scan stops
// at the deadline instead of being parked behind it, so its slot frees near the deadline. Outside a gate: a no-op.
function raceDeadline(p) {
  const c = als.getStore();
  if (!c) return p;
  if (c.expired) { Promise.resolve(p).catch(() => {}); return Promise.reject(c.mk("SCAN_TIMEOUT", "The blockchain read took too long and was stopped. This does NOT mean your liquidity is gone — try again in a moment.")); }
  return new Promise((resolve, reject) => {
    c.waiters.add(reject);
    Promise.resolve(p).then(
      (v) => { c.waiters.delete(reject); resolve(v); },
      (e) => { c.waiters.delete(reject); reject(e); },
    );
  });
}
function checkDeadline() {
  const c = als.getStore();
  if (c && c.expired) throw c.mk("SCAN_TIMEOUT", "The blockchain read took too long and was stopped. This does NOT mean your liquidity is gone — try again in a moment.");
}
// First line of every catch in the LP Rescue adapters (review F3): a SCAN_TIMEOUT raised by checkDeadline()
// somewhere inside the try is the stop signal, never an ordinary failed read to note and carry on from.
function rethrowTimeout(e) { if (e && e.code === "SCAN_TIMEOUT") throw e; }

function envInt(env, name, dflt, min) {
  const raw = env[name];
  if (raw == null || raw === "") return dflt;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= min ? n : dflt;
}

function gateConfig(env = process.env) {
  return {
    maxActive: envInt(env, "LP_RESCUE_MAX_CONCURRENT", 2, 1),
    maxQueued: envInt(env, "LP_RESCUE_MAX_QUEUED", 8, 0),
    deadlineMs: envInt(env, "LP_RESCUE_DEADLINE_MS", 30000, 1000),
    holdMs: envInt(env, "LP_RESCUE_HOLD_MS", 60000, 1000),
    // the withdrawal-build lane (separate from scans, so a scan queue never blocks recovery)
    buildActive: envInt(env, "LP_RESCUE_BUILD_CONCURRENT", 2, 1),
    buildQueued: envInt(env, "LP_RESCUE_BUILD_QUEUED", 4, 0),
  };
}

// makeError(code, message) -> Error carrying .code (the adapters' RescueError). `label` names the lane in the
// refusals ("scan" / "withdrawal build"), so a build is never told "a scan from you is still running".
function createGate({ maxActive = 2, maxQueued = 8, deadlineMs = 30000, holdMs = 60000, makeError, label = "scan" } = {}) {
  const mk = makeError || ((code, msg) => Object.assign(new Error(msg), { code }));
  let active = 0, overdue = 0;   // overdue: admitted work past its deadline that still holds its slot
  const queue = []; // { start }
  const stats = { admitted: 0, busy: 0, timedOut: 0, forcedRelease: 0, clientBusy: 0, settledAfterDeadline: 0 };
  const inflight = new Map();   // key -> owner token (a late free() must never delete a NEWER request's entry)
  const clientBusyMsg = "A " + label + " from this connection is still running — wait for it to finish, then try again.";
  const busyMsg = "LP Rescue is busy with other " + label + "s right now — try again in a few seconds.";

  function acquired() { active++; stats.admitted++; }
  function release() {
    const next = queue.shift();
    if (next) { stats.admitted++; next.start(); }   // hand the slot over: `active` is unchanged
    else active--;
  }

  function run(work, { key = null } = {}) {
    if (key != null && inflight.has(key)) {
      stats.clientBusy++;
      return Promise.reject(mk("CLIENT_BUSY", clientBusyMsg));
    }
    if (active >= maxActive && queue.length >= maxQueued) {
      stats.busy++;
      return Promise.reject(mk("BUSY", busyMsg));
    }
    const token = {};
    if (key != null) inflight.set(key, token);
    // Round 4 (R3-2): the client's entry goes at the caller's DEADLINE (or when the work settles / the request
    // leaves the queue unrun), not when the zombie work finally ends — so a timed-out user is never locked out
    // of retrying by their own leftover work. The GLOBAL slot is still held until the work settles (or holdMs),
    // so the gate keeps bounding real upstream load.
    const unkey = () => { if (key != null && inflight.get(key) === token) inflight.delete(key); };
    return new Promise((resolve, reject) => {
      let settled = false, waiter = null, deadline = null, queueTimer = null;
      const ctx = { expired: false, mk, waiters: new Set() };
      const finish = (fn, v) => { if (settled) return false; settled = true; clearTimeout(deadline); clearTimeout(queueTimer); fn(v); return true; };

      const start = () => {
        waiter = null; clearTimeout(queueTimer);
        let released = false;
        const free = () => {
          if (released) return;
          released = true; clearTimeout(hold);   // never the deadline: if holdMs < deadlineMs the caller is still answered at it
          if (ctx.expired) overdue--;
          release(); unkey();
        };
        const hold = setTimeout(() => { if (!released) { stats.forcedRelease++; free(); } }, holdMs);
        // The deadline runs from here (admission): at expiry the caller is answered and the work is told to stop
        // at its next loop check. The slot and the in-flight entry stay held until the work settles (or holdMs).
        deadline = setTimeout(() => {
          if (settled) return;
          ctx.expired = true; stats.timedOut++; if (!released) overdue++;
          unkey();
          for (const w of [...ctx.waiters]) { try { w(mk("SCAN_TIMEOUT", "The blockchain read took too long and was stopped. This does NOT mean your liquidity is gone — try again in a moment.")); } catch (_) {} }
          ctx.waiters.clear();
          finish(reject, mk("SCAN_TIMEOUT", "The blockchain read took too long and was stopped. This does NOT mean your liquidity is gone — try again in a moment."));
        }, deadlineMs);
        let q;
        try { q = Promise.resolve(als.run(ctx, work)); } catch (e) { q = Promise.reject(e); }
        q.then(
          (v) => { if (ctx.expired) stats.settledAfterDeadline++; free(); finish(resolve, v); },
          (e) => { if (ctx.expired) stats.settledAfterDeadline++; free(); finish(reject, e); },
        );
      };
      if (active < maxActive) { acquired(); start(); }
      else {
        waiter = { start }; queue.push(waiter);
        // Waiting in the queue is capped at the same length: past it the caller is told BUSY (nothing ran).
        queueTimer = setTimeout(() => {
          const i = queue.indexOf(waiter);
          if (i < 0 || settled) return;
          queue.splice(i, 1); stats.busy++; unkey();
          finish(reject, mk("BUSY", busyMsg));
        }, deadlineMs);
      }
    });
  }

  return { run, stats, state: () => ({ active, overdue, queued: queue.length, inflight: inflight.size, maxActive, maxQueued, deadlineMs, holdMs, label }) };
}

module.exports = { createGate, gateConfig, checkDeadline, rethrowTimeout, raceDeadline };
