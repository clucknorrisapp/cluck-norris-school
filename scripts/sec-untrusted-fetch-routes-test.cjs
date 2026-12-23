#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22 — G16 (P1-018 / P1-028, + the P2-114 SSRF) and G20 (P1-029), end to end.
//
// Boots the real server.js with no secrets on a throwaway DATA_DIR. THIS FILE doubles as the
// server's preload (`node -r <this file> server.js` with SEC_UF_PRELOAD=1): in that mode it only
// stubs global fetch and dns.promises.lookup, so Jupiter's token search, the "creator's" icon host,
// the metadata host, the RPC and the Turbo bundler are all in-process fakes and nothing leaves the
// box. The stub logs every outbound request to a JSONL file the test reads back — that is how
// "never fetched the private host" is proven rather than assumed. It emulates redirect:"follow" the
// way undici does, so the same assertions run honestly against the code before the fix.
//
//   /api/token-icon          SVG never served; type from magic bytes; fixed raster type + nosniff +
//                            Content-Disposition + sandbox CSP; poisoned cache entries (SVG, durable
//                            redirect) purged, never served; no 302 for big logos (downscaled
//                            instead); byte cap enforced while streaming; DNS + redirect hops checked;
//                            no other token's icon under this mint.
//   /api/token-metadata/rebuild-json
//                            preferArweaveMirror is owner-only (header); mirrored image capped at
//                            Turbo's free tier while streaming, typed by magic bytes (no image/jpeg
//                            default); the caller-chosen source JSON read with a cap.
//   /api/host-image          the owner's full-size upload still works (allowPaid).
const fs = require("fs");
const path = require("path");

const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>document.documentElement.setAttribute("data-xss","RAN")</script></svg>');
const HTML = Buffer.from("<!doctype html><html><body><script>alert(document.domain)</script></body></html>");
const IPFS_CID = "QmTestCidForTheGatewayFallback000000000000000";
const IPFS_CID_SVG = "QmTestCidOfAnSvgOnEveryGateway0000000000000000";

// ───────────────────────────── preload mode (runs inside the server) ─────────────────────────────
if (process.env.SEC_UF_PRELOAD === "1") {
  const LOG = process.env.SEC_UF_LOG;
  const log = (o) => { try { fs.appendFileSync(LOG, JSON.stringify(o) + "\n"); } catch (_) {} };
  const ICONS = JSON.parse(process.env.SEC_UF_ICONS || "{}");   // mint -> [{ id, icon }]
  const ROSE_B64 = fs.readFileSync(path.join(__dirname, "fixtures", "rose-metadata-account.b64"), "utf8").trim();

  const dns = require("dns");
  const realLookup = dns.promises.lookup.bind(dns.promises);
  const HOSTS = { "cdn.icons.test": "93.184.216.34", "meta.test": "93.184.216.35", "evil-private.test": "127.0.0.1",
                  "gateway.pinata.cloud": "93.184.216.36", "dweb.link": "93.184.216.37" };
  dns.promises.lookup = async (host, opts) => {
    const h = String(host).toLowerCase();
    if (h === "localhost" || require("net").isIP(h)) return realLookup(host, opts);
    const ip = HOSTS[h];
    if (!ip) { const e = new Error("getaddrinfo ENOTFOUND " + h); e.code = "ENOTFOUND"; throw e; }
    return opts && opts.all ? [{ address: ip, family: 4 }] : { address: ip, family: 4 };
  };

  // Streams that count what was pulled, so a capped read can be told from a full one.
  function countingStream(name, { chunks, size, head }) {
    let i = 0, done = false;
    const stat = { stream: name, pulled: 0 };
    return new ReadableStream({
      pull(ctrl) {
        if (i >= chunks) { if (!done) { done = true; log({ ...stat, closed: true }); } ctrl.close(); return; }
        stat.pulled++;
        const b = Buffer.alloc(size, 0x41);
        if (i === 0 && head) head.copy(b, 0);
        i++;
        ctrl.enqueue(new Uint8Array(b));
      },
      cancel() { if (!done) { done = true; log({ ...stat, cancelled: true }); } },
    }, { highWaterMark: 0 });
  }
  let bigPng = null;
  function makeBigPng() {   // ~1 MB of deterministic noise (960x720): real, decodable, and over the 512 KB cache cap
    if (bigPng) return bigPng;
    const { createCanvas } = require("@napi-rs/canvas");
    const w = 960, h = 720, c = createCanvas(w, h), g = c.getContext("2d");
    const img = g.createImageData(w, h);
    let s = 12345;
    for (let k = 0; k < img.data.length; k++) { s = (s * 1103515245 + 12345) >>> 0; img.data[k] = (k & 3) === 3 ? 255 : (s >>> 24); }
    g.putImageData(img, 0, 0);
    bigPng = c.toBuffer("image/png");
    return bigPng;
  }
  const bytes = (b, type, extra) => new Response(new Uint8Array(b), { status: 200, headers: { ...(type ? { "content-type": type } : {}), ...(extra || {}) } });
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });

  function route(u, init) {
    const h = u.hostname, p = u.pathname;
    if ((h === "lite-api.jup.ag" || h === "api.jup.ag") && p === "/tokens/v2/search") {
      return json(ICONS[u.searchParams.get("query")] || []);
    }
    if (h === "cdn.icons.test") {
      if (p === "/small.png") return bytes(TINY_PNG, "image/png");
      if (p === "/evil.svg") return bytes(SVG, "image/svg+xml");
      if (p === "/png-labelled-svg") return bytes(TINY_PNG, "image/svg+xml");
      if (p === "/html-labelled-png") return bytes(HTML, "image/png");
      if (p === "/big.png") return bytes(makeBigPng(), "image/png");
      if (p === "/endless.png") return new Response(countingStream("endless", { chunks: 256, size: 65536, head: TINY_PNG }), { headers: { "content-type": "image/png" } });
      if (p === "/redirect-private") return new Response(null, { status: 302, headers: { location: "https://10.0.0.5/x.png" } });
      if (p.startsWith("/ipfs/")) return new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/plain" } });
    }
    if (h === "gateway.pinata.cloud" && p === "/ipfs/" + IPFS_CID + "/logo.png") return bytes(TINY_PNG, "image/png");
    if (h === "gateway.pinata.cloud" && p === "/ipfs/" + IPFS_CID_SVG) return bytes(SVG, "image/svg+xml");
    if (h === "10.0.0.5" || h === "evil-private.test") return bytes(TINY_PNG, "image/png");
    if (h === "meta.test") {
      const meta = (image) => json({ name: "OnlyRose", symbol: "ROSE", description: "fixture", image });
      if (p === "/m-big-image.json") return meta("https://meta.test/ipfs/QmBigImage1/big.png");
      if (p === "/ipfs/QmBigImage1/big.png") return new Response(countingStream("mirror-150k", { chunks: 3, size: 51200, head: TINY_PNG }), { headers: { "content-type": "image/png" } });
      if (p === "/m-html-image.json") return meta("https://meta.test/ipfs/QmHtmlImage1/x.png");
      if (p === "/ipfs/QmHtmlImage1/x.png") return bytes(HTML, "image/png");
      if (p === "/m-notype-image.json") return meta("https://meta.test/notype.png");
      if (p === "/notype.png") return bytes(TINY_PNG, null);
      if (p === "/m-declared-huge.json") return meta("https://meta.test/ipfs/QmHugeImage1/huge.png");
      if (p === "/ipfs/QmHugeImage1/huge.png") return new Response(countingStream("mirror-declared-huge", { chunks: 32, size: 65536, head: TINY_PNG }), { headers: { "content-type": "image/png", "content-length": String(50 * 1024 * 1024) } });
      if (p === "/m-oversize.json") {
        const head = Buffer.from('{"name":"OnlyRose","symbol":"ROSE","image":"https://meta.test/ipfs/QmX1/a.png","pad":"');
        const tail = Buffer.from('"}');
        let sent = 0;
        const body = new ReadableStream({
          pull(ctrl) {
            if (sent === 0) { ctrl.enqueue(new Uint8Array(head)); sent++; return; }
            if (sent <= 8) { ctrl.enqueue(new Uint8Array(Buffer.alloc(65536, 0x78))); sent++; return; }   // ~512 KiB of pad
            ctrl.enqueue(new Uint8Array(tail)); ctrl.close();
          },
        }, { highWaterMark: 0 });
        return new Response(body, { headers: { "content-type": "application/json" } });
      }
    }
    if (h === "upload.ardrive.io" && p === "/tx") {
      const raw = Buffer.from(init.body);
      const s = raw.toString("latin1");
      const tag = ["image/png", "image/jpeg", "image/svg+xml", "application/json"].find((t) => s.includes(t)) || null;
      log({ upload: raw.length, tag });
      return json({ id: "FAKE_TX_" + raw.length });
    }
    let rpc = null;
    try { rpc = typeof init.body === "string" ? JSON.parse(init.body) : null; } catch (_) {}
    if (rpc && rpc.method === "getAccountInfo") {
      return json({ jsonrpc: "2.0", id: rpc.id, result: { context: { slot: 1 }, value: {
        data: [ROSE_B64, "base64"], executable: false, lamports: 5616720,
        owner: "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", rentEpoch: 0, space: Buffer.from(ROSE_B64, "base64").length } } });
    }
    throw new TypeError("fetch failed (offline test)");
  }

  const realFetch = globalThis.fetch;
  globalThis.fetch = async function mockFetch(input, init = {}) {
    const url = typeof input === "string" ? input : (input && input.url) ? input.url : String(input);
    const u = new URL(url);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return realFetch(input, init);
    let rpcMethod = null;
    try { rpcMethod = typeof (init || {}).body === "string" ? (JSON.parse(init.body) || {}).method || null : null; } catch (_) {}
    log({ host: u.hostname, path: u.pathname, q: u.searchParams.get("query"), rpc: rpcMethod, redirect: (init || {}).redirect || "follow" });
    const r = route(u, init || {});
    // undici follows redirects unless told "manual" — emulate it so the pre-fix code is tested honestly.
    if (r.status >= 300 && r.status < 400 && init.redirect !== "manual" && r.headers.get("location")) {
      return mockFetch(new URL(r.headers.get("location"), url).toString(), init);
    }
    return r;
  };
  return;
}

// ─────────────────────────────────────── test runner ───────────────────────────────────────
const { spawn } = require("child_process");
const os = require("os");
const { Keypair } = require("@solana/web3.js");
const { base58Encode } = require(path.join(__dirname, "..", "lib", "solana-addr.js"));

const PORT = Number(process.env.SEC_UF_PORT || 4306);
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-untrusted-fetch-"));
const LOG = path.join(DIR, "outbound.jsonl");
const OWNER_KEY = "sec-test-owner-key-not-real";
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const outbound = () => { try { return fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch (_) { return []; } };
const mark = () => outbound().length;
const since = (n) => outbound().slice(n);

const mintOf = () => Keypair.generate().publicKey.toBase58();
const M = {
  svg: mintOf(), pngSvg: mintOf(), html: mintOf(), small: mintOf(), big: mintOf(), endless: mintOf(),
  privDns: mintOf(), redir: mintOf(), wrong: mintOf(), other: mintOf(),
  poisonSvg: mintOf(), poisonRedir: mintOf(), legacy: mintOf(), ipfs: mintOf(), ipfsSvg: mintOf(),
};
const icon = (mint, url) => [{ id: mint, name: "T", symbol: "T", icon: url }];
const ICONS = {
  [M.svg]: icon(M.svg, "https://cdn.icons.test/evil.svg"),
  [M.pngSvg]: icon(M.pngSvg, "https://cdn.icons.test/png-labelled-svg"),
  [M.html]: icon(M.html, "https://cdn.icons.test/html-labelled-png"),
  [M.small]: icon(M.small, "https://cdn.icons.test/small.png"),
  [M.big]: icon(M.big, "https://cdn.icons.test/big.png"),
  [M.endless]: icon(M.endless, "https://cdn.icons.test/endless.png"),
  [M.privDns]: icon(M.privDns, "https://evil-private.test/x.png"),
  [M.redir]: icon(M.redir, "https://cdn.icons.test/redirect-private"),
  [M.wrong]: icon(M.other, "https://cdn.icons.test/small.png"),          // search hit is a DIFFERENT token
  [M.poisonSvg]: icon(M.poisonSvg, "https://cdn.icons.test/evil.svg"),
  [M.poisonRedir]: icon(M.poisonRedir, "https://cdn.icons.test/small.png"),
  [M.ipfs]: icon(M.ipfs, `https://cdn.icons.test/ipfs/${IPFS_CID}/logo.png`),   // creator's gateway answers 429
  [M.ipfsSvg]: icon(M.ipfsSvg, `https://gateway.pinata.cloud/ipfs/${IPFS_CID_SVG}`),
};

// Cache entries as the pre-fix code wrote them, seeded before boot.
const ICON_DIR = path.join(DIR, "token-icons");
fs.mkdirSync(ICON_DIR, { recursive: true });
fs.writeFileSync(path.join(ICON_DIR, M.poisonSvg + ".json"), JSON.stringify({ type: "image/svg+xml", src: "https://cdn.icons.test/evil.svg", at: 1 }));
fs.writeFileSync(path.join(ICON_DIR, M.poisonSvg + ".img"), SVG);
fs.writeFileSync(path.join(ICON_DIR, M.poisonRedir + ".json"), JSON.stringify({ redirect: "https://phish.example/connect-wallet", at: 1 }));
fs.writeFileSync(path.join(ICON_DIR, M.legacy + ".json"), JSON.stringify({ type: "image/png", src: "https://cdn.icons.test/small.png", at: 1 }));
fs.writeFileSync(path.join(ICON_DIR, M.legacy + ".img"), TINY_PNG);

let ipN = 10;
async function get(p) {
  const ip = `198.51.100.${ipN++}`;
  const r = await fetch(BASE + p, { redirect: "manual", headers: { "x-forwarded-for": ip, "cf-connecting-ip": ip } });
  return { status: r.status, h: r.headers, body: Buffer.from(await r.arrayBuffer()) };
}
async function post(p, body, { owner, raw, type } = {}) {
  const ip = `198.51.100.${ipN++}`;
  const headers = { "content-type": type || "application/json", "x-forwarded-for": ip, "cf-connecting-ip": ip };
  if (owner) headers["x-premium-key"] = OWNER_KEY;
  const r = await fetch(BASE + p, { method: "POST", headers, body: raw || JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { status: r.status, j };
}
const isRaster = (ct) => /^image\/(png|jpeg|gif|webp|avif)$/.test(String(ct || ""));

(async () => {
  const errLog = path.join(DIR, "server.err");
  const srv = spawn(process.execPath, ["-r", __filename, "server.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DIR, SEC_UF_PRELOAD: "1", SEC_UF_LOG: LOG, SEC_UF_ICONS: JSON.stringify(ICONS),
           PREMIUM_ACCESS_KEY: OWNER_KEY, HATCHERY_TURBO_KEY: base58Encode(Keypair.generate().secretKey),
           HELIUS_API_KEY: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", JUPITER_API_KEY: "", STAGING: "" },
    stdio: ["ignore", "ignore", fs.openSync(errLog, "w")],
  });
  const done = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  let up = false;
  for (let i = 0; i < 120; i++) { try { if ((await fetch(BASE + "/healthz")).ok) { up = true; break; } } catch (_) {} await sleep(500); }
  if (!up) { console.error("  server did not come up\n" + (fs.existsSync(errLog) ? fs.readFileSync(errLog, "utf8").slice(-3000) : "")); process.exit(1); }

  console.log("\n/api/token-icon — a creator's bytes, served from our origin\n");
  let r, n;

  r = await get(`/api/token-icon?mint=${M.svg}`);
  ok("an SVG icon (image/svg+xml, with <script>) is NOT served", r.status === 404 && !/svg/.test(r.h.get("content-type") || "") && !r.body.includes("<script"), `${r.status} ${r.h.get("content-type")}`);
  ok("…and is not cached", !fs.existsSync(path.join(ICON_DIR, M.svg + ".img")));

  r = await get(`/api/token-icon?mint=${M.pngSvg}`);
  ok("PNG bytes labelled image/svg+xml are served as image/png (the bytes decide)", r.status === 200 && r.h.get("content-type") === "image/png", `${r.status} ${r.h.get("content-type")}`);
  ok("  Content-Disposition: inline; filename=icon.png", r.h.get("content-disposition") === "inline; filename=icon.png", r.h.get("content-disposition"));
  ok("  X-Content-Type-Options: nosniff", r.h.get("x-content-type-options") === "nosniff");
  const csp = r.h.get("content-security-policy") || "";
  ok("  route CSP replaces the site CSP: default-src 'none' + sandbox, no script-src", /default-src 'none'/.test(csp) && /\bsandbox\b/.test(csp) && !/script-src/.test(csp), csp);

  r = await get(`/api/token-icon?mint=${M.html}`);
  ok("HTML labelled image/png is NOT served", r.status === 404, `${r.status} ${r.h.get("content-type")}`);

  n = mark();
  r = await get(`/api/token-icon?mint=${M.small}`);
  ok("a real PNG is served byte-for-byte as image/png", r.status === 200 && r.h.get("content-type") === "image/png" && r.body.equals(TINY_PNG));
  r = await get(`/api/token-icon?mint=${M.small}`);
  ok("…and the second hit comes from the disk cache (one upstream fetch)", r.status === 200 && since(n).filter((e) => e.path === "/small.png").length === 1);

  n = mark();
  r = await get(`/api/token-icon?mint=${M.big}`);
  ok("a logo over 512 KB is NOT a 302 (no durable redirect to a creator's URL)", r.status !== 302 && !r.h.get("location"), `${r.status} ${r.h.get("location")}`);
  ok("…it is downscaled to a small WebP and served from us", r.status === 200 && r.h.get("content-type") === "image/webp" && r.body.length < 524288, `${r.status} ${r.h.get("content-type")} ${r.body.length}`);
  r = await get(`/api/token-icon?mint=${M.big}`);
  ok("…and cached: the second hit does not re-fetch", r.status === 200 && r.h.get("content-type") === "image/webp" && since(n).filter((e) => e.path === "/big.png").length === 1);
  const bigMeta = (() => { try { return JSON.parse(fs.readFileSync(path.join(ICON_DIR, M.big + ".json"), "utf8")); } catch (_) { return null; } })();
  ok("…with no redirect stored", bigMeta && !bigMeta.redirect, JSON.stringify(bigMeta));

  r = await get(`/api/token-icon?mint=${M.endless}`);
  await sleep(200);
  const endless = outbound().filter((e) => e.stream === "endless").pop();
  ok("a 16 MB body is refused at the 4 MiB cap", r.status === 404, String(r.status));
  ok("…while STREAMING — it stops pulling at the cap instead of buffering 16 MB", endless && endless.cancelled && endless.pulled <= 66, JSON.stringify(endless));

  r = await get(`/api/token-icon?mint=${M.privDns}`);
  ok("an icon host that RESOLVES to 127.0.0.1 is refused", r.status === 404, String(r.status));
  ok("…and never contacted", !outbound().some((e) => e.host === "evil-private.test"));

  r = await get(`/api/token-icon?mint=${M.redir}`);
  ok("a public icon URL that 302s to a private address is refused", r.status === 404, String(r.status));
  ok("…and the private hop is never contacted", !outbound().some((e) => e.host === "10.0.0.5"));

  r = await get(`/api/token-icon?mint=${M.wrong}`);
  ok("a search with no exact mint match gives no icon (not another token's)", r.status === 404, String(r.status));

  r = await get(`/api/token-icon?mint=${M.poisonSvg}`);
  ok("a CACHED SVG from before the fix is never served", r.status !== 200 || isRaster(r.h.get("content-type")), `${r.status} ${r.h.get("content-type")}`);
  ok("…and the poisoned entry is purged from disk", !fs.existsSync(path.join(ICON_DIR, M.poisonSvg + ".img")) && !fs.existsSync(path.join(ICON_DIR, M.poisonSvg + ".json")));

  r = await get(`/api/token-icon?mint=${M.poisonRedir}`);
  ok("a CACHED durable redirect is never followed (no 302 to the phishing URL)", r.status !== 302 && !r.h.get("location"), `${r.status} ${r.h.get("location")}`);
  ok("…the icon is re-fetched under the new rules instead", r.status === 200 && r.h.get("content-type") === "image/png");
  const prMeta = (() => { try { return JSON.parse(fs.readFileSync(path.join(ICON_DIR, M.poisonRedir + ".json"), "utf8")); } catch (_) { return null; } })();
  ok("…and the stored redirect is gone", prMeta && !prMeta.redirect, JSON.stringify(prMeta));

  n = mark();
  r = await get(`/api/token-icon?mint=${M.ipfs}`);
  ok("a throttled ipfs gateway (429) falls back to the same CID on a fixed public gateway", r.status === 200 && r.h.get("content-type") === "image/png" && r.body.equals(TINY_PNG), `${r.status} ${r.h.get("content-type")}`);
  ok("…only the CID path moves, through the same safeFetch", since(n).some((e) => e.host === "gateway.pinata.cloud" && e.path === `/ipfs/${IPFS_CID}/logo.png` && e.redirect === "manual"));

  n = mark();
  r = await get(`/api/token-icon?mint=${M.ipfsSvg}`);
  ok("an SVG on an ipfs gateway is refused, with no second-gateway fetch for the same bytes", r.status === 404 && !since(n).some((e) => e.host === "dweb.link"), `${r.status}`);

  n = mark();
  r = await get(`/api/token-icon?mint=${M.legacy}`);
  ok("a legitimate PNG cached before the fix is still served from disk", r.status === 200 && r.h.get("content-type") === "image/png" && r.body.equals(TINY_PNG)
    && !since(n).some((e) => e.q === M.legacy || e.host === "cdn.icons.test"));

  console.log("\n/api/token-metadata/rebuild-json — the Arweave mirror\n");
  const ROSE_MINT = "RoSeiVjW5H48ucPAJh1LJGBBzPpqvsokfDGpgHXDtdF";
  let p;

  n = mark();
  p = await post("/api/token-metadata/rebuild-json", { mint: ROSE_MINT, sourceUrl: "https://meta.test/m-big-image.json", preferArweaveMirror: true });
  ok("preferArweaveMirror without the owner header is refused (403 mirror_owner_only)", p.status === 403 && p.j && p.j.error === "mirror_owner_only", `${p.status} ${JSON.stringify(p.j)}`);
  const touched = since(n).filter((e) => e.host === "meta.test" || e.upload || e.rpc === "getAccountInfo");
  ok("…before any RPC call, source fetch or upload", touched.length === 0, JSON.stringify(touched));

  n = mark();
  p = await post("/api/token-metadata/rebuild-json", { mint: ROSE_MINT, sourceUrl: "https://meta.test/m-big-image.json", preferArweaveMirror: true }, { owner: true });
  let ups = since(n).filter((e) => e.upload);
  const big150 = since(n).filter((e) => e.stream === "mirror-150k").pop();
  ok("owner mirror of a 150 KiB image: nothing over the free tier is uploaded", ups.every((e) => e.upload < 107520 + 2048), JSON.stringify(ups));
  ok("…the download stopped at the cap while streaming", big150 && big150.cancelled && big150.pulled <= 3, JSON.stringify(big150));
  ok("…and it fell back to the ipfs:// rewrite (C → A), honestly reported", p.j && p.j.ok && p.j.method === "ipfs-scheme" && (p.j.steps || []).some((s) => /larger than 107520/.test(s)), JSON.stringify(p.j && { m: p.j.method, s: p.j.steps }));

  n = mark();
  p = await post("/api/token-metadata/rebuild-json", { mint: ROSE_MINT, sourceUrl: "https://meta.test/m-declared-huge.json", preferArweaveMirror: true }, { owner: true });
  const huge = since(n).filter((e) => e.stream === "mirror-declared-huge").pop();
  ok("a 50 MB Content-Length is refused before the body is read", (!huge || huge.pulled <= 1) && !since(n).some((e) => e.upload && e.tag === "image/png"), JSON.stringify(huge));

  n = mark();
  p = await post("/api/token-metadata/rebuild-json", { mint: ROSE_MINT, sourceUrl: "https://meta.test/m-html-image.json", preferArweaveMirror: true }, { owner: true });
  ups = since(n).filter((e) => e.upload);
  ok("HTML labelled image/png is not mirrored (only the metadata JSON is uploaded)", p.j && p.j.method === "ipfs-scheme" && ups.length === 1 && ups[0].tag === "application/json", JSON.stringify({ m: p.j && p.j.method, ups }));

  n = mark();
  p = await post("/api/token-metadata/rebuild-json", { mint: ROSE_MINT, sourceUrl: "https://meta.test/m-notype-image.json", preferArweaveMirror: true }, { owner: true });
  ups = since(n).filter((e) => e.upload);
  ok("a PNG served with NO Content-Type is mirrored as image/png (sniffed, no image/jpeg default)",
    p.j && p.j.method === "arweave-mirror" && ups.some((e) => e.tag === "image/png") && !ups.some((e) => e.tag === "image/jpeg"), JSON.stringify({ m: p.j && p.j.method, ups }));

  n = mark();
  p = await post("/api/token-metadata/rebuild-json", { mint: ROSE_MINT, sourceUrl: "https://meta.test/m-oversize.json", imageOverride: "ipfs://QmOverride1" });
  ok("a caller-chosen source JSON over the cap is refused (source_json_too_large)", p.status === 400 && p.j && p.j.error === "source_json_too_large", `${p.status} ${JSON.stringify(p.j)}`);
  ok("…and nothing is uploaded", !since(n).some((e) => e.upload));

  console.log("\n/api/host-image — the owner's full-size upload still works\n");
  const bigFile = Buffer.concat([TINY_PNG, Buffer.alloc(200 * 1024, 7)]);
  n = mark();
  const hr = await fetch(BASE + "/api/host-image", { method: "POST", headers: { "content-type": "image/png", "x-premium-key": OWNER_KEY, "x-forwarded-for": "198.51.100.250" }, body: bigFile });
  const hj = await hr.json().catch(() => null);
  ups = since(n).filter((e) => e.upload);
  ok("a 200 KiB owner upload goes through (allowPaid on the owner-keyed path)", hj && hj.success === true && ups.some((e) => e.upload > 200 * 1024), JSON.stringify({ hj, ups }));
  const hr2 = await fetch(BASE + "/api/host-image", { method: "POST", headers: { "content-type": "image/png", "x-forwarded-for": "198.51.100.251" }, body: bigFile });
  ok("…and without the key it is still a 404", hr2.status === 404);

  console.log(failures ? `\n${failures} FAILED\n` : "\nall passed\n");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
