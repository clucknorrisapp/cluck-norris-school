"use strict";
// /api/helius-rpc admission policy (SECURITY_SCAN_2026-12-22 G10 / P1-010). Pure, no network, every
// clock injectable: scripts/sec-helius-proxy-budget-test.cjs drives it directly and
// scripts/sec-helius-proxy-upstream-test.cjs drives the route against a stubbed Helius.
//
// The proxy is public and unauthenticated by design (the airdropper, the locker room, the staking
// page and the Seeker app read the chain and send their users' signed transactions through it), and
// it had only a PER-IP request limiter: 90 requests a minute, each a batch of up to 25 calls, DAS and
// history included. On the Helius FREE plan (10 RPC/s, sendTransaction 1/s, DAS 2/s, 1M credits a
// month) a few clients could take the whole plan — and with it every other Helius read the site makes.
//
// ⚠️ THE TRAP THIS FILE WAS REWORKED FOR, TWICE. The first cut put blockhash, send and status polling
// in ONE shared bucket the size of one client's share: three 20-call getLatestBlockhash batches from one
// address and every OTHER visitor's lock, burn, stake and payment answered 503. Round 3 added shared
// rates that shed only clients ABOVE their fair share — but the share was measured against the clients
// active when each request ARRIVED, so K identities arriving one after another took capacity × H(K)
// (R3-PX-03: 80 keys, 348 lane units in under a second) and left every newcomer under a share of one
// call: every visitor's blockhash, send and status poll refused for the whole cycle. A shared budget
// that a stranger can spend must never sit in front of a user's own signed transaction. So (round 4):
//
//   THE FLOOR. Every fair identity (below) has a small guaranteed allowance per
//     HELIUS_PROXY_FLOOR_WINDOW_MS (60 s): 20 lane units of which 2 sendTransaction, and 12 non-DAS read
//     units — one transaction flow (a couple of blockhash / height / validity reads, a send or two, ~10
//     status polls) plus a page's few reads. While an identity's TOTAL use in the window (whatever path
//     admitted it) stays inside that, nothing any other client does gets it refused: the floor bypasses
//     every shared rate, the shared read hour and the fair share. It never bypasses the client's OWN
//     per-client shares (step 1). It is charged to the shared buckets (as debt) and to the fair-share
//     totals, so ordinary floor traffic is paid for by the heavy clients waiting longer.
//     ⚠️ The owner's trade-off: a Sybil with N identities (N IPv4 addresses, or N IPv6 /56s) can always
//     push N × the floor through to Helius — N × (20 lane + 12 read) units a minute, N × 2 sends — on top
//     of the shared rates. Helius answers the excess with 429; the proxy no longer fails a proxy call over
//     to another endpoint outside the spill budget (R3-PX-04), so that 429 lands on the flooder's and
//     everyone's calls at Helius, not on the paid FALLBACK_RPC_URL, the second key or the public node.
//     Setting the floor knobs to 0 turns it off (round-3 behaviour: a flood spread wide enough refuses
//     everyone). There is NO monthly / daily credit hard stop in this code for the floor to defer to.
//
//   FAIR IDENTITY. lib/client-ip.js fairKey: IPv4 per address, IPv6 by its /56
//     (HELIUS_PROXY_V6_FAIR_PREFIX) — one delegation is one client for the fair share and the floor, so
//     the 256 /64s of one /56 get one share and one floor between them. The per-client SHARES (step 1)
//     stay keyed per /64 (clientKey): they bound one connection's own load, aggregating them would let
//     one heavy device lock the other devices of its /56 out of sends for a window (the R2-AV-4
//     neighbour lock-out), and the shared bound no longer depends on them — every unit past the shared
//     buckets comes through the /56's fair share or its single floor.
//
//   THE TRANSACTION LANE — sendTransaction, getSignatureStatuses, getSignatureStatus, and the three
//     reads the "did it land / can it still land" decision is made of: getLatestBlockhash,
//     getBlockHeight, isBlockhashValid (R2-LEGIT-03: one node for the expiry decision). Helius only:
//     never spilled, and since round 4 never failed over either (R3-PX-04/05: a failover node that has
//     not seen a blockhash answers isBlockhashValid=false, which a page reads as "dropped, safe to
//     retry"). Limited per client (units and sends per 20 s, no hourly lane cap) and by a shared lane
//     rate (token bucket). When the lane rate is empty a lane call is admitted on its identity's fair
//     share (lane rate × HELIUS_PROXY_FAIR_WINDOW_MS ÷ the identities active in that window) while the
//     window's FAIR-SHARE TOTAL has room — a shared counter of the units admitted that way, capped at
//     the window's capacity, so arrival order can no longer add shares up past the capacity (R3-PX-03
//     b) — and otherwise on its floor.
//     ⚠️ NO SHARED sendTransaction RATE BY DEFAULT (round 5). Round 4 added one (0.7/s, burst 1, no
//     fair share) and it was the same trap as round 3's shared send sub-limit: a few junk IPv4s, each
//     inside its own per-client caps, won most of its tokens and pushed every other identity down to
//     its 2-sends-a-minute floor — a 12-batch Seeker Rent Reclaim got 4 of 12 out inside the blockhash's
//     life. Helius's OWN 1 send/s governs sends now: a send is admitted like any other lane unit (the
//     client's 16 per 20 s, the lane rate / fair share / floor), and when Helius refuses it with 429 the
//     route relays that as 429 + error.data.notAccepted + retryAfterSec — the transaction was not
//     accepted, so the page resends the SAME signed bytes after Retry-After (one signature executes
//     once). HELIUS_PROXY_SEND_RATE stays as an owner knob (unset or 0 = no shared send rate).
//
//   READS — everything else. Per-client shares (window and hour), a shared Helius read RATE (token
//     bucket) and a shared read hour, with the same bounded fair share. Weighted by class: a DAS call
//     costs more than a balance read, a history call more than a plain read. A read that cannot go to
//     Helius SPILLS to the configured non-Helius endpoint when there is one — under its OWN shared rate
//     and per-client share (R2-AV-3: the spill target is also the server's own failover) — and failing
//     that goes to Helius on the identity's floor, else 503 (or, for a DAS call, which only Helius
//     serves and the floor never carries, 503). The public node is OFF the spill unless
//     HELIUS_PROXY_OVERFLOW_PUBLIC=1. A read Helius refuses (429/5xx/no answer) fails over ONLY to the
//     spill endpoints and ONLY inside the spill budget (admitFailover).
//
// The server's own Helius calls (schedulers, the CUNA lock scan, engines, payouts — lib/rpc.js) use
// the same key and are not counted here, so the proxy's shared rates are sized to leave them a share
// of the plan: config() warns at boot when lane + read rates leave internals less than
// HELIUS_PROXY_INTERNAL_SHARE (30%) of HELIUS_PLAN_RPS, a send rate (when the owner sets one) less of
// HELIUS_PLAN_SEND_RPS, or DAS less of HELIUS_PLAN_DAS_RPS. Their own lib/rpc.js failover is unchanged
// — and it is what keeps the server's own sends going when proxy sends fill Helius's 1/s: lib/rpc.js
// fails a write's 429 over to the backups (a 429 was never broadcast).
//
// Cost: every limiter here is lib/helius-free-plan-guards.js createUpstreamBudget (fixed sub-window
// counters, O(buckets) per call, idle keys evicted from the front of an insertion-ordered Map) or a
// token bucket (O(1)). Round 2's hourly buckets were per-request arrays that every admission
// filtered: ~110 keys stalled the event loop (R2-AV-1).
//
// Refusals: a client over its OWN share → 429 + Retry-After; a lane call with the shared rates spent,
// no fair share left and its floor spent → 429 ("busy"); a spent shared read budget with nowhere to
// spill and the floor spent → 503 + Retry-After; a bad batch shape → 400 / 413. Every refusal is
// JSON-RPC shaped and carries `error.data.notForwarded: true` and `error.data.retryAfterSec`: the
// request did not leave this server. A refused request that contained sendTransaction is always 429
// (never 503) and says the transaction was NOT sent, so a page can resend the SAME signed bytes.
// ⚠️ ONLY a refusal made before forwarding carries notForwarded (the route strips it from anything an
// upstream answers). A send that WAS forwarded and whose outcome is unknown — the upstream threw, the
// relay of its answer failed, or the upstream answered 5xx — is answered 502 with
// `error.data.ambiguous: true` (forwardedStatus / forwardedBody / ambiguousSend), never 503 and never a
// bare string. Helius's OWN 429 (its rate limit: the request was not accepted — for a send, the
// transaction was never taken) is relayed as 429 with `error.data.notAccepted: true` and
// `error.data.retryAfterSec` from Helius's Retry-After (notAcceptedAnswer), never notForwarded — it is
// Helius's answer, not this server's — and the SAME signed bytes may be resent after the wait. The
// route strips notAccepted from anything else an upstream answers, so only a real Helius 429 carries it.
//
// So a page sees THREE outcomes of a send, and keeps them apart (public/cluck-util.js sendOutcome):
//   refused      answered no below 500 — the node refused the transaction (200 + JSON-RPC error), or
//                this server refused it before forwarding (4xx + notForwarded, with a wait for a busy
//                refusal): it did not land;
//   notAccepted  Helius's 429: it did not land, and the same bytes go again after retryAfterSec;
//   ambiguous    502 + ambiguous, any other 5xx, a lost answer: it may have landed — check the
//                signature, never resend blind and never build a second one.
//
// Repeat polls (R2-AV-4): the same client asking the same single getSignatureStatuses /
// getSignatureStatus again within HELIUS_PROXY_REPEAT_MS (1 s) is answered from the previous answer
// (createRepeatCache) — not forwarded, not counted — UNLESS that client has since been given a newer
// slot by any lane answer (R3-PX-06: the expiry proof's status re-read, made right after
// isBlockhashValid, must see a status at or after the proof's slot).
//
// Off switch: HELIUS_PROXY_BUDGET_OFF=1 (method allowlist, batch cap and the per-IP request limiter
// still apply; lane calls still never fail over). Every number below is an env knob;
// docs/helius-usage-log.md lists them.

const { createUpstreamBudget, createTokenBucket } = require("./helius-free-plan-guards");
const { clientKey, fairKey } = require("./client-ip");

// DAS (Helius-only, the expensive class — and the one no fallback can serve).
const DAS_METHODS = new Set(["getAsset", "getAssetsByOwner", "searchAssets", "getAssetsByGroup", "getTokenAccounts"]);
// History / heavy index reads.
const HISTORY_METHODS = new Set(["getSignaturesForAddress", "getTransaction", "getParsedTransaction", "getParsedTransactions", "getTokenLargestAccounts"]);
// The transaction lane: putting a user's own signed transaction on chain, confirming it, and the
// blockhash / height / validity reads its "can it still land" decision is made of (one node: Helius).
const LANE_METHODS = new Set(["sendTransaction", "getSignatureStatuses", "getSignatureStatus", "getLatestBlockhash", "getBlockHeight", "isBlockhashValid"]);
// DAS list methods whose page size is params.limit (named params object).
const DAS_LIST_METHODS = new Set(["getAssetsByOwner", "searchAssets", "getAssetsByGroup", "getTokenAccounts"]);
// Single status polls a repeat within HELIUS_PROXY_REPEAT_MS is answered from (createRepeatCache).
const REPEAT_METHODS = new Set(["getSignatureStatuses", "getSignatureStatus"]);

function num(env, name, dflt) {
  const raw = env[name];
  if (raw == null || raw === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

// Defaults, sized against the Helius FREE plan (10 RPC/s, sendTransaction 1/s, DAS 2/s, 1M credits a
// month) and against what the pages actually send (read from the code, 2026-12-22):
//   · the Airdropper sends through the WALLET (signAndSendTransaction), and per batch reads one
//     blockhash then polls one status a second (public/airdrop-engine.js) — ~5 s a batch with a 3 s
//     approval, so ~4 blockhash + ~12 polls per 20 s; a 5,000-row fresh-token drop is ~625 batches in
//     ~an hour, which no per-client hourly lane cap may cut off (there is none since round 3);
//   · Seeker Rent Reclaim signs up to ceil(300 / 26) = 12 batches in ONE prompt and submits them
//     (paced, src/seeker/reclaim-sign.js) — 12 sends + a blockhash, then 1/s confirms;
//   · the Locker Room polls every 2.5 s, CUNA staking 1.5 s, Project Burn 2 s, Token Lock 3 s, Seeker
//     pending checks every 3 s (status + height, then validity);
//   · the heaviest READ burst is the Seeker SKR-pass recovery search (history calls, 2 units each),
//     now paced on Retry-After and resumable (src/seeker/skr-pay.js); the 7-day-pass recovery in
//     cluck-gate.js reads 1 + up to 25 history calls.
//
//   lane   per client (/64): 60 units and 16 sendTransaction per 20 s (a 1/s poller + blockhash reads
//          use ~25; 16 sends cover a 12-batch reclaim plus its single-account retries). Shared: 4
//          units/s (burst 20). When the lane rate is empty, an identity under rate × 20 s ÷ the
//          identities active in the last 20 s is admitted while the window's fair-share total (80
//          units) has room; past either, only its floor gets it in. No shared send rate (round 5,
//          HELIUS_PROXY_SEND_RATE unset = 0): Helius's own 1 send/s is the governor, its 429 is relayed
//          as notAccepted, and the pages resend the same bytes after Retry-After. The server's own sends
//          (payouts, mints, the swap desk) go through lib/rpc.js, which fails a write's 429 over to the
//          backups, so a busy proxy cannot stop them.
//   reads  per client (/64): 75 units per 60 s, 750 per hour. Shared Helius read rate 3 units/s (burst
//          15, a 60-unit fair-share total per 20 s) and 7,500 an hour, with the same bounded fair share.
//          Beyond that a read spills (when a spill endpoint is configured) at 2 units/s shared (burst
//          20), 40 per client per 60 s; then the floor; else 503.
//   floor  per fair identity (IPv4 address / IPv6 /56) per 60 s: 20 lane units incl. 2 sends, 12
//          non-DAS read units — see the header.
//   ⇒ sustained, the proxy sends Helius at most ~7 calls/s (4 lane + 3 read units; sends are lane
//     units) and 0.6 DAS/s through its shared rates, leaving ≥30% of the plan to the server's own callers (the
//     CUNA lock scan's Helius-only getProgramAccountsV2 among them) — PLUS whatever the floor carries:
//     at most N × (20 lane + 12 read units) a minute and N × 2 sends for N identities using it. Within
//     one second the shared part can overshoot by the burst, one batch and one fair-share total (≤ 125
//     lane units, ≤ 100 read units); the buckets carry that as debt, so it is paid back before a client
//     above its share gets in again. Measured with the reviewer's harmonic burst (80 identities, each
//     right after the last): inside one /56 → 80 lane + 60 read units, all on the shared rates; as 80
//     IPv4 addresses → 322 lane + 221 read units, of which 222 + 136 are their floors (round 3: 348 +
//     261 either way, with every newcomer refused for ~20 s). Sustained for 5 minutes with 240
//     identities rotating: 2.0 lane + 1.4 read units/s inside one /56; 12.9 + 8.7/s as 240 separate
//     identities (round 3: 17.4 + 13.1/s). Helius answers an overshoot with 429, which a proxy call
//     no longer fails over except a read inside the spill budget.
//   NOTE the free plan's 1M credits a month is ~1,400 credits an hour for EVERYTHING the site does.
//   These ceilings stop a flood and keep the per-second limits; they do not keep sustained use inside a
//   1M month. Lowering a shared rate costs a light user nothing (its floor) — heavy clients wait or
//   spill first.
function config(env = process.env) {
  const cfg = {
    off: env.HELIUS_PROXY_BUDGET_OFF === "1",
    // reads
    windowMs: num(env, "HELIUS_PROXY_WINDOW_MS", 60000),
    ipUnits: num(env, "HELIUS_PROXY_IP_UNITS", 75),
    ipHourUnits: num(env, "HELIUS_PROXY_IP_HOUR_UNITS", 750),
    readRate: num(env, "HELIUS_PROXY_READ_RATE", 3),
    readBurst: num(env, "HELIUS_PROXY_READ_BURST", 15),
    readHourUnits: num(env, "HELIUS_PROXY_READ_HOUR_UNITS", 7500),
    // the transaction lane
    txWindowMs: num(env, "HELIUS_PROXY_TX_WINDOW_MS", 20000),
    txIpUnits: num(env, "HELIUS_PROXY_TX_IP_UNITS", 60),
    txIpSends: num(env, "HELIUS_PROXY_TX_IP_SENDS", 16),
    laneRate: num(env, "HELIUS_PROXY_LANE_RATE", 4),
    laneBurst: num(env, "HELIUS_PROXY_LANE_BURST", 20),
    // an OPTIONAL shared sendTransaction rate (R3-PX-04; a floor send bypasses it). 0 (the default
    // since round 5) = none: Helius's own 1/s governs sends, and its 429 is relayed as notAccepted.
    sendRate: num(env, "HELIUS_PROXY_SEND_RATE", 0),
    sendBurst: num(env, "HELIUS_PROXY_SEND_BURST", 1),
    // the window a client's fair share of each shared rate is measured over
    fairWindowMs: num(env, "HELIUS_PROXY_FAIR_WINDOW_MS", 20000),
    // the fair identity: IPv6 grouped by this prefix (IPv4 per address) for the fair share and the floor
    fairV6Bits: Math.max(16, Math.min(64, Math.floor(num(env, "HELIUS_PROXY_V6_FAIR_PREFIX", 56)) || 56)),
    // the floor (R3-PX-03 a): per fair identity per window, never refused because of other clients
    floorWindowMs: num(env, "HELIUS_PROXY_FLOOR_WINDOW_MS", 60000),
    floorLaneUnits: num(env, "HELIUS_PROXY_FLOOR_LANE_UNITS", 20),
    floorSends: num(env, "HELIUS_PROXY_FLOOR_SENDS", 2),
    floorReadUnits: num(env, "HELIUS_PROXY_FLOOR_READ_UNITS", 12),
    // the read spill (its own budget: the spill target is also the server's own failover)
    spillRate: num(env, "HELIUS_PROXY_SPILL_RATE", 2),
    spillBurst: num(env, "HELIUS_PROXY_SPILL_BURST", 20),
    spillIpUnits: num(env, "HELIUS_PROXY_SPILL_IP_UNITS", 40),
    // a repeat of the same single status poll inside this window is answered from the last answer
    repeatMs: num(env, "HELIUS_PROXY_REPEAT_MS", 1000),
    // the plan, for the boot check that the server's own callers keep a share of it
    planRps: num(env, "HELIUS_PLAN_RPS", 10),
    planDasRps: num(env, "HELIUS_PLAN_DAS_RPS", 2),
    planSendRps: num(env, "HELIUS_PLAN_SEND_RPS", 1),
    internalShare: num(env, "HELIUS_PROXY_INTERNAL_SHARE", 0.3),
    weightDas: num(env, "HELIUS_PROXY_WEIGHT_DAS", 5),
    weightHistory: num(env, "HELIUS_PROXY_WEIGHT_HISTORY", 2),
    dasPerBatch: num(env, "HELIUS_PROXY_DAS_PER_BATCH", 2),
    maxListLimit: num(env, "HELIUS_PROXY_MAX_LIMIT", 100),
    maxDasPage: num(env, "HELIUS_PROXY_MAX_PAGE", 10),
  };
  const w = [];
  const keep = 1 - Math.min(1, cfg.internalShare);
  const rateOf = (r) => (r > 0 ? r : Infinity);   // 0 = that shared rate is off (unlimited)
  if (rateOf(cfg.laneRate) + rateOf(cfg.readRate) > keep * cfg.planRps) w.push(`HELIUS_PROXY_LANE_RATE + HELIUS_PROXY_READ_RATE (${cfg.laneRate} + ${cfg.readRate}/s) leave the server's own Helius callers less than ${Math.round(cfg.internalShare * 100)}% of HELIUS_PLAN_RPS (${cfg.planRps}/s)`);
  // A send rate is optional (0 = none, the default: Helius's own 1/s governs). When the owner sets one,
  // it is warned about if it eats the server's own share of the plan's sends.
  if (cfg.sendRate > 0 && cfg.sendRate > keep * cfg.planSendRps) w.push(`HELIUS_PROXY_SEND_RATE (${cfg.sendRate}/s) leaves the server's own sends (payouts, mints, the swap desk) less than ${Math.round(cfg.internalShare * 100)}% of HELIUS_PLAN_SEND_RPS (${cfg.planSendRps}/s)`);
  if (cfg.floorWindowMs > 0 && cfg.floorWindowMs < 10000) w.push(`HELIUS_PROXY_FLOOR_WINDOW_MS (${cfg.floorWindowMs}) is under 10 s — the floor is per window, so a short window multiplies what every identity (and every Sybil identity) may always send`);
  if (rateOf(cfg.readRate) / Math.max(1, cfg.weightDas) > keep * cfg.planDasRps) w.push(`HELIUS_PROXY_READ_RATE / HELIUS_PROXY_WEIGHT_DAS lets the proxy take more than ${Math.round(keep * 100)}% of HELIUS_PLAN_DAS_RPS (${cfg.planDasRps}/s)`);
  if (cfg.ipHourUnits > 0.1 * cfg.readHourUnits) w.push(`HELIUS_PROXY_IP_HOUR_UNITS (${cfg.ipHourUnits}) is more than 10% of HELIUS_PROXY_READ_HOUR_UNITS (${cfg.readHourUnits}) — a few clients can spend the shared read hour`);
  if (cfg.readRate > 0 && cfg.ipUnits > cfg.readRate * (cfg.windowMs / 1000)) w.push(`HELIUS_PROXY_IP_UNITS (${cfg.ipUnits}) is more than the shared read rate delivers in one window (${cfg.readRate}/s × ${cfg.windowMs / 1000}s)`);
  if (cfg.laneRate > 0 && cfg.txIpUnits > cfg.laneRate * (cfg.txWindowMs / 1000)) w.push(`HELIUS_PROXY_TX_IP_UNITS (${cfg.txIpUnits}) is more than the shared lane rate delivers in one window (${cfg.laneRate}/s × ${cfg.txWindowMs / 1000}s)`);
  if (cfg.laneRate > 0 && cfg.laneRate * (cfg.fairWindowMs / 1000) < 20) w.push(`HELIUS_PROXY_LANE_RATE × HELIUS_PROXY_FAIR_WINDOW_MS gives fewer than 20 lane calls per fair-share window — a handful of busy clients puts every newcomer over its share`);
  for (const k of ["HELIUS_PROXY_READ_UNITS", "HELIUS_PROXY_TX_IP_HOUR_UNITS", "HELIUS_PROXY_SEND_UNITS", "HELIUS_PROXY_HOUR_UNITS"]) {
    if (env[k] != null && env[k] !== "") w.push(`${k} is retired and ignored (see docs/helius-usage-log.md)`);
  }
  cfg.warnings = w;
  return cfg;
}

function classOf(method) {
  if (LANE_METHODS.has(method)) return "tx";
  if (DAS_METHODS.has(method)) return "das";
  if (HISTORY_METHODS.has(method)) return "history";
  return "read";
}

const bad = (message) => ({ ok: false, status: 400, scope: "shape", body: { error: { code: -32602, message, data: { notForwarded: true } } } });

// Shape checks on an already method-allowlisted batch. -> { ok:true, read, tx, sends, das } (read =
// weighted read units; tx = lane units, one per member; sends = sendTransaction members) or a refusal.
function assess(calls, cfg) {
  let read = 0, tx = 0, sends = 0, das = 0;
  for (const c of calls) {
    const m = c.method;
    const k = classOf(m);
    if (k === "das") das++;
    if (DAS_LIST_METHODS.has(m)) {
      const p = c.params;
      if (!p || typeof p !== "object" || Array.isArray(p)) return bad(`${m}: pass params as an object with an explicit limit (at most ${cfg.maxListLimit})`);
      const lim = Number(p.limit);
      if (!Number.isInteger(lim) || lim < 1 || lim > cfg.maxListLimit) return bad(`${m}: limit must be a whole number from 1 to ${cfg.maxListLimit} on this proxy`);
      if (p.page != null) {
        const pg = Number(p.page);
        if (!Number.isInteger(pg) || pg < 1 || pg > cfg.maxDasPage) return bad(`${m}: page must be from 1 to ${cfg.maxDasPage} on this proxy (use a cursor, or the tool built for it)`);
      }
    }
    if (m === "getSignaturesForAddress") {
      const o = Array.isArray(c.params) ? c.params[1] : null;
      const lim = o && typeof o === "object" ? Number(o.limit) : NaN;
      if (!Number.isInteger(lim) || lim < 1 || lim > cfg.maxListLimit) return bad(`getSignaturesForAddress: pass an explicit limit from 1 to ${cfg.maxListLimit} on this proxy (the node's default is 1,000)`);
    }
    if (k === "tx") { tx += 1; if (m === "sendTransaction") sends += 1; }
    else read += k === "das" ? cfg.weightDas : k === "history" ? cfg.weightHistory : 1;
  }
  if (das > cfg.dasPerBatch) return bad(`at most ${cfg.dasPerBatch} DAS calls per batch on this proxy`);
  return { ok: true, read, tx, sends, das };
}

// The status the route answers with for an UPSTREAM response. A 503 from this route must always mean
// "refused here, nothing left", so an upstream 5xx on a request that carried sendTransaction (where it
// may already have been broadcast) is passed on as 502 — ambiguous (R3-PX-01: 500 and 504 too, not
// only 503). A 4xx (Helius's own 429 included: rejected, never broadcast) and a 200 pass as they are.
function forwardedStatus(upstreamStatus, hasSend) {
  return hasSend && upstreamStatus >= 500 ? 502 : upstreamStatus;
}

// The JSON-RPC answer for a send whose outcome is unknown: it was handed to the upstream, and the
// fetch threw, the relay of the answer failed, or the upstream answered 5xx / not JSON. 502, never a
// bare {error:string} (CluckUtil.rpc read that as "the node refused it"), and never notForwarded.
function ambiguousSend(id, detail) {
  const why = detail ? String(detail).slice(0, 160) : "";
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code: -32603,
    message: "The transaction was handed to the RPC node and its answer was lost — it may be on chain. Check its signature before sending again." + (why ? " (" + why + ")" : ""),
    data: { ambiguous: true } } };
}

// The JSON-RPC answer for a READ-only request whose upstream did not answer (502; nothing to resend).
function upstreamFailure(id) {
  return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code: -32603, message: "The RPC node did not answer — try again in a few seconds." } };
}

// What the route relays for a parsed upstream body `j` (status `status`; `hasSend` when the request
// carried sendTransaction). `notForwarded` (a refusal made here before forwarding) and `notAccepted`
// (Helius's own 429, written by notAcceptedAnswer) are OUR tags, so both are stripped from anything an
// upstream says (a fallback node, or anything in front of it, could write them). A send answered 5xx
// becomes ambiguousSend (with the upstream's message) — the matching body for forwardedStatus's 502.
const OUR_TAGS = ["notForwarded", "notAccepted"];
function forwardedBody(j, { hasSend = false, status = 200, id = null } = {}) {
  const strip = (o) => {
    if (o && typeof o === "object" && o.error && typeof o.error === "object" && o.error.data && typeof o.error.data === "object" && OUR_TAGS.some((k) => k in o.error.data)) {
      const data = { ...o.error.data }; for (const k of OUR_TAGS) delete data[k];
      return { ...o, error: { ...o.error, data } };
    }
    return o;
  };
  const out = Array.isArray(j) ? j.map(strip) : strip(j);
  if (hasSend && status >= 500) {
    const e = !Array.isArray(out) && out && out.error;
    return ambiguousSend(id, e && typeof e === "object" ? e.message : typeof e === "string" ? e : "upstream " + status);
  }
  return out;
}

// Helius's Retry-After (whole seconds, or an HTTP date) as whole seconds from `nowMs`, clamped to
// [1, 30]; 1 when absent or unreadable (the plan's sendTransaction limit is per second).
function retryAfterSecFrom(header, nowMs = Date.now()) {
  const v = header == null ? "" : String(header).trim();
  let sec = NaN;
  if (/^\d+(\.\d+)?$/.test(v)) sec = Math.ceil(Number(v));
  else if (v) { const at = Date.parse(v); if (Number.isFinite(at)) sec = Math.ceil((at - nowMs) / 1000); }
  if (!Number.isFinite(sec) || sec < 1) sec = 1;
  return Math.min(30, sec);
}

// The answer for a request HELIUS refused with 429 — its own rate limit (the free plan: 1
// sendTransaction a second, 10 RPC a second). Nothing in it was accepted: for a send, the transaction
// was never taken, so the SAME signed bytes may be resent after `retryAfterSec` with no risk of a
// second execution (one signature executes once). Tagged `error.data.notAccepted: true` with
// `retryAfterSec` — never `notForwarded`, which says the request never left this server. `body` is the
// client's request: a batch gets one error per member, ids echoed. `detail` is Helius's own message.
function notAcceptedAnswer(body, { hasSend = false, retryAfterSec = 1, detail = "" } = {}) {
  const ra = Math.max(1, Math.min(30, Math.ceil(Number(retryAfterSec)) || 1));
  const why = detail ? " (" + String(detail).slice(0, 120) + ")" : "";
  const message = hasSend
    ? `The RPC node is rate-limiting transactions — this one was NOT accepted. Send the same signed transaction again in ${ra}s.${why}`
    : `The RPC node is rate-limiting requests — try again in ${ra}s.${why}`;
  const one = (c) => ({ jsonrpc: "2.0", id: c && typeof c === "object" && c.id !== undefined ? c.id : null,
    error: { code: -32429, message, data: { notAccepted: true, retryAfterSec: ra } } });
  if (Array.isArray(body)) return body.map(one);
  return { ...one(body), retryAfterSec: ra };
}

// Fair share of a shared rate (R2-AV-2): `capacity` units per `counter`'s window divided by the
// identities that spent anything in it (this one included). ⚠️ On its own this is NOT a bound: it is
// measured against the identities active when each request ARRIVES, so K identities arriving one after
// another may take capacity × H(K) between them (R3-PX-03). sharedWay() pairs it with the window's
// fair-share total, which is.
function underFairShare(counter, key, w, capacity) {
  if (!(capacity > 0)) return false;
  const used = counter.usage(key);
  const active = counter.activeKeys() + (used > 0 ? 0 : 1);
  return used + w <= capacity / Math.max(1, active);
}

// May `w` units go on a shared rate now? "bucket" (it has the tokens), "fair" (it is empty, the
// identity is under its fair share AND the window's fair-share total — every unit admitted while the
// bucket was empty, floor units included — has room for `w`), or null.
function sharedWay(bucket, fairUse, fairTotal, capacity, key, w, stats) {
  if (bucket.has(w)) return "bucket";
  if (!underFairShare(fairUse, key, w, capacity)) return null;
  if (fairTotal.check("*", w).ok) return "fair";
  if (stats) stats.fairCapped++;
  return null;
}

// A repeat of the SAME single status poll from the SAME client inside `ttlMs` is answered from the
// previous answer instead of being forwarded and counted (R2-AV-4: two tabs, or a page plus web3.js,
// polling one signature must not spend the client's lane twice). Single calls only — a batch is
// counted member by member, so a batch of one signature 25 times is not a way round the lane.
// Bounded (insertion-ordered Map, expired entries dropped from the front, `max` entries).
//
// R3-PX-06: the "dropped" proof reads a status, then isBlockhashValid, then the SAME status again
// within a second — and must see a status at or after the proof's slot. So the cache also keeps, per
// client, the newest context.slot that client has been given by any lane answer (noteSlots), and never
// serves an entry older than it: an entry with a context.slot below that slot, or (no slot in it) one
// stored before a newer lane answer reached that client. Bounded the same way (`max` clients; a slot
// is forgotten after `slotTtlMs`, far longer than any entry lives).
const slotOfResult = (r) => (r && typeof r === "object" && r.context && Number.isFinite(Number(r.context.slot)) ? Number(r.context.slot) : null);
function createRepeatCache({ ttlMs = 1000, max = 5000, slotTtlMs = 60000, now = Date.now } = {}) {
  const m = new Map(); // id -> { at, result, key }
  const slots = new Map(); // client key -> { slot, at }, ordered by last update
  const prune = (t) => {
    for (const [k, v] of m) { if (t - v.at >= ttlMs) m.delete(k); else break; }
    while (m.size > max) m.delete(m.keys().next().value);
    for (const [k, v] of slots) { if (t - v.at >= slotTtlMs) slots.delete(k); else break; }
    while (slots.size > max) slots.delete(slots.keys().next().value);
  };
  const stale = (e) => {
    if (e.key == null) return false;
    const s = slots.get(e.key);
    if (!s) return false;
    const slot = slotOfResult(e.result);
    return slot == null ? s.at > e.at : slot < s.slot;
  };
  return {
    // The cache id for a request body from client `key`, or null when it is not a cacheable poll.
    idFor(key, body) {
      if (!(ttlMs > 0) || !body || Array.isArray(body) || typeof body !== "object" || !REPEAT_METHODS.has(body.method)) return null;
      let p;
      try { p = JSON.stringify(body.params === undefined ? null : body.params); } catch (_) { return null; }
      if (typeof p !== "string" || p.length > 4096) return null;
      return String(key) + "|" + body.method + "|" + p;
    },
    get(id) {
      if (!id) return undefined;
      const t = now();
      prune(t);
      const e = m.get(id);
      if (!e || t - e.at >= ttlMs) return undefined;
      if (stale(e)) { m.delete(id); return undefined; }
      return e.result;
    },
    // Only a well-formed status answer is kept: { context, value: [...] } (getSignatureStatuses) or a
    // getSignatureStatus result object/null. `key` is the client it was answered for (its slots).
    put(id, result, key) {
      if (!id || result === undefined) return;
      if (result !== null && (typeof result !== "object" || ("value" in result && !Array.isArray(result.value)))) return;
      const t = now();
      m.delete(id);
      m.set(id, { at: t, result, key: key == null ? null : String(key) });
      prune(t);
    },
    // A lane answer (a JSON-RPC response object, or a batch of them) was relayed to client `key`:
    // remember the newest context.slot in it.
    noteSlots(key, answer) {
      if (key == null || !answer) return;
      let best = null;
      for (const o of Array.isArray(answer) ? answer : [answer]) {
        const sl = slotOfResult(o && o.result);
        if (sl != null && (best == null || sl > best)) best = sl;
      }
      if (best == null) return;
      const k = String(key), t = now();
      const prev = slots.get(k);
      slots.delete(k);
      slots.set(k, { slot: prev && prev.slot > best ? prev.slot : best, at: t });
      prune(t);
    },
    newestSlot(key) { const s = slots.get(String(key)); return s ? s.slot : null; },
    get size() { return m.size; },
    get slotKeys() { return slots.size; },
  };
}

// Where a READ spills when it may not go to Helius (R2-AV-3), fixed at boot. `rpcLib` is lib/rpc.js
// (injected so the rule is testable without its boot-time endpoint cache):
//   · HELIUS_PROXY_SPILL_URL when set (comma-separated http(s) URLs, Helius hosts dropped) — an
//     endpoint of its own keeps proxy traffic off the one the server's own failover uses;
//   · else the FALLBACK_RPC_URL entries (rpcLib.overflowEndpoints) — shared with the server's
//     failover, which is why the spill has its own shared rate and per-client share;
//   · the public node ONLY with HELIUS_PROXY_OVERFLOW_PUBLIC=1. It is the server's own last resort,
//     its published limits are ~100 requests / 10 s per IP for the whole server, and a throttled
//     public node used to refuse getLatestBlockhash for every visitor.
function spillEndpoints(env, rpcLib) {
  const pub = env.HELIUS_PROXY_OVERFLOW_PUBLIC === "1";
  const own = String(env.HELIUS_PROXY_SPILL_URL || "").split(",").map((u) => u.trim()).filter(Boolean)
    .filter((u) => { try { const x = new URL(u); return (x.protocol === "https:" || x.protocol === "http:") && !rpcLib.isHeliusHost(u); } catch (_) { return false; } });
  if (own.length) return [...new Set([...own, ...(pub ? [rpcLib.PUBLIC_FALLBACK] : [])])];
  return rpcLib.overflowEndpoints({ includePublic: pub });
}

// `canOverflow` — true when there is somewhere to spill a read (spillEndpoints() is not empty).
function createProxyGuard({ env = process.env, now = Date.now, canOverflow = false } = {}) {
  const cfg = config(env);
  const H = 3600 * 1000;
  const per = (perKey, windowMs) => createUpstreamBudget({ perKey, global: Infinity, windowMs, now });
  const total = (cap, windowMs) => createUpstreamBudget({ perKey: Infinity, global: cap, windowMs, now });
  const fairS = cfg.fairWindowMs / 1000;
  const laneCap = cfg.laneRate * fairS, readCap = cfg.readRate * fairS;
  const b = {
    // per-client shares, keyed per /64 (fixed sub-window counters — O(buckets) a call, idle keys evicted)
    ip: per(cfg.ipUnits, cfg.windowMs),
    ipHour: per(cfg.ipHourUnits, H),
    txIp: per(cfg.txIpUnits, cfg.txWindowMs),
    txIpSends: per(cfg.txIpSends, cfg.txWindowMs),
    spillIp: per(cfg.spillIpUnits, cfg.windowMs),
    // each fair identity's use of each shared rate over the fair-share window (usage + activeKeys only)
    laneFair: per(Number.MAX_SAFE_INTEGER, cfg.fairWindowMs),
    readFair: per(Number.MAX_SAFE_INTEGER, cfg.fairWindowMs),
    readFairHour: per(Number.MAX_SAFE_INTEGER, H),
    // R3-PX-03 (b): every unit admitted while a shared rate was empty (fair share or floor), per window,
    // across all identities. A fair-share admission needs room under the window's capacity here.
    laneFairTotal: total(laneCap, cfg.fairWindowMs),
    readFairTotal: total(readCap, cfg.fairWindowMs),
    // R3-PX-03 (a): each fair identity's TOTAL use per floor window, capped at its floor. check() = "may
    // the floor carry this"; every admission commits, whatever path admitted it.
    // A floor window of 0 turns the floor off (a cap of 0 never fits).
    floorLane: per(cfg.floorWindowMs > 0 ? cfg.floorLaneUnits : 0, cfg.floorWindowMs || 60000),
    floorSends: per(cfg.floorWindowMs > 0 ? cfg.floorSends : 0, cfg.floorWindowMs || 60000),
    floorRead: per(cfg.floorWindowMs > 0 ? cfg.floorReadUnits : 0, cfg.floorWindowMs || 60000),
    // shared rates (token buckets) and the shared read hour
    // Debt as deep as one fair-share window: what is admitted while a bucket is empty (fair share,
    // floor) is paid back before a client above its share is admitted on the bucket again.
    lane: createTokenBucket({ rate: cfg.laneRate, burst: cfg.laneBurst, debt: laneCap, now }),
    send: createTokenBucket({ rate: cfg.sendRate, burst: cfg.sendBurst, debt: cfg.sendRate * fairS, now }),
    read: createTokenBucket({ rate: cfg.readRate, burst: cfg.readBurst, debt: readCap, now }),
    readHour: createUpstreamBudget({ perKey: Infinity, global: cfg.readHourUnits, windowMs: H, now }),
    spill: createTokenBucket({ rate: cfg.spillRate, burst: cfg.spillBurst, now }),
  };
  const repeat = createRepeatCache({ ttlMs: cfg.repeatMs, now });
  const stats = { admitted: 0, spilledReads: 0, refusedClient: 0, refusedLane: 0, refusedSend: 0, refusedBusy: 0, refusedShape: 0, refusedSpill: 0,
    fairShareAdmits: 0, fairCapped: 0, floorAdmits: 0, repeatServed: 0, failovers: 0, failoverRefused: 0, lastRefusalAt: 0, lastSpillAt: 0 };

  const refusal = (status, scope, retryAfterSec, message) =>
    ({ ok: false, status, scope, retryAfterSec, body: { error: { code: -32005, message, data: { notForwarded: true, retryAfterSec } }, retryAfterSec } });
  const secs = (ms) => Math.max(1, Math.ceil((Number.isFinite(ms) ? ms : 60000) / 1000));
  const fairKeyOf = (ip) => fairKey(ip || "unknown", cfg.fairV6Bits) || "unknown";

  // -> { ok:true, route:"helius"|"fallback", units, via } or { ok:false, status, body, retryAfterSec?, scope }
  //   helius    forward to Helius (a read Helius refuses may fail over inside the spill budget: admitFailover)
  //   fallback  a READ-only batch that may not go to Helius: forward ONLY to the spill endpoints
  function admit(calls, ip) {
    if (cfg.off) return { ok: true, route: "helius", units: 0 };
    const a = assess(calls, cfg);
    if (!a.ok) { stats.refusedShape++; return a; }
    const hasSend = a.sends > 0;
    // A batch heavier than one client may spend in a whole window can never fit: refuse it as too
    // heavy rather than ask the caller to retry forever.
    if (a.read > cfg.ipUnits || a.tx > cfg.txIpUnits || a.sends > cfg.txIpSends) {
      stats.refusedShape++;
      return { ok: false, status: 413, scope: "shape", body: { error: { code: -32600, data: { notForwarded: true },
        message: `batch too heavy for this proxy (${a.read} read units, at most ${cfg.ipUnits} — DAS calls count ${cfg.weightDas}, history calls ${cfg.weightHistory}; ${a.tx} transaction-lane calls, at most ${cfg.txIpUnits}; ${a.sends} sendTransaction, at most ${cfg.txIpSends})${hasSend ? " — nothing was sent" : ""}` } } };
    }
    const key = clientKey(ip || "unknown") || "unknown";   // per-client shares: /64
    const fk = fairKeyOf(ip);                              // fair share + floor: /56 (IPv4 per address)

    // 1. The client's OWN shares. Over any of them is that client's 429, whatever anyone else did.
    const mine = [];
    if (a.read) mine.push(b.ip.check(key, a.read), b.ipHour.check(key, a.read));
    if (a.tx) mine.push(b.txIp.check(key, a.tx));
    if (a.sends) mine.push(b.txIpSends.check(key, a.sends));
    const over = mine.filter((c) => !c.ok);
    if (over.length) {
      const ra = secs(Math.max(...over.map((c) => c.retryAfterMs)));
      stats.refusedClient++; stats.lastRefusalAt = now();
      return refusal(429, "client", ra, hasSend
        ? `Too many transactions from this connection — this one was NOT sent. Try again in ${ra}s.`
        : `Too many chain reads from this connection — try again in ${ra}s.`);
    }

    // 2. The lane: the shared lane rate (bucket, else a bounded fair share) AND, for a send, the shared
    //    send rate when the owner set one (HELIUS_PROXY_SEND_RATE; none by default) — else the
    //    identity's floor. Never spilled, never failed over.
    let laneVia = null;
    if (a.tx) {
      const laneWay = sharedWay(b.lane, b.laneFair, b.laneFairTotal, laneCap, fk, a.tx, stats);
      const sendOk = !a.sends || b.send.has(a.sends);
      const floorLane = b.floorLane.check(fk, a.tx), floorSend = a.sends ? b.floorSends.check(fk, a.sends) : { ok: true, retryAfterMs: 0 };
      if (laneWay && sendOk) laneVia = laneWay;
      else if (floorLane.ok && floorSend.ok) laneVia = "floor";
      if (!laneVia) {
        const sharedMs = Math.max(laneWay ? 0 : b.lane.waitMs(a.tx), sendOk ? 0 : b.send.waitMs(a.sends));
        const ra = secs(Math.min(sharedMs, Math.max(floorLane.retryAfterMs, floorSend.retryAfterMs)));
        if (!sendOk) stats.refusedSend++; else stats.refusedLane++;
        stats.lastRefusalAt = now();
        return refusal(429, "lane", ra, hasSend
          ? `The chain is busy — this transaction was NOT sent. Try again in ${ra}s.`
          : `The chain is busy — try again in ${ra}s.`);
      }
    }

    // 3. Reads: the shared Helius read rate and hour (bucket, else a bounded fair share); spent → the
    //    spill (its own budget), then the identity's floor (never for DAS), else 503.
    let route = "helius", readVia = null;
    if (a.read) {
      const hr = b.readHour.check("*", a.read);
      const rateHas = b.read.has(a.read);
      if (rateHas && hr.ok) readVia = "bucket";
      else {
        const rateOk = rateHas || underFairShare(b.readFair, fk, a.read, readCap);
        const hourOk = hr.ok || underFairShare(b.readFairHour, fk, a.read, cfg.readHourUnits);
        if (rateOk && hourOk) { if (b.readFairTotal.check("*", a.read).ok) readVia = "fair"; else stats.fairCapped++; }
      }
      if (!readVia) {
        const sharedMs = Math.max(rateHas ? 0 : b.read.waitMs(a.read), hr.ok ? 0 : hr.retryAfterMs);
        let spillShare = null, spillMs = 0;
        if (!a.tx && canOverflow && !a.das) {
          const sp = b.spillIp.check(key, a.read);
          if (sp.ok && b.spill.has(a.read)) readVia = "spill";
          else if (!sp.ok) spillShare = sp;
          else spillMs = b.spill.waitMs(a.read);
        }
        const fl = a.das ? { ok: false, retryAfterMs: Infinity } : b.floorRead.check(fk, a.read);
        if (!readVia && fl.ok) readVia = "floor";
        if (!readVia) {
          stats.lastRefusalAt = now();
          if (a.tx) {
            // A lane call never leaves Helius and the batch's reads may not reach it: refuse the whole
            // batch, plainly, as not sent. No page batches these with reads; on their own they pass.
            const ra = secs(Math.min(sharedMs, fl.retryAfterMs));
            stats.refusedBusy++;
            return refusal(429, "busy", ra, hasSend
              ? `Chain reads are busy — this transaction was NOT sent. Send it on its own, or try again in ${ra}s.`
              : `Chain reads are busy — send transaction calls on their own, or try again in ${ra}s.`);
          }
          if (spillShare) {
            const ra = secs(Math.min(spillShare.retryAfterMs, fl.retryAfterMs));
            stats.refusedSpill++;
            return refusal(429, "client", ra, `Too many chain reads from this connection — try again in ${ra}s.`);
          }
          const ra = secs(Math.min(Math.max(sharedMs, spillMs), fl.retryAfterMs));
          if (canOverflow && !a.das) stats.refusedSpill++; else stats.refusedBusy++;
          return refusal(503, "busy", ra, `Chain reads are busy right now — try again in ${ra}s.`);
        }
        if (readVia === "spill") route = "fallback";
      }
    }

    // Commit. The client's own shares and the identity's floor usage count whatever the route (they
    // bound that client's load on us AND on the spill); a shared Helius rate only counts what is sent
    // to Helius first; a fair-share total counts what was admitted while its bucket was empty.
    if (a.read) { b.ip.commit(key, a.read); b.ipHour.commit(key, a.read); b.floorRead.commit(fk, a.read); }
    if (a.tx) {
      b.txIp.commit(key, a.tx); b.lane.take(a.tx); b.laneFair.commit(fk, a.tx); b.floorLane.commit(fk, a.tx);
      if (laneVia !== "bucket") b.laneFairTotal.commit("*", a.tx);
    }
    if (a.sends) { b.txIpSends.commit(key, a.sends); b.send.take(a.sends); b.floorSends.commit(fk, a.sends); }
    if (route === "helius") {
      if (a.read) {
        b.read.take(a.read); b.readHour.commit("*", a.read); b.readFair.commit(fk, a.read); b.readFairHour.commit(fk, a.read);
        if (readVia !== "bucket") b.readFairTotal.commit("*", a.read);
      }
    } else {
      b.spillIp.commit(key, a.read); b.spill.take(a.read);
      stats.lastSpillAt = now(); stats.spilledReads++;
    }
    if (laneVia === "floor" || readVia === "floor") stats.floorAdmits++;
    else if (laneVia === "fair" || readVia === "fair") stats.fairShareAdmits++;
    stats.admitted++;
    return { ok: true, route, units: a.read + a.tx, via: { lane: laneVia, read: readVia } };
  }

  // R3-PX-04: Helius refused (429 / 5xx) or did not answer a request admitted to it. May it be retried
  // on the spill endpoints? Only a READ-only, non-DAS batch, and only inside the spill budget (the
  // client's spill share and the shared spill rate — the same budget a spilled read spends), which this
  // charges. Never a lane call (one node for the expiry decision; a send is never replayed), never DAS
  // (only Helius serves it). The route passes the spill list, so the public node only with
  // HELIUS_PROXY_OVERFLOW_PUBLIC=1 and never the second Helius key. -> { ok } or { ok:false, reason }
  function admitFailover(calls, ip) {
    const a = assess(calls, cfg);
    if (!a.ok || a.tx || a.das || !(a.read > 0)) return { ok: false, reason: a.tx ? "lane" : a.das ? "das" : "shape" };
    if (!canOverflow) return { ok: false, reason: "no-spill" };
    if (cfg.off) { stats.failovers++; return { ok: true }; }
    const key = clientKey(ip || "unknown") || "unknown";
    if (!b.spillIp.check(key, a.read).ok || !b.spill.has(a.read)) { stats.failoverRefused++; return { ok: false, reason: "spill-budget" }; }
    b.spillIp.commit(key, a.read); b.spill.take(a.read);
    stats.failovers++; stats.lastSpillAt = now();
    return { ok: true };
  }

  return { admit, admitFailover, config: cfg, stats, repeat, keyOf: (ip) => clientKey(ip || "unknown") || "unknown", fairKeyOf, _buckets: b };
}

module.exports = { createProxyGuard, createRepeatCache, underFairShare, sharedWay, spillEndpoints, assess, classOf, config, forwardedStatus, forwardedBody, ambiguousSend, upstreamFailure, notAcceptedAnswer, retryAfterSecFrom, DAS_METHODS, HISTORY_METHODS, LANE_METHODS, REPEAT_METHODS };
