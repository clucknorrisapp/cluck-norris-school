#!/usr/bin/env node
"use strict";
// The proof strip (/api/proof + public/proof-strip.js). Boots the real server on throwaway
// DATA_DIRs with no keys and a preload that records, then refuses, every outbound request, and
// proves: a public /api/proof never reaches the chain; it answers {} when there is nothing to
// show; the school's own token and the treasury are left out; and the strip stays empty and
// hidden from assistive tech instead of showing "0".
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PROOF_TEST_PORT || 3247);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "proof-test-"));
let failures = 0;
const ok = (name, cond, detail) => { if (cond) console.log("  ✓ " + name); else { failures++; console.log("  ✗ " + name + (detail ? "\n      " + detail : "")); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CLKN = "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS";
const ROSE = "RoSeiVjW5H48ucPAJh1LJGBBzPpqvsokfDGpgHXDtdF";
const CUNA = "4yro2xbCxMFVvygCsj5FZMgZnVCb8EqcbPGTbSGCgDBc";
const TREASURY = "2zMCUkE9pBjcC7ihtLqm28EsCoEHVmCdJYr5262EuPy8";
const W1 = "4Gccq9pESbfNeKiW7M7qi587pYYiaQ4T4zLv3LcriGPs";
const W2 = "7LHBcRYosycMBwBqxBHeRiDQohYzpppDALKYVT4TNY5H".replace("7LHB", "8MJC");
const sig = (c) => c.repeat(88);
const lock = (s, mint, creator, symbol, ts) => ({ sig: sig(s), mint, creator, symbol, amount: 1, ts });

const HOOK = path.join(TMP, "no-network.cjs");
fs.writeFileSync(HOOK, `
const fs = require("fs");
const log = (what) => fs.appendFileSync(process.env.OUTBOUND_LOG, what + "\\n");
const local = (h) => !h || /^(127\\.|localhost|\\[?::1)/.test(String(h));
// A stand-in for the on-chain check, only when a test asks for it: the record route itself is real.
if (process.env.STUB_LOCK_VERIFY) {
  const Module = require("module");
  const load = Module._load;
  Module._load = function (request) {
    const m = load.apply(this, arguments);
    if (/(^|\\/)jup-lock(\\.js)?$/.test(request)) m.verifyLockSig = async (s) => {
      const mint = s[0] === "n" ? "${CLKN}" : "${ROSE}";
      return { sig: s, mint, creator: "${W1}", amount: 1, ts: Date.now(), via: "clucknorris" };
    };
    return m;
  };
}
const realFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const u = new URL(String((input && input.url) || input));
  if (!local(u.hostname)) { log(u.hostname); return Promise.reject(new Error("network blocked in test")); }
  return realFetch.call(this, input, init);
};
for (const name of ["http", "https"]) {
  const mod = require(name);
  for (const fn of ["request", "get"]) {
    const real = mod[fn];
    mod[fn] = function (a, b) {
      const o = (typeof a === "string" || a instanceof URL) ? new URL(a) : a || {};
      const host = o.hostname || o.host;
      if (!local(host)) { log(host); throw new Error("network blocked in test"); }
      return real.apply(this, arguments);
    };
  }
}
`);

async function boot(seed, extraEnv) {
  const dir = fs.mkdtempSync(path.join(TMP, "data-"));
  if (seed) fs.writeFileSync(path.join(dir, "app-state.json"), JSON.stringify(seed));
  const outbound = path.join(dir, "outbound.log");
  fs.writeFileSync(outbound, "");
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dir, OUTBOUND_LOG: outbound, NODE_OPTIONS: `--require ${HOOK}`,
    TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", HELIUS_API_KEY_2: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "", ...extraEnv };
  const srv = spawn(process.execPath, [path.join(ROOT, "server.js")], { cwd: ROOT, env, stdio: "ignore" });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch (_) {}
    await sleep(500);
  }
  await sleep(1500);   // let boot-time refreshes finish, so what is counted below belongs to the request
  return {
    calls: () => fs.readFileSync(outbound, "utf8").split("\n").filter(Boolean).length,
    stop: async () => { srv.kill("SIGKILL"); await new Promise((r) => srv.once("exit", r)); },
  };
}

// The strip script against a minimal DOM: what a page shows for a given answer.
async function strip(answer) {
  const el = { innerHTML: "x", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
  const window = { addEventListener() {} };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
  window.CluckUtil = { esc };
  const document = { readyState: "complete", head: { appendChild() {} }, createElement: () => ({}), getElementById: () => null,
    querySelector: () => el, querySelectorAll: () => [el] };
  const fetchStub = () => answer === null ? Promise.reject(new Error("down")) : Promise.resolve({ ok: true, json: () => Promise.resolve(answer) });
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "public", "proof-strip.js"), "utf8"), { window, document, fetch: fetchStub, CluckUtil: window.CluckUtil });
  await sleep(20);
  return el;
}

(async () => {
  process.on("exit", () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });
  console.log("\nProof strip\n");

  let S = await boot(null);
  try {
    let before = S.calls();
    const r = await fetch(`${BASE}/api/proof`);
    const body = await r.json();
    ok("empty: 200 and {}", r.status === 200 && JSON.stringify(body) === "{}", JSON.stringify(body));
    ok("empty: public cache with a max-age, open CORS", /public, max-age=\d+/.test(r.headers.get("cache-control") || "") && r.headers.get("access-control-allow-origin") === "*");
    ok("empty: no outbound request", S.calls() === before);
    const js = await fetch(`${BASE}/proof-strip.js`);
    ok("/proof-strip.js is served without a build", js.status === 200 && /javascript/.test(js.headers.get("content-type") || ""));
    // Control: the recording works, so the zero above means something.
    before = S.calls();
    await fetch(`${BASE}/api/lock/recent`).then((x) => x.json());
    ok("control: the lock feed's own scan is seen by the recorder", S.calls() > before);
  } finally { await S.stop(); }

  S = await boot({
    recentLockEvents: [
      lock("A", ROSE, W1, "ROSE", 3000), lock("B", ROSE, W2, "ROSE", 2000), lock("C", CUNA, W1, "CUNA", 1000),
      lock("D", CLKN, W1, "CLKN", 9000), lock("E", CUNA, TREASURY, "CUNA", 8000),
    ],
    buyComps: {
      a: { id: "a", mint: ROSE, createdAt: 1, payouts: { [W1]: { sig: sig("F"), at: 5000, amountUi: 1 }, [W2]: { sig: sig("G"), at: 4000, amountUi: 1 }, [TREASURY]: { sig: sig("J"), at: 6000, amountUi: 1, pending: true } } },
      b: { id: "b", mint: CLKN, createdAt: 1, payouts: { [W1]: { sig: sig("H"), at: 9999, amountUi: 1 } } },
    },
  });
  try {
    const before = S.calls();
    const d = await (await fetch(`${BASE}/api/proof`)).json();
    ok("seeded: counts partner locks and wallets only (no CLKN, no treasury)", d.locks === 3 && d.lockWallets === 2, JSON.stringify(d));
    ok("seeded: counts confirmed partner payout receipts only (not the pending one)", d.receipts === 2, JSON.stringify(d));
    ok("seeded: at most 3 latest items, each {kind,label,url,at}, pointing at public pages",
      Array.isArray(d.latest) && d.latest.length === 3 && d.latest.every((x) => /^(lock|receipt)$/.test(x.kind) && x.label && /^\/(lock|hub)\//.test(x.url) && typeof x.at === "number") && !d.latest.some((x) => x.label === "CLKN"), JSON.stringify(d.latest));
    ok("seeded: no outbound request", S.calls() === before);
    const el = await strip(d);
    ok("strip: one line with both counts and the links", /Made with the Locker Room: 3 locks by 2 wallets/.test(el.innerHTML) && /Project Hub: 2 public payout receipts/.test(el.innerHTML) && (el.innerHTML.match(/<a /g) || []).length === 3 && !("aria-hidden" in el.attrs), el.innerHTML);
  } finally { await S.stop(); }

  // More locks than the 400-entry feed ring holds: each recorded one must stay counted.
  const many = Array.from({ length: 400 }, (_, i) => ({ sig: "s" + String(i + 1).replace(/0/g, "z").padStart(87, "a"), mint: ROSE, creator: W2, symbol: "ROSE", amount: 1, ts: 1000 + i }));
  S = await boot({ recentLockEvents: many }, { STUB_LOCK_VERIFY: "1" });
  try {
    const answers = [];
    for (const c of ["A", "B", "C", "n"]) {   // "n" is a lock of the school's own token
      const r = await fetch(`${BASE}/api/lock/record`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sig: sig(c) }) });
      answers.push((await r.json()).ok);
    }
    ok("over the ring: the record route accepts the new locks", answers.every(Boolean), JSON.stringify(answers));
    const before = S.calls();
    const d = await (await fetch(`${BASE}/api/proof`)).json();
    ok("over the ring: 400 + 3 recorded locks are all counted (CLKN still left out)", d.locks === 403 && d.lockWallets === 2, JSON.stringify(d));
    ok("over the ring: no outbound request", S.calls() === before);
  } finally { await S.stop(); }

  for (const [name, answer] of [["{}", {}], ["all zero", { locks: 0, lockWallets: 0, receipts: 0, latest: [] }], ["a failed fetch", null]]) {
    const el = await strip(answer);
    ok(`strip: ${name} leaves it empty and hidden`, el.innerHTML === "" && el.attrs["aria-hidden"] === "true", el.innerHTML);
  }
  const nasty = await strip({ locks: 1, lockWallets: 1, receipts: 0, latest: [{ kind: "lock", label: "<img src=x>", url: "javascript:alert(1)", at: 1 }, { kind: "lock", label: "<img src=x>", url: "/lock/abc", at: 1 }] });
  ok("strip: a token symbol is escaped and only same-site lock/hub links are used", !/<img|javascript:/.test(nasty.innerHTML) && /href="&#47;lock|href="\/lock\/abc"/.test(nasty.innerHTML), nasty.innerHTML);

  for (const page of ["for-projects.html", "locker-room.html"]) {
    const h = fs.readFileSync(path.join(ROOT, "public", page), "utf8");
    ok(`${page} carries the strip`, /<div data-proof-strip[\s>]/.test(h) && h.includes('src="/proof-strip.js"'));
  }

  console.log(failures ? `\n${failures} failure(s)` : "\nall good");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
