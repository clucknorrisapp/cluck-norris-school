#!/usr/bin/env node
"use strict";
// A credential's coursework is SELF-REPORTED by the learner's browser at claim time. The diploma
// NFT metadata, the public transcript feed and the diploma image must never show more than the
// real course: a hand-made claim once produced "the full 500-lesson curriculum" (2026-12-23
// review). They must also never stamp TODAY's total on an older graduate who finished a smaller
// course. This seeds three records and reads every public view of them.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { createHash } = require("crypto");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.DIPLOMA_TEST_PORT || 3249);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log("  ✓ " + name);
  else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); }
};
const slugFor = (w) => "clkn-" + createHash("sha256").update("transcript:" + w).digest("hex").slice(0, 10);
const LIVE = require("../lib/curriculum").counts();

const now = new Date().toISOString();
function rec(wallet, belts) {
  return { wallet, slug: slugFor(wallet), createdAt: now, updatedAt: now, diploma: null,
    graduation: { completed: true, at: now }, holder: null, ownership: null,
    coursework: { belts, incubator: { count: 900, total: 900 }, lpLab: { count: 3, total: 15 } } };
}
const W = {
  forged: "Forged1111111111111111111111111111111111111",
  old: "OldGrad111111111111111111111111111111111111",
  partial: "Partial111111111111111111111111111111111111",
};
const store = {
  [W.forged]: rec(W.forged, { count: 500, total: 500 }),
  [W.old]: rec(W.old, { count: 12, total: 12 }),
  [W.partial]: rec(W.partial, { count: 14, total: LIVE.lessons }),
};

(async () => {
  console.log(`\nDiploma and transcript counts are capped at the real course (live: ${LIVE.lessons} lessons)\n`);
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "diploma-cap-"));
  fs.writeFileSync(path.join(DIR, "credentials.json"), JSON.stringify(store));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "",
    HELIUS_API_KEY: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9" };
  const srv = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: "ignore" });
  const stop = () => { try { srv.kill("SIGKILL"); } catch (_) {} try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  try {
    let up = false;
    for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(BASE + "/healthz")).ok; } catch (_) {} if (!up) await sleep(500); }
    if (!up) throw new Error("server did not come up on " + PORT);
    const meta = async (w) => (await fetch(`${BASE}/api/diploma-metadata/${slugFor(w)}`)).json();
    const cred = async (w) => (await (await fetch(`${BASE}/api/credential/${slugFor(w)}`)).json()).transcript;
    const attr = (m, t) => ((m.attributes || []).find((a) => a.trait_type === t) || {}).value;

    const f = await meta(W.forged);
    ok("a forged 500/500 record never reaches the diploma metadata", !/500/.test(JSON.stringify(f)), JSON.stringify(f).slice(0, 300));
    ok(`…it is capped at the real course (${LIVE.lessons} / ${LIVE.lessons})`, attr(f, "Curriculum") === `${LIVE.lessons} / ${LIVE.lessons} lessons`, attr(f, "Curriculum"));
    const fc = await cred(W.forged);
    ok("the public transcript feed caps the belt course too", fc.coursework && fc.coursework.belts.count === LIVE.lessons && fc.coursework.belts.total === LIVE.lessons, JSON.stringify(fc.coursework));
    ok(`…and the Incubator (900 → ${LIVE.incubator})`, fc.coursework && fc.coursework.incubator.total === LIVE.incubator && fc.coursework.incubator.count === LIVE.incubator, JSON.stringify(fc.coursework));
    ok("…and leaves an honest LP Lab figure alone (3 / 15)", fc.coursework && fc.coursework.lpLab.count === 3 && fc.coursework.lpLab.total === 15, JSON.stringify(fc.coursework));

    const o = await meta(W.old);
    ok("an older graduate keeps the course they finished (12 / 12), not today's total", attr(o, "Curriculum") === "12 / 12 lessons" && /full 12-lesson curriculum/.test(o.description), attr(o, "Curriculum") + " | " + o.description);

    const p = await meta(W.partial);
    ok(`a graduate who passed 14 of ${LIVE.lessons} is not told they finished everything`, attr(p, "Curriculum") === `14 / ${LIVE.lessons} lessons` && /completing 14 lessons/.test(p.description), attr(p, "Curriculum") + " | " + p.description);

    const card = await fetch(`${BASE}/api/credential-card?slug=${slugFor(W.forged)}`);
    ok("the diploma image still renders for a capped record", card.status === 200 || card.status === 503, "status " + card.status);
  } finally { stop(); }
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
