"use strict";
// Server-observed Live Classroom progress: the evidence that lets a Final Exam call spend the AI reserve.
//
// WHY (SECURITY_SCAN_2026-12-22 G08 follow-up, review F1): 20% of the Sonnet ceiling is held back for the
// Final Exam (AI_EXAM_RESERVE_PCT) so chat traffic cannot starve graduation. But /api/classroom-exam has no
// wallet and no sign-in, so "this is an exam call" was just the URL — about twenty addresses POSTing it with
// any courseId and an empty history could spend the whole ceiling, reserve included. The reserve is now spent
// only by a request whose anonymous school session id (`sid`, localStorage "clkn_sid", the same id the React
// school already sends to /api/track) has walked the course in the Live Classroom, as the SERVER saw it:
//   • every lesson of the course was opened and answered by the professor at least `minTurns` times for this
//     sid (counted here, from calls the server actually paid for — never from the client-supplied history);
//   • the professor emitted [LESSON COMPLETE] for each of them;
//   • those completions are spread over at least `minSpreadBuckets` distinct five-minute windows.
// Anything else still gets an exam, out of the SHARED pool under its own small per-client allowance.
//
// Why not the graduation ledger (lib/school-progress)? Two reasons. It only ever holds the main school's
// lesson ids: the Live Classroom's Crypto Basics, LP Lab and Deep Dive lessons are never beaconed there, so it
// could not prove three of the four courses. And it is the diploma gate's evidence: classroom completions are
// one forged-history call each, so writing them into that ledger would change what earns a treasury-paid
// diploma. This store is separate on purpose — `evaluate()` in lib/school-progress never reads it.
//
// THREAT MODEL (like the ledger's, don't over-promise): the history is client-supplied, so a script CAN make
// the professor say [LESSON COMPLETE]. What it cannot skip is paying for it: minTurns real Sonnet calls per
// lesson, from the shared pool and its own per-client share, spread over real minutes — before it may spend
// one exam allowance (a few calls) from the reserve. That turns "POST the exam URL twenty times" into "spend
// more of the shared pool than you take from the reserve".
//
// Same storage pattern as lib/school-progress: batched writes on a timer, merge-before-write (Railway can run
// more than one process), atomic rename, no volume -> in-memory only. Pure apart from the file; the clock is
// injectable (scripts/sec-ai-daily-budget-test.cjs).
const fs = require("fs");
const path = require("path");

const SID_RE = /^[a-z0-9-]{8,64}$/;   // the school's crypto.randomUUID(), lowercased (lib/school-progress)
const ID_RE = /^[a-z0-9-]{1,48}$/;    // course and lesson ids ("basics", "lib-amm", "7")
const MAX_ENTRIES_PER_SID = 120;      // 64 classroom lessons today; headroom, not a spam sink
const MAX_SIDS = 20000;               // prune the least recently seen beyond this
const TTL_MS = 120 * 86400000;        // drop sessions idle for 120 days
const BUCKET_MS = 300000;             // five-minute windows, the same unit as the graduation gate's spread

function createClassroomProgress({ file = null, now = Date.now, flushMs = 30000 } = {}) {
  let sessions = {};   // sid -> { a: firstSeen, l: lastSeen, c: { "<course>/<lesson>": { n: turns, t: firstCompletedAt|0 } } }
  let persistent = false, dirty = false, fileMtime = 0;

  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      persistent = true;
      if (fs.existsSync(file)) {
        const o = JSON.parse(fs.readFileSync(file, "utf8"));
        if (o && typeof o === "object") sessions = o;
        try { fileMtime = fs.statSync(file).mtimeMs; } catch (_) { fileMtime = 0; }
      }
      prune();
    } catch (e) {
      console.warn(`[classroom-progress] volume unavailable (${e.message}) — running in-memory only`);
      persistent = false;
    }
  }

  function prune() {
    const t = now();
    for (const id of Object.keys(sessions)) {
      const s = sessions[id];
      if (!s || !s.a || t - (s.l || s.a) > TTL_MS) delete sessions[id];
    }
    const left = Object.keys(sessions);
    if (left.length > MAX_SIDS) {
      left.sort((x, y) => (sessions[x].l || 0) - (sessions[y].l || 0));
      for (const id of left.slice(0, left.length - MAX_SIDS)) delete sessions[id];
    }
  }

  // Union what another process wrote with what we hold: turns take the larger count, a completion keeps its
  // EARLIEST time (first sighting wins, nothing recorded is ever downgraded).
  function mergeFromDisk() {
    if (!persistent) return;
    let st;
    try { st = fs.statSync(file); } catch (_) { return; }
    if (st.mtimeMs === fileMtime) return;
    let onDisk;
    try { onDisk = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) { console.warn(`[classroom-progress] merge read failed: ${e.message}`); return; }
    fileMtime = st.mtimeMs;
    if (!onDisk || typeof onDisk !== "object") return;
    for (const sid of Object.keys(onDisk)) {
      const theirs = onDisk[sid];
      if (!theirs || typeof theirs !== "object") continue;
      const ours = sessions[sid];
      if (!ours) { sessions[sid] = theirs; continue; }
      ours.a = Math.min(Number(ours.a) || Infinity, Number(theirs.a) || Infinity);
      ours.l = Math.max(Number(ours.l) || 0, Number(theirs.l) || 0);
      ours.c = ours.c || {};
      const tc = (theirs.c && typeof theirs.c === "object") ? theirs.c : {};
      for (const k of Object.keys(tc)) {
        const y = tc[k]; if (!y) continue;
        const m = ours.c[k];
        if (!m) { if (Object.keys(ours.c).length < MAX_ENTRIES_PER_SID) ours.c[k] = { n: Number(y.n) || 0, t: Number(y.t) || 0 }; continue; }
        m.n = Math.max(Number(m.n) || 0, Number(y.n) || 0);
        const ty = Number(y.t) || 0;
        if (ty && (!m.t || ty < m.t)) m.t = ty;
      }
    }
  }

  function flush() {
    if (!persistent || !dirty) return;
    dirty = false;
    try {
      mergeFromDisk();
      require("./atomic-write").atomicWriteFileSync(file, JSON.stringify(sessions));
      try { fileMtime = fs.statSync(file).mtimeMs; } catch (_) { fileMtime = 0; }
    } catch (e) { console.warn(`[classroom-progress] persist failed: ${e.message}`); }
  }
  if (persistent && flushMs > 0) setInterval(flush, flushMs).unref();

  const norm = (v) => String(v == null ? "" : v).toLowerCase();

  // One professor turn the server ANSWERED (call it only after a successful paid reply) for this sid and
  // lesson; `complete` when that reply carried [LESSON COMPLETE]. Silently ignores garbage — it sits behind
  // a public route and must never throw into it.
  function turn(sid, courseId, lessonId, { complete = false } = {}) {
    sid = norm(sid); const cid = norm(courseId), lid = norm(lessonId);
    if (!SID_RE.test(sid) || !ID_RE.test(cid) || !ID_RE.test(lid)) return false;
    const t = now();
    let s = sessions[sid];
    if (!s) {
      if (Object.keys(sessions).length >= MAX_SIDS + 500) prune();
      s = sessions[sid] = { a: t, l: t, c: {} };
    }
    s.l = t;
    const k = cid + "/" + lid;
    let e = s.c[k];
    if (!e) {
      if (Object.keys(s.c).length >= MAX_ENTRIES_PER_SID) return false;
      e = s.c[k] = { n: 0, t: 0 };
    }
    e.n = Math.min((Number(e.n) || 0) + 1, 100000);
    if (complete && !e.t) e.t = t;
    dirty = true;
    return true;
  }

  // Has this sid walked every one of `lessonIds` of `courseId` in the Live Classroom?
  // -> { ok, code, detail }. Codes: no-sid, no-lessons, no-record, incomplete, short, burst, ok.
  function examReady(sid, courseId, lessonIds, { minTurns = 3, minSpreadBuckets = 3 } = {}) {
    sid = norm(sid); const cid = norm(courseId);
    if (!SID_RE.test(sid)) return { ok: false, code: "no-sid", detail: "missing/invalid session id" };
    const ids = (Array.isArray(lessonIds) ? lessonIds : []).map(norm).filter((x) => ID_RE.test(x));
    if (!ids.length || !ID_RE.test(cid)) return { ok: false, code: "no-lessons", detail: "course has no lessons" };
    mergeFromDisk();   // another process may have served this learner's lessons
    const s = sessions[sid];
    if (!s || !s.c) return { ok: false, code: "no-record", detail: "no classroom lessons recorded for this session" };
    let done = 0, short = 0; const times = [];
    for (const lid of ids) {
      const e = s.c[cid + "/" + lid];
      if (!e || !e.t) continue;
      done++;
      if ((Number(e.n) || 0) < minTurns) { short++; continue; }
      times.push(Number(e.t));
    }
    if (done < ids.length) return { ok: false, code: "incomplete", detail: `${done}/${ids.length} lessons completed in the classroom` };
    if (short) return { ok: false, code: "short", detail: `${short} lesson(s) completed in fewer than ${minTurns} answered turns` };
    const need = Math.min(minSpreadBuckets, ids.length);
    const buckets = new Set(times.map((t) => Math.floor(t / BUCKET_MS))).size;
    if (buckets < need) return { ok: false, code: "burst", detail: `completions span ${buckets} five-minute windows, need ${need}` };
    return { ok: true, code: "ok", detail: `${ids.length} lessons, ${buckets} windows` };
  }

  function summary() { return { sessions: Object.keys(sessions).length, persistent }; }

  return { turn, examReady, summary, flush };
}

module.exports = { createClassroomProgress, SID_RE };
