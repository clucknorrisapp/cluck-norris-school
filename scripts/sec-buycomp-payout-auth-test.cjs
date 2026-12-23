#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22, P1-002 / P1-016 / P1-021 (group G03). The buy-comp portal password
// (BUYCOMP_KEY — "a scoped password just for this portal, not the master admin key", kept in
// localStorage and accepted in ?key= and the body) could, in ONE POST to /api/buycomp/send, seal any
// wallet list (set=), take its caps from that same list, pick any vault project as the payer
// (from=) and have the server sign the transfer (run=1). This boots the real server with a
// throwaway scoped key, a different throwaway master key and NO operator keys (so nothing can
// sign), and pins:
//   - run=1, set= and unpay= on /api/buycomp/send need the MASTER key, from the header only;
//   - set= and run=1 are never one request;
//   - the payer is the treasury or the project pinned on the comp at creation (master key only);
//   - every buy-comp / buy-special POST takes the key from the x-premium-key header only (a GET
//     read still takes ?key=), and the draw page sends it there;
//   - the scoped key still runs the boards (start, list, read, dry run, sweep, the draw).
// Security review 2026-12-22 (P2, reproduced): the scoped key could still change what the owner's
// NEXT run=1 pays — edit places / pools / exclusions and re-run verify after the owner had read a
// clean dry run. Also pinned here:
//   - every response carries a sealHash (sealed list + prize mint + payer); run=1 must carry it as
//     expect=, or it is a 409 seal_changed that returns the current hash and sends nothing;
//   - on a SEALED comp, edit places/pct/prizeToken/prizeMint/pools/minVolSol, any exclude change and
//     a re-verify (force=1 or not) need the master key; the scoped key keeps everything else.
// Security review 2026-12-22, round 2 (R2-MONEY-1 / -3 / -5). Also pinned here:
//   - the 409 seal_changed never carries a sealHash (only a response that also carries the rows
//     does), so a retry loop cannot clear the refusal with a hash nobody read the list for;
//   - on a sealed comp, edit metric= / end= / hold= need the master key too (they feed the ranking
//     and the hold gate of the owner's next re-verify);
//   - a verify that finds no qualified wallet (here: every buy source is offline) seals nothing,
//     says so, and leaves the portal able to verify again.
// Offline: outbound fetch is stubbed to fail in the server process (a --require preload written to
// the temp dir), FALLBACK_RPC_URL points at a dead local port, and no operator key is loaded.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.SEC_BUYCOMP_TEST_PORT || 3292);
const BASE = `http://127.0.0.1:${PORT}`;
const SCOPED = "sec-bc-scoped-" + crypto.randomBytes(6).toString("hex");
const MASTER = "sec-bc-master-" + crypto.randomBytes(6).toString("hex");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-buycomp-"));
const ROOT = path.join(__dirname, "..");
const CLKN = "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS";
const W1 = "4Gccq9pESbfNeKiW7M7qi587pYYiaQ4T4zLv3LcriGPs";
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = (x) => String(JSON.stringify(x)).slice(0, 220);

async function req(method, p, { key, body } = {}) {
  const h = {};
  if (key) h["x-premium-key"] = key;
  if (body !== undefined) h["content-type"] = "application/json";
  const r = await fetch(BASE + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  let b = null; try { b = await r.json(); } catch (_) {}
  return { status: r.status, body: b };
}
const HEX64 = /^[0-9a-f]{64}$/;
const start = (key, extra) => req("POST", "/api/buycomp/start", { key, body: { mint: CLKN, chat: "-100123", ticker: "CLKN", start: "1700000000", end: "1700003600", places: "100", hold: "0", ...(extra || {}) } });

(async () => {
  const stub = path.join(DIR, "offline-stub.cjs");
  fs.writeFileSync(stub, `const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  let host = ""; try { host = new URL(typeof input === "string" ? input : (input && input.url) || String(input)).hostname; } catch (_) {}
  if (host === "127.0.0.1" || host === "localhost") return real(input, init);
  throw new Error("offline test: outbound fetch to " + host + " blocked");
};\n`);
  // One comp as the OLD code left it after a verify that found nobody: sealed in name only.
  fs.writeFileSync(path.join(DIR, "app-state.json"), JSON.stringify({ buyComps: { bc_legacy_empty: {
    id: "bc_legacy_empty", label: "legacy", mint: CLKN, ticker: "CLKN", chatId: "-100123", metric: "cumulative", startTs: 1700000000000, endTs: 1700003600000,
    holdHours: 0, places: [{ rank: 1, amount: 100 }], pctPrize: false, exclude: [], minVolSol: 0, prizeToken: { kind: "native", mint: null }, updateMins: 60,
    status: "verified", verified: [], verifyResults: [], verifiedAt: 1700010000000, payoutToken: "0123456789abcdef", provisional: [], createdAt: 1700000000000 } } }));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, PREMIUM_ACCESS_KEY: MASTER, BUYCOMP_KEY: SCOPED,
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "",
    BUYCOMP_MAX_PRIZE: "", BUYCOMP_MAX_PAYOUT: "", FALLBACK_RPC_URL: "http://127.0.0.1:9" };
  const srv = spawn(process.execPath, ["--require", stub, "server.js"], { cwd: ROOT, env, stdio: "ignore" });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 80; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { up = true; break; } } catch (_) {} await sleep(500); }
  if (!up) { console.error("  server did not come up"); process.exit(1); }

  console.log("\nBuy-comp payout levers are the owner's (scan 2026-12-22 P1-002/P1-016/P1-021)\n");

  // ── key transport: a POST takes the header only; a GET read still takes ?key=
  let r = await req("POST", `/api/buycomp/start?key=${SCOPED}&mint=${CLKN}&chat=-100123&start=1700000000&end=1700003600&places=100`);
  ok("POST /api/buycomp/start with the key in ?key= is refused (404)", r.status === 404, `status ${r.status} ${j(r.body)}`);
  r = await req("POST", "/api/buycomp/start", { body: { key: SCOPED, mint: CLKN, chat: "-100123", start: "1700000000", end: "1700003600", places: "100" } });
  ok("POST /api/buycomp/start with the key in the body is refused (404)", r.status === 404, `status ${r.status} ${j(r.body)}`);
  r = await start(SCOPED);
  const id1 = r.body && r.body.id;
  ok("the scoped key in the header still starts a comp (board work stays with the portal)", r.status === 200 && r.body && r.body.ok && /^bc_/.test(String(id1)), j(r.body));
  r = await req("GET", `/api/buycomp/list?key=${SCOPED}`);
  ok("a GET read still accepts ?key= (old bookmarks)", r.status === 200 && r.body && r.body.ok, `status ${r.status}`);

  // ── the three owner levers refuse the scoped key
  const S = `/api/buycomp/send?id=${id1}`;
  r = await req("POST", S, { key: SCOPED, body: { set: `${W1}, 2000000` } });
  ok("scoped key + set= → 403 master_key_required", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  ok("…and the refusal says plainly which key it needs", r.body && /MASTER admin key/.test(String(r.body.detail)) && /x-premium-key header/.test(String(r.body.detail)), j(r.body));
  r = await req("POST", S + "&run=1", { key: SCOPED });
  ok("scoped key + run=1 → 403", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", S + `&unpay=${W1}&sig=x`, { key: SCOPED });
  ok("scoped key + unpay= → 403", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", S + `&run=1&key=${MASTER}`);
  ok("the MASTER key in ?key= with run=1 is refused (header only)", r.status === 404 || r.status === 403, `status ${r.status} ${j(r.body)}`);
  r = await req("POST", S, { body: { key: MASTER, set: `${W1}, 2000000` } });
  ok("the MASTER key in the body with set= is refused (header only)", r.status === 404 || r.status === 403, `status ${r.status} ${j(r.body)}`);
  r = await req("GET", S, { key: SCOPED });
  ok("…none of that sealed a list: the read still says not_verified", r.status === 200 && r.body && r.body.owed && r.body.owed.error === "not_verified", j(r.body));
  ok("the scoped key keeps the read / dry run", r.status === 200 && r.body && r.body.ok === true);
  r = await req("POST", S + "&sweep=1", { key: SCOPED });
  ok("the scoped key keeps the chain-decided sweep", r.status === 200 && r.body && r.body.sweep && r.body.sweep.ok === true, `status ${r.status} ${j(r.body)}`);

  // ── set and run are two requests, even for the owner
  r = await req("POST", S + "&run=1", { key: MASTER, body: { set: `${W1}, 2000000` } });
  ok("master key + set= AND run=1 in one request → 400 set_and_run_together", r.status === 400 && r.body && r.body.error === "set_and_run_together", `status ${r.status} ${j(r.body)}`);
  r = await req("GET", S, { key: MASTER });
  ok("…and nothing was sealed by it", r.status === 200 && r.body && r.body.owed && r.body.owed.error === "not_verified", j(r.body));
  r = await req("POST", S, { key: MASTER, body: { set: `${W1}, 100` } });
  ok("master key (header) + set= alone seals the list and returns the dry run", r.status === 200 && r.body && r.body.set && r.body.set.count === 1 && r.body.payout && r.body.payout.ran === false, `status ${r.status} ${j(r.body)}`);
  ok("…whose payer is the treasury by default", r.body && r.body.payout && r.body.payout.payer === "treasury", j(r.body && r.body.payout));

  // ── the payer is the treasury or the comp's pin, never a free pick
  r = await req("POST", S + "&run=1&from=dnc", { key: MASTER });
  ok("from=<another project> is refused (403 payer_not_allowed)", r.status === 403 && r.body && r.body.error === "payer_not_allowed", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", S + "&run=1&from=clkn", { key: MASTER });
  ok("from=clkn on a comp not pinned to it is refused", r.status === 403 && r.body && r.body.error === "payer_not_allowed", `status ${r.status} ${j(r.body)}`);
  r = await req("GET", S + "&from=rose", { key: SCOPED });
  ok("…even on the dry-run read", r.status === 403 && r.body && r.body.error === "payer_not_allowed", `status ${r.status}`);

  // ── run=1 pays exactly the dry run the owner read (sealHash / expect=)
  r = await req("GET", S, { key: SCOPED });
  const seal1 = r.body && r.body.sealHash;
  ok("the dry run carries a sealHash (sha256 hex) and names its payer", HEX64.test(String(seal1)) && r.body.payer === "treasury", j(r.body));
  r = await req("POST", S + "&run=1", { key: MASTER });
  ok("master key + run=1 WITHOUT expect= → 409 seal_changed", r.status === 409 && r.body && r.body.error === "seal_changed", `status ${r.status} ${j(r.body)}`);
  ok("…which does NOT hand back the current hash (no rows in it, so nobody read that list)", r.body && !("sealHash" in r.body) && !JSON.stringify(r.body).includes(seal1), j(r.body));
  ok("…and says the dry run GET returns the hash with the rows", r.body && /GET/.test(String(r.body.detail)) && /rows/.test(String(r.body.detail)), j(r.body && r.body.detail));
  r = await req("POST", S + "&run=1&expect=" + "0".repeat(64), { key: MASTER });
  ok("…and with a hash that is not the current one → 409 seal_changed, again without the current hash", r.status === 409 && r.body && r.body.error === "seal_changed" && !("sealHash" in r.body) && !JSON.stringify(r.body).includes(seal1), `status ${r.status} ${j(r.body)}`);
  ok("…saying the list, mint or payer changed", r.body && /list/.test(String(r.body.detail)) && /mint/.test(String(r.body.detail)) && /payer/.test(String(r.body.detail)), j(r.body && r.body.detail));
  r = await req("POST", S + "&run=1&expect=" + seal1, { key: MASTER });
  ok("master key + run=1 + the dry run's hash reaches the vault with the treasury as payer (stops at 'operator not set' — no keys here)",
    r.status === 200 && r.body && r.body.payout && r.body.payout.ran === true && r.body.payout.payer === "treasury" && /operator not set/.test(String(r.body.payout.reason)), `status ${r.status} ${j(r.body)}`);

  // ── a sealed comp's payout inputs are the owner's
  const E = "/api/buycomp/edit?id=" + id1;
  const list1 = async () => { const l = await req("GET", "/api/buycomp/list", { key: SCOPED }); return ((l.body && l.body.competitions) || []).find((c) => c.id === id1) || {}; };
  const before1 = await list1();
  for (const [field, val] of [["places", "999999"], ["pct", "1"], ["pools", W1], ["minVolSol", "5"], ["prizeToken", "spl"], ["prizeMint", W1], ["metric", "single"], ["end", "1700007200"], ["hold", "48"]]) {
    r = await req("POST", `${E}&${field}=${encodeURIComponent(val)}`, { key: SCOPED });
    ok(`scoped key + edit ${field}= on a sealed comp → 403 master_key_required`, r.status === 403 && r.body && r.body.error === "master_key_required" && /sealed/.test(String(r.body.detail)), `status ${r.status} ${j(r.body)}`);
  }
  let c1 = await list1();
  ok("…and none of it changed the comp", c1.places && c1.places[0].amount === 100 && !c1.pctPrize && !(c1.pools || []).length && !c1.minVolSol, j(c1.places));
  ok("…its metric, end and hold included", c1.metric === before1.metric && c1.endTs === before1.endTs && c1.holdHours === before1.holdHours, j({ metric: c1.metric, endTs: c1.endTs, holdHours: c1.holdHours }));
  r = await req("POST", `${E}&label=renamed`, { key: SCOPED });
  ok("the scoped key still edits the label of a sealed comp", r.status === 200 && r.body && r.body.ok && r.body.competition.label === "renamed", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/exclude?id=${id1}&add=${W1}`, { key: SCOPED });
  ok("scoped key + exclude add= on a sealed comp → 403", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/exclude?id=${id1}&minVolSol=9`, { key: SCOPED });
  ok("scoped key + exclude minVolSol= on a sealed comp → 403", r.status === 403, `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/verify?id=${id1}&force=1`, { key: SCOPED });
  ok("scoped key + verify force=1 on a sealed comp (a re-seal) → 403", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/verify?id=${id1}`, { key: SCOPED });
  ok("scoped key + verify on a sealed comp after the hold (also a re-seal) → 403", r.status === 403, `status ${r.status} ${j(r.body)}`);
  r = await req("GET", S, { key: SCOPED });
  ok("…so the sealHash the owner read is unchanged", r.body && r.body.sealHash === seal1, j(r.body && r.body.sealHash));
  r = await req("POST", `${E}&places=300`, { key: MASTER });
  ok("the master key (header) may still edit a sealed comp's places", r.status === 200 && r.body && r.body.competition && r.body.competition.places[0].amount === 300, `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/exclude?id=${id1}&add=${W1}`, { key: MASTER });
  ok("…and its exclusions", r.status === 200 && r.body && (r.body.exclude || []).includes(W1), `status ${r.status} ${j(r.body)}`);
  r = await req("POST", S, { key: MASTER, body: { set: `${W1}, 150` } });
  const seal2 = r.body && r.body.sealHash;
  ok("re-sealing the list (set=) returns a NEW sealHash", r.status === 200 && HEX64.test(String(seal2)) && seal2 !== seal1, j(r.body && { sealHash: r.body.sealHash }));
  r = await req("POST", S + "&run=1&expect=" + seal1, { key: MASTER });
  ok("run=1 carrying the hash of the list the owner read BEFORE the re-seal → 409 seal_changed, without the new hash", r.status === 409 && r.body && r.body.error === "seal_changed" && !("sealHash" in r.body) && !JSON.stringify(r.body).includes(seal2), `status ${r.status} ${j(r.body)}`);

  // ── an unsealed comp is still the portal's to shape
  r = await start(SCOPED);
  const id3 = r.body && r.body.id;
  r = await req("POST", `/api/buycomp/edit?id=${id3}&places=500,250&pools=${W1}`, { key: SCOPED });
  ok("before it is sealed, the scoped key edits places and pools as before", r.status === 200 && r.body && r.body.competition && r.body.competition.places.length === 2, `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/exclude?id=${id3}&add=${W1}`, { key: SCOPED });
  ok("…and its exclusions", r.status === 200 && r.body && (r.body.exclude || []).includes(W1), `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/edit?id=${id3}&metric=single&hold=2`, { key: SCOPED });
  ok("…and its metric and hold", r.status === 200 && r.body && r.body.competition && r.body.competition.metric === "single" && r.body.competition.holdHours === 2, `status ${r.status} ${j(r.body)}`);

  // ── a verify that finds nobody seals nothing (R2-MONEY-5). Every buy source is offline here.
  r = await start(SCOPED);
  const id4 = r.body && r.body.id;
  r = await req("POST", `/api/buycomp/verify?id=${id4}`, { key: SCOPED });
  ok("a verify that finds no qualified wallet answers ok:false, sealed:false", r.body && r.body.ok === false && r.body.sealed === false, `status ${r.status} ${j(r.body)}`);
  ok("…and says why and that nothing was sealed", r.body && /nothing was sealed/i.test(String(r.body.detail)), j(r.body && r.body.detail));
  const list4 = async () => { const l = await req("GET", "/api/buycomp/list", { key: SCOPED }); return ((l.body && l.body.competitions) || []).find((c) => c.id === id4) || {}; };
  let c4 = await list4();
  ok("…the comp is not sealed (no verifiedAt, not 'verified', no list)", !c4.verifiedAt && c4.status !== "verified" && !(c4.verified || []).length, j({ verifiedAt: c4.verifiedAt, status: c4.status, verified: c4.verified }));
  r = await req("POST", `/api/buycomp/verify?id=${id4}`, { key: SCOPED });
  ok("…so the portal may verify again once the sources are back (not 403 master_key_required)", r.status !== 403 && r.body && r.body.error !== "master_key_required", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/edit?id=${id4}&places=700`, { key: SCOPED });
  ok("…and still shape it (an empty verify does not lock the portal out of its prizes)", r.status === 200, `status ${r.status} ${j(r.body)}`);
  r = await req("GET", `/api/buycomp/send?id=${id4}`, { key: SCOPED });
  ok("…and the payout read says nothing is sealed to pay", r.status === 200 && r.body && r.body.owed && r.body.owed.error === "not_verified" && r.body.sealHash == null, j(r.body));
  r = await start(SCOPED);
  const id5 = r.body && r.body.id;
  r = await req("POST", `/api/buycomp/verify?id=${id5}`, { key: MASTER });
  ok("an empty verify by the master key seals nothing either", r.body && r.body.sealed === false, `status ${r.status} ${j(r.body)}`);
  r = await req("POST", `/api/buycomp/verify?id=${id5}`, { key: SCOPED });
  ok("…so the portal's next verify is not refused", r.status !== 403, `status ${r.status} ${j(r.body)}`);
  // A comp the old code stored after an empty verify — verifiedAt set, status verified, an EMPTY
  // list (seeded into the state file before boot) — is not sealed either.
  r = await req("POST", `/api/buycomp/verify?id=bc_legacy_empty`, { key: SCOPED });
  ok("a comp an old empty verify left 'verified' with no list is not sealed: the portal may verify it", r.status !== 403 && r.body && r.body.error !== "master_key_required", `status ${r.status} ${j(r.body)}`);

  // ── pinning a payer is the owner's call, at creation
  r = await start(SCOPED, { payer: "clkn" });
  ok("the scoped key cannot pin a payer (403)", r.status === 403 && r.body && r.body.error === "master_key_required", `status ${r.status} ${j(r.body)}`);
  r = await start(MASTER, { payer: "nosuchproject" });
  ok("pinning an unknown project is refused (400)", r.status === 400 && r.body && r.body.error === "bad payer", `status ${r.status} ${j(r.body)}`);
  r = await start(MASTER, { payer: "clkn" });
  const id2 = r.body && r.body.id;
  ok("the master key (header) pins payer=clkn on a new comp", r.status === 200 && r.body && r.body.competition && r.body.competition.payer && r.body.competition.payer.project === "clkn" && r.body.competition.payer.pinnedBy === "master", j(r.body && r.body.competition && r.body.competition.payer));
  const S2 = `/api/buycomp/send?id=${id2}`;
  r = await req("POST", S2, { key: MASTER, body: { set: `${W1}, 100` } });
  ok("…its dry run pays from the pinned project by default", r.status === 200 && r.body && r.body.payout && r.body.payout.payer === "clkn", `status ${r.status} ${j(r.body)}`);
  const sealPinned = r.body && r.body.sealHash;
  r = await req("GET", S2 + "&from=treasury", { key: SCOPED });
  const sealTreasury = r.body && r.body.sealHash;
  ok("the sealHash covers the payer: the same list from the treasury hashes differently", HEX64.test(String(sealPinned)) && HEX64.test(String(sealTreasury)) && sealPinned !== sealTreasury);
  r = await req("POST", S2 + "&run=1&from=treasury&expect=" + sealPinned, { key: MASTER });
  ok("…so a run from the treasury carrying the pinned dry run's hash is refused (409 seal_changed)", r.status === 409 && r.body && r.body.error === "seal_changed", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", S2 + "&run=1&from=treasury&expect=" + sealTreasury, { key: MASTER });
  ok("…the treasury is still allowed, with its own dry run's hash", r.status === 200 && r.body && r.body.payout && r.body.payout.payer === "treasury", `status ${r.status} ${j(r.body)}`);
  r = await req("POST", S2 + "&run=1&from=dnc", { key: MASTER });
  ok("…and any other project is refused", r.status === 403 && r.body && r.body.error === "payer_not_allowed", `status ${r.status} ${j(r.body)}`);

  // ── the Buy Special draw: board work, header only
  r = await req("POST", "/api/buyspecial/draw", { body: { key: SCOPED, mint: "bad" } });
  ok("POST /api/buyspecial/draw with the key in the body is refused (404)", r.status === 404, `status ${r.status} ${j(r.body)}`);
  r = await req("POST", "/api/buyspecial/draw", { key: SCOPED, body: { mint: "bad" } });
  ok("…with the scoped key in the header it passes auth (400 bad mint — nothing scanned)", r.status === 400 && r.body && r.body.error === "bad mint", `status ${r.status} ${j(r.body)}`);
  const draw = fs.readFileSync(path.join(ROOT, "public", "buyspecial-draw.html"), "utf8");
  ok("buyspecial-draw.html sends the key in the x-premium-key header", /fetch\('\/api\/buyspecial\/draw',\s*\{[^}]*headers:\s*\{[^}]*'x-premium-key'\s*:\s*key/.test(draw));
  ok("…and no longer puts it in the request body", !/const body = \{\s*key\s*,/.test(draw));
  const portal = fs.readFileSync(path.join(ROOT, "public", "buycomp-admin.html"), "utf8");
  ok("buycomp-admin.html says plainly that a server payout needs the master key in the header", /master admin key/.test(portal) && /x-premium-key/.test(portal) && /cannot pay anyone/.test(portal));

  console.log(failures ? `\n${failures} FAILED\n` : "\nall passed\n");
  done();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
