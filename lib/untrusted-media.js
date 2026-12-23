"use strict";
// Bytes a stranger chose, read and typed safely.
//
// Two server paths read a body from a URL a token creator controls: the token-logo proxy
// (/api/token-icon) and the Arweave mirror in /api/token-metadata/rebuild-json (plus its source
// JSON). Both used to trust the upstream Content-Type and to buffer the WHOLE body with
// arrayBuffer() before looking at its size. That made the logo proxy a stored-XSS door (an SVG the
// creator labelled image/svg+xml was cached and served back from our own origin) and made both a
// memory lever bounded only by a timeout. Security scan 2026-12-22: P1-018, P1-028, P1-029.
//
//   sniffRaster(buf)           { ext, type } decided by MAGIC BYTES — png, jpeg, gif, webp, avif —
//                              or null. The upstream Content-Type is never consulted, and SVG (text,
//                              and a script container) is never a raster.
//   readBodyCapped(res, max)   a Buffer of the response body. An over-cap Content-Length is refused
//                              before a byte is read, and the stream is cancelled the moment the
//                              running count passes the cap — never arrayBuffer() on an unknown size.
//   readJsonCapped(res, max)   the same, decoded as UTF-8 (BOM stripped, like Response.json()) and parsed.
//   rasterDimensions(buf, ext) { width, height } read from the header, or null. The decode-bomb
//                              pre-check: a 300 KB PNG can declare 30000x30000 pixels.
//   downscaleRaster(buf, opts) a small WebP of a big raster, decoded one at a time.

const RASTER_TYPES = Object.freeze({
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
});

function ascii(buf, start, end) {
  return buf.subarray(start, end).toString("latin1");
}

function sniffRaster(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const kind = (ext) => ({ ext, type: RASTER_TYPES[ext] });
  if (buf[0] === 0x89 && ascii(buf, 1, 8) === "PNG\r\n\x1a\n") return kind("png");
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return kind("jpeg");
  const head6 = ascii(buf, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return kind("gif");
  if (ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WEBP") return kind("webp");
  // ISO-BMFF: [size]["ftyp"][major brand][minor version][compatible brands...]
  if (ascii(buf, 4, 8) === "ftyp") {
    const isAvif = (b) => b === "avif" || b === "avis";
    if (isAvif(ascii(buf, 8, 12))) return kind("avif");
    const boxEnd = Math.min(buf.readUInt32BE(0), buf.length, 256);
    for (let o = 16; o + 4 <= boxEnd; o += 4) if (isAvif(ascii(buf, o, o + 4))) return kind("avif");
  }
  return null;
}

function bodyTooLarge(max) {
  const e = new Error(`response body is larger than ${max} bytes`);
  e.code = "body_too_large";
  return e;
}

async function readBodyCapped(res, maxBytes) {
  const max = Number(maxBytes);
  if (!Number.isFinite(max) || max < 0) throw new Error("readBodyCapped needs a byte cap");
  const declared = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("content-length") : null;
  if (declared != null && declared !== "" && Number(declared) > max) {
    try { if (res.body) await res.body.cancel(); } catch (_) {}
    throw bodyTooLarge(max);
  }
  if (!res || !res.body) return Buffer.alloc(0);
  // Content-Length can lie, be absent, or describe the COMPRESSED size — the running count over the
  // decoded bytes is the real bound.
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      try { await reader.cancel(); } catch (_) {}
      throw bodyTooLarge(max);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

async function readJsonCapped(res, maxBytes) {
  const buf = await readBodyCapped(res, maxBytes);
  return JSON.parse(new TextDecoder("utf-8").decode(buf));
}

function rasterDimensions(buf, ext) {
  try {
    if (!Buffer.isBuffer(buf)) return null;
    if (ext === "png") {
      if (buf.length < 24 || ascii(buf, 12, 16) !== "IHDR") return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (ext === "gif") {
      if (buf.length < 10) return null;
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    if (ext === "webp") {
      if (buf.length < 30) return null;
      const chunk = ascii(buf, 12, 16);
      if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (chunk === "VP8L") {
        if (buf[20] !== 0x2f) return null;
        const b1 = buf[22], b2 = buf[23], b3 = buf[24];
        return { width: 1 + (((b1 & 0x3f) << 8) | buf[21]), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
      }
      if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      return null;
    }
    if (ext === "jpeg") {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const m = buf[i + 1];
        if (m === 0xff) { i += 1; continue; }                          // fill byte
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }  // no length
        if (m === 0xda || m === 0xd9) return null;                     // scan data / end before any frame header
        const len = buf.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        }
        if (len < 2) return null;
        i += 2 + len;
      }
      return null;
    }
    return null;   // avif: no cheap header read here, so it is never handed to the decoder
  } catch (_) { return null; }
}

// Re-encoding a big logo means decoding a stranger's image. It runs only on bytes that sniffed as a
// raster whose header dimensions are known and bounded (never SVG, which the canvas library would
// happily render), one decode at a time, with a short queue — a burst of big icons gets "busy",
// not a heap of concurrent full-size bitmaps.
const ENCODE_MAX_PENDING = 4;
let _encodeChain = Promise.resolve();
let _encodePending = 0;

function encodeError(code, msg) {
  const e = new Error(msg || code);
  e.code = code;
  return e;
}

async function downscaleRaster(buf, opts = {}) {
  const maxShort = opts.maxShort || 256;          // shortest side after scaling
  const maxLong = opts.maxLong || 512;            // longest side after scaling
  const maxPixels = opts.maxPixels || 4096 * 4096;
  const quality = opts.quality || 85;
  const kind = sniffRaster(buf);
  if (!kind) throw encodeError("not_raster", "not a png/jpeg/gif/webp/avif image");
  const dim = rasterDimensions(buf, kind.ext);
  if (!dim || !(dim.width > 0) || !(dim.height > 0)) throw encodeError("unknown_dimensions", `cannot read the ${kind.ext} dimensions`);
  if (dim.width * dim.height > maxPixels) throw encodeError("too_many_pixels", `${dim.width}x${dim.height} is over the ${maxPixels}-pixel decode limit`);
  if (_encodePending >= ENCODE_MAX_PENDING) throw encodeError("busy", "too many images waiting to be re-encoded");
  _encodePending++;
  const run = _encodeChain.then(async () => {
    const { createCanvas, loadImage } = require("@napi-rs/canvas");
    const img = await loadImage(buf);
    const w = img.width, h = img.height;
    if (!(w > 0) || !(h > 0) || w * h > maxPixels) throw encodeError("too_many_pixels", `decoded ${w}x${h}`);
    const sc = Math.min(1, maxShort / Math.min(w, h), maxLong / Math.max(w, h));
    const ow = Math.max(1, Math.round(w * sc)), oh = Math.max(1, Math.round(h * sc));
    const canvas = createCanvas(ow, oh);
    canvas.getContext("2d").drawImage(img, 0, 0, ow, oh);
    return Buffer.from(await canvas.encode("webp", quality));
  });
  _encodeChain = run.catch(() => {});
  try { return await run; } finally { _encodePending--; }
}

module.exports = { RASTER_TYPES, sniffRaster, readBodyCapped, readJsonCapped, rasterDimensions, downscaleRaster, ENCODE_MAX_PENDING };
