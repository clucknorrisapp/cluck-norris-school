#!/usr/bin/env node
"use strict";
// A credential's coursework is SELF-REPORTED by the learner's browser at claim time, and so are the
// store certificate's LP Lab / Incubator counts. The diploma NFT metadata, the public transcript
// feed, the diploma image and the certificate pages must never show more than the real course (a
// hand-made claim once produced "the full 500-lesson curriculum", 2026-12-23 review), never say
// "full" / "all lessons" unless the record shows count === total, never restate an older
// graduate's diploma against TODAY's total or graduation bar, and publish no number at all when the
// live course size cannot be read. The diploma image is checked by recording every string it draws.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { createHash } = require("crypto");

const ROOT = process.env.DIPLOMA_TEST_ROOT || path.join(__dirname, "..");
const PORT = Number(process.env.DIPLOMA_TEST_PORT || 3249);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, detail) => {
  if (cond) console.log("  ✓ " + name);
  else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); }
};
const slugFor = (w) => "clkn-" + createHash("sha256").update("transcript:" + w).digest("hex").slice(0, 10);
const LIVE = require(path.join(ROOT, "lib", "curriculum")).counts();
const ALL = LIVE.lessons + LIVE.incubator + LIVE.lp;

const now = new Date().toISOString();
function rec(wallet, coursework) {
  return { wallet, slug: slugFor(wallet), createdAt: now, updatedAt: now, diploma: null,
    graduation: { completed: true, at: now }, holder: null, ownership: null, coursework };
}
const cw = (belts) => ({ belts, incubator: { count: 900, total: 900 }, lpLab: { count: 3, total: 15 } });
const W = {
  forged: "Forged1111111111111111111111111111111111111",
  old: "OldGrad111111111111111111111111111111111111",
  partial: "Partial111111111111111111111111111111111111",
  none: "NoCw111111111111111111111111111111111111111",
  noTotal: "NoTotaL1111111111111111111111111111111111111",
  few: "Few1111111111111111111111111111111111111111",
};
const store = {
  [W.forged]: rec(W.forged, cw({ count: 500, total: 500 })),
  [W.old]: rec(W.old, cw({ count: 12, total: 12 })),
  [W.partial]: rec(W.partial, cw({ count: 14, total: LIVE.lessons })),
  [W.none]: rec(W.none, null),
  [W.noTotal]: rec(W.noTotal, cw({ count: 12, total: 0 })),
  [W.few]: rec(W.few, cw({ count: 3, total: LIVE.lessons })),
};
// Certificates stored before the cap existed: left as they are on disk, capped when shown.
const oldCerts = {
  CAAAAAAAAAA: { id: "CAAAAAAAAAA", issuedAt: Date.now(), lessons: 0, coursework: { lpLab: 200, incubator: 200 }, sidHash: "x" },
  CBBBBBBBBBB: { id: "CBBBBBBBBBB", issuedAt: Date.now(), lessons: 14, coursework: { lpLab: 0, incubator: 0 }, sidHash: "y" },
  CCCCCCCCCCC: { id: "CCCCCCCCCCC", issuedAt: Date.now(), lessons: 999, coursework: { lpLab: 0, incubator: 0 }, sidHash: "z" },
};

// Preloads, written into the test's temp dir and passed to the server with -r.
const SPY = `"use strict";
const fs = require("fs");
const canvas = require(require.resolve("@napi-rs/canvas", { paths: [${JSON.stringify(ROOT)}] }));
const proto = Object.getPrototypeOf(canvas.createCanvas(1, 1).getContext("2d"));
const fill = proto.fillText;
proto.fillText = function (text, ...rest) {
  fs.appendFileSync(process.env.DIPLOMA_DRAW_LOG, JSON.stringify(String(text)) + "\\n");
  return fill.call(this, text, ...rest);
};
`;
const NO_COUNTS = `"use strict";
require(${JSON.stringify(path.join(ROOT, "lib", "curriculum.js"))}).counts = () => ({ lessons: null, incubator: null, lp: null });
`;

async function withServer({ kv = {}, preloads = [], env: extra = {} }, run) {
  const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "diploma-cap-"));
  fs.writeFileSync(path.join(DIR, "credentials.json"), JSON.stringify(store));
  fs.writeFileSync(path.join(DIR, "app-state.json"), JSON.stringify({ storeCertificates: oldCerts, ...kv }));
  const drawLog = path.join(DIR, "draws.log");
  const args = [];
  [SPY, ...preloads].forEach((src, i) => { const f = path.join(DIR, `preload-${i}.js`); fs.writeFileSync(f, src); args.push("-r", f); });
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, DIPLOMA_DRAW_LOG: drawLog, TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "",
    HELIUS_API_KEY: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9", ...extra };
  const srv = spawn(process.execPath, [...args, "server.js"], { cwd: ROOT, env, stdio: "ignore" });
  let exited = false; srv.on("exit", () => { exited = true; });
  try {
    let up = false;
    for (let i = 0; i < 80 && !up && !exited; i++) { try { up = (await fetch(BASE + "/healthz")).ok; } catch (_) {} if (!up) await sleep(500); }
    if (!up || exited) throw new Error("server did not come up on " + PORT);
    const api = {
      meta: async (w) => (await fetch(`${BASE}/api/diploma-metadata/${slugFor(w)}`)).json(),
      cred: async (w) => (await (await fetch(`${BASE}/api/credential/${slugFor(w)}`)).json()).transcript,
      // The CURRICULUM row the image actually drew: label, value, tag (null when no tag).
      card: async (w) => {
        fs.writeFileSync(drawLog, "");
        const r = await fetch(`${BASE}/api/credential-card?slug=${slugFor(w)}`);
        const drawn = fs.readFileSync(drawLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
        const i = drawn.findIndex((s) => /CURRICULUM$/.test(s) && s.length < 20);
        const tag = i < 0 || /^clucknorris\.app/.test(drawn[i + 2]) || drawn[i + 2] === "STATUS" ? null : drawn[i + 2];
        return { status: r.status, row: i < 0 ? "no curriculum row" : JSON.stringify([drawn[i], drawn[i + 1], tag]) };
      },
      cert: async (id) => ({ json: await (await fetch(`${BASE}/api/certificate/${id}`)).json(),
        text: (await (await fetch(`${BASE}/certificate/${id}`)).text()).replace(/<style>[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") }),
      issue: async (sid, coursework) => (await (await fetch(`${BASE}/api/claim/certificate`, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid, coursework }) })).json()).certificate,
      stored: () => JSON.parse(fs.readFileSync(path.join(DIR, "app-state.json"), "utf8")).storeCertificates,
    };
    await run(api);
  } finally {
    try { srv.kill("SIGKILL"); } catch (_) {}
    try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {}
  }
}

const attr = (m, t) => ((m.attributes || []).find((a) => a.trait_type === t) || {}).value;
const row = (...r) => JSON.stringify(r);

async function diploma(api, label, w, { trait, earned, card }) {
  const m = await api.meta(w);
  ok(`${label}: metadata trait is "${trait}"`, attr(m, "Curriculum") === trait, attr(m, "Curriculum"));
  ok(`${label}: description says "${earned}"`, m.description.includes("Earned by " + earned + "."), m.description);
  const c = await api.card(w);
  ok(`${label}: the image draws ${card}`, c.status === 200 && c.row === card, `status ${c.status} · drew ${c.row}`);
}

(async () => {
  console.log(`\nDiploma, transcript and certificate counts (live: ${LIVE.lessons} / ${LIVE.incubator} / ${LIVE.lp})\n`);
  const n = LIVE.lessons;
  const FULL12 = { trait: "12 / 12 lessons", earned: "completing the full 12-lesson curriculum", card: row("FULL CURRICULUM", "12 / 12", "ALL LESSONS COMPLETE") };
  const PART14 = { trait: `14 / ${n} lessons`, earned: "completing 14 lessons of the curriculum", card: row("CURRICULUM", `14 / ${n}`, "GRADUATED") };

  await withServer({ env: { GRAD_GATE_OFF: "1" } }, async (api) => {
    await diploma(api, "forged 500/500", W.forged, { trait: `${n} / ${n} lessons`, earned: `completing the full ${n}-lesson curriculum`, card: row("FULL CURRICULUM", `${n} / ${n}`, "ALL LESSONS COMPLETE") });
    ok("forged 500/500: no 500 anywhere in the metadata", !/500/.test(JSON.stringify(await api.meta(W.forged))));
    const fc = (await api.cred(W.forged)).coursework;
    ok("the transcript feed caps the belt course", fc && fc.belts.count === n && fc.belts.total === n, JSON.stringify(fc));
    ok(`…and the Incubator (900 → ${LIVE.incubator})`, fc && fc.incubator.total === LIVE.incubator && fc.incubator.count === LIVE.incubator, JSON.stringify(fc));
    ok("…and leaves an honest LP Lab figure alone (3 / 15)", fc && fc.lpLab.count === 3 && fc.lpLab.total === 15, JSON.stringify(fc));
    await diploma(api, "older graduate 12/12", W.old, FULL12);
    await diploma(api, `partial 14/${n}`, W.partial, PART14);
    await diploma(api, "graduate with no coursework", W.none, { trait: "Graduate", earned: "graduating from the course", card: row("CURRICULUM", "GRADUATE", null) });
    await diploma(api, "12 with total 0", W.noTotal, { trait: "12 lessons", earned: "completing 12 lessons of the curriculum", card: row("CURRICULUM", "12 LESSONS", "GRADUATED") });
    const nt = (await api.cred(W.noTotal)).coursework;
    ok("12 with total 0: the feed makes up no total", nt && nt.belts.count === 12 && nt.belts.total === null, JSON.stringify(nt));
    await diploma(api, `3 of ${n} (below today's bar)`, W.few, { trait: `3 / ${n} lessons`, earned: "completing 3 lessons of the curriculum", card: row("CURRICULUM", `3 / ${n}`, "GRADUATED") });
    const coll = await (await fetch(BASE + "/api/diploma-collection")).json();
    ok("the collection says graduating, not completing", /Earned by graduating from the course\./.test(coll.description), coll.description);

    console.log("");
    const issued = await api.issue("diploma-test-sid-0001", { lpLab: 200, incubator: 200 });
    ok("a new certificate is capped at issue (response)", issued.coursework.lpLab === LIVE.lp && issued.coursework.incubator === LIVE.incubator, JSON.stringify(issued));
    const s = api.stored()[issued.id];
    ok("…and in what is stored", s.coursework.lpLab === LIVE.lp && s.coursework.incubator === LIVE.incubator, JSON.stringify(s));
    const a = await api.cert("CAAAAAAAAAA");
    ok("an old stored 200/200 certificate is capped in the JSON", a.json.coursework.lpLab === LIVE.lp && a.json.coursework.incubator === LIVE.incubator, JSON.stringify(a.json));
    ok("…and on the page", a.text.includes(`${LIVE.lp} LP Lab lessons (self-reported)`) && !/200/.test(a.text.replace(/issued .*?\./, "")), a.text);
    ok("…with no \"0-class curriculum\" and no completeness claim", !/class curriculum|completed the|0 lessons finished/.test(a.text) && /is genuine/.test(a.text), a.text);
    ok("…while the stored record is not rewritten", api.stored().CAAAAAAAAAA.coursework.lpLab === 200);
    const b = await api.cert("CBBBBBBBBBB");
    ok("the ledger count is shown as lessons recorded, not as the course size", b.text.includes("showed 14 lessons finished") && !/class curriculum|LP Lab/.test(b.text), b.text);
    const c = await api.cert("CCCCCCCCCCC");
    ok(`…and can never exceed every course together (999 → ${ALL})`, c.json.lessons === ALL && !/999/.test(c.text), JSON.stringify(c.json));
  });

  console.log("\n  with the graduation bar (kv gradGateLessons) raised to 20");
  await withServer({ kv: { gradGateLessons: 20 } }, async (api) => {
    await diploma(api, "older graduate 12/12", W.old, FULL12);
    await diploma(api, `partial 14/${n}`, W.partial, PART14);
  });

  console.log("\n  with curriculum counts() unreadable");
  await withServer({ preloads: [NO_COUNTS] }, async (api) => {
    await diploma(api, "forged 500/500", W.forged, { trait: "Graduate", earned: "graduating from the course", card: row("CURRICULUM", "GRADUATE", null) });
    const fc = (await api.cred(W.forged)).coursework;
    ok("the transcript feed publishes no number", fc === null, JSON.stringify(fc));
    const a = await api.cert("CAAAAAAAAAA"), b = await api.cert("CBBBBBBBBBB");
    ok("the certificate JSON publishes no number", [a.json.coursework.lpLab, a.json.coursework.incubator, b.json.lessons].every((v) => v === null), JSON.stringify([a.json, b.json]));
    ok("…nor does the page", !/lessons?\b.*(finished|reported)|LP Lab/.test(a.text + b.text), a.text);
  });

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
