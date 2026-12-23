#!/usr/bin/env node
"use strict";
// SECURITY_SCAN_2026-12-22 G10, review of round 3 (ids R3-PX-*): what /api/helius-rpc does AFTER the
// guard admitted a request — with a Helius key set and Helius stubbed. scripts/sec-helius-proxy-budget-test.cjs
// boots the server with no key, so every admitted call ended at "500 Missing HELIUS_API_KEY" and none
// of this was ever exercised ("the fallback NEVER received a sendTransaction" passed only because of it).
//   · R3-PX-01  a sendTransaction whose upstream fetch threw, whose answer could not be read, or that
//               the upstream answered 5xx / not JSON is 502 with a JSON-RPC error carrying
//               error.data.ambiguous: true — never 500 {error:string} (CluckUtil.rpc read that as "the
//               node refused it, retrying is safe", and the second signature landed too); nothing an
//               upstream answers carries notForwarded (only a refusal made before forwarding may).
//   · R3-PX-04  a call Helius refuses with 429 is NOT replayed to FALLBACK_RPC_URL, the second Helius
//               key and the public node with no budget: a send and every lane call stay on Helius; a
//               read fails over only to the spill endpoints, inside the spill budget; the public node
//               only with HELIUS_PROXY_OVERFLOW_PUBLIC=1; DAS never leaves Helius key 1.
//   · R3-PX-06  a cached status poll is never served to a client that has since been given a newer
//               slot by a lane answer (the expiry proof's status re-read right after isBlockhashValid).
//   · round 5   Helius's OWN 429 (its rate limit; with no shared send rate it governs sends) is relayed as
//               429 with error.data.notAccepted + retryAfterSec (Helius's Retry-After, else 1 s) and a
//               Retry-After header — "not accepted, send the SAME bytes again" — never notForwarded; and
//               notAccepted written by anything else upstream is stripped.
// Offline: this file is also the -r preload that replaces fetch inside the spawned server (and refuses
// http/https to anything but loopback). Helius is answered by the stub according to markers the test
// puts in the params, which the proxy forwards verbatim. No network, no real key, nothing is signed.
//
// Usage: node scripts/sec-helius-proxy-upstream-test.cjs   (SEC_PROXY_UPSTREAM_PORT moves the ports:
//        server A on PORT, server B on PORT+1, the FALLBACK_RPC_URL stub on PORT+2; default 4680)
const fs = require("fs");
const os = require("os");
const path = require("path");

// ── preload mode: the offline upstream inside the spawned server ─────────────────────────────
if (process.env.SEC_PROXY_UPSTREAM_PRELOAD === "1") {
  const LOG = process.env.SEC_PROXY_UPSTREAM_LOG;
  const realFetch = global.fetch;
  const local = (host) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
  const note = (o) => { try { fs.appendFileSync(LOG, JSON.stringify(o) + "\n"); } catch (_) {} };
  // Nothing but loopback over http/https either: a stray call fails loudly instead of leaving the box.
  for (const mod of [require("http"), require("https")]) {
    for (const fn of ["request", "get"]) {
      const orig = mod[fn];
      mod[fn] = function (a, b, c) {
        const o = typeof a === "string" || a instanceof URL ? new URL(String(a)) : (a || {});
        const host = o.host || o.hostname || "";
        if (!local(String(host))) { note({ host: String(host), blocked: "http" }); throw new Error("offline test stub: refused " + host); }
        return orig.call(this, a, b, c);
      };
    }
  }
  let slot = 1000;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const answer = (c) => {
    const m = c && c.method;
    slot += 5;
    let result = { context: { slot }, value: 1 };
    if (m === "sendTransaction") result = "StubSig" + slot;
    if (m === "getSignatureStatuses") result = { context: { slot }, value: [null] };
    if (m === "getLatestBlockhash") result = { context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 900 } };
    if (m === "isBlockhashValid") result = { context: { slot }, value: false };
    if (m === "getBlockHeight") result = 950;
    return { jsonrpc: "2.0", id: c && c.id, result };
  };
  // The marker: the first string in params (a send's bytes, a balance's address) or params[1]._stub.
  const markerOf = (c) => {
    const p = c && c.params;
    if (Array.isArray(p)) {
      for (const x of p) { if (x && typeof x === "object" && !Array.isArray(x) && typeof x._stub === "string") return x._stub; }
      if (typeof p[0] === "string" && /^STUB-/.test(p[0])) return p[0].slice(5);
      if (Array.isArray(p[0]) && typeof p[0][0] === "string" && /^STUB-/.test(p[0][0])) return p[0][0].slice(5);
    } else if (p && typeof p === "object" && typeof p._stub === "string") return p._stub;
    return "";
  };
  global.fetch = async (url, init) => {
    const u = String(url && url.url ? url.url : url);
    let host = ""; try { host = new URL(u).host; } catch (_) {}
    if (local(host)) return realFetch(url, init);
    let body = null; try { body = JSON.parse((init && init.body) || "null"); } catch (_) {}
    const list = Array.isArray(body) ? body : [body];
    const methods = list.map((c) => c && c.method);
    let key = ""; try { key = new URL(u).searchParams.get("api-key") || ""; } catch (_) {}
    note({ host, key, methods, markers: list.map(markerOf) });
    if (host.endsWith("helius-rpc.com")) {
      const mk = markerOf(list[0]);
      if (mk === "THROW" || mk === "THROW-READ") { const e = new TypeError("fetch failed"); e.cause = new Error("other side closed"); throw e; }
      if (mk === "503" || mk === "500") return json({ jsonrpc: "2.0", id: list[0].id, error: { code: -32603, message: "upstream unavailable" } }, Number(mk));
      if (mk === "HTML502") return new Response("<html><body>502 Bad Gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } });
      if (mk === "NOTJSON") return new Response("ok?", { status: 200, headers: { "content-type": "text/plain" } });
      if (mk === "BODYRESET") return new Response(new ReadableStream({ start(ctl) { ctl.error(new Error("socket hang up")); } }), { status: 200, headers: { "content-type": "application/json" } });
      if (mk === "429") return json({ jsonrpc: "2.0", id: list[0].id, error: { code: -32429, message: "rate limited" } }, 429);
      if (mk === "429RA3" || mk === "429RA999") return new Response(JSON.stringify({ jsonrpc: "2.0", id: list[0].id, error: { code: -32429, message: "rate limited" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": mk === "429RA3" ? "3" : "999" } });
      if (mk === "429DATE") return new Response(JSON.stringify({ jsonrpc: "2.0", id: list[0].id, error: { code: -32429, message: "rate limited" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": new Date(Date.now() + 5000).toUTCString() } });
      if (mk === "429TEXT") return new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/plain" } });
      if (mk === "503NA") return json({ jsonrpc: "2.0", id: list[0].id, error: { code: -32603, message: "upstream unavailable", data: { notAccepted: true, retryAfterSec: 1 } } }, 503);
      if (mk === "PREFLIGHTNA") return json({ jsonrpc: "2.0", id: list[0].id, error: { code: -32002, message: "Transaction simulation failed", data: { notAccepted: true, retryAfterSec: 1, logs: [] } } });
      if (mk === "PREFLIGHT") return json({ jsonrpc: "2.0", id: list[0].id, error: { code: -32002, message: "Transaction simulation failed", data: { notForwarded: true, logs: [] } } });
      return json(Array.isArray(body) ? list.map(answer) : answer(body));
    }
    if (host === "api.mainnet-beta.solana.com") return json(Array.isArray(body) ? list.map(answer) : answer(body));
    throw new TypeError("offline test stub: refused " + host);
  };
  return;
}

// ── the test ──────────────────────────────────────────────────────────────────────────────────
const { spawn } = require("child_process");
const http = require("http");
let failures = 0;
const ok = (name, fn, detail) => {
  let pass = false, why = "";
  try { pass = !!(typeof fn === "function" ? fn() : fn); } catch (e) { why = "threw: " + e.message; }
  if (pass) console.log("  ✓ " + name);
  else { failures++; const d = typeof detail === "function" ? (() => { try { return detail(); } catch (_) { return ""; } })() : detail; console.log("  ✗ " + name + ((d || why) ? "\n      " + [why, d].filter(Boolean).join(" | ") : "")); }
};
const PORT = Number(process.env.SEC_PROXY_UPSTREAM_PORT || 4680);
const PORT_B = PORT + 1, STUB_PORT = PORT + 2;
const W = "4Gccq9pESbfNeKiW7M7qi587pYYiaQ4T4zLv3LcriGPs";
const SIG = "5".repeat(87);
const send = (marker, id = 7) => ({ jsonrpc: "2.0", id, method: "sendTransaction", params: ["STUB-" + marker, { encoding: "base64" }] });
const lane = (method, marker) => ({ jsonrpc: "2.0", id: 3, method, params: method === "isBlockhashValid" ? ["11111111111111111111111111111111", { commitment: "confirmed", _stub: marker }]
  : method === "getSignatureStatuses" ? [["STUB-" + marker], { searchTransactionHistory: true }] : [{ commitment: "confirmed", _stub: marker }] });
const bal = (marker) => ({ jsonrpc: "2.0", id: 4, method: "getBalance", params: ["STUB-" + marker] });
const status = (sig = SIG) => ({ jsonrpc: "2.0", id: 1, method: "getSignatureStatuses", params: [[sig], { searchTransactionHistory: true }] });
const validity = () => ({ jsonrpc: "2.0", id: 1, method: "isBlockhashValid", params: ["11111111111111111111111111111111", { commitment: "confirmed" }] });
const dasCall = (marker) => ({ jsonrpc: "2.0", id: 5, method: "getAssetsByOwner", params: { ownerAddress: W, page: 1, limit: 10, _stub: marker } });

const dirs = [], procs = [];
function cleanup() {
  for (const p of procs) { try { p.kill("SIGKILL"); } catch (_) {} }
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
}
process.on("exit", cleanup);

async function boot(port, extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec-proxy-upstream-"));
  dirs.push(dir);
  const log = path.join(dir, "upstream.log");
  const env = { ...process.env, PORT: String(port), DATA_DIR: dir, CF_ORIGIN_SECRET: "",
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "stubkey1", HELIUS_API_KEY_2: "stubkey2", ANTHROPIC_API_KEY: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "", HELIUS_PROXY_OVERFLOW_PUBLIC: "",
    SEC_PROXY_UPSTREAM_PRELOAD: "1", SEC_PROXY_UPSTREAM_LOG: log };
  for (const k of Object.keys(env)) if (k.startsWith("HELIUS_PROXY_") && k !== "HELIUS_PROXY_OVERFLOW_PUBLIC") delete env[k];
  Object.assign(env, extra || {});
  const srv = spawn(process.execPath, ["-r", __filename, path.join(__dirname, "..", "server.js")], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
  procs.push(srv);
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) break; } catch (_) {}
    if (i === 119) throw new Error("server on " + port + " did not come up");
    await new Promise((r) => setTimeout(r, 500));
  }
  const upstream = () => { try { return fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch (_) { return []; } };
  return { base: `http://127.0.0.1:${port}`, upstream };
}
async function rpc(base, body, ip) {
  const r = await fetch(base + "/api/helius-rpc", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch (_) {}
  return { status: r.status, body: j, text, retryAfter: r.headers.get("retry-after") };
}
// Helius's own 429, relayed: 429, JSON-RPC, error.data.notAccepted + retryAfterSec, never notForwarded.
const notAccepted = (r, ra) => r.status === 429 && r.body && r.body.jsonrpc === "2.0" && r.body.error && r.body.error.data
  && r.body.error.data.notAccepted === true && !("notForwarded" in r.body.error.data)
  && (ra == null || (r.body.error.data.retryAfterSec === ra && r.body.retryAfterSec === ra && r.retryAfter === String(ra)));
const ambiguous = (r) => r.status === 502 && r.body && r.body.jsonrpc === "2.0" && r.body.error && typeof r.body.error === "object" && r.body.error.data && r.body.error.data.ambiguous === true
  && !(r.body.error.data.notForwarded);
const show = (r) => r.status + " " + String(r.text).slice(0, 220);

(async () => {
  // The stand-in for FALLBACK_RPC_URL: records every method it is sent.
  const fbSeen = [];
  const stub = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
      let j = null; try { j = JSON.parse(b); } catch (_) {}
      const list = Array.isArray(j) ? j : [j];
      for (const c of list) fbSeen.push(c && c.method);
      const one = (c) => ({ jsonrpc: "2.0", id: c && c.id, result: c && c.method === "sendTransaction" ? "FROM-FALLBACK" : { context: { slot: 1 }, value: "from-fallback" } });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(j) ? list.map(one) : one(j)));
    });
  });
  await new Promise((r) => stub.listen(STUB_PORT, "127.0.0.1", r));

  console.log("\nserver A: HELIUS_API_KEY + HELIUS_API_KEY_2 set (stubbed), FALLBACK_RPC_URL = a local stub, public node off the spill\n");
  // The shared Helius read rate is opened on A so every read here is admitted to Helius: the only way a
  // read can reach FALLBACK_RPC_URL is then the failover this file is about (not the guard's own spill).
  const A = await boot(PORT, { FALLBACK_RPC_URL: `http://127.0.0.1:${STUB_PORT}`, HELIUS_PROXY_READ_RATE: "0" });
  const pub = (U) => U.upstream().filter((e) => e.host === "api.mainnet-beta.solana.com");
  const key2 = (U) => U.upstream().filter((e) => e.key === "stubkey2");
  const blocked = (U) => U.upstream().filter((e) => e.blocked);

  console.log("R3-PX-01 — a forwarded send whose outcome is unknown is 502 ambiguous, never a bare 500\n");
  const okSend = await rpc(A.base, send("OK"), "198.51.100.1");
  ok("control: a send Helius accepts is relayed 200 with its signature", () => okSend.status === 200 && /^StubSig/.test(okSend.body.result), () => show(okSend));
  const thrown = await rpc(A.base, send("THROW", 41), "198.51.100.2");
  ok("the upstream fetch THREW after the send left: 502, JSON-RPC, error.data.ambiguous, the request id echoed (was 500 {\"error\":\"fetch failed\"})",
    () => ambiguous(thrown) && thrown.body.id === 41, () => show(thrown));
  ok("…and it was a send that reached Helius (the stub saw it)", () => A.upstream().some((e) => e.host.endsWith("helius-rpc.com") && e.markers[0] === "THROW"));
  const u503 = await rpc(A.base, send("503"), "198.51.100.3");
  ok("Helius answered 503 to a send: 502 + ambiguous (never 503 — a 503 from this route means not sent)", () => ambiguous(u503), () => show(u503));
  const u500 = await rpc(A.base, send("500"), "198.51.100.4");
  ok("Helius answered 500 to a send: 502 + ambiguous (was passed on as 500)", () => ambiguous(u500), () => show(u500));
  const html = await rpc(A.base, send("HTML502"), "198.51.100.5");
  ok("Helius answered 502 with an HTML page to a send: 502 + an ambiguous JSON-RPC error (was the HTML)", () => ambiguous(html), () => show(html));
  const reset = await rpc(A.base, send("BODYRESET"), "198.51.100.6");
  ok("the relay failed after forwarding (the 200 answer's body errored mid-read): 502 + ambiguous (was 500 {error:string})", () => ambiguous(reset), () => show(reset));
  const notJson = await rpc(A.base, send("NOTJSON"), "198.51.100.7");
  ok("Helius answered 200 with a body that is not JSON to a send: 502 + ambiguous", () => ambiguous(notJson), () => show(notJson));
  const pre = await rpc(A.base, send("PREFLIGHT"), "198.51.100.8");
  ok("a node's own refusal (200, JSON-RPC preflight error) is relayed as it is…", () => pre.status === 200 && pre.body.error && pre.body.error.code === -32002, () => show(pre));
  ok("…with any notForwarded an upstream wrote stripped (only our own pre-forward refusals carry it)", () => !("notForwarded" in (pre.body.error.data || {})) && Array.isArray(pre.body.error.data.logs), () => show(pre));
  const readThrow = await rpc(A.base, bal("THROW-READ"), "198.51.100.9");
  ok("a READ is not called ambiguous (only a send is)", () => !(readThrow.body && readThrow.body.error && readThrow.body.error.data && readThrow.body.error.data.ambiguous), () => show(readThrow));

  console.log("\nR3-PX-04 — a Helius 429 is not replayed to FALLBACK_RPC_URL / the second key / the public node with no budget\n");
  const fb0 = fbSeen.length;
  const s429 = await rpc(A.base, send("429"), "198.51.100.20");
  ok("Helius 429s a sendTransaction: the 429 is relayed (refused by Helius, never broadcast) — not replayed anywhere", () => s429.status === 429 && s429.body && s429.body.error, () => show(s429));
  ok("…FALLBACK_RPC_URL never received it (was: 200 FROM-FALLBACK)", () => !fbSeen.slice(fb0).includes("sendTransaction"), () => JSON.stringify(fbSeen.slice(fb0)));
  const laneOut = [];
  for (const m of ["getLatestBlockhash", "getBlockHeight", "isBlockhashValid", "getSignatureStatuses"]) laneOut.push([m, await rpc(A.base, lane(m, "429"), "198.51.100.21")]);
  ok("Helius 429s each lane call (blockhash, height, validity, status): each 429 is relayed", () => laneOut.every(([, r]) => r.status === 429), () => laneOut.map(([m, r]) => m + ":" + r.status).join(" "));
  ok("…and none of them reached FALLBACK_RPC_URL (one node for the expiry decision — R3-PX-05's lagging-node 'false')",
    () => !["sendTransaction", "getLatestBlockhash", "getBlockHeight", "isBlockhashValid", "getSignatureStatuses"].some((m) => fbSeen.slice(fb0).includes(m)), () => JSON.stringify(fbSeen.slice(fb0)));
  const r429 = await rpc(A.base, bal("429"), "198.51.100.22");
  ok("Helius 429s a READ: it fails over to the spill endpoint (FALLBACK_RPC_URL) inside the spill budget — 200 from there",
    () => r429.status === 200 && r429.body.result && r429.body.result.value === "from-fallback", () => show(r429));
  // One client keeps sending reads Helius refuses: the spill share (40 units / 60 s) ends the failover.
  const fbBefore = fbSeen.filter((m) => m === "getBalance").length;
  const flood = []; for (let i = 0; i < 60; i++) flood.push(await rpc(A.base, bal("429"), "198.51.100.23"));
  const fbGot = fbSeen.filter((m) => m === "getBalance").length - fbBefore;
  ok(`…and only inside it: 60 refused reads from one client put ${fbGot} on FALLBACK_RPC_URL (≤ its 40-unit spill share), the rest get Helius's 429`,
    () => fbGot <= 40 && fbGot >= 1 && flood.slice(-5).every((r) => r.status === 429), () => fbGot + " to the fallback; last statuses " + flood.slice(-5).map((r) => r.status).join(","));
  console.log("\nRound 5 — Helius's own 429 is 'not accepted: send the same bytes again', never 'failed'\n");
  const na = await rpc(A.base, send("429", 77), "198.51.100.30");
  ok("Helius 429s a send: 429 + error.data.notAccepted + retryAfterSec 1 (no Retry-After from Helius) + a Retry-After header, id echoed",
    () => notAccepted(na, 1) && na.body.id === 77, () => show(na) + " RA=" + na.retryAfter);
  ok("…it says the transaction was NOT accepted and to send the SAME signed transaction again, with Helius's own message",
    () => /NOT accepted/.test(na.body.error.message) && /same signed transaction/i.test(na.body.error.message) && /rate limited/.test(na.body.error.message), () => show(na));
  const na3 = await rpc(A.base, send("429RA3"), "198.51.100.31");
  ok("…Helius's Retry-After: 3 is passed on (retryAfterSec 3, Retry-After: 3)", () => notAccepted(na3, 3), () => show(na3) + " RA=" + na3.retryAfter);
  const naDate = await rpc(A.base, send("429DATE"), "198.51.100.32");
  ok("…an HTTP-date Retry-After 5 s ahead becomes ~5 s", () => notAccepted(naDate) && naDate.body.error.data.retryAfterSec >= 3 && naDate.body.error.data.retryAfterSec <= 6, () => show(naDate) + " RA=" + naDate.retryAfter);
  const naBig = await rpc(A.base, send("429RA999"), "198.51.100.33");
  ok("…and an absurd Retry-After is clamped to 30 s", () => notAccepted(naBig, 30), () => show(naBig));
  const naText = await rpc(A.base, send("429TEXT"), "198.51.100.34");
  ok("…a 429 whose body is not JSON is still 'not accepted' (the status is the answer), as JSON-RPC", () => notAccepted(naText, 1), () => show(naText));
  const naBatch = await rpc(A.base, [send("429", 5), bal("x")], "198.51.100.35");
  ok("…a batch carrying a send gets one notAccepted error per member, ids echoed", () => naBatch.status === 429 && Array.isArray(naBatch.body) && naBatch.body.length === 2
    && naBatch.body.every((m) => m.error && m.error.data && m.error.data.notAccepted === true && m.error.data.retryAfterSec === 1) && naBatch.body[0].id === 5 && naBatch.body[1].id === 4, () => show(naBatch));
  const naLane = await rpc(A.base, lane("getSignatureStatuses", "429"), "198.51.100.36");
  ok("a status poll Helius 429s is also notAccepted (a poll to wait out, not an answer), and does not talk about a transaction", () => notAccepted(naLane, 1) && !/transaction/i.test(naLane.body.error.message), () => show(naLane));
  ok("…none of these reached FALLBACK_RPC_URL", () => !["sendTransaction", "getSignatureStatuses"].some((m) => fbSeen.slice(fb0).includes(m)), () => JSON.stringify(fbSeen.slice(fb0)));
  const spoof5 = await rpc(A.base, send("503NA"), "198.51.100.37");
  ok("an upstream 503 that WRITES notAccepted on a send is still 502 ambiguous, the tag stripped (only a real Helius 429 carries it)",
    () => ambiguous(spoof5) && !("notAccepted" in spoof5.body.error.data), () => show(spoof5));
  const spoof2 = await rpc(A.base, send("PREFLIGHTNA"), "198.51.100.38");
  ok("…and a node's 200 refusal that writes notAccepted is relayed with the tag stripped (it is a refusal, not 'resend')",
    () => spoof2.status === 200 && spoof2.body.error && spoof2.body.error.code === -32002 && !("notAccepted" in (spoof2.body.error.data || {})) && Array.isArray(spoof2.body.error.data.logs), () => show(spoof2));
  const d429 = await rpc(A.base, dasCall("429"), "198.51.100.24");
  ok("Helius 429s a DAS read: relayed 429, never sent to a non-Helius node", () => d429.status === 429 && !fbSeen.includes("getAssetsByOwner"), () => show(d429));
  ok("the second Helius key was never spent on a proxy call", () => key2(A).length === 0, () => JSON.stringify(key2(A).slice(0, 3)));
  ok("the public node was never sent a proxy call (HELIUS_PROXY_OVERFLOW_PUBLIC unset)", () => pub(A).length === 0, () => JSON.stringify(pub(A).slice(0, 3)));

  console.log("\nR3-PX-06 — a cached status is never older than a slot the client was already given\n");
  const ipC = "198.51.100.40";
  const n0 = A.upstream().filter((e) => e.methods.includes("getSignatureStatuses")).length;
  const st1 = await rpc(A.base, status(), ipC);
  const st1b = await rpc(A.base, status(), ipC);
  const n1 = A.upstream().filter((e) => e.methods.includes("getSignatureStatuses")).length;
  ok("control: the same status poll repeated inside 1 s is answered from the last answer (not forwarded)", () => n1 - n0 === 1 && st1b.body.result.context.slot === st1.body.result.context.slot, () => (n1 - n0) + " forwarded; slots " + st1.body.result.context.slot + "/" + st1b.body.result.context.slot);
  const v = await rpc(A.base, validity(), ipC);
  const st2 = await rpc(A.base, status(), ipC);
  const n2 = A.upstream().filter((e) => e.methods.includes("getSignatureStatuses")).length;
  ok("the expiry proof: status, then isBlockhashValid at a newer slot, then the SAME status inside 1 s is FORWARDED",
    () => n2 - n1 === 1, () => (n2 - n1) + " forwarded after the proof");
  ok("…and its answer is at or after the proof's slot (was the pre-proof answer, so 'dropped' could never be proved)",
    () => st2.body.result.context.slot >= v.body.result.context.slot, () => "status " + st2.body.result.context.slot + " vs proof " + v.body.result.context.slot);
  const st3 = await rpc(A.base, status(), "198.51.100.41");
  ok("…another client's newer slot does not touch this client's cache entry (per client)", () => st3.status === 200, () => show(st3));
  ok("no call left the box (every non-loopback http/https attempt is refused and logged by the stub)", () => blocked(A).length === 0, () => JSON.stringify(blocked(A).slice(0, 3)));

  console.log("\nserver B: no FALLBACK_RPC_URL, HELIUS_PROXY_OVERFLOW_PUBLIC=1 (the public node is the spill)\n");
  const B = await boot(PORT_B, { HELIUS_PROXY_OVERFLOW_PUBLIC: "1" });
  const bR = await rpc(B.base, bal("429"), "198.51.101.1");
  ok("opted in, a READ Helius 429s fails over to the public node (inside the spill budget)", () => bR.status === 200 && pub(B).some((e) => e.methods.includes("getBalance")), () => show(bR) + " " + JSON.stringify(pub(B)));
  const bS = await rpc(B.base, send("429"), "198.51.101.2");
  const bL = await rpc(B.base, lane("getLatestBlockhash", "429"), "198.51.101.3");
  ok("…but a send and a lane call Helius 429s still never go there", () => bS.status === 429 && bL.status === 429 && !pub(B).some((e) => e.methods.includes("sendTransaction") || e.methods.includes("getLatestBlockhash")), () => show(bS) + " | " + show(bL));
  ok("…and the second Helius key is never spent", () => key2(B).length === 0);
  ok("no call left the box", () => blocked(B).length === 0, () => JSON.stringify(blocked(B).slice(0, 3)));

  stub.close();
  cleanup();
  console.log("\n" + (failures ? failures + " FAILED" : "all passed") + "\n");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("\nharness error: " + ((e && e.stack) || e)); cleanup(); process.exit(1); });
