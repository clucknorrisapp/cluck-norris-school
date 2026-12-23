#!/usr/bin/env node
/*
 * A11Y GATE — a structural accessibility tripwire for the pages people actually land on.
 * ---------------------------------------------------------------------------------------------
 * Walks the routes in ROUTES at a phone (390x844) and a desktop (1280x800) viewport in a real
 * headless browser and FAILS on the things a screen-reader or keyboard user hits first
 * (docs/A11Y_LEGAL_AUDIT_2026-12-22.md, docs/ACCESSIBILITY.md):
 *   1. missing or duplicate <h1>                 6. a viewport meta that blocks zoom
 *   2. no main landmark                          7. a skip link whose target does not exist
 *   3. <html> without lang                       8. the FIRST Tab stop is not the skip link
 *   4. a form control without an accessible name 9. (a page that does not load at all)
 *   5. a button or link without an accessible name, an <img> without alt
 *
 * It is built on Playwright's own accessibility tree (locator.ariaSnapshot — the browser's computed
 * roles and names, hidden nodes already excluded), not on a dependency: axe-core is not in this
 * repo. It is a TRIPWIRE for structure, not a WCAG audit — colour contrast, reading order and the
 * screen-reader experience still need axe and a human (docs/ACCESSIBILITY.md section 5).
 *
 * No outbound network: every request that is not to the server under test is aborted.
 *
 * Usage:  node scripts/a11y-gate-test.cjs [baseUrl]
 * Env:    A11Y_GATE_PORT (default 4891) — only when baseUrl is omitted and a server is booted.
 *         A11Y_GATE_ONLY=/firepit,/about   run just these routes (debugging)
 * Serving: pages that are routed explicitly boot without a build; the React shell (/, /school,
 *         /tools) needs dist/ — CI runs `test -f dist/index.html || npm run build` first.
 */
"use strict";
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawn } = require("child_process");

function resolvePlaywright() {
  const here = path.join(__dirname, "..");
  const candidates = [
    "playwright", "playwright-core",
    path.join(here, "node_modules", "playwright"), path.join(here, "node_modules", "playwright-core"),
    path.join(here, "..", "node_modules", "playwright"), path.join(here, "..", "node_modules", "playwright-core"),
  ];
  for (const c of candidates) { try { return require(c); } catch (_) {} }
  throw new Error("could not resolve playwright (set NODE_PATH to a node_modules that has it)");
}
const { chromium } = resolvePlaywright();

// ── the one list ───────────────────────────────────────────────────────────────────────────────
const ROUTES = [
  "/", "/school", "/tools",
  // the flagships
  "/locker-room", "/firepit", "/airdrop", "/project-burn", "/lp-lab",
  // the rest of the tools people reach first
  "/wallet-checkup", "/holders", "/wallet-xray", "/trace", "/lp-rescue",
  // pages about us, the law, and the server-rendered reference pages
  "/hub", "/about", "/privacy", "/terms", "/accessibility", "/learn", "/solana/rent",
];
const VIEWPORTS = [{ label: "390x844", width: 390, height: 844 }, { label: "1280x800", width: 1280, height: 800 }];

const ARG_BASE = process.argv.find((a) => /^https?:\/\//.test(a)) || null;
const PORT = Number(process.env.A11Y_GATE_PORT || 4891);
const BASE = (ARG_BASE || `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
const ONLY = (process.env.A11Y_GATE_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
const CONCURRENCY = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── reading Playwright's aria snapshot ─────────────────────────────────────────────────────────
const NAMED_ROLES = [
  "button", "link",
  "textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "slider", "switch", "spinbutton", "menuitem", "tab",
];
const FORM_ROLES = new Set(["textbox", "searchbox", "combobox", "listbox", "checkbox", "radio", "slider", "switch", "spinbutton"]);

function parseSnapshot(text) {
  const nodes = [];
  for (let raw of String(text).split("\n")) {
    let line = raw.replace(/^(\s*-\s)'(.*)'(:?)$/, (_, a, b, c) => a + b.replace(/''/g, "'") + c);   // YAML-quoted key
    const m = /^\s*-\s+([a-z]+)((?:\s+"(?:[^"\\]|\\.)*")?)((?:\s+\[[^\]]*\])*)(?::.*)?$/.exec(line);
    if (!m) continue;
    const name = m[2].trim().replace(/^"|"$/g, "");
    nodes.push({ role: m[1], name, attrs: m[3] || "", line: line.trim() });
  }
  return nodes;
}

function auditSnapshot(text) {
  const issues = [];
  const nodes = parseSnapshot(text);
  const h1s = nodes.filter((n) => n.role === "heading" && /\[level=1\]/.test(n.attrs));
  if (h1s.length === 0) issues.push("no h1");
  if (h1s.length > 1) issues.push(`${h1s.length} h1 elements: ${h1s.map((n) => `"${n.name.slice(0, 40)}"`).join(", ")}`);
  if (!nodes.some((n) => n.role === "main")) issues.push("no main landmark");
  for (const n of nodes) {
    if (!NAMED_ROLES.includes(n.role) || n.name) continue;
    const kind = FORM_ROLES.has(n.role) ? "form control" : n.role;
    issues.push(`${kind} without an accessible name (${n.line.slice(0, 80)})`);
  }
  return issues;
}

// ── things only the DOM can say ────────────────────────────────────────────────────────────────
function domChecks() {
  const out = [];
  const html = document.documentElement;
  if (!(html.getAttribute("lang") || "").trim()) out.push("html has no lang attribute");
  const vp = document.querySelector('meta[name="viewport"]');
  if (vp) {
    const c = (vp.getAttribute("content") || "").toLowerCase().replace(/\s+/g, "");
    const maxScale = /maximum-scale=([\d.]+)/.exec(c);
    if (/user-scalable=(no|0)/.test(c)) out.push(`viewport meta blocks zoom (${c})`);
    else if (maxScale && parseFloat(maxScale[1]) < 2) out.push(`viewport meta limits zoom (${c})`);
  }
  document.querySelectorAll("img").forEach((img) => {
    if (!img.hasAttribute("alt")) out.push(`img without alt (${(img.getAttribute("src") || "").slice(0, 70)})`);
  });
  // ⚠️ <input type=image> and <area> carry their name in alt too, but the snapshot covers them as buttons/links.
  const skip = document.getElementById("ck-skip") || Array.from(document.querySelectorAll("a[href^='#']")).find((a) => /skip/i.test(a.textContent || ""));
  if (!skip) out.push("no skip link");
  else {
    const id = (skip.getAttribute("href") || "").replace(/^#/, "");
    if (!id) out.push("skip link has no target (href is just #)");
    else if (!document.getElementById(id)) out.push(`skip link target #${id} does not exist`);
  }
  return out;
}

async function firstTabIsSkipLink(page) {
  await page.evaluate(() => { try { document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0); } catch (_) {} });
  await page.keyboard.press("Tab");
  return page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return "the first Tab stop is the page body (nothing took focus)";
    const text = (a.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const isSkip = a.id === "ck-skip" || (a.tagName === "A" && /skip/i.test(text) && /^#/.test(a.getAttribute("href") || ""));
    return isSkip ? "" : `the first Tab stop is <${a.tagName.toLowerCase()}> "${text}", not the skip link`;
  });
}

async function auditRoute(context, route, vp) {
  const page = await context.newPage();
  const where = `${route} @ ${vp.label}`;
  const issues = [];
  try {
    const resp = await page.goto(BASE + route, { waitUntil: "load", timeout: 30000 });
    if (!resp || resp.status() >= 400) { issues.push(`page did not load (HTTP ${resp ? resp.status() : "none"})`); return { where, issues }; }
    // the React shell and the deferred shell script finish after `load`
    await page.waitForSelector("h1", { timeout: 8000 }).catch(() => {});
    await page.waitForSelector("#ck-skip", { state: "attached", timeout: 4000 }).catch(() => {});
    await sleep(500);
    const snap = await page.locator("body").ariaSnapshot({ timeout: 15000 });
    issues.push(...auditSnapshot(snap));
    issues.push(...(await page.evaluate(domChecks)));
    const tab = await firstTabIsSkipLink(page);
    if (tab) issues.push(tab);
  } catch (e) {
    issues.push(`audit error: ${String((e && e.message) || e).split("\n")[0]}`);
  } finally {
    await page.close().catch(() => {});
  }
  return { where, issues };
}

(async () => {
  let srv = null, DIR = null;
  if (!ARG_BASE) {
    DIR = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-gate-"));
    const env = { ...process.env, PORT: String(PORT), DATA_DIR: DIR, TOOLGATE_OFF: "1",
      TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", HELIUS_API_KEY: "", MM_OPERATOR_SECRET: "", MM_OPERATOR_SECRET_TREASURY: "",
      FALLBACK_RPC_URL: "http://127.0.0.1:9" };
    srv = spawn(process.execPath, ["server.js"], { cwd: path.join(__dirname, ".."), env, stdio: "ignore" });
    let up = false;
    for (let i = 0; i < 80; i++) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { up = true; break; } } catch (_) {} await sleep(500); }
    if (!up) { console.error("server did not come up"); try { srv.kill("SIGKILL"); } catch (_) {} process.exit(1); }
  }
  const cleanup = () => {
    if (srv) { try { srv.kill("SIGKILL"); } catch (_) {} }
    if (DIR) { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} }
  };
  const started = Date.now();
  const routes = ONLY.length ? ROUTES.filter((r) => ONLY.includes(r)) : ROUTES;
  console.log(`\nAccessibility gate — ${BASE} — ${routes.length} routes x ${VIEWPORTS.length} viewports\n`);
  const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const failures = [];
  let checked = 0;
  try {
    const jobs = [];
    for (const r of routes) for (const vp of VIEWPORTS) jobs.push({ r, vp });
    const contexts = {};
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, serviceWorkers: "block" });
      // no outbound network from a test: anything that is not the server under test is refused
      await ctx.route("**/*", (route) => { const u = route.request().url(); return u.startsWith(BASE + "/") || u === BASE || u.startsWith("data:") || u.startsWith("blob:") ? route.continue() : route.abort(); });
      contexts[vp.label] = ctx;
    }
    let next = 0;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (next < jobs.length) {
        const j = jobs[next++];
        const res = await auditRoute(contexts[j.vp.label], j.r, j.vp);
        checked++;
        if (res.issues.length) { failures.push(res); console.log(`  ✗ ${res.where}\n${res.issues.map((i) => "      - " + i).join("\n")}`); }
        else console.log(`  ✓ ${res.where}`);
      }
    }));
  } finally {
    await browser.close().catch(() => {});
    cleanup();
  }
  const secs = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`\n${checked} route/viewport checks in ${secs}s — ${failures.length ? failures.length + " FAILED" : "all passed"}`);
  process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
