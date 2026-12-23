"use strict";
// The airdrop hand-off stash (server.js /api/airdrop-handoff) — its OWN store, never the shared
// kv blob.
//
// ⚠️ Security scan 2026-12-22, P1-006 / P1-007 (verified P1). The route is unauthenticated, and it
// used to keep every hand-off (≈100 KB each, 6 h) inside app-state.json, the single file that
// lib/kvstore.js re-serialises on EVERY kv.set and that holds the money journals. One IP at
// 30/min grew it ~3 MB a minute; within hours every durable write in the app stalled and then
// failed at V8's string limit. A hand-off only has to live long enough for the next page to read
// it, so it now lives here:
//  • one file per hand-off under <dir> (survives a redeploy and is shared by every process on the
//    volume); an in-memory map with the same rules when the directory is not writable;
//  • a hard per-entry size, a GLOBAL count and a GLOBAL byte cap — a write past either evicts the
//    OLDEST hand-offs (the one just written is the newest, so a real operator's hand-off, read
//    seconds later, survives a flood far better than under refuse-when-full, which would let a
//    stranger switch the feature off for six hours);
//  • expiry pruned on read, on write and on a timer — never only on write.
// Pure apart from the filesystem: scripts/sec-airdrop-handoff-test.cjs drives it on a temp dir.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { atomicWriteFileSync } = require("./atomic-write");

const ID_RE = /^ah_[0-9a-f]{10}$/;
const FILE_RE = /^(ah_[0-9a-f]{10})\.json$/;

function tokenEqual(a, b) {
  const x = Buffer.from(String(a || ""), "utf8"), y = Buffer.from(String(b || ""), "utf8");
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

function createHandoffStore({ dir, ttlMs, maxEntries, maxBytes, maxEntryBytes, now = () => Date.now() } = {}) {
  if (!(ttlMs > 0) || !(maxEntries > 0) || !(maxBytes > 0) || !(maxEntryBytes > 0)) throw new Error("createHandoffStore needs ttlMs, maxEntries, maxBytes and maxEntryBytes");
  if (maxEntryBytes > maxBytes) throw new Error("maxEntryBytes cannot exceed maxBytes");
  let disk = false;
  if (dir) {
    try { fs.mkdirSync(dir, { recursive: true }); fs.accessSync(dir, fs.constants.W_OK); disk = true; }
    catch (e) { console.warn(`[airdrop-handoff] ${dir} not writable (${e.message}) — hand-offs are in-memory only`); }
  }
  const mem = new Map();   // id -> { json, createdAt, bytes }   (memory mode only)
  const fileOf = (id) => path.join(dir, id + ".json");

  // Every stored hand-off: { id, createdAt, bytes }. On disk the file's mtime IS its createdAt
  // (written once, set explicitly for imported ones), so listing needs no reads.
  function list() {
    if (!disk) return [...mem.entries()].map(([id, e]) => ({ id, createdAt: e.createdAt, bytes: e.bytes }));
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return []; }
    const out = [];
    const t = now();
    for (const n of names) {
      const m = FILE_RE.exec(n);
      if (!m) {
        // A crash between atomicWriteFileSync's write and rename leaves "<id>.json.tmp" behind.
        if (n.endsWith(".tmp")) { try { const st = fs.statSync(path.join(dir, n)); if (t - st.mtimeMs > 60000) fs.unlinkSync(path.join(dir, n)); } catch (_) {} }
        continue;
      }
      try { const st = fs.statSync(path.join(dir, n)); out.push({ id: m[1], createdAt: st.mtimeMs, bytes: st.size }); } catch (_) {}
    }
    return out;
  }
  function remove(id) {
    if (!disk) return mem.delete(id);
    try { fs.unlinkSync(fileOf(id)); return true; } catch (_) { return false; }
  }

  // Drop the expired, then the oldest until both global caps hold. `keep` (the hand-off just
  // written) is never the one evicted — it is the newest, but two writes in one millisecond tie.
  // Returns what is left.
  function prune(keep) {
    const t = now();
    let entries = list();
    let removed = 0;
    for (const e of entries) if (t - e.createdAt > ttlMs) { remove(e.id); removed++; }
    entries = entries.filter((e) => t - e.createdAt <= ttlMs).sort((a, b) => (a.id === keep) - (b.id === keep) || a.createdAt - b.createdAt);
    let bytes = entries.reduce((s, e) => s + e.bytes, 0);
    while (entries.length && (entries.length > maxEntries || bytes > maxBytes)) {
      const e = entries.shift();
      remove(e.id); removed++; bytes -= e.bytes;
    }
    return { removed, count: entries.length, bytes };
  }

  function write(id, record) {
    const json = JSON.stringify(record);
    const bytes = Buffer.byteLength(json, "utf8");
    if (!disk) { mem.set(id, { json, createdAt: record.createdAt, bytes }); return; }
    atomicWriteFileSync(fileOf(id), json);
    const sec = record.createdAt / 1000;
    try { fs.utimesSync(fileOf(id), sec, sec); } catch (_) {}
  }
  function exists(id) { return disk ? fs.existsSync(fileOf(id)) : mem.has(id); }

  // Store one hand-off. -> { ok:true, id, t } | { ok:false, status, error }
  function put(payload) {
    const createdAt = now();
    let id;
    for (let i = 0; i < 5; i++) { id = "ah_" + crypto.randomBytes(5).toString("hex"); if (!exists(id)) break; id = null; }
    if (!id) return { ok: false, status: 503, error: "could not allocate a hand-off id — try again" };
    const t = crypto.randomBytes(12).toString("hex");
    const record = { t, createdAt, payload };
    const bytes = Buffer.byteLength(JSON.stringify(record), "utf8");
    if (bytes > maxEntryBytes) return { ok: false, status: 413, error: "that list is too large for a hand-off" };
    try { write(id, record); }
    catch (e) { return { ok: false, status: 503, error: "the hand-off could not be stored — try again" }; }
    prune(id);
    return { ok: true, id, t };
  }

  // Read one. -> { ok:true, payload } | { ok:false, error:"expired"|"not_found" }
  function get(id, t) {
    id = String(id || "");
    if (!ID_RE.test(id) || !t) return { ok: false, error: "not_found" };
    let rec = null;
    try {
      if (disk) rec = JSON.parse(fs.readFileSync(fileOf(id), "utf8"));
      else { const e = mem.get(id); rec = e ? JSON.parse(e.json) : null; }
    } catch (_) { rec = null; }
    if (!rec || !tokenEqual(rec.t, t)) return { ok: false, error: "not_found" };
    if (now() - Number(rec.createdAt || 0) > ttlMs) { remove(id); return { ok: false, error: "expired" }; }
    return { ok: true, payload: rec.payload || {} };
  }

  // One-time move of hand-offs written by the old kv-backed route, so a link minted just before a
  // deploy still opens. Unexpired, well-formed entries only, newest kept when over the caps.
  function importLegacy(all) {
    let moved = 0;
    const t0 = now();
    for (const [id, h] of Object.entries(all && typeof all === "object" ? all : {})) {
      if (!ID_RE.test(id) || !h || typeof h.t !== "string" || !h.payload || typeof h.payload !== "object") continue;
      const createdAt = Number(h.createdAt);
      if (!Number.isFinite(createdAt) || t0 - createdAt > ttlMs || exists(id)) continue;
      const record = { t: h.t, createdAt, payload: h.payload };
      if (Buffer.byteLength(JSON.stringify(record), "utf8") > maxEntryBytes) continue;
      try { write(id, record); moved++; } catch (_) {}
    }
    prune(null);
    return moved;
  }

  function start(intervalMs) {
    const h = setInterval(() => { try { prune(null); } catch (_) {} }, intervalMs || 10 * 60 * 1000);
    if (h && typeof h.unref === "function") h.unref();
    return h;
  }

  return { put, get, prune, importLegacy, start, stats: () => { const l = list(); return { disk, count: l.length, bytes: l.reduce((s, e) => s + e.bytes, 0) }; } };
}

module.exports = { createHandoffStore, ID_RE };
