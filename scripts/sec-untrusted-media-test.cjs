#!/usr/bin/env node
"use strict";
// Security scan 2026-12-22 — G16 (P1-018 / P1-028) and G20 (P1-029), the pure half.
//
// lib/untrusted-media.js is what the token-logo proxy and the Arweave mirror now use to read a
// stranger's bytes: the type comes from MAGIC BYTES (never the upstream Content-Type, so an SVG is
// never a raster), the body is read with a running byte cap (never arrayBuffer() on an unknown
// size), and a big logo is downscaled only after a header dimension check. hatchery.js
// uploadBytesToArweave is the choke point for byte uploads, so the free-tier cap lives there with an
// explicit owner-only allowPaid opt-in that only /api/host-image passes.
//
// Offline: no network, no keys (a throwaway signer is generated here), fetch is stubbed.
const fs = require("fs");
const os = require("os");
const path = require("path");

// hatchery.js pulls in the kv store, which reads DATA_DIR (default /data) — never a real volume here.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-untrusted-media-"));
process.env.DATA_DIR = DIR;
process.on("exit", () => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} });

let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };
const ROOT = path.join(__dirname, "..");

let M;
try { M = require(path.join(ROOT, "lib", "untrusted-media.js")); }
catch (e) { console.log("  ✗ lib/untrusted-media.js loads\n      " + e.message); process.exit(1); }

// A stream that hands out `chunks` chunks of `size` bytes (the first starting with `head`) and
// counts how many it was asked for — the proof that a capped read STOPS pulling.
function countingResponse({ chunks, size, head = Buffer.alloc(0), headers = {} }) {
  const stat = { pulled: 0, cancelled: false };
  let i = 0;
  const body = new ReadableStream({
    pull(ctrl) {
      if (i >= chunks) { ctrl.close(); return; }
      stat.pulled++;
      const b = Buffer.alloc(size, 0x41);
      if (i === 0) head.copy(b, 0);
      i++;
      ctrl.enqueue(new Uint8Array(b));
    },
    cancel() { stat.cancelled = true; },
  }, { highWaterMark: 0 });
  return { res: new Response(body, { headers }), stat };
}

(async () => {
  const { createCanvas } = require("@napi-rs/canvas");
  const draw = (w, h) => { const c = createCanvas(w, h); const g = c.getContext("2d"); g.fillStyle = "#f5b301"; g.fillRect(0, 0, w, h); g.fillStyle = "#222"; g.fillRect(w / 4, h / 4, w / 2, h / 2); return c; };
  const png = draw(40, 30).toBuffer("image/png");
  const jpeg = draw(64, 48).toBuffer("image/jpeg");
  const webp = Buffer.from(await draw(50, 20).encode("webp", 80));
  const webpLossless = Buffer.from(await draw(33, 17).encode("webp", 100));
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const avif = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypavif"), Buffer.alloc(4), Buffer.from("avifmif1miaf"), Buffer.alloc(16)]);
  const avifCompat = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmif1"), Buffer.alloc(4), Buffer.from("mif1avif"), Buffer.alloc(16)]);
  const svg = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>');
  const html = Buffer.from("<!doctype html><html><script>alert(1)</script></html>");

  console.log("\nsniffRaster: the bytes decide, never the label\n");
  ok("png", (M.sniffRaster(png) || {}).type === "image/png");
  ok("jpeg", (M.sniffRaster(jpeg) || {}).type === "image/jpeg");
  ok("webp", (M.sniffRaster(webp) || {}).type === "image/webp");
  ok("gif", (M.sniffRaster(gif) || {}).type === "image/gif");
  ok("avif (major brand)", (M.sniffRaster(avif) || {}).type === "image/avif");
  ok("avif (compatible brand)", (M.sniffRaster(avifCompat) || {}).type === "image/avif");
  ok("svg is never a raster", M.sniffRaster(svg) === null);
  ok("html is never a raster", M.sniffRaster(html) === null);
  ok("svg starting with whitespace is never a raster", M.sniffRaster(Buffer.concat([Buffer.from("\n\n  "), svg])) === null);
  ok("a truncated PNG signature is refused", M.sniffRaster(png.subarray(0, 8)) === null);
  ok("non-buffers are refused", M.sniffRaster("‰PNG\r\n\x1a\n........") === null && M.sniffRaster(null) === null);
  ok("ext matches the served filename", (M.sniffRaster(jpeg) || {}).ext === "jpeg" && (M.sniffRaster(png) || {}).ext === "png");

  console.log("\nrasterDimensions: header read, the decode-bomb pre-check\n");
  const d = (b, e) => JSON.stringify(M.rasterDimensions(b, e));
  ok("png 40x30", d(png, "png") === '{"width":40,"height":30}', d(png, "png"));
  ok("jpeg 64x48", d(jpeg, "jpeg") === '{"width":64,"height":48}', d(jpeg, "jpeg"));
  ok("webp 50x20", d(webp, "webp") === '{"width":50,"height":20}', d(webp, "webp"));
  ok("webp (q100) 33x17", d(webpLossless, "webp") === '{"width":33,"height":17}', d(webpLossless, "webp"));
  ok("gif 1x1", d(gif, "gif") === '{"width":1,"height":1}', d(gif, "gif"));
  ok("avif is not read (so it is never decoded)", M.rasterDimensions(avif, "avif") === null);
  ok("garbage jpeg is null, not a throw", M.rasterDimensions(Buffer.from([0xff, 0xd8, 0xff, 0x00, 1, 2, 3, 4, 5, 6, 7, 8]), "jpeg") === null);

  console.log("\nreadBodyCapped: refuse up front, abort mid-stream\n");
  {
    const { res, stat } = countingResponse({ chunks: 4, size: 1000 });
    const buf = await M.readBodyCapped(res, 5000);
    ok("under the cap: every byte, exactly", buf.length === 4000 && stat.pulled === 4);
  }
  {
    const { res, stat } = countingResponse({ chunks: 1000, size: 65536 });   // 64 MB if read to the end
    let err = null;
    try { await M.readBodyCapped(res, 107520); } catch (e) { err = e; }
    ok("over the cap with no Content-Length: throws body_too_large", err && err.code === "body_too_large", err && err.message);
    ok("…and stops pulling right after the cap (no 64 MB buffered)", stat.pulled <= 3 && stat.cancelled, `pulled ${stat.pulled}, cancelled ${stat.cancelled}`);
  }
  {
    const { res, stat } = countingResponse({ chunks: 1000, size: 65536, headers: { "content-length": String(50 * 1024 * 1024) } });
    let err = null;
    try { await M.readBodyCapped(res, 107520); } catch (e) { err = e; }
    ok("an over-cap Content-Length is refused before a byte is read", err && err.code === "body_too_large" && stat.pulled <= 1, `pulled ${stat.pulled}`);
  }
  {
    const { res, stat } = countingResponse({ chunks: 1000, size: 65536, headers: { "content-length": "10" } });
    let err = null;
    try { await M.readBodyCapped(res, 107520); } catch (e) { err = e; }
    ok("a LYING small Content-Length does not lift the cap", err && err.code === "body_too_large" && stat.pulled <= 3, `pulled ${stat.pulled}`);
  }
  {
    let err = null;
    try { await M.readBodyCapped(new Response("x"), undefined); } catch (e) { err = e; }
    ok("no cap given is a programming error, not an unbounded read", !!err);
  }

  console.log("\nreadJsonCapped\n");
  {
    const j = await M.readJsonCapped(new Response("\ufeff" + JSON.stringify({ name: "ROSE", image: "ipfs://x" })), 1000);
    ok("parses (BOM stripped like Response.json())", j && j.name === "ROSE");
    let err = null;
    try { await M.readJsonCapped(new Response(JSON.stringify({ pad: "x".repeat(5000) })), 1000); } catch (e) { err = e; }
    ok("over the cap: body_too_large before JSON.parse", err && err.code === "body_too_large");
  }

  console.log("\ndownscaleRaster: big logo → small WebP, never SVG, never a bomb\n");
  {
    const big = draw(1536, 1024).toBuffer("image/png");
    const out = await M.downscaleRaster(big);
    const k = M.sniffRaster(out);
    const dim = k && M.rasterDimensions(out, k.ext);
    ok("1536x1024 PNG → WebP", k && k.type === "image/webp", k && k.type);
    ok("…shortest side ≤ 256, longest ≤ 512", dim && Math.min(dim.width, dim.height) <= 256 && Math.max(dim.width, dim.height) <= 512, JSON.stringify(dim));
    ok("…and small enough to cache", out.length < 524288, String(out.length));
  }
  {
    let err = null;
    try { await M.downscaleRaster(svg); } catch (e) { err = e; }
    ok("SVG is refused before the decoder (the canvas lib WOULD render it)", err && err.code === "not_raster");
  }
  {
    // A valid-looking PNG header that declares 30000x30000 — 3.6 GB of RGBA if decoded.
    const bomb = Buffer.from(png);
    bomb.writeUInt32BE(30000, 16); bomb.writeUInt32BE(30000, 20);
    let err = null;
    try { await M.downscaleRaster(bomb); } catch (e) { err = e; }
    ok("a decode bomb is refused from the header", err && err.code === "too_many_pixels", err && err.message);
  }
  {
    let err = null;
    try { await M.downscaleRaster(avif); } catch (e) { err = e; }
    ok("unknown dimensions (avif) are refused, not decoded", err && err.code === "unknown_dimensions");
  }
  {
    const mid = draw(900, 600).toBuffer("image/png");
    const runs = [];
    for (let i = 0; i < M.ENCODE_MAX_PENDING + 2; i++) runs.push(M.downscaleRaster(mid).then(() => "ok", (e) => e.code));
    const got = await Promise.all(runs);
    ok(`one decode at a time with a queue of ${M.ENCODE_MAX_PENDING}: the overflow is "busy"`,
      got.filter((x) => x === "ok").length === M.ENCODE_MAX_PENDING && got.filter((x) => x === "busy").length === 2, got.join(","));
  }

  console.log("\nhatchery: the free-tier cap is in uploadBytesToArweave, allowPaid is owner-only\n");
  {
    const { Keypair } = require("@solana/web3.js");
    const { base58Encode } = require(path.join(ROOT, "lib", "solana-addr.js"));
    process.env.HATCHERY_TURBO_KEY = base58Encode(Keypair.generate().secretKey);   // throwaway signer
    const uploads = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url) === "https://upload.ardrive.io/tx") {
        uploads.push(Buffer.from(init.body).length);
        return new Response(JSON.stringify({ id: "FAKE_TX_" + uploads.length }), { headers: { "content-type": "application/json" } });
      }
      throw new TypeError("fetch failed (offline test)");
    };
    try {
      const H = require(path.join(ROOT, "hatchery.js"));
      ok("ARWEAVE_FREE_MAX_BYTES is Turbo's 107,520", H.ARWEAVE_FREE_MAX_BYTES === 107520);
      const over = Buffer.concat([png, Buffer.alloc(150 * 1024)]);
      let err = null;
      try { await H.uploadBytesToArweave(over, "image/png"); } catch (e) { err = e; }
      ok("uploadBytesToArweave: 150 KiB without allowPaid throws…", !!err && /free upload limit/.test(err.message), err && err.message);
      ok("…before anything is signed or sent", uploads.length === 0, `uploads: ${uploads.length}`);
      err = null;
      try { await H.uploadBytesToArweave(over, "image/png", { allowPaid: "yes" }); } catch (e) { err = e; }
      ok("allowPaid must be literally true (a truthy string from a body is not)", !!err && uploads.length === 0);
      const atCap = Buffer.concat([png, Buffer.alloc(107520 - png.length)]);
      const u1 = await H.uploadBytesToArweave(atCap, "image/png");
      ok("exactly at the cap uploads", /^https:\/\/arweave\.net\/FAKE_TX_/.test(u1) && uploads.length === 1);
      err = null;
      try { await H.uploadPublicFile(over, "image/png"); } catch (e) { err = e; }
      ok("uploadPublicFile is held to the same cap by default", !!err && uploads.length === 1);
      const pub = await H.uploadPublicFile(over, "image/png", { allowPaid: true });
      ok("uploadPublicFile with allowPaid:true uploads full size (the /host-image path)", pub && pub.txid === "FAKE_TX_2" && uploads[1] > 150 * 1024, JSON.stringify(pub));
    } finally {
      globalThis.fetch = realFetch;
    }
    // Only the owner-keyed /api/host-image passes allowPaid. A second caller is a regression.
    const srv = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
    const hits = srv.split("\n").filter((l) => /allowPaid\s*:\s*true/.test(l) && !/^\s*\/\//.test(l));
    ok("server.js passes allowPaid:true exactly once…", hits.length === 1, hits.join(" | "));
    const hostImage = srv.slice(srv.indexOf('app.post("/api/host-image"'), srv.indexOf('app.get("/host-image"'));
    ok("…inside /api/host-image, after its PREMIUM_ACCESS_KEY check",
      /secretEqual\(provided, process\.env\.PREMIUM_ACCESS_KEY/.test(hostImage) && /uploadPublicFile\(buf, ct, \{ allowPaid: true \}\)/.test(hostImage)
      && hostImage.indexOf("secretEqual(") < hostImage.indexOf("allowPaid"));
  }

  console.log(failures ? `\n${failures} FAILED\n` : "\nall passed\n");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
