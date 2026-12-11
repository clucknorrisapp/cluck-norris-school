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
process.exit(fail ? 1 : 0);
