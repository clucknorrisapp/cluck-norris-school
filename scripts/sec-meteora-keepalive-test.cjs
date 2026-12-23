#!/usr/bin/env node
"use strict";
// Deep dive P1-004: the manual Meteora keepalive had no usd ceiling, no cooldown and no operator DM,
// and treasury-heavy rewrote treasury caps while the liquidity engine is hard-killed. Offline: calls
// the vault function directly (no operator key => it can never reach a chain) and pins the server
// route source for the parts that need a live operator to exercise.
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
let failures = 0;
const ok = (n, c, d) => { if (c) console.log("  ✓ " + n); else { failures++; console.log("  ✗ " + n + (d ? "\n      " + d : "")); } };
(async () => {
  delete process.env.MM_OPERATOR_SECRET; delete process.env.MM_OPERATOR_SECRET_TREASURY;
  const vault = require(path.join(root, "lib", "whirlpool-vault.js"));
  const fn = vault.meteoraKeepalive;
  ok("vault exports meteoraKeepalive", typeof fn === "function");
  let r = await fn({ projectId: "treasury", usd: 26, dryRun: true });
  ok("usd 26 is refused by the default $25 ceiling (before anything else — dry run too)", r && r.ok === false && /ceiling/.test(r.reason) && r.ceiling === 25, JSON.stringify(r));
  r = await fn({ projectId: "treasury", usd: 1e9 });
  ok("an absurd usd is refused", r && r.ok === false && /ceiling/.test(r.reason), JSON.stringify(r));
  r = await fn({ projectId: "treasury", usd: 25, dryRun: true });
  ok("usd 25 passes the ceiling (then stops at 'operator not set' offline)", r && r.ok === false && r.reason === "operator not set", JSON.stringify(r));
  r = await fn({ projectId: "treasury", usd: 100, maxUsd: 200, dryRun: true });
  ok("an explicit maxUsd override raises the ceiling", r && r.reason === "operator not set", JSON.stringify(r));
  r = await fn({ projectId: "treasury", usd: 30, maxUsd: -5 });
  ok("a nonsense override falls back to 25", r && r.ceiling === 25, JSON.stringify(r));

  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  const route = server.slice(server.indexOf('app.all("/api/meteora-keepalive"'), server.indexOf("// Telegram test message — fire a one-off"));
  ok("keepalive route is app.all + refuses GET run", /mutatingGetRefused\(req, res, \["run"\]\)/.test(route));
  ok("keepalive route enforces the 24h cooldown from meteoraLastKeepaliveAt", /meteoraLastKeepaliveAt/.test(route) && /429/.test(route) && /24 \* 3600 \* 1000/.test(route));
  ok("keepalive route DMs the operator on a manual buy", /tgSend\(OPERATOR_DM_FALLBACK/.test(route));
  ok("keepalive route gives the cooldown slot back when nothing was bought", (route.match(/meteoraLastKeepaliveAt", prev/g) || []).length >= 2);
  const vsrc = fs.readFileSync(path.join(root, "lib", "whirlpool-vault.js"), "utf8");
  const kfn = vsrc.slice(vsrc.indexOf("async function meteoraKeepalive"), vsrc.indexOf("async function meteoraKeepalive") + 900);
  ok("meteoraKeepalive does NOT gain a paused/kill refusal (manual owner levers work under the kill)", !/LIQ_ENGINE_KILLED|paused/.test(kfn));
  const rev = server.slice(server.indexOf("async function treasuryHeavyRevert"), server.indexOf("function treasuryHeavyCheck"));
  ok("treasuryHeavyRevert skips the setConfig rewrite while LIQ_ENGINE_KILLED", /if \(!LIQ_ENGINE_KILLED\) whirlpoolMM\.vault\.setConfig/.test(rev));
  const arm = server.slice(server.indexOf("async function treasuryHeavyArm"), server.indexOf("let _treasuryHeavyReverting"));
  ok("treasuryHeavyArm refuses to arm while LIQ_ENGINE_KILLED", /if \(LIQ_ENGINE_KILLED\) return \{ armed: false/.test(arm));
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
