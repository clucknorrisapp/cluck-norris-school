#!/usr/bin/env node
"use strict";
// Security review 2026-12-22 (P1, reproduced): the server-signed buy-comp payout
// (POST /api/buycomp/send run=1) could pay the tail of a winner list twice.
//   - the run lock had a fixed 10-minute TTL counted from when it was TAKEN, with no heartbeat, so
//     a run that outlived it (slow confirms; Cloudflare cuts the response at 100 s while Node keeps
//     sending) let a retry in beside it;
//   - onPaid wrote the copy of the comp the request read at its start, and recordPayout kept an
//     existing record under a different signature without a word, so runPayoutLoop carried on and
//     broadcast the next row anyway.
// Pinned here:
//   1. a retry admitted after a real stall (no journal write for over 10 minutes) never broadcasts
//      a row twice: the first run finds its lock gone and stops before its next broadcast;
//   2. a run that keeps journaling keeps its lock (heartbeat): a retry 12 minutes in is a 409, and
//      the 409 tells the owner to read the state and sweep, not to retry after 10 minutes;
//   3. a wallet recorded by anyone else (here: another process writing the store) stops the run
//      before that wallet is broadcast, and its record is never overwritten;
//   4. a normal run still works: pending -> confirmed is not mistaken for a second transfer.
// Security review 2026-12-22, round 2 (R2-MONEY-1): /api/buycomp/verify checked the seal BEFORE its
// long scan, so a portal-password verify started before the owner's set= landed afterwards and
// replaced the hand-set list, and nothing was archived. Also pinned here:
//   5. a verify that started before the owner sealed the list writes nothing (409), the owner's
//      list and its sealHash stand; the master key's re-verify replaces it and archives it;
//   6. a verify whose comp inputs (the prize table) changed during its scan writes nothing.
//
// Boots the REAL server.js with a throwaway DATA_DIR and keys, no secrets. A preload (written to the
// temp dir below) blocks every non-loopback request and replaces ONLY the chain half of
// vault.payoutSpl (sign / broadcast / confirm) while running the REAL runPayoutLoop with the
// server's own onPaid. Nothing here can reach a chain, a wallet, X or Telegram.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const bs58 = require("bs58");

const PORT = Number(process.env.SEC_BUYCOMP_DOUBLE_PAY_PORT || 4611);
const BASE = `http://127.0.0.1:${PORT}`;
const MASTER = "sec-bc-dp-master-" + crypto.randomBytes(8).toString("hex");
const SCOPED = "sec-bc-dp-scoped-" + crypto.randomBytes(8).toString("hex");
const ROOT = process.env.SEC_TEST_DATA_ROOT || os.tmpdir();
fs.mkdirSync(ROOT, { recursive: true });
const DIR = fs.mkdtempSync(path.join(ROOT, "sec-buycomp-dp-"));
const DATA = path.join(DIR, "data");
fs.mkdirSync(DATA, { recursive: true });
const STATE = path.join(DATA, "app-state.json");
const CLKN = "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS";
const addr = () => bs58.encode(crypto.randomBytes(32));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + String(detail).slice(0, 700) : "")); } };

// ── fixtures: four sealed comps ────────────────────────────────────────────────────────────────
const now = Date.now();
const mkComp = (id, wallets) => ({
  id, label: id, mint: CLKN, ticker: "CLKN", chatId: "-100123", metric: "cumulative", startTs: now - 7200000, endTs: now - 3600000,
  holdHours: 0, places: wallets.map((_, i) => ({ rank: i + 1, amount: (i + 1) * 100 })), pctPrize: false, exclude: [], minVolSol: 0,
  prizeToken: { kind: "native", mint: null }, updateMins: 60, status: "verified", provisional: [], createdAt: now - 7200000,
  verified: wallets.map((w, i) => ({ rank: i + 1, wallet: w, amount: (i + 1) * 100, amountUnit: "token", status: "qualified" })),
  verifiedAt: now - 60000,
});
const R = Array.from({ length: 6 }, addr);   // 1: retry after a real stall
const H = Array.from({ length: 6 }, addr);   // 2: heartbeat keeps a long run's lock
const X = Array.from({ length: 4 }, addr);   // 3: another process records a wallet mid-run
const N = Array.from({ length: 4 }, addr);   // 4: a normal run with one stalled confirm
// 5 / 6: ENDED, UNSEALED comps — the state just before the first verify.
const mkOpen = (id) => { const c = mkComp(id, []); delete c.verified; delete c.verifiedAt; c.status = "closed"; c.places = [{ rank: 1, amount: 100 }, { rank: 2, amount: 50 }]; c.liveHoldFilter = false; return c; };
const B = [addr(), addr()];                  // the wallets the (faked) buy scan finds
const O = [addr(), addr()];                  // the wallets the owner seals by hand
fs.writeFileSync(STATE, JSON.stringify({ buyComps: { bc_ttl: mkComp("bc_ttl", R), bc_hb: mkComp("bc_hb", H), bc_xp: mkComp("bc_xp", X), bc_norm: mkComp("bc_norm", N),
  bc_race: mkOpen("bc_race"), bc_shift: mkOpen("bc_shift") } }));
const CTL = path.join(DIR, "ctl.json");
const setCtl = (c) => fs.writeFileSync(CTL, JSON.stringify(c));
setCtl({});

// ── the preload ────────────────────────────────────────────────────────────────────────────────
const PRELOAD = path.join(DIR, "preload.cjs");
fs.writeFileSync(PRELOAD, `"use strict";
const fs = require("fs"), path = require("path"), Module = require("module"), http = require("http"), https = require("https"), crypto = require("crypto");
const DIR = ${JSON.stringify(DIR)};
const ctl = () => { try { return JSON.parse(fs.readFileSync(path.join(DIR, "ctl.json"), "utf8")); } catch (_) { return {}; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A controllable clock, so the 10-minute TTL can be crossed without waiting.
const realNow = Date.now.bind(Date); let off = 0; Date.now = () => realNow() + off;
// No outbound network: loopback only.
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
// vault.payoutSpl: the REAL runPayoutLoop and the server's own onPaid; only sign/broadcast/confirm faked.
const target = path.resolve(process.cwd(), "lib/whirlpool-vault.js");
const tradesTarget = path.resolve(process.cwd(), "lib/helius-trades.js");
const origLoad = Module._load; let patched = false, tradesPatched = false, runN = 0, lastBarrier = null, lastHold = null;
Module._load = function (request, parent, isMain) {
  const out = origLoad.apply(this, arguments);
  if (!tradesPatched) {
    let resolved = null; try { resolved = Module._resolveFilename(request, parent, isMain); } catch (_) {}
    if (resolved === tradesTarget) {
      // The buy scan and the hold check, faked from ctl.json: ctl.buyers is what the scan finds;
      // ctl.holdScan=<id> parks the FIRST scan for that id until the test drops a "scan-release" file.
      tradesPatched = true;
      const realBuyers = out.getTokenBuyersInWindowHelius, realPos = out.getWalletTokenPositionHelius;
      out.getTokenBuyersInWindowHelius = async (...a) => {
        const c = ctl();
        if (!Array.isArray(c.buyers)) return realBuyers(...a);
        if (c.holdScan && c.holdScan !== lastHold) {
          lastHold = c.holdScan;
          fs.writeFileSync(path.join(DIR, "scanning"), String(c.holdScan));
          while (!fs.existsSync(path.join(DIR, "scan-release"))) await sleep(25);
          try { fs.unlinkSync(path.join(DIR, "scan-release")); } catch (_) {}
          try { fs.unlinkSync(path.join(DIR, "scanning")); } catch (_) {}
        }
        return { buyers: JSON.parse(JSON.stringify(c.buyers)), reachedWindowStart: true };
      };
      out.getWalletTokenPositionHelius = async (...a) => {
        const c = ctl();
        if (!Array.isArray(c.buyers)) return realPos(...a);
        return { sells: 0, balance: 1000, transfersOut: 0, locks: 0 };
      };
    }
  }
  if (!patched) {
    let resolved = null; try { resolved = Module._resolveFilename(request, parent, isMain); } catch (_) {}
    if (resolved === target) {
      patched = true;
      const bs58 = require(path.resolve(process.cwd(), "node_modules/bs58"));
      out.payoutSpl = async (o = {}) => {
        const list = (o.recipients || []).map((r) => ({ wallet: String(r.wallet), amountUi: Number(r.amountUi), amountRaw: null }));
        if (o.dryRun !== false) return { action: "would-pay", count: list.length, recipients: list.map((r) => ({ wallet: r.wallet, amountUi: r.amountUi })) };
        const run = ++runN; const c0 = ctl();
        const barrier = c0.barrier && c0.barrier.id !== lastBarrier ? c0.barrier : null;
        if (barrier) lastBarrier = barrier.id;
        const walletOf = {}; let confirms = 0;
        const loop = await out.runPayoutLoop({
          list,
          prepareOne: async (r) => { await sleep(5); const sig = bs58.encode(crypto.randomBytes(64)); walletOf[sig] = r.wallet;
            return { sig, submit: async () => { fs.appendFileSync(path.join(DIR, "broadcasts.jsonl"), JSON.stringify({ run, wallet: r.wallet, sig }) + "\\n"); return sig; } }; },
          confirmOne: async (sig) => {
            const c = ctl(); await sleep(c.confirmMs || 20); confirms++;
            off += c.bumpPerConfirmMs || 0;
            if (barrier && confirms === barrier.afterConfirms) {
              off += barrier.bumpMs || 0;
              fs.writeFileSync(path.join(DIR, "paused"), String(run));
              while (!fs.existsSync(path.join(DIR, "release"))) await sleep(25);
              try { fs.unlinkSync(path.join(DIR, "release")); } catch (_) {}
              try { fs.unlinkSync(path.join(DIR, "paused")); } catch (_) {}
            }
            if ((c.stall || []).includes(walletOf[sig])) throw new Error("confirm timed out");
            return sig;
          },
          onPaid: o.onPaid,
        });
        return { from: "TEST", ...loop };
      };
    }
  }
  return out;
};
`);

// ── helpers ────────────────────────────────────────────────────────────────────────────────────
async function send(method, id, params, key = MASTER) {
  const qs = new URLSearchParams({ id, ...(params || {}) }).toString();
  const r = await fetch(`${BASE}/api/buycomp/send?${qs}`, { method, headers: { "x-premium-key": key } });
  let body = null; try { body = await r.json(); } catch (_) {}
  return { status: r.status, body };
}
// The dry run the owner reads, then the hash it shows (absent on a server that has none).
async function sealOf(id) { const r = await send("GET", id, { from: "treasury" }); return (r.body && r.body.sealHash) || null; }
async function runParams(id) { const h = await sealOf(id); return { run: "1", from: "treasury", ...(h ? { expect: h } : {}) }; }
const journal = (id) => { try { const s = JSON.parse(fs.readFileSync(STATE, "utf8")); return ((s.buyComps || {})[id] || {}).payouts || {}; } catch (_) { return {}; } };
const broadcasts = () => { try { return fs.readFileSync(path.join(DIR, "broadcasts.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch (_) { return []; } };
const perWallet = (wallets) => Object.fromEntries(wallets.map((w) => [w.slice(0, 6), broadcasts().filter((b) => b.wallet === w).length]));
const brief = (r) => JSON.stringify(r && r.body && { status: r.status, error: r.body.error, payout: r.body.payout && { action: r.body.payout.action, error: r.body.payout.error, recordError: r.body.payout.recordError, paid: (r.body.payout.paid || []).length, pending: (r.body.payout.pending || []).length } });
async function waitFile(name, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fs.existsSync(path.join(DIR, name))) return true; await sleep(25); } return false; }

(async () => {
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PREMIUM_ACCESS_KEY: MASTER, BUYCOMP_KEY: SCOPED, HELIUS_API_KEY: "test-not-a-key",
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", ANTHROPIC_API_KEY: "",
    BUYCOMP_MAX_PRIZE: "", BUYCOMP_MAX_PAYOUT: "", FALLBACK_RPC_URL: "http://127.0.0.1:9", HUB_ENGINE_OFF: "1" };
  const srv = spawn(process.execPath, ["-r", PRELOAD, "server.js"], { cwd: path.join(__dirname, ".."), env, stdio: ["ignore", "ignore", "pipe"] });
  let errTail = ""; srv.stderr.on("data", (d) => { errTail = (errTail + d).slice(-2000); });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 120; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { up = true; break; } } catch (_) {} await sleep(500); }
  if (!up) { console.error("  server did not come up\n" + errTail); process.exit(1); }

  console.log("\n1. A retry admitted after a real stall never broadcasts a row twice\n");
  {
    // Run 1 stalls inside its third confirm for 11 minutes with no journal write, so its lock goes
    // stale and run 2 is admitted. Run 2 pays the rest; run 1 must then stop, not pay them again.
    const p = await runParams("bc_ttl");
    setCtl({ confirmMs: 30, barrier: { id: "ttl", afterConfirms: 3, bumpMs: 11 * 60 * 1000 } });
    const run1 = send("POST", "bc_ttl", p);
    ok("run 1 is mid-list when the clock passes 10 minutes since its last journal write", await waitFile("paused"));
    const run2 = await send("POST", "bc_ttl", p);
    fs.writeFileSync(path.join(DIR, "release"), "1");
    const r1 = await run1;
    const counts = perWallet(R);
    ok("each wallet on the list was broadcast exactly once", Object.values(counts).every((n) => n === 1),
      `broadcasts per wallet ${JSON.stringify(counts)}; run1 ${brief(r1)}; run2 ${brief(run2)}`);
    const j = journal("bc_ttl");
    ok("each wallet is journaled once, under the signature that was actually broadcast",
      R.every((w) => j[w] && broadcasts().filter((b) => b.wallet === w).every((b) => b.sig === j[w].sig)), JSON.stringify(Object.keys(j).length));
    ok("run 1 says it stopped because its lock was lost", r1.body && r1.body.payout && /lock was lost/.test(String(r1.body.payout.recordError || "")), brief(r1));
  }

  console.log("\n2. A run that keeps journaling keeps its lock (heartbeat)\n");
  {
    // Every confirm takes 4 minutes, so run 1 is 12 minutes old at its third confirm — but it
    // journaled 4 minutes ago. A retry then must be refused.
    const p = await runParams("bc_hb");
    setCtl({ confirmMs: 20, bumpPerConfirmMs: 4 * 60 * 1000, barrier: { id: "hb", afterConfirms: 3, bumpMs: 0 } });
    const run1 = send("POST", "bc_hb", p);
    ok("run 1 is mid-list, 12 minutes after it took the lock", await waitFile("paused"));
    const run2 = await send("POST", "bc_hb", p);
    ok("a retry while run 1 is still journaling is refused with 409 payout_in_flight", run2.status === 409 && run2.body && run2.body.payout && run2.body.payout.error === "payout_in_flight", brief(run2));
    const detail = String((run2.body && run2.body.payout && run2.body.payout.detail) || "");
    ok("…and the 409 says to read the state and sweep, not to retry after 10 minutes",
      /sweep=1/.test(detail) && /GET/.test(detail) && !/clears itself after 10 minutes/.test(detail), detail);
    const g = await send("GET", "bc_hb", { from: "treasury" }, SCOPED);
    ok("a GET read is never blocked by a run in flight", g.status === 200 && g.body && g.body.ok === true, `${g.status}`);
    ok("…and it shows which run holds the lock, without its token", g.body && g.body.runLock && g.body.runLock.compId === "bc_hb" && !("token" in g.body.runLock), JSON.stringify(g.body && g.body.runLock));
    fs.writeFileSync(path.join(DIR, "release"), "1");
    const r1 = await run1;
    ok("run 1 finishes: all six paid, each broadcast once", r1.status === 200 && r1.body.payout && (r1.body.payout.paid || []).length === 6 && Object.values(perWallet(H)).every((n) => n === 1),
      `${brief(r1)} ${JSON.stringify(perWallet(H))}`);
    let lock = null; try { lock = JSON.parse(fs.readFileSync(STATE, "utf8")).buyCompPayoutLock; } catch (_) {}
    const g2 = await send("GET", "bc_hb", { from: "treasury" }, SCOPED);
    ok("the lock is released when the run ends", lock == null && g2.body && g2.body.runLock === null, JSON.stringify(lock));
  }

  console.log("\n3. A wallet another run already recorded stops the run before it is broadcast\n");
  {
    // While run 1 is mid-list, another process (a second Railway instance) records X[2] as paid.
    // kv re-reads the file because it moved on. Run 1 must stop before broadcasting X[2].
    const p = await runParams("bc_xp");
    setCtl({ confirmMs: 20, barrier: { id: "xp", afterConfirms: 1, bumpMs: 0 } });
    const run1 = send("POST", "bc_xp", p);
    ok("run 1 is mid-list", await waitFile("paused"));
    const OTHER = bs58.encode(crypto.randomBytes(64));
    const st = JSON.parse(fs.readFileSync(STATE, "utf8"));
    st.buyComps.bc_xp.payouts = { ...(st.buyComps.bc_xp.payouts || {}), [X[2]]: { amountUi: 300, sig: OTHER, at: Date.now(), pending: false } };
    await sleep(20);
    fs.writeFileSync(STATE, JSON.stringify(st));
    fs.writeFileSync(path.join(DIR, "release"), "1");
    const r1 = await run1;
    const counts = perWallet(X);
    ok("the wallet recorded elsewhere is never broadcast by this run, nor any after it", counts[X[2].slice(0, 6)] === 0 && counts[X[3].slice(0, 6)] === 0,
      `broadcasts ${JSON.stringify(counts)}; ${brief(r1)}`);
    ok("the two before it were paid once each", counts[X[0].slice(0, 6)] === 1 && counts[X[1].slice(0, 6)] === 1, JSON.stringify(counts));
    const j = journal("bc_xp");
    ok("the other run's record is still on disk, not overwritten", j[X[2]] && j[X[2]].sig === OTHER, JSON.stringify(j[X[2]]));
    ok("the rows this run paid are still on disk too", j[X[0]] && j[X[1]] && !j[X[0]].pending && !j[X[1]].pending, JSON.stringify(Object.keys(j).map((w) => w.slice(0, 6))));
    ok("the run reports why it stopped", r1.body && r1.body.payout && /already recorded/.test(String(r1.body.payout.recordError || "")), brief(r1));
  }

  console.log("\n4. A normal run still works: pending -> confirmed is not a second transfer\n");
  {
    const p = await runParams("bc_norm");
    setCtl({ confirmMs: 20, stall: [N[1]] });
    const r = await send("POST", "bc_norm", p);
    const pay = r.body && r.body.payout;
    ok("a 4-row run pays 3 and leaves the stalled confirm pending, without stopping after it", r.status === 200 && pay && (pay.paid || []).length === 3 && (pay.pending || []).length === 1 && !pay.recordError, brief(r));
    ok("each wallet broadcast once", Object.values(perWallet(N)).every((n) => n === 1), JSON.stringify(perWallet(N)));
    const j = journal("bc_norm");
    ok("all four are journaled, the stalled one as pending (it blocks a re-send)", N.every((w) => j[w]) && j[N[1]].pending === true && !j[N[0]].pending, JSON.stringify(N.map((w) => j[w] && j[w].pending)));
    const again = await send("POST", "bc_norm", await runParams("bc_norm"));
    ok("a second run sends nothing and points at the sweep", again.status === 200 && again.body && again.body.payout && again.body.payout.action === "none" && /sweep=1/.test(String(again.body.payout.reason)) && Object.values(perWallet(N)).every((n) => n === 1), brief(again));
  }

  const comp = (id) => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")).buyComps[id]; } catch (_) { return null; } };
  const wallets = (rows) => (rows || []).map((v) => v.wallet);
  const verify = async (id, key) => { const r = await fetch(`${BASE}/api/buycomp/verify?id=${id}`, { method: "POST", headers: { "x-premium-key": key } }); let body = null; try { body = await r.json(); } catch (_) {} return { status: r.status, body }; };
  const scanBuyers = B.map((w, i) => ({ wallet: w, volumeSol: 9 - i * 4, maxBuySol: 9 - i * 4, buyCount: 1, tokensBought: 9000 - i * 4000 }));

  console.log("\n5. A verify that started before the owner's set= never replaces the owner's list\n");
  {
    setCtl({ buyers: scanBuyers, holdScan: "race" });
    const v = verify("bc_race", SCOPED);          // the portal's FIRST verify — allowed, the comp is not sealed yet
    ok("the portal's verify is mid-scan", await waitFile("scanning"));
    const set = await fetch(`${BASE}/api/buycomp/send?id=bc_race`, { method: "POST", headers: { "x-premium-key": MASTER, "content-type": "application/json" }, body: JSON.stringify({ set: `${O[0]}, 100\n${O[1]}, 50` }) });
    ok("meanwhile the owner seals the list by hand (set=)", set.status === 200, String(set.status));
    const H0 = await sealOf("bc_race");
    fs.writeFileSync(path.join(DIR, "scan-release"), "1");
    const vr = await v;
    const c = comp("bc_race");
    ok("the verify that began before the seal writes nothing: 409", vr.status === 409 && vr.body && vr.body.ok === false && vr.body.sealed === false, JSON.stringify(vr).slice(0, 400));
    ok("…and says the list was sealed while it scanned and that re-verifying is the master key's", vr.body && /while this verify/.test(String(vr.body.detail)) && /master/i.test(String(vr.body.detail)), String(vr.body && vr.body.detail));
    ok("the stored list is still the owner's", JSON.stringify(wallets(c.verified)) === JSON.stringify(O), JSON.stringify(wallets(c && c.verified)));
    ok("…and the dry run's sealHash is the one the owner read", H0 && (await sealOf("bc_race")) === H0);
    ok("only the owner's set= is in the history", (c.verifiedHistory || []).length === 1, JSON.stringify((c.verifiedHistory || []).map((h) => h.by)));
    setCtl({ buyers: scanBuyers });
    const mv = await verify("bc_race", MASTER);
    const c2 = comp("bc_race");
    ok("the master key's re-verify replaces the sealed list", mv.status === 200 && mv.body && mv.body.ok && JSON.stringify(wallets(c2.verified)) === JSON.stringify(B), JSON.stringify(mv).slice(0, 300));
    const last = (c2.verifiedHistory || [])[(c2.verifiedHistory || []).length - 1] || {};
    ok("…and archives the list it replaced in verifiedHistory", (c2.verifiedHistory || []).length === 2 && JSON.stringify(wallets(last.replaced)) === JSON.stringify(O), JSON.stringify(c2.verifiedHistory || []).slice(0, 400));
    ok("…so the owner's old sealHash no longer matches", (await sealOf("bc_race")) !== H0);
  }

  console.log("\n6. A verify whose prize table changed during its scan writes nothing\n");
  {
    setCtl({ buyers: scanBuyers, holdScan: "shift" });
    const v = verify("bc_shift", SCOPED);
    ok("the portal's verify is mid-scan", await waitFile("scanning"));
    const e = await fetch(`${BASE}/api/buycomp/edit?id=bc_shift&places=999,1`, { method: "POST", headers: { "x-premium-key": SCOPED } });
    ok("the prize table is edited meanwhile (the comp is not sealed, so the portal may)", e.status === 200, String(e.status));
    fs.writeFileSync(path.join(DIR, "scan-release"), "1");
    const vr = await v;
    const c = comp("bc_shift");
    ok("the verify is refused (409) and the comp stays unsealed", vr.status === 409 && !c.verifiedAt && !(c.verified || []).length, JSON.stringify(vr).slice(0, 300) + " " + JSON.stringify({ verifiedAt: c.verifiedAt, verified: c.verified }));
    setCtl({ buyers: scanBuyers });
    const again = await verify("bc_shift", SCOPED);
    const c2 = comp("bc_shift");
    ok("verifying again seals the list under the new prize table", again.status === 200 && (c2.verified || []).length === 2 && c2.verified[0].amount === 999 && c2.verified[1].amount === 1, JSON.stringify(c2.verified));
  }

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  done();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
