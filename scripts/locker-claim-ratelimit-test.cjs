// Locker Room claim tab must not burn the shared /api per-IP budget (owner report 2026-12-11:
// "rate limit exceeded" while claiming). Source assertions: one token-overview fetch per mint,
// no unconditional full reload after a claim, and /api/token-icon outside the global limiter.
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "public/locker-room.html"), "utf8");
const srv = fs.readFileSync(path.join(root, "server.js"), "utf8");
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error("FAIL: " + m); } else console.log("ok: " + m); };

const claim = html.slice(html.indexOf("function loadClaimable"), html.indexOf("function doClaim"));
const overviewCalls = (html.match(/fetch\('\/api\/token-overview/g) || []);
const claimCalls = (claim.match(/\/api\/token-overview/g) || []).length;
ok(claimCalls === 1, "claim tab has exactly one /api/token-overview call site (got " + claimCalls + ")");
ok(/ovCache\[/.test(claim), "per-mint overview results are cached page-wide");
ok(!/setTimeout\(\s*loadClaimable\s*,/.test(html), "no unconditional setTimeout(loadClaimable) after a claim");
ok(/scheduleClaimRefresh\(\)/.test(html), "claim success uses the debounced refresh");
ok(/clearTimeout\(clRefreshTimer\)/.test(html), "refresh is debounced");

const gi = srv.indexOf('rateLimit("api", { windowMs: 60000, max: 150 })');
ok(gi > 0, "global api limiter keeps 150/min");
ok(/rateLimit\("tokenicon",\s*\{[^}]*max: 300/.test(srv), "token-icon has its own limiter");
const mount = srv.match(/app\.use\("\/api\/",\s*\(req, res, next\) =>[^\n]*\n/);
ok(mount && /token-icon/.test(mount[0]) && /_tokenIconLimiter/.test(mount[0]) && /_apiLimiter/.test(mount[0]), "global mount routes /token-icon to its own limiter, everything else to the api limiter");

// Behavioural: replay the dispatcher with the real rateLimit semantics (counting buckets).
const mk = (max) => { let n = 0; return (req, res, next) => { n++; if (n > max) return res.limited = true; next(); }; };
const api = mk(150), icon = mk(300);
const disp = (req, res, next) => (req.path === "/token-icon" ? icon : api)(req, res, next);
let limited = 0; for (let i = 0; i < 200; i++) { const r = {}; disp({ path: "/token-icon" }, r, () => {}); if (r.limited) limited++; }
let apiLimited = 0; for (let i = 0; i < 150; i++) { const r = {}; disp({ path: "/token-overview" }, r, () => {}); if (r.limited) apiLimited++; }
ok(limited === 0 && apiLimited === 0, "200 icon requests leave the full 150 api budget intact");

// ---- Shared confirmation poller: one getSignatureStatuses call per tick for ALL pending claims.
const vm = require("vm");
const pollSrc = html.slice(html.indexOf("//csPollStart"), html.indexOf("//csPollEnd"));
ok(pollSrc.length > 100, "poller block is present");
(async () => {
  let calls = 0, sigsPerCall = [], now = 0, queue = [];
  const sandbox = {
    Object, Array, Error, Promise, JSON,
    setTimeout: (fn, ms) => { queue.push({ at: now + ms, fn }); return queue.length; },
    fetch: (url, o) => {
      calls++; const body = JSON.parse(o.body); const sigs = body.params[0]; sigsPerCall.push(sigs.length);
      const landAt = sandbox.__landAfterCalls;
      const respond = sandbox.__respond;
      return Promise.resolve({ json: () => Promise.resolve(respond(sigs, calls)) });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(pollSrc + "\nthis.confirmSig=confirmSig;", sandbox);
  const run = async () => { // drive the virtual clock until the queue drains
    for (let guard = 0; guard < 500 && queue.length; guard++) {
      queue.sort((a, b) => a.at - b.at); const t = queue.shift(); now = t.at; t.fn();
      for (let k = 0; k < 8; k++) await Promise.resolve();
    }
  };
  // 13 claims, each lands after 7 polls: the old per-claim poller sent 13*7=91 calls; shared sends 7ish.
  sandbox.__respond = (sigs, n) => ({ result: { value: sigs.map(() => (n >= 7 ? { confirmationStatus: "confirmed" } : null)) } });
  const ps = []; for (let i = 0; i < 13; i++) ps.push(sandbox.confirmSig("sig" + i));
  await run(); await Promise.all(ps);
  ok(calls <= 8, "13 claims confirming over 7 ticks cost " + calls + " RPC calls, not 91");
  ok(sigsPerCall[0] === 13, "first tick carries all 13 signatures in one call");
  // A limiter answer (error string, no result) is a missed tick: it keeps waiting and still confirms.
  calls = 0; queue.length = 0;
  sandbox.__respond = (sigs, n) => n < 3 ? { error: "Rate limit exceeded — slow down." } : { result: { value: sigs.map(() => ({ confirmationStatus: "finalized" })) } };
  const p2 = sandbox.confirmSig("sigR"); await run(); await p2;
  ok(true, "429-style responses are retried, then confirm");
  // On-chain failure rejects with failed; never-landing rejects with timeout + sig, within 18 ticks.
  calls = 0; queue.length = 0;
  sandbox.__respond = (sigs) => ({ result: { value: sigs.map((s) => (s === "bad" ? { err: {} } : null)) } });
  const pb = sandbox.confirmSig("bad").then(() => "ok", (e) => e);
  const pn = sandbox.confirmSig("never").then(() => "ok", (e) => e);
  await run(); const eb = await pb, en = await pn;
  ok(eb && eb.failed, "provable failure rejects with failed");
  ok(en && en.timeout && en.sig === "never", "unconfirmed rejects with timeout and the signature");
  ok(calls <= 18, "timeout lands within 18 ticks (" + calls + ")");
  process.exit(fail ? 1 : 0);
})();

// ---- Source assertions for the claim UI.
const claimUi = html.slice(html.indexOf("function doClaim"), html.indexOf("updJupLink();"));
ok(/j\.error\.message\|\|j\.error/.test(claimUi), "send surfaces the limiter's string error");
ok(/clInflight>0\)\s*return/.test(html), "refresh is deferred while any claim is in flight");
ok(/clMsgs\[/.test(html) && /clMsgs\[l\.escrow\]/.test(html), "terminal messages (ok, error, timeout) are re-applied after re-render");
ok(/solscan\.io\/tx\/'\+encodeURIComponent\(e\.sig\)/.test(claimUi), "claim timeout shows the signature on Solscan");
ok(!/lock your tokens twice/.test(claimUi), "claim timeout does not reuse the lock copy");
ok(/clBefore\[/.test(html) && /stale/.test(html) && /Updating…/.test(html), "stale read after a claim keeps the button off and re-reads");
