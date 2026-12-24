#!/usr/bin/env node
"use strict";
// SECURITY_SCAN_2026-12-22 G08 (P1-008, P1-026): the Live Classroom and its Final Exam call Sonnet
// on the project's key with no daily cap at all (per-minute buckets only, ~79k calls per IP per day),
// and no AI route had a GLOBAL ceiling, so an IP pool scaled the spend without bound.
// Now: a per-IP daily bucket on the two Sonnet routes (CLASSROOM_DAILY) and a global daily ceiling
// across every public AI route, with a Sonnet sub-ceiling (lib/ai-daily-budget.js), spent only when
// the paid call is really about to be made.
//
// Part 1 drives the budget with an injected clock. Part 2 boots the real server with a preloaded
// fetch stub (a dummy key, every api.anthropic.com call answered locally and COUNTED, every other
// outbound fetch refused) — so the test proves the 429 comes in FRONT of the paid call. No network.
//
// Round 3 (review F1, F5, R2-LEGIT-01): the Final Exam reserve is spent only by a PROVEN exam (the school
// session walked the course in the Live Classroom, lib/classroom-progress), the exam has its own per-client
// allowances instead of the chat share and the classroom chat bucket, the chat share defaults to
// CLASSROOM_DAILY + ASK_CLUCK_DAILY, AI_DAILY_OFF=1 lifts it, and a per-client refusal is logged.
//
// Usage: node scripts/sec-ai-daily-budget-test.cjs      (SEC_AI_BUDGET_PORT to move the port; it uses PORT..PORT+2)
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createDailyBudget, spendAll } = require("../lib/ai-daily-budget");
let CP = null; try { CP = require("../lib/classroom-progress"); } catch (_) { /* reported by the cases below */ }
const attempt = (fn) => { try { return fn(); } catch (e) { return "threw: " + (e && e.message); } };

let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };

console.log("\nlib/ai-daily-budget\n");
{
  let clock = Date.UTC(2026, 11, 22, 23, 59, 0);
  const b = createDailyBudget({ max: 2, now: () => clock });
  ok("room until the cap, then none", b.has() && (b.spend(), b.has()) && (b.spend(), !b.has()));
  ok("Retry-After is the time to the next UTC day", b.retryAfterSec() === 60, String(b.retryAfterSec()));
  clock += 61000;
  ok("a new UTC day resets it", b.has() && b.state().used === 0);
  const big = createDailyBudget({ max: 5, now: () => clock }), small = createDailyBudget({ max: 1, now: () => clock });
  ok("spendAll spends in every budget or in none", spendAll([small, big]) === null && big.state().used === 1
    && spendAll([small, big]) === small && big.state().used === 1);
  // per-client share and reserved floor (review: a few clients could spend the whole ceiling)
  const sh = createDailyBudget({ max: 100, keyShare: 0.05, now: () => clock });
  for (let i = 0; i < 5; i++) sh.spend("1.1.1.1");
  ok("a client is refused past its 5% share (reason key); others are not", sh.check("1.1.1.1") === "key" && sh.check("2.2.2.2") === null);
  const fl = createDailyBudget({ max: 10, now: () => clock });
  for (let i = 0; i < 8; i++) fl.spend("k" + i);
  ok("a floor holds the top calls back from ordinary callers but not from floor 0", fl.check("x", 2) === "global" && fl.check("x", 0) === null);
  ok("spendAll reports the reason on the refusing budget", spendAll([fl], { key: "x", floor: 2 }) === fl && fl.lastReason === "global");
  clock += 86400000;
  ok("per-key counts reset on a new UTC day", sh.check("1.1.1.1") === null);
  ok("max 0 is no ceiling", (() => { const z = createDailyBudget({ max: 0 }); for (let i = 0; i < 1000; i++) { if (!z.has()) return false; z.spend(); } return true; })());
  // round 3: per-key allowances in calls (the exam's own allowances) and per-entry keys in spendAll
  const al = createDailyBudget({ max: 0, perKeyMax: 2, now: () => clock });
  al.spend("a"); al.spend("a");
  ok("a per-key allowance with no ceiling (max 0, perKeyMax 2) stops that key, nobody else, and never a keyless call",
    al.check("a") === "key" && al.check("b") === null && al.check(null) === null, String(al.check("a")));
  const exA = createDailyBudget({ max: 0, perKeyMax: 1, now: () => clock }), ceil = createDailyBudget({ max: 10, perKeyMax: 1, now: () => clock });
  ok("spendAll can count one budget by its own key (the exam's session) and the ceiling by none (never the chat share)",
    attempt(() => spendAll([{ budget: exA, key: "sid:x" }, ceil], { key: null }) === null && exA.usedBy("sid:x") === 1
      && ceil.state().used === 1 && ceil.check("sid:x") === null
      && spendAll([{ budget: exA, key: "sid:x" }, ceil], { key: null }) === exA && exA.lastReason === "key" && ceil.state().used === 1) === true);
}

console.log("\nlib/classroom-progress — what a Final Exam must show before it may spend the reserve\n");
{
  let clk = Date.UTC(2026, 11, 22, 10, 0, 0);
  const cp = CP ? CP.createClassroomProgress({ now: () => clk }) : null;
  const ids = ["a", "b", "c"], SID = "11111111-2222-4333-8444-555555555555";
  const teach = (sid, course, lesson, turns, st = cp) => { for (let i = 0; i < turns; i++) st.turn(sid, course, lesson, { complete: i === turns - 1 }); };
  ok("the module exists (lib/classroom-progress.js)", !!cp);
  ok("no session id, or a malformed one, is never ready", !!cp && cp.examReady("", "c1", ids).code === "no-sid" && cp.examReady("x", "c1", ids).code === "no-sid" && cp.turn("x", "c1", "a") === false);
  if (cp) { teach(SID, "c1", "a", 3); clk += 6 * 60000; teach(SID, "c1", "b", 3); }
  ok("two of three lessons completed: incomplete", !!cp && cp.examReady(SID, "c1", ids).code === "incomplete", cp && JSON.stringify(cp.examReady(SID, "c1", ids)));
  if (cp) { clk += 6 * 60000; teach(SID, "c1", "c", 1); }
  ok("a lesson the professor 'completed' after one answered turn does not count (minTurns 3)", !!cp && cp.examReady(SID, "c1", ids).code === "short");
  if (cp) { cp.turn(SID, "c1", "c"); cp.turn(SID, "c1", "c"); }
  ok("every lesson completed with 3+ answered turns, across 3 five-minute windows: ready", !!cp && cp.examReady(SID, "c1", ids).ok === true, cp && JSON.stringify(cp.examReady(SID, "c1", ids)));
  ok("the same lesson ids under ANOTHER course do not count for it", !!cp && cp.examReady(SID, "c2", ids).ok === false);
  const BURST = "99999999-2222-4333-8444-555555555555";
  if (cp) for (const l of ids) teach(BURST, "c1", l, 3);
  ok("a whole course 'completed' inside one five-minute window is a burst, not ready", !!cp && cp.examReady(BURST, "c1", ids).code === "burst");
  const NOTDONE = "77777777-2222-4333-8444-555555555555";
  if (cp) for (const l of ids) { clk += 6 * 60000; for (let i = 0; i < 5; i++) cp.turn(NOTDONE, "c1", l, { complete: false }); }
  ok("many answered turns but no [LESSON COMPLETE] is not ready", !!cp && cp.examReady(NOTDONE, "c1", ids).code === "incomplete");
  // persistence: a second process (or the next boot) reads what the first one wrote
  const PDIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-cp-"));
  const file = path.join(PDIR, "classroom-progress.json");
  let ready2 = false;
  if (CP) {
    const w1 = CP.createClassroomProgress({ file, now: () => clk, flushMs: 0 });
    for (const l of ids) { clk += 6 * 60000; teach(SID, "c9", l, 3, w1); }
    w1.flush();
    const w2 = CP.createClassroomProgress({ file, now: () => clk, flushMs: 0 });
    ready2 = w2.examReady(SID, "c9", ids).ok === true;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))[SID];
    ready2 = ready2 && raw && Object.keys(raw).sort().join(",") === "a,c,l" && raw.c["c9/a"].n === 3;
  }
  ok("flushed to disk and read back by a fresh instance (the record holds no address, only counts and times)", ready2);
  try { fs.rmSync(PDIR, { recursive: true, force: true }); } catch (_) {}
}

const PORT = Number(process.env.SEC_AI_BUDGET_PORT || 4660);
let BASE = `http://127.0.0.1:${PORT}`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sec-ai-budget-"));
const COUNT = path.join(DIR, "anthropic-calls.log");
const STUB = path.join(DIR, "fetch-stub.cjs");
// The stub professor says [LESSON COMPLETE] when the student's last message is "DONE" (a lesson's last turn).
fs.writeFileSync(STUB, `
const fs = require("fs");
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url && url.url ? url.url : url);
  if (u.startsWith("https://api.anthropic.com/")) {
    fs.appendFileSync(${JSON.stringify(COUNT)}, "1\\n");
    let last = ""; try { const b = JSON.parse(init && init.body); const m = (b.messages || []).slice(-1)[0]; last = String(m && m.content); } catch (_) {}
    const text = last === "DONE" ? "Stub professor recap.\\n[LESSON COMPLETE]" : "Stub professor reply. Ready for the next one?";
    return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)[:/]/.test(u)) return real(url, init);
  throw new Error("offline test: outbound fetch refused (" + u.slice(0, 40) + ")");
};
`);
const calls = () => { try { return fs.readFileSync(COUNT, "utf8").split("\n").filter(Boolean).length; } catch (_) { return 0; } };
async function post(p, body, ip) {
  const r = await fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (_) {}
  return { status: r.status, body: j, retryAfter: r.headers.get("retry-after") };
}
const LESSON = { courseId: "basics", lessonId: "wallet", message: "", history: [] };
const EXAM = { courseId: "basics", message: "", history: [] };
const BASICS = require("../data/curriculum.json").courses.find((c) => c.id === "basics").lessons.map((l) => String(l.id));
const PROVEN = "aaaaaaaa-1111-4222-8333-444444444444", PARTIAL = "bbbbbbbb-1111-4222-8333-444444444444", NOREC = "cccccccc-1111-4222-8333-444444444444";
// A classroom record as lib/classroom-progress writes it: every basics lesson taught (4 answered turns) and
// completed, the completions six minutes apart two hours ago. PARTIAL is missing the last lesson.
function seedProgress(dir) {
  const t0 = Date.now() - 2 * 3600000, rec = (n) => { const c = {}; BASICS.slice(0, n).forEach((l, i) => { c["basics/" + l] = { n: 4, t: t0 + i * 6 * 60000 }; }); return { a: t0, l: t0 + n * 6 * 60000, c }; };
  fs.writeFileSync(path.join(dir, "classroom-progress.json"), JSON.stringify({ [PROVEN]: rec(BASICS.length), [PARTIAL]: rec(BASICS.length - 1) }));
}

(async () => {
  const bootServer = async (port, extra, dataDir = DIR) => {
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir, ANTHROPIC_API_KEY: "test-not-a-key",
    NODE_OPTIONS: ((process.env.NODE_OPTIONS || "") + " --require " + STUB).trim(),
    CLASSROOM_DAILY: "3", AI_SONNET_GLOBAL_DAILY: "6", AI_GLOBAL_DAILY: "8", ASK_CLUCK_DAILY: "150", AI_DAILY_OFF: "",
    AI_CLIENT_SHARE_PCT: "0", AI_EXAM_RESERVE_PCT: "0", AI_EXAM_CLIENT_DAILY: "", AI_EXAM_SID_DAILY: "",
    CF_ORIGIN_SECRET: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "",
    MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", FALLBACK_RPC_URL: "http://127.0.0.1:9", ...extra };
  const logFile = path.join(DIR, "server-" + port + ".log");
  const fd = fs.openSync(logFile, "a");
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { cwd: path.join(__dirname, ".."), env, stdio: ["ignore", fd, fd] });
  const stop = () => { try { srv.kill("SIGKILL"); } catch (_) {} };
  process.on("exit", stop);
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) { up = true; break; } } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!up) { console.error("  server did not come up"); stop(); process.exit(1); }
  stop.log = () => { try { return fs.readFileSync(logFile, "utf8"); } catch (_) { return ""; } };
  return stop;
  };
  const done = () => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} };
  process.on("exit", done);
  // AI_CLIENT_SHARE_PCT UNSET here: at the old flat 5% this 6-call Sonnet ceiling gave each client ONE call.
  let stop1 = await bootServer(PORT, { AI_CLIENT_SHARE_PCT: "" });

  console.log("\nper-IP daily cap on the classroom chat; the Final Exam has its own allowance\n");
  const one = [];
  for (let i = 0; i < 3; i++) one.push(await post("/api/classroom", LESSON, "192.0.2.1"));
  ok("with AI_CLIENT_SHARE_PCT unset the chat share defaults to CLASSROOM_DAILY + ASK_CLUCK_DAILY: three turns from one address reach the professor",
    one.every((r) => r.status === 200 && r.body && r.body.success), JSON.stringify(one.map((r) => r.status)));
  const fourth = await post("/api/classroom", LESSON, "192.0.2.1");
  ok("the 4th chat turn is refused by the per-IP classroom cap (its daily message), not by the share", fourth.status === 429 && /classroom limit/i.test(String(fourth.body && fourth.body.error)), JSON.stringify(fourth));
  ok("…in front of the paid call", calls() === 3, "anthropic calls: " + calls());
  const examAfterChat = await post("/api/classroom-exam", EXAM, "192.0.2.1");
  ok("a learner who used up the chat can still sit the Final Exam (it is not in the chat bucket)", examAfterChat.status === 200 && examAfterChat.body && examAfterChat.body.success, JSON.stringify(examAfterChat));
  const claim = await post("/api/classroom/graduate-claim", {}, "192.0.2.1");
  ok("the claim route under /api/classroom/ is not counted against it", claim.status !== 429 || !/classroom limit/i.test(String(claim.body && claim.body.error)), JSON.stringify(claim));
  // Course-completion rewards are retired (owner, 2026-12-24): even a complete claim is refused with 410.
  const fullClaim = await post("/api/classroom/graduate-claim", { courseId: "x", token: "t", wallet: "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS", social: "@someone" }, "192.0.2.9");
  ok("the retired graduate-reward claim answers 410 and takes nothing, even when complete", fullClaim.status === 410 && fullClaim.body && fullClaim.body.retired === true && fullClaim.body.success === false, JSON.stringify(fullClaim));

  console.log("\nglobal daily ceiling across addresses\n");
  const bad = await post("/api/classroom", { courseId: "nope", lessonId: "x" }, "192.0.2.50");
  ok("a malformed request spends nothing (400 before the budget)", bad.status === 400 && calls() === 4, bad.status + " calls=" + calls());
  const rot = [];
  for (let i = 0; i < 3; i++) rot.push(await post("/api/classroom", LESSON, "198.51.100." + (i + 1)));
  ok("Sonnet calls from fresh addresses stop at the Sonnet ceiling (6 for the day)", rot.slice(0, 2).every((r) => r.status === 200) && rot[2].status === 429,
    JSON.stringify(rot.map((r) => r.status)));
  ok("…with the come-back-tomorrow answer and a Retry-After to the next UTC day", /come back tomorrow/i.test(String(rot[2].body && rot[2].body.error))
    && Number(rot[2].retryAfter) > 0 && Number(rot[2].retryAfter) <= 86400 && rot[2].body.windowSec === 86400, JSON.stringify(rot[2]));
  ok("…and no paid call was made for it", calls() === 6, "anthropic calls: " + calls());
  const tutor = [];
  for (let i = 0; i < 3; i++) tutor.push(await post("/api/ask-cluck", { question: "what is impermanent loss?" }, "203.0.113." + (i + 1)));
  ok("the cheaper tutor still has the all-AI room left (8 total), then stops too", tutor[0].status === 200 && tutor[1].status === 200 && tutor[2].status === 429,
    JSON.stringify(tutor.map((r) => r.status)));
  ok("every refusal came before the paid call", calls() === 8, "anthropic calls: " + calls());

  stop1();

  console.log("\nper-client share and the Final Exam reserve (second server)\n");
  const PORT2 = PORT + 1;
  BASE = `http://127.0.0.1:${PORT2}`;
  fs.writeFileSync(COUNT, "");
  seedProgress(DIR);
  const stop2 = await bootServer(PORT2, { AI_SONNET_GLOBAL_DAILY: "10", AI_GLOBAL_DAILY: "20", AI_CLIENT_SHARE_PCT: "20", AI_EXAM_RESERVE_PCT: "20", CLASSROOM_DAILY: "50",
    AI_EXAM_CLIENT_DAILY: "1" });
  const A = [];
  for (let i = 0; i < 3; i++) A.push(await post("/api/classroom", LESSON, "192.0.2.10"));
  ok("one client is stopped at its 20% share (2 of 10) with the friendly message", A[0].status === 200 && A[1].status === 200 && A[2].status === 429
    && /come back tomorrow/i.test(String(A[2].body && A[2].body.error)), JSON.stringify(A.map((r) => r.status)));
  await new Promise((r) => setTimeout(r, 200));
  {
    const log = stop2.log();
    ok("a per-client refusal is logged, naming AI_CLIENT_SHARE_PCT, with the address truncated",
      /\[AI-DAILY\] per-client chat share \(2 calls\/day of Sonnet\) spent by 192\.0\.x\.x on \/api\/classroom/.test(log) && /AI_CLIENT_SHARE_PCT/.test(log) && !/192\.0\.2\.10/.test(log),
      log.split("\n").filter((l) => /AI-DAILY/.test(l)).join(" | ") || "(no AI-DAILY line)");
  }
  const exOwn = await post("/api/classroom-exam", EXAM, "192.0.2.10");
  ok("…and that client can still sit the Final Exam: it has its OWN allowance, not the chat share", exOwn.status === 200 && exOwn.body && exOwn.body.success, JSON.stringify(exOwn));
  const exOwn2 = await post("/api/classroom-exam", EXAM, "192.0.2.10");
  ok("the unproven exam allowance (AI_EXAM_CLIENT_DAILY=1) is its own small cap, with its own message, before the paid call",
    exOwn2.status === 429 && /Final Exam/.test(String(exOwn2.body && exOwn2.body.error)) && calls() === 3, JSON.stringify(exOwn2) + " calls=" + calls());
  await new Promise((r) => setTimeout(r, 200));
  ok("…logged naming AI_EXAM_CLIENT_DAILY", /per-client Final Exam allowance \(1 calls\/day\) spent by 192\.0\.x\.x.*AI_EXAM_CLIENT_DAILY/.test(stop2.log()));
  for (const [ip, n] of [["192.0.2.11", 2], ["192.0.2.12", 2], ["192.0.2.13", 1]]) for (let i = 0; i < n; i++) await post("/api/classroom", LESSON, ip);
  ok("the shared pool is spent: 8 calls (2 + 1 exam + 5 chat)", calls() === 8, "anthropic calls: " + calls());
  const chatE = await post("/api/classroom", LESSON, "192.0.2.14");
  ok("chat cannot use the reserved 20%: the 9th chat call is refused", chatE.status === 429, String(chatE.status));
  const askE = await post("/api/wallet-xray/ask", { question: "x" }, "192.0.2.15");
  ok("X-Ray ask / lecture / ask-cluck cannot use it either (Sonnet ask refused or rejected before the paid call)", calls() === 8, "anthropic calls: " + calls() + " status " + askE.status);
  const bare = await post("/api/classroom-exam", { courseId: "lp", message: "", history: [] }, "192.0.2.16");
  ok("a bare POST to the exam (any course, empty history, no session) cannot spend the reserve", bare.status === 429 && calls() === 8, JSON.stringify(bare) + " calls=" + calls());
  const norec = await post("/api/classroom-exam", { ...EXAM, sid: NOREC }, "192.0.2.17");
  ok("…nor can one naming a session with no classroom record", norec.status === 429 && calls() === 8, norec.status + " calls=" + calls());
  const part = await post("/api/classroom-exam", { ...EXAM, sid: PARTIAL }, "192.0.2.18");
  ok("…nor a session that has not finished every lesson of the course", part.status === 429 && calls() === 8, part.status + " calls=" + calls());
  const wrongCourse = await post("/api/classroom-exam", { courseId: "lp", message: "", history: [], sid: PROVEN }, "192.0.2.19");
  ok("…nor a proven session sitting a course it did not walk", wrongCourse.status === 429 && calls() === 8, wrongCourse.status + " calls=" + calls());
  const ex1 = await post("/api/classroom-exam", { ...EXAM, sid: PROVEN }, "192.0.2.10");
  const ex2 = await post("/api/classroom-exam", { ...EXAM, sid: PROVEN }, "192.0.2.10");
  const ex3 = await post("/api/classroom-exam", { ...EXAM, sid: PROVEN }, "192.0.2.10");
  ok("a session that walked the course gets the reserved calls (2) — even from an address whose chat share and exam allowance are spent — then the ceiling holds",
    ex1.status === 200 && ex2.status === 200 && ex3.status === 429 && calls() === 10, JSON.stringify([ex1.status, ex2.status, ex3.status]) + " calls=" + calls());
  ok("tripping the ceiling with no Telegram env set did not break the 429", /come back tomorrow/i.test(String(ex3.body && ex3.body.error)));
  stop2();

  console.log("\nAI_DAILY_OFF=1 lifts the per-client allowances too; the classroom records what it taught (third server)\n");
  const PORT3 = PORT + 2;
  BASE = `http://127.0.0.1:${PORT3}`;
  fs.writeFileSync(COUNT, "");
  const DIR3 = fs.mkdtempSync(path.join(os.tmpdir(), "sec-ai-budget3-"));
  process.on("exit", () => { try { fs.rmSync(DIR3, { recursive: true, force: true }); } catch (_) {} });
  const stop3 = await bootServer(PORT3, { AI_DAILY_OFF: "1", AI_CLIENT_SHARE_PCT: "10", AI_SONNET_GLOBAL_DAILY: "40", AI_GLOBAL_DAILY: "80", AI_EXAM_CLIENT_DAILY: "1" }, DIR3);
  const LEARNER = "dddddddd-1111-4222-8333-444444444444";
  const taught = [];
  for (const l of BASICS) for (const m of ["", "my answer", "DONE"]) taught.push(await post("/api/classroom", { courseId: "basics", lessonId: l, message: m, history: m ? [{ role: "assistant", content: "Q?" }] : [], sid: LEARNER }, "192.0.2.30"));
  ok("with AI_DAILY_OFF=1 the chat share is off: " + taught.length + " lesson turns from one address all reach the professor (10% would stop it at 4)",
    taught.every((r) => r.status === 200), JSON.stringify(taught.map((r) => r.status)));
  ok("…and the last turn of each lesson came back complete", taught.filter((r) => r.body && r.body.complete).length === BASICS.length);
  const off = [await post("/api/classroom-exam", EXAM, "192.0.2.30"), await post("/api/classroom-exam", EXAM, "192.0.2.30")];
  ok("…and so is the exam's own per-client allowance (AI_EXAM_CLIENT_DAILY=1 is lifted)", off.every((r) => r.status === 200), JSON.stringify(off.map((r) => r.status)));
  let rec = null;
  for (let i = 0; i < 45 && !rec; i++) {   // the store flushes every 30 s
    await new Promise((r) => setTimeout(r, 1000));
    try { rec = JSON.parse(fs.readFileSync(path.join(DIR3, "classroom-progress.json"), "utf8"))[LEARNER] || null; } catch (_) {}
  }
  ok("the classroom recorded, per school session, each lesson it taught (3 answered turns) and completed — from the sid the page sends",
    !!rec && BASICS.every((l) => rec.c["basics/" + l] && rec.c["basics/" + l].n === 3 && rec.c["basics/" + l].t > 0), JSON.stringify(rec));
  ok("…and the record holds no address", !!rec && !/192\.0\.2/.test(JSON.stringify(rec)));
  stop3();

  console.log("\nR3-1: banked proofs cannot drain the reserve from one address or one /48 (fourth server)\n");
  {
    const PORT4 = PORT + 3;
    BASE = `http://127.0.0.1:${PORT4}`;
    fs.writeFileSync(COUNT, "");
    const DIR4 = fs.mkdtempSync(path.join(os.tmpdir(), "sec-ai-budget4-"));
    process.on("exit", () => { try { fs.rmSync(DIR4, { recursive: true, force: true }); } catch (_) {} });
    const SIDS = ["dddddddd", "eeeeeeee", "ffffffff", "11111111", "22222222", "33333333", "44444444", "55555555"].map((x) => x + "-1111-4222-8333-444444444444");
    const t0 = Date.now() - 2 * 3600000, rec = () => { const c = {}; BASICS.forEach((l, i) => { c["basics/" + l] = { n: 4, t: t0 + i * 6 * 60000 }; }); return { a: t0, l: t0 + 60 * 60000, c }; };
    const store = {}; for (const x of SIDS) store[x] = rec();
    fs.writeFileSync(path.join(DIR4, "classroom-progress.json"), JSON.stringify(store));
    const stop4 = await bootServer(PORT4, { AI_SONNET_GLOBAL_DAILY: "40", AI_GLOBAL_DAILY: "80", AI_EXAM_RESERVE_PCT: "50", CLASSROOM_DAILY: "50",
      AI_EXAM_PROVEN_IP_DAILY: "3", AI_EXAM_PROVEN_NET_DAILY: "4", AI_EXAM_CLIENT_DAILY: "1", AI_EXAM_SID_DAILY: "24" }, DIR4);
    const same = [];
    for (let i = 0; i < 6; i++) same.push(await post("/api/classroom-exam", { ...EXAM, sid: SIDS[i] }, "198.51.100.5"));
    // 3 proven (reserve) + 1 unproven (the client's own small allowance) are served, then the address is spent
    ok("one address with many banked sids: proven spend stops at the per-address cap (3), then it falls to the small unproven allowance and is refused",
      same.slice(0, 4).every((r) => r.status === 200) && same[4].status === 429 && same[5].status === 429, JSON.stringify(same.map((r) => r.status)));
    const unprovenRefusal = await post("/api/classroom-exam", EXAM, "198.51.100.5");
    ok("…with a Final Exam message that tells a learner whose lessons are not on record what to do", /walk them once more in the Live Classroom/.test(String(unprovenRefusal.body && unprovenRefusal.body.error)) && !/walk them once more/.test(String(same[4].body && same[4].body.error)));
    const other = await post("/api/classroom-exam", { ...EXAM, sid: SIDS[6] }, "198.51.100.77");
    ok("…and a real proven learner on ANOTHER address still gets the reserve", other.status === 200, JSON.stringify(other));
    // a classroom behind one NAT: default per-address cap is 240; distinct sessions each take an exam
    const net = [];
    for (const ip of ["2001:db8:77:1::5", "2001:db8:77:2::5", "2001:db8:77:3::5", "2001:db8:77:4::5", "2001:db8:77:5::5"]) net.push(await post("/api/classroom-exam", { ...EXAM, sid: SIDS[7] }, ip));
    ok("five /64s of one /48 all get answered (the 5th via the unproven path)", net.every((r) => r.status === 200), JSON.stringify(net.map((r) => r.status)));
    {
      const src4 = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
      const fnSrc = src4.slice(src4.indexOf("function aiNet48"), src4.indexOf("const AI_KEY_KNOB"));
      const aiNet48 = new Function(fnSrc + "; return aiNet48;")();
      const { clientKey } = require("../lib/client-ip");
      ok("the /48 key groups every /64 of one /48 and leaves IPv4 alone",
        aiNet48(clientKey("2001:db8:77:1::5")) === aiNet48(clientKey("2001:db8:77:ffff::9")) && aiNet48(clientKey("2001:db8:77:1::5")) !== aiNet48(clientKey("2001:db8:78:1::5")) && aiNet48("198.51.100.5") === "198.51.100.5",
        aiNet48(clientKey("2001:db8:77:1::5")));
    }
    // reserve spent: 3 (addr) + 1 (other) + 4 (the /48 cap) = 8 proven; unproven served: 1 (addr, 4th) + 1 (5th /64)
    const total = calls();
    // reserve spent: 3 (addr) + 1 (other) + 4 (the /48) = 8 proven; the remaining served calls are unproven: 1 (addr, 4th) + 1 (fifth /64)
    ok("total paid calls match: 8 proven + 2 unproven", total === 10, "calls=" + total);
    stop4();
  }
  {
    const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
    const fn = src.slice(src.indexOf("function aiGlobalRefused"), src.indexOf('app.use("/api/track"'));
    ok("the first global trip of a UTC day DMs the operator chat once, silently, only when Telegram env is set, never loud",
      /TELEGRAM_BOT_TOKEN && process\.env\.TELEGRAM_CHAT_ID/.test(fn) && /operatorChatId\(\) \|\| OPERATOR_DM_FALLBACK/.test(fn)
      && /silent: true/.test(fn) && !/loud/.test(fn) && /aiGlobalWarnedDay !== st\.day/.test(fn));
    const page = fs.readFileSync(path.join(__dirname, "..", "public", "classroom.html"), "utf8");
    ok("the Live Classroom page sends the school session id (localStorage clkn_sid) on its lesson and exam calls",
      /localStorage\.getItem\('clkn_sid'\)/.test(page) && /history:chatHist, lang:_L, sid:schoolSid\(\)/.test(page));
  }
  done();
  console.log("\n" + (failures ? failures + " FAILED" : "all passed") + "\n");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("\nharness error: " + ((e && e.stack) || e)); process.exit(1); });
