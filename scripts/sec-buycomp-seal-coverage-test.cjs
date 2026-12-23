#!/usr/bin/env node
"use strict";
// Security review 2026-12-22, round 3 (R3-MONEY-1 / R3-MONEY-4 / R3-MONEY-6). What a buy-comp verify
// may SEAL, and what a sealed comp's status may say.
//   R3-MONEY-1: lib/helius-trades.js reports reachedWindowStart:false when a page or a raw
//     getTransaction batch failed ("so the caller falls back instead of trusting a partial list"),
//     but buyersInWindowMulti falls back only on an EMPTY list, the GeckoTerminal fallback (about 300
//     trades per pool) is hard-coded reachedWindowStart:true, and /api/buycomp/verify read neither.
//     A partial scan was sealed — and the portal's retry after Helius recovered got 403. A candidate
//     whose position lookup failed ("manual") inside the prize places promoted the next wallet into
//     its money, and that was sealed too. The owner's /send dry run showed no source or coverage.
//   R3-MONEY-4: a portal force=1 verify before the hold ended sealed a list the portal could no
//     longer correct, while a wallet could still dump, and the dry run did not say it was early.
//   R3-MONEY-6: the Hub public view's compIsSealed added status==="verified", which the server's
//     buyCompSealed does not have; /api/buycomp/stop (portal password) could cancel a sealed comp,
//     tell the group "no winners", and hide the list publicly while the treasury still paid it.
// Pinned here:
//   1. a Helius scan that did not cover the window seals nothing (503 partial_scan), writes nothing,
//      and the portal may verify again; once the scan is complete it seals, and the comp stores and
//      the dry run shows source "helius", coverage "complete", verifiedAt, holdEndsAt;
//   2. a list that came from the GeckoTerminal fallback seals nothing (503 partial_scan);
//   3. a "manual" candidate inside the paid places seals nothing (hand_check_needed) — one below the
//      cut does not block;
//   4. a portal force=1 before the hold ends returns a preview and writes nothing; the master key's
//      force=1 seals, and both the verify answer and the dry run say sealedBeforeHoldEnd:true;
//   5. /api/buycomp/stop on a sealed comp needs the master key (cancel and close); the public
//      standings view and the treasury's dry run agree on a sealed comp whatever its status;
//   6. a list sealed before verifyScan was stored shows source/coverage "unrecorded" in the dry run.
//
// Boots the REAL server.js with a throwaway DATA_DIR and keys. A preload (written to the temp dir)
// blocks every non-loopback request and replaces only the buy scan, the position lookup and the
// GeckoTerminal fetch with fakes read from a control file. Nothing is signed or sent.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const bs58 = require("bs58");

const PORT = Number(process.env.SEC_BUYCOMP_SEAL_PORT || 4712);
const BASE = `http://127.0.0.1:${PORT}`;
const MASTER = "sec-bc-seal-master-" + crypto.randomBytes(8).toString("hex");
const SCOPED = "sec-bc-seal-scoped-" + crypto.randomBytes(8).toString("hex");
const ROOT = process.env.SEC_TEST_DATA_ROOT || os.tmpdir();
fs.mkdirSync(ROOT, { recursive: true });
const DIR = fs.mkdtempSync(path.join(ROOT, "sec-buycomp-seal-"));
const DATA = path.join(DIR, "data");
fs.mkdirSync(DATA, { recursive: true });
const STATE = path.join(DATA, "app-state.json");
const SRC = path.join(__dirname, "..");
const CLKN = "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS";
const addr = () => bs58.encode(crypto.randomBytes(32));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + String(detail).slice(0, 700) : "")); } };
const j = (x) => String(JSON.stringify(x)).slice(0, 400);

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────
const now = Date.now();
const M = { partial: addr(), gecko: addr(), manual: addr(), below: addr(), early: addr() };
const base = (id, mint, extra) => ({
  id, label: id, mint, ticker: "TST", chatId: "-100123", metric: "cumulative", startTs: now - 7200000, endTs: now - 3600000,
  holdHours: 0, places: [{ rank: 1, amount: 1000 }], pctPrize: false, exclude: [], minVolSol: 0, liveHoldFilter: false,
  prizeToken: { kind: "native", mint: null }, updateMins: 60, status: "closed", provisional: [], createdAt: now - 7200000, ...(extra || {}),
});
const W = { late: addr(), real1: addr(), top: addr(), second: addr(), a: addr(), b: addr(), e1: addr(), sealed: addr() };
const buyer = (wallet, sol) => ({ wallet, volumeSol: sol, maxBuySol: sol, buyCount: 1, tokensBought: sol * 10000 });
fs.writeFileSync(STATE, JSON.stringify({ buyComps: {
  bc_partial: base("bc_partial", M.partial),
  bc_gecko: base("bc_gecko", M.gecko),
  bc_manual: base("bc_manual", M.manual),
  bc_below: base("bc_below", M.below),
  // ended an hour ago, 48 h hold: the hold is NOT over
  bc_early: base("bc_early", M.early, { holdHours: 48 }),
  // sealed by an older verify (no verifyScan stored), on the CLKN mint so the Hub's /hub/clkn page shows it
  bc_sealed: base("bc_sealed", CLKN, { status: "verified", verifiedAt: now - 60000, verifiedBy: "scanner", payoutToken: "0123456789abcdef",
    verified: [{ rank: 1, wallet: W.sealed, amount: 1000, amountUnit: "token", status: "qualified", note: "holds 5,000, no sells" }],
    verifyResults: [{ wallet: W.sealed, value: 1, tokensBought: 10000, status: "qualified", note: "holds 5,000, no sells", evidenceSig: null, locksSeen: 0 }] }),
} }));
const CTL = path.join(DIR, "ctl.json");
const setCtl = (c) => fs.writeFileSync(CTL, JSON.stringify(c));
setCtl({
  helius: {
    [M.partial]: { buyers: [buyer(W.late, 0.2)], reachedWindowStart: false },   // a batch holding the early buys failed
    [M.gecko]: { buyers: [], reachedWindowStart: false },                         // Helius truncated + empty → the fallback answers
    [M.manual]: { buyers: [buyer(W.top, 10), buyer(W.second, 5)], reachedWindowStart: true },
    [M.below]: { buyers: [buyer(W.a, 10), buyer(W.b, 5)], reachedWindowStart: true },
    [M.early]: { buyers: [buyer(W.e1, 3)], reachedWindowStart: true },
  },
  gecko: { [M.gecko]: [{ wallet: addr(), usd: 50, ts: now - 5000000 }] },
  positions: { [W.top]: "throw", [W.b]: "throw" },
});

const PRELOAD = path.join(DIR, "preload.cjs");
fs.writeFileSync(PRELOAD, `"use strict";
const fs = require("fs"), path = require("path"), Module = require("module"), http = require("http"), https = require("https");
const CTL = ${JSON.stringify(CTL)};
const ctl = () => { try { return JSON.parse(fs.readFileSync(CTL, "utf8")); } catch (_) { return {}; } };
const isLoop = (h) => /^(127\\.0\\.0\\.1|localhost|::1|\\[::1\\])$/.test(String(h || ""));
for (const mod of [http, https]) for (const fn of ["request", "get"]) {
  const orig = mod[fn];
  mod[fn] = function (a0, ...rest) {
    let host = null;
    if (typeof a0 === "string" || a0 instanceof URL) { try { host = new URL(String(a0)).hostname; } catch (_) {} }
    else if (a0 && typeof a0 === "object") host = a0.hostname || String(a0.host || "").split(":")[0];
    if (host && !isLoop(host)) return http[fn]({ hostname: "127.0.0.1", port: 9, path: "/", method: "GET" }, ...rest.filter((x) => typeof x === "function"));
    return orig.call(mod, a0, ...rest);
  };
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  let host = null; try { host = new URL(String(url && url.url ? url.url : url)).hostname; } catch (_) {}
  if (isLoop(host)) return realFetch(url, init);
  throw new TypeError("test stub: outbound network blocked");
};
const T = { trades: path.resolve(process.cwd(), "lib/helius-trades.js"), lp: path.resolve(process.cwd(), "lib/lp-scanner.js") };
const done = new Set();
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const out = origLoad.apply(this, arguments);
  let r = null; try { r = Module._resolveFilename(request, parent, isMain); } catch (_) {}
  if (r === T.trades && !done.has(r)) {
    done.add(r);
    out.getTokenBuyersInWindowHelius = async (mint) => {
      const h = (ctl().helius || {})[mint];
      if (!h) return { buyers: [], source: "helius", reachedWindowStart: false };
      return { buyers: JSON.parse(JSON.stringify(h.buyers)), source: "helius", reachedWindowStart: h.reachedWindowStart };
    };
    out.getWalletTokenPositionHelius = async (wallet) => {
      const p = (ctl().positions || {})[wallet];
      if (p === "throw") throw new Error("test: position lookup failed");
      return p || { sells: 0, balance: 5000, transfersOut: 0, locks: 0 };
    };
  }
  if (r === T.lp && !done.has(r)) {
    done.add(r);
    out.cgFetch = async (sub) => {
      const g = ctl().gecko || {};
      let m = /^\\/networks\\/solana\\/tokens\\/([^/]+)\\/pools$/.exec(sub);
      if (m && g[m[1]]) return { data: [{ attributes: { address: "pool_" + m[1] } }] };
      m = /^\\/networks\\/solana\\/pools\\/pool_([^/]+)\\/trades$/.exec(sub);
      if (m && g[m[1]]) return { data: g[m[1]].map((t) => ({ attributes: { kind: "buy", block_timestamp: new Date(t.ts).toISOString(), tx_from_address: t.wallet, volume_in_usd: t.usd } })) };
      throw new Error("test: GeckoTerminal offline");
    };
  }
  return out;
};
`);

async function req(method, p, key) {
  const h = {}; if (key) h["x-premium-key"] = key;
  const r = await fetch(BASE + p, { method, headers: h });
  let b = null; try { b = await r.json(); } catch (_) {}
  return { status: r.status, body: b };
}
const stored = (id) => (JSON.parse(fs.readFileSync(STATE, "utf8")).buyComps || {})[id] || {};
const verify = (id, key, force) => req("POST", `/api/buycomp/verify?id=${id}${force ? "&force=1" : ""}`, key);
const dry = (id) => req("GET", `/api/buycomp/send?id=${id}&from=treasury`, MASTER);
const unwritten = (c) => !c.verifiedAt && !(c.verified || []).length && c.status === "closed" && !c.verifyScan && !c.verifyResults;

(async () => {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PREMIUM_ACCESS_KEY: MASTER, BUYCOMP_KEY: SCOPED,
    HELIUS_API_KEY: "test-not-a-key", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "",
    ANTHROPIC_API_KEY: "", SOLANA_TRACKER_API_KEY: "", COINGECKO_API_KEY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9", HUB_ENGINE_OFF: "1",
    BUYCOMP_MAX_PRIZE: "", BUYCOMP_MAX_PAYOUT: "" };
  const srv = spawn(process.execPath, ["--require", PRELOAD, "server.js"], { cwd: SRC, env, stdio: ["ignore", "ignore", "pipe"] });
  let errTail = ""; srv.stderr.on("data", (d) => { errTail = (errTail + d).slice(-2000); });
  const cleanup = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", cleanup);
  let up = false;
  for (let i = 0; i < 120; i++) { try { if ((await fetch(BASE + "/healthz")).ok) { up = true; break; } } catch (_) {} await sleep(500); }
  if (!up) { console.error("  server did not come up\n" + errTail); process.exit(1); }

  console.log("\n1. A Helius scan that did not cover the window seals nothing (R3-MONEY-1)\n");
  let r = await verify("bc_partial", SCOPED);
  ok("portal verify of a partial scan answers ok:false, sealed:false, 503 partial_scan", r.status === 503 && r.body && r.body.ok === false && r.body.sealed === false && r.body.error === "partial_scan", `status ${r.status} ${j(r.body)}`);
  ok("…saying the scan did not cover the window and that nothing was sealed", r.body && /did not cover the whole window/.test(String(r.body.detail)) && /nothing was sealed/.test(String(r.body.detail)), j(r.body && r.body.detail));
  ok("…and wrote nothing on the comp", unwritten(stored("bc_partial")), j(stored("bc_partial")));
  r = await verify("bc_partial", MASTER);
  ok("the master key's verify of the same partial scan seals nothing either (set= is the owner's hand seal)", r.status === 503 && r.body && r.body.sealed === false && unwritten(stored("bc_partial")), `status ${r.status} ${j(r.body)}`);
  r = await dry("bc_partial");
  ok("…the dry run still says nothing is sealed to pay", r.status === 200 && r.body && r.body.owed && r.body.owed.error === "not_verified" && r.body.sealHash == null && r.body.seal == null, j(r.body));
  // Helius recovers: the full window now shows the real #1 ahead of the late buyer.
  { const c = JSON.parse(fs.readFileSync(CTL, "utf8")); c.helius[M.partial] = { buyers: [buyer(W.real1, 9), buyer(W.late, 0.2)], reachedWindowStart: true }; setCtl(c); }
  r = await verify("bc_partial", SCOPED);
  ok("once the scan covers the window, the portal's retry is not refused (no 403) and seals", r.status === 200 && r.body && r.body.sealed === true, `status ${r.status} ${j(r.body)}`);
  ok("…the real #1, not the late buyer", r.body && Array.isArray(r.body.verified) && r.body.verified.length === 1 && r.body.verified[0].wallet === W.real1, j(r.body && r.body.verified));
  const sp = stored("bc_partial");
  ok("the comp stores the scan's source and coverage (verifyScan)", sp.verifyScan && sp.verifyScan.source === "helius" && sp.verifyScan.reachedWindowStart === true && sp.verifyScan.beforeHoldEnd === false, j(sp.verifyScan));
  r = await dry("bc_partial");
  const s1 = r.body && r.body.seal;
  ok("the owner's dry run shows source, coverage, verifiedAt and holdEndsAt", s1 && s1.source === "helius" && s1.coverage === "complete" && s1.verifiedAt === sp.verifiedAt && s1.holdEndsAt === sp.endTs && s1.sealedBeforeHoldEnd === false && s1.verifiedBy === "scanner", j(r.body));
  ok("…beside the sealHash and the rows it covers", r.body && /^[0-9a-f]{64}$/.test(String(r.body.sealHash)) && r.body.owed && r.body.owed.ok, j(r.body));

  console.log("\n2. A list from the GeckoTerminal fallback seals nothing\n");
  r = await verify("bc_gecko", SCOPED);
  ok("source geckoterminal → 503 partial_scan, sealed:false", r.status === 503 && r.body && r.body.error === "partial_scan" && r.body.source === "geckoterminal" && r.body.sealed === false, `status ${r.status} ${j(r.body)}`);
  ok("…saying the fallback cannot show it saw the whole window", r.body && /cannot show it saw the whole window/.test(String(r.body.detail)), j(r.body && r.body.detail));
  ok("…and wrote nothing", unwritten(stored("bc_gecko")), j(stored("bc_gecko")));

  console.log("\n3. A candidate that needs a hand check inside the paid places seals nothing\n");
  r = await verify("bc_manual", SCOPED);
  ok("the #1's lookup failed (manual), #2 qualified: no seal (hand_check_needed)", r.body && r.body.ok === false && r.body.sealed === false && r.body.error === "hand_check_needed", `status ${r.status} ${j(r.body)}`);
  ok("…naming the wallet that needs the hand check", r.body && Array.isArray(r.body.handCheck) && r.body.handCheck.length === 1 && r.body.handCheck[0].wallet === W.top, j(r.body && r.body.handCheck));
  ok("…and #2 was NOT promoted into first place on the comp", unwritten(stored("bc_manual")), j(stored("bc_manual")));
  r = await verify("bc_below", SCOPED);
  ok("a manual candidate BELOW the paid places does not block: the #1 who held is sealed", r.status === 200 && r.body && r.body.sealed === true && r.body.verified.length === 1 && r.body.verified[0].wallet === W.a, `status ${r.status} ${j(r.body)}`);

  console.log("\n4. A portal force=1 before the hold ends is a preview (R3-MONEY-4)\n");
  r = await verify("bc_early", SCOPED);
  ok("without force=1 the portal is told the hold is not over (400, as before)", r.status === 400 && r.body && /hold period/.test(String(r.body.error)), `status ${r.status} ${j(r.body)}`);
  r = await verify("bc_early", SCOPED, true);
  ok("portal force=1 before the hold ends: ok:false, sealed:false, preview_only_hold_not_over", r.status === 200 && r.body && r.body.ok === false && r.body.sealed === false && r.body.error === "preview_only_hold_not_over", `status ${r.status} ${j(r.body)}`);
  ok("…returning the list as a preview, with holdEndsAt", r.body && Array.isArray(r.body.preview) && r.body.preview.length === 1 && r.body.preview[0].wallet === W.e1 && r.body.holdEndsAt === stored("bc_early").endTs + 48 * 3600000, j(r.body));
  ok("…and writing nothing", unwritten(stored("bc_early")), j(stored("bc_early")));
  r = await verify("bc_early", SCOPED, true);
  ok("…so the portal may preview again (not 403 master_key_required)", r.status !== 403 && r.body && r.body.error === "preview_only_hold_not_over", `status ${r.status} ${j(r.body)}`);
  r = await verify("bc_early", MASTER, true);
  ok("the master key's force=1 seals early, and says so (sealedBeforeHoldEnd:true)", r.status === 200 && r.body && r.body.sealed === true && r.body.sealedBeforeHoldEnd === true, `status ${r.status} ${j(r.body)}`);
  r = await dry("bc_early");
  ok("…and the owner's dry run shows sealedBeforeHoldEnd:true with verifiedAt and holdEndsAt", r.body && r.body.seal && r.body.seal.sealedBeforeHoldEnd === true && r.body.seal.holdEndsAt === stored("bc_early").endTs + 48 * 3600000 && r.body.seal.verifiedAt === stored("bc_early").verifiedAt, j(r.body && r.body.seal));

  console.log("\n5. A sealed comp's status is the owner's; the public page and the treasury agree (R3-MONEY-6)\n");
  r = await dry("bc_sealed");
  const sealBefore = r.body && r.body.sealHash;
  ok("a list sealed before verifyScan existed shows source/coverage 'unrecorded' in the dry run", r.body && r.body.seal && r.body.seal.source === "unrecorded" && r.body.seal.coverage === "unrecorded", j(r.body && r.body.seal));
  r = await req("POST", "/api/buycomp/stop?id=bc_sealed&cancel=1&reason=test", SCOPED);
  ok("portal /stop cancel=1 on a sealed comp → 403 master_key_required", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", "/api/buycomp/stop?id=bc_sealed", SCOPED);
  ok("portal /stop (close) on a sealed comp → 403 too", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  ok("…and the comp's status is unchanged", stored("bc_sealed").status === "verified", stored("bc_sealed").status);
  r = await req("POST", "/api/buycomp/stop?id=bc_partial&cancel=1", SCOPED);
  ok("(another sealed comp: refused too)", r.status === 403, `status ${r.status}`);
  r = await req("POST", "/api/buycomp/stop?id=bc_gecko&cancel=1", SCOPED);
  ok("an UNSEALED comp is still the portal's to cancel", r.status === 200 && r.body && r.body.ok && stored("bc_gecko").status === "cancelled", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", "/api/buycomp/stop?id=bc_sealed&cancel=1", MASTER);
  ok("the master key may cancel a sealed comp, and is told the list stays payable", r.status === 200 && r.body && r.body.stillSealed === true && /stays payable/.test(String(r.body.note)) && stored("bc_sealed").status === "cancelled", `status ${r.status} ${j(r.body)}`);
  r = await req("GET", "/api/hub/clkn/p/bc_sealed/standings");
  ok("the Hub's public standings still show the cancelled comp as sealed, with its list", r.status === 200 && r.body && r.body.comp && r.body.comp.sealed === true && Array.isArray(r.body.comp.results) && r.body.comp.results.length === 1 && r.body.comp.results[0].wallet === W.sealed, `status ${r.status} ${j(r.body && r.body.comp)}`);
  r = await dry("bc_sealed");
  ok("…exactly what the treasury's dry run would pay (same list, same sealHash)", r.body && r.body.owed && r.body.owed.ok && r.body.owed.owed.length === 1 && r.body.owed.owed[0].wallet === W.sealed && r.body.sealHash === sealBefore, j(r.body));
  const pub = require(path.join(SRC, "lib", "hub", "public.js"));
  for (const status of ["verified", "closed", "cancelled", "live"]) {
    const v = pub.compStandingsView({ ...base("bc_x", CLKN), status, verified: [{ rank: 1, wallet: W.sealed, amount: 1, amountUnit: "token", status: "qualified" }], verifiedAt: now });
    ok(`compStandingsView: a non-empty list is sealed whatever the status ("${status}")`, v.sealed === true, j(v));
  }
  ok("compStandingsView: an empty list is never sealed", pub.compStandingsView({ ...base("bc_y", CLKN), status: "verified", verified: [] }).sealed === false);

  console.log(failures ? `\n${failures} FAILED\n` : "\nall passed\n");
  cleanup();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
