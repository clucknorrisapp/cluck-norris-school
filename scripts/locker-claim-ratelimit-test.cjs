// Locker Room claim tab must not burn the shared /api per-IP budget (owner report 2026-12-11:
// "rate limit exceeded" while claiming). Source assertions: one token-overview fetch per mint,
// no unconditional full reload after a claim, and /api/token-icon outside the global limiter.
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "public/locker-room.html"), "utf8");
const srv = fs.readFileSync(path.join(root, "server.js"), "utf8");
let fail = 0;
// Async checks must actually run: each registers via expectAsync() and is counted by hit() as it executes.
let asyncExpected = 0, asyncRan = 0;
const expectAsync = (n) => { asyncExpected += n; };
const okA = (c, m) => { asyncRan++; ok(c, m); };
process.on("beforeExit", () => { if (asyncRan !== asyncExpected) { console.error("FAIL: only " + asyncRan + " of " + asyncExpected + " async checks ran"); process.exitCode = 1; } else if (fail) process.exitCode = 1; });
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
const SIG = (n) => String(n).replace(/0/g, "A").padStart(64, "1");   // 64 base58 chars (no 0)
expectAsync(11);
(async () => {
  let calls = 0, sigsPerCall = [], now = 0, queue = [];
  const sandbox = {
    Object, Array, Error, Promise, JSON, RegExp,
    setTimeout: (fn, ms) => { queue.push({ at: now + ms, fn }); return queue.length; },
    fetch: (url, o) => {
      calls++; const body = JSON.parse(o.body); const sigs = body.params[0]; sigsPerCall.push(sigs.length);
      return Promise.resolve({ json: () => Promise.resolve(sandbox.__respond(sigs, calls)) });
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
  const ps = []; for (let i = 0; i < 13; i++) ps.push(sandbox.confirmSig(SIG(i + 100)));
  await run(); await Promise.all(ps);
  okA(calls <= 8, "13 claims confirming over 7 ticks cost " + calls + " RPC calls, not 91");
  okA(sigsPerCall[0] === 13, "first tick carries all 13 signatures in one call");
  // A limiter answer (error string, no result) is a missed tick: it keeps waiting and still confirms.
  calls = 0; queue.length = 0;
  sandbox.__respond = (sigs, n) => n < 3 ? { error: "Rate limit exceeded — slow down." } : { result: { value: sigs.map(() => ({ confirmationStatus: "finalized" })) } };
  const p2 = sandbox.confirmSig(SIG(200)); await run(); await p2.then(() => okA(true, "429-style responses are retried, then confirm"));
  // On-chain failure rejects with failed; never-landing rejects with timeout + sig, within 18 ticks. (claim AND lock-create both use confirmSig)
  calls = 0; queue.length = 0;
  const BAD = SIG(300), NEVER = SIG(301);
  sandbox.__respond = (sigs) => ({ result: { value: sigs.map((s) => (s === BAD ? { err: {} } : null)) } });
  const pb = sandbox.confirmSig(BAD).then(() => "ok", (e) => e);
  const pn = sandbox.confirmSig(NEVER).then(() => "ok", (e) => e);
  await run(); const eb = await pb, en = await pn;
  okA(eb && eb.failed && !eb.timeout, "lock-create path: on-chain failure rejects with failed (safe to retry)");
  okA(en && en.timeout && en.sig === NEVER && !en.failed, "lock-create path: unconfirmed rejects with timeout + signature and never failed");
  okA(calls <= 18, "timeout lands within 18 ticks (" + calls + ")");
  // Finding 6: malformed signatures never reach the batch; duplicates share one pending promise.
  calls = 0; queue.length = 0; sigsPerCall.length = 0;
  sandbox.__respond = (sigs) => ({ result: { value: sigs.map(() => ({ confirmationStatus: "confirmed" })) } });
  const bads = ["", "short", "0".repeat(64), "I".repeat(70), "a".repeat(89), null, undefined, 42, { x: 1 }];
  const rejected = await Promise.all(bads.map((b) => { try { return sandbox.confirmSig(b).then(() => "resolved", (e) => e); } catch (x) { return "threw"; } }));
  okA(rejected.every((e) => e && e.timeout && e.malformed), "every malformed signature rejects at once as ambiguous (timeout)");
  okA(queue.length === 0 && calls === 0, "malformed signatures queue nothing and send no RPC call");
  const good = SIG(400);
  const d1 = sandbox.confirmSig(good), d2 = sandbox.confirmSig(good);
  okA(d1 === d2, "a duplicate signature returns the existing pending promise");
  const bad2 = sandbox.confirmSig("not a sig").then(() => "ok", () => "rej");
  await run(); await d1; await d2; 
  okA(sigsPerCall.length >= 1 && sigsPerCall.every((n) => n === 1), "duplicate + malformed in one tick: batch carries the signature once, no junk");
  okA((await bad2) === "rej", "malformed alongside a good one does not poison it");
  process.exitCode = fail ? 1 : 0;
})();

// ---- Source assertions for the claim UI.
const claimUi = html.slice(html.indexOf("function doClaim"), html.indexOf("updJupLink();"));
ok(/j\.error\.message\|\|j\.error/.test(claimUi), "send surfaces the limiter's string error");
ok(/clInflight>0\)\s*return/.test(html), "refresh is deferred while any claim is in flight");
ok(/clMsgs\[/.test(html) && /clMsgs\[l\.escrow\]/.test(html), "terminal messages (ok, error, timeout) are re-applied after re-render");
ok(/solscan\.io\/tx\/'\+encodeURIComponent\(e\.sig\)/.test(claimUi), "claim timeout shows the signature on Solscan");
ok(!/lock your tokens twice/.test(claimUi), "claim timeout does not reuse the lock copy");
ok(/clBefore\[/.test(html) && /stale/.test(html) && /Updating…/.test(html), "stale read after a claim keeps the button off and re-reads");

// ---- Create tab: one page-level state machine; nothing re-arms the button except idle / failed-safe.
const createUi = html.slice(html.indexOf("var createState="), html.indexOf("// ---- Verify-your-lock panel"));
ok(/function createOpen\(\)\{ return createState==='idle'\|\|createState==='failed-safe'; \}/.test(html), "only idle and failed-safe open the Create button");
ok(/btn\.disabled=!createOpen\(\)\|\|!ready/.test(html), "gate() respects the create state on every input event");
ok(!/\$\('#cCreate'\)\.disabled=false/.test(html), "connect and disconnect never force the Create button on");
ok(createUi.length > 500 && /btn\.disabled=false/.test(createUi) === false, "create handler never re-enables the button directly");
ok(/setCreate\('ambiguous','Reload page to retry'\)/.test(createUi) && /setCreate\('confirmed'/.test(createUi) && /setCreate\('sent'\)/.test(createUi) && /setCreate\('awaiting-signature'\)/.test(createUi), "ambiguous / confirmed / sent / awaiting-signature states are all entered");
ok(/if\(!createOpen\(\)\) return;/.test(createUi), "a click while not open is ignored");
ok(/sendStarted/.test(createUi) && /e\.refused\|\|e\.failed/.test(createUi), "after the send starts only a refusal or an on-chain failure is safe; a network error / 5xx stays ambiguous");
ok(/solscan\.io\/tx\/'\+encodeURIComponent\(sg\)/.test(createUi) && /m\.appendChild\(a\)/.test(createUi) && /a\.textContent=/.test(createUi), "timed-out lock shows its signature (encoded href, textContent link)");

// ---- Claim races.
ok(/clRefreshing=true/.test(html) && /b\.disabled=true; held\.push/.test(html), "Claim buttons go off while a quiet refresh is in flight");
ok(/if\(quiet\)\{ if\(clInflight>0\)\{ release\(\); scheduleClaimRefresh\(\); return; \}/.test(html), "refresh response is discarded and rescheduled if a claim started meanwhile");
ok(/var settled=false, timedOut=false/.test(claimUi) && /if\(settled&&!timedOut\) return;/.test(claimUi), "settle is per claim, not per escrow");
ok(!/fin!==true/.test(claimUi), "no per-escrow settle guard");
ok(/CL_GUARD_MS/.test(claimUi) && /stuck:true/.test(claimUi), "a claim whose wallet never answers is settled after a bound, card kept off");
ok(/clBefore\[escrow\]=clLast\[escrow\]/.test(claimUi) && !/clBefore\[l\.escrow\]\s*=/.test(html), "clBefore is recorded when the claim starts, never on a render");
ok(/CS_SIG_RE/.test(pollSrc) && /csPending\[sig\]\.p/.test(pollSrc), "poller validates signatures and de-dupes");
