"use strict";
// A GLOBAL daily ceiling on the AI calls the public routes make on the project's Anthropic key
// (SECURITY_SCAN_2026-12-22 G08 / P1-008, P1-026). The per-IP caps in server.js (the `aiday` and
// `classroomday` limiters) bound one address; nothing bounded the sum, so an IP pool — one IPv6 /64
// is billions of addresses — scaled the spend linearly, and the Live Classroom and its Final Exam
// (Sonnet, the most expensive model on the site) had no daily cap at all. This is that sum.
//
// Counts calls, per UTC day, in memory (a redeploy resets it, the same trade-off as the per-IP
// limiters and the translation layer's daily budget). Spent BEFORE the paid call and only when the
// call is actually about to be made, so a malformed request cannot use up everyone's allowance.
// max <= 0 means "no ceiling". Pure, clock injectable: scripts/sec-ai-daily-budget-test.cjs.

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

// Two extra rules, both enforced here so no route can forget them:
//  - a per-key allowance: no single key (the caller passes clientIp(), or a school session id for the
//    Final Exam) may spend more than `perKeyMax` calls in a UTC day. Given either as calls
//    (`perKeyMax`, 0 = none) or as a share of the ceiling (`keyShare` 0..1, at least 1 call). With
//    max <= 0 and a perKeyMax this is a per-key allowance and nothing else (the exam's own allowances).
//    A call spent with key null is not counted against any key.
//  - `floor` (calls) on check()/spendAll(): ordinary callers leave the top `floor` calls of the
//    ceiling untouched; a caller with floor 0 (a proven Final Exam) can still use them.
function createDailyBudget({ max, keyShare = 0, perKeyMax = null, now = Date.now } = {}) {
  const cap = Number(max) || 0;
  const perKey = perKeyMax != null
    ? Math.max(0, Math.floor(Number(perKeyMax) || 0))
    : (cap > 0 && keyShare > 0 && keyShare < 1 ? Math.max(1, Math.floor(cap * keyShare)) : 0);
  let day = "", used = 0, refused = 0, keyRefused = 0, byKey = new Map();
  function roll() { const d = dayOf(now()); if (d !== day) { day = d; used = 0; refused = 0; keyRefused = 0; byKey = new Map(); } }
  const b = {
    get max() { return cap; },
    get perKeyMax() { return perKey; },
    lastReason: null,
    // null when there is room for one more call today, else "key" (this key's allowance is spent)
    // or "global" (the ceiling, less the floor, is spent).
    check(key, floor = 0) {
      roll();
      if (perKey && key != null && (byKey.get(String(key)) || 0) >= perKey) return "key";
      if (cap > 0 && used >= Math.max(0, cap - (Number(floor) || 0))) return "global";
      return null;
    },
    has(key, floor = 0) { return b.check(key, floor) === null; },
    spend(key) { roll(); used++; if (perKey && key != null) byKey.set(String(key), (byKey.get(String(key)) || 0) + 1); },
    refuse(why) { roll(); refused++; if (why === "key") keyRefused++; },
    usedBy(key) { roll(); return key == null ? 0 : (byKey.get(String(key)) || 0); },
    // Seconds until the UTC day rolls over (what Retry-After should say once spent).
    retryAfterSec() {
      const t = now(); const d = new Date(t);
      const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
      return Math.max(1, Math.ceil((next - t) / 1000));
    },
    state() { roll(); return { day, used, max: cap, refused, keyRefused, perKeyMax: perKey, keys: byKey.size }; },
  };
  return b;
}

// All-or-nothing across several budgets (a Sonnet call counts against the Sonnet ceiling AND the
// all-AI one). -> null when every budget has room (and spends one in each), else the first budget
// that is spent (and spends nothing); its .lastReason says "key" or "global".
// An entry is a budget (it uses the call's `key` and `floor`) or `{ budget, key, floor }` to give that
// one budget its own key/floor — the Final Exam is counted against its own allowance by session id and
// against the ceilings with no key at all (never the chat share).
function spendAll(budgets, { key = null, floor = 0 } = {}) {
  const list = budgets.map((x) => (x && x.budget)
    ? { b: x.budget, key: x.key !== undefined ? x.key : key, floor: x.floor !== undefined ? x.floor : floor }
    : { b: x, key, floor });
  for (const e of list) { const why = e.b.check(e.key, e.floor); if (why) { e.b.lastReason = why; e.b.refuse(why); return e.b; } }
  for (const e of list) e.b.spend(e.key);
  return null;
}

module.exports = { createDailyBudget, spendAll };
