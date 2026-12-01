// lib/helius-usage.js — first-party Helius call attribution.
//
// Answers the question "what is burning our Helius credits?" precisely, instead
// of guessing from the vendor dashboard (which shows method + IP but not WHICH
// of our subsystems made the call). Two chokepoints cover every Helius call we make:
//
//   1. rpc.rpcFetch — our rpcCall wrappers, the /api/helius-rpc proxy, AND the
//      Orca/Meteora SDK Connections (built with fetch: rpcFetch). It notes the call
//      itself (noteBody) after a clean response, so a failed-over attempt is not counted twice.
//   2. hfetch(url, init, caller) — a drop-in for fetch() at every place that talks to Helius
//      DIRECTLY (mainnet.helius-rpc.com JSON-RPC and the api.helius.xyz Enhanced-Transactions
//      REST API). It notes the call and then returns EXACTLY what fetch(url, init) returns — same
//      promise, same errors, same timeout — so wrapping a call site changes nothing it sends or
//      gets back. fetchAs(caller) gives the same thing as a `fetch:` option for a web3.js Connection.
//
// A call must flow through exactly ONE of the two: a site that already goes through
// rpc.rpcFetch must not also be wrapped in hfetch (that would count it twice).
// scripts/helius-usage-test.cjs scans the source for a bare fetch() aimed at Helius.
//
// Attribution: an explicit `caller` label (the subsystem) wins; otherwise it comes from the
// JSON-RPC `id` label our callers already pass (e.g. "autopsy-sigs-3" -> "autopsy-sigs"). SDK
// calls carry a numeric id and bucket as "sdk" — itself the tell: a big "sdk" getAccountInfo
// count == the liquidity-engine read layer, not the public tools.
//
// Which key served the call is recorded as "k1" (HELIUS_API_KEY), "k2" (HELIUS_API_KEY_2) or
// "other" — NEVER the key itself. Public proxy calls also record the CLIENT IP so external
// farming of the raw proxy is visible with actionable addresses.
//
// Data (persisted to the kvstore, /data, so a restart doesn't lose the picture; every map bounded):
//   days   — per UTC day, KEEP_DAYS: methods, callers, endpoints, keys, proxyIps, total
//   hours  — per UTC hour, KEEP_HOURS (48): total, callers, keys, proxyIps (billed calls per IP: the
//            fan-out) and proxyReqs (REQUESTS per IP: what the per-IP alert counts)  (the spike monitor's input)
//   hourTotals — per UTC hour, KEEP_HOUR_TOTALS (8 days): just the total (the 7-day hourly baseline)
//   countingSince — the UTC day this build started counting EVERY direct call. Daily totals persisted
//            before it left out roughly 60 call sites, so the monitor leaves those days (and the switch
//            day itself, which is half old-counting) out of its pace and digest baselines.
//
// Everything is best-effort and wrapped so telemetry can NEVER break a Helius call.
//
// ⚠️ This sees only what OUR SERVER sends. A Helius key used from anywhere else (a leaked key)
// never shows here — that needs Helius's own access-control rules and usage alerts.

const kv = require("./kvstore");

const KV_KEY = "helius_usage_v1";
const KEEP_DAYS = 14;
const KEEP_HOURS = 48;
const KEEP_HOUR_TOTALS = 8 * 24;
const MAX_PROXY_IPS = 400; // bound the per-day proxy-IP map; keep the heaviest
// bound the per-day caller map too: for non-batch bodies the label is callerFromId(id), and the
// public /api/helius-rpc proxy forwards the client's own JSON-RPC id — an anonymous client could
// otherwise grow this map (persisted into the shared kvstore blob) without limit.
const MAX_CALLERS = 400;
// The hourly maps are smaller than the daily ones on purpose: there are 48 of them in the same blob.
const MAX_HOUR_CALLERS = 120;
const MAX_HOUR_IPS = 80;
const MAX_METHODS = 200;   // bound the per-day method map (a JSON-RPC method name is client text on the proxy)

const HELIUS_RPC_HOST = "mainnet.helius-rpc.com";
const HELIUS_REST_HOST = "api.helius.xyz";

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const hourOf = (ms) => new Date(ms).toISOString().slice(0, 13);   // "2026-11-30T13"

// "autopsy-sigs-3" -> "autopsy-sigs"; pure-numeric SDK ids -> "sdk".
function callerFromId(id) {
  if (id == null) return "sdk";
  let s = String(id);
  if (/^\d+$/.test(s)) return "sdk"; // web3.js / SDK Connections use numeric ids
  s = s.replace(/-\d+$/, "");                 // strip trailing page/index (-3)
  s = s.replace(/-[0-9a-zA-Z]{6,}$/, "");     // strip trailing address/hex shard
  return s.slice(0, 48) || "sdk";
}

function bump(obj, key, by) { if (key) obj[key] = (obj[key] || 0) + (by || 1); }

// Add `by` to obj[key], but never let obj grow past `max` distinct keys: past the cap new keys fold
// into "other" (an already-present key still counts normally).
function bumpBounded(obj, key, by, max) {
  if (obj[key] == null && Object.keys(obj).length >= max) key = "other";
  bump(obj, key, by);
}

// Which configured Helius key does this URL carry? "k1" / "k2" / "other" — never the key itself.
// null when the URL is not a Helius host at all.
function keyTagOf(url, env) {
  try {
    const u = url instanceof URL ? url : new URL(String(url));
    const h = u.hostname;
    if (!(h.endsWith("helius-rpc.com") || h.endsWith("helius.xyz"))) return null;
    const k = u.searchParams.get("api-key");
    if (!k) return "other";
    if (env.HELIUS_API_KEY && k === env.HELIUS_API_KEY) return "k1";
    if (env.HELIUS_API_KEY_2 && k === env.HELIUS_API_KEY_2) return "k2";
    return "other";
  } catch (_) { return null; }
}

// "/v0/transactions" -> getEnhancedTransactions; "/v0/addresses/<a>/transactions" ->
// getEnhancedTransactionsByAddress; anything else keeps a short, address-free label.
function restMethodOf(pathname) {
  const p = String(pathname || "");
  if (/^\/v0\/transactions\/?$/.test(p)) return "getEnhancedTransactions";
  if (/^\/v0\/addresses\/[^/]+\/transactions\/?$/.test(p)) return "getEnhancedTransactionsByAddress";
  return ("rest:" + p.split("/").filter(Boolean).slice(0, 2).join("/")).replace(/[^\w:.-]/g, "").slice(0, 40);
}

function medianOf(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function topOf(obj, n) {
  return Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ k, v }));
}

// deps: { store:{get,set}, now:()=>ms, env, fetchImpl:()=>fetch, autoFlush:boolean }.
// The module's default instance below binds the real kvstore, clock and process.env; tests build
// their own so nothing touches /data.
function create(deps = {}) {
  const store = deps.store || kv;
  const now = deps.now || Date.now;
  const env = deps.env || process.env;
  const getFetch = deps.fetchImpl || (() => fetch);

  // day -> { methods, callers, endpoints, keys, proxyIps:{ip:{n,eps}}, total }
  let days = {};
  // "YYYY-MM-DDTHH" -> { total, callers, keys, proxyIps:{ip:calls}, proxyReqs:{ip:requests} }
  let hours = {};
  // "YYYY-MM-DDTHH" -> total
  let hourTotals = {};
  let dirty = false;
  // "" = every stored day was counted completely (a fresh install). Otherwise the UTC day counting
  // switched to the complete rules; days up to and including it are not comparable with later ones.
  let countingSince = "";

  function load() {
    try {
      const s = store.get(KV_KEY, null);
      if (s && s.days) days = s.days;
      if (s && s.hours) hours = s.hours;
      if (s && s.hourTotals) hourTotals = s.hourTotals;
      if (s && typeof s.countingSince === "string") countingSince = s.countingSince;
      else if (s && s.days && Object.keys(s.days).length) {
        // data written by the build that counted only rpcFetch traffic: stamp the switch, and write it
        // NOW so a restart before the first flush cannot move the stamp to a later day.
        countingSince = dayOf(now());
        try { store.set(KV_KEY, { days, hours, hourTotals, countingSince }); } catch (_) {}
      }
    } catch (_) {}
  }
  load();

  function dayBucket(d) {
    if (!days[d]) days[d] = { methods: {}, callers: {}, endpoints: {}, keys: {}, proxyIps: {}, total: 0 };
    const b = days[d];
    if (!b.keys) b.keys = {};      // days persisted before keys were tracked
    return b;
  }
  function hourBucket(h) {
    if (!hours[h]) hours[h] = { total: 0, callers: {}, keys: {}, proxyIps: {}, proxyReqs: {} };
    return hours[h];
  }

  function prune() {
    const t = now();
    const cutDay = dayOf(t - KEEP_DAYS * 86400000);
    for (const d of Object.keys(days)) if (d < cutDay) delete days[d];
    const cutHour = hourOf(t - KEEP_HOURS * 3600000);
    for (const h of Object.keys(hours)) if (h < cutHour) delete hours[h];
    const cutTot = hourOf(t - KEEP_HOUR_TOTALS * 3600000);
    for (const h of Object.keys(hourTotals)) if (h < cutTot) delete hourTotals[h];
  }

  // Record one logical Helius call (method + caller). host is the endpoint served; keyTag "k1"/"k2"/"other".
  function note(method, caller, host, keyTag) {
    try {
      const t = now();
      const b = dayBucket(dayOf(t));
      b.total++;
      bumpBounded(b.methods, method || "unknown", 1, MAX_METHODS);
      caller = caller || "sdk";
      // The day map and the hour map fold independently, each against its own cap: a full day map
      // (preloaded with one-off labels) must never relabel the hour map's entry as "other".
      bumpBounded(b.callers, caller, 1, MAX_CALLERS);
      if (host) bump(b.endpoints, host, 1);
      if (keyTag) bump(b.keys, keyTag, 1);

      const h = hourOf(t);
      const hb = hourBucket(h);
      hb.total++;
      bumpBounded(hb.callers, caller, 1, MAX_HOUR_CALLERS);
      if (keyTag) bump(hb.keys, keyTag, 1);
      hourTotals[h] = (hourTotals[h] || 0) + 1;
      dirty = true;
    } catch (_) {}
  }

  // Record a JSON-RPC request body (object or batch array) seen at rpc.rpcFetch. `url` (the endpoint
  // actually served) gives the key tag; `callerOverride` replaces the id-derived label.
  // A public proxy passes callerOverride so a client-chosen JSON-RPC id never becomes a label.
  function noteBody(body, host, url, callerOverride) {
    try {
      let parsed = body;
      if (typeof body === "string") parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const tag = url ? (keyTagOf(url, env) || "nonhelius") : null;
      for (const it of items) {
        if (!it || typeof it.method !== "string") continue;
        note(it.method, callerOverride || (Array.isArray(parsed) ? "batch" : callerFromId(it.id)), host, tag);
      }
    } catch (_) {}
  }

  // Record a call about to be made by fetch(url, init) to a Helius host. A non-Helius URL is ignored
  // (so a site that may point at a public RPC can be wrapped without counting it).
  function noteFetch(url, init, caller) {
    try {
      const u = url instanceof URL ? url : new URL(String(url && url.url ? url.url : url));
      const tag = keyTagOf(u, env);
      if (!tag) return;
      const label = caller ? String(caller).slice(0, 48) : null;
      if (u.hostname.endsWith("helius.xyz")) {
        note(restMethodOf(u.pathname), label || "helius-rest", u.hostname, tag);
        return;
      }
      let items = null;
      try {
        const b = init && init.body;
        if (typeof b === "string") { const p = JSON.parse(b); items = Array.isArray(p) ? p : [p]; }
      } catch (_) {}
      if (!items || !items.length) { note("unknown", label || "helius-rpc", u.hostname, tag); return; }
      for (const it of items) {
        if (!it || typeof it.method !== "string") { note("unknown", label || "helius-rpc", u.hostname, tag); continue; }
        note(it.method, label || (items.length > 1 ? "batch" : callerFromId(it.id)), u.hostname, tag);
      }
    } catch (_) {}
  }

  // fetch(url, init) with the call counted first. Returns fetch's own promise untouched: it is NOT
  // an async wrapper, so a synchronous throw, a rejection and the Response are exactly what a bare
  // fetch() would have produced.
  function hfetch(url, init, caller) {
    try { noteFetch(url, init, caller); } catch (_) {}
    return getFetch()(url, init);
  }

  // A `fetch:` option for a web3.js Connection: every JSON-RPC request it makes is counted under `caller`.
  function fetchAs(caller) {
    return (url, init) => hfetch(url, init, caller);
  }

  // Record a public-proxy hit with the client IP so farming is traceable.
  // endpoint is a label ("helius-rpc" / "helius-tx"); count is the fan-out size
  // (batch length / signature count) so one IP can't hide amplification. Each call is also ONE request.
  function noteProxy(ip, endpoint, count) {
    try {
      ip = String(ip || "unknown").slice(0, 60);
      count = Math.max(1, Number(count) || 1);
      const t = now();
      const b = dayBucket(dayOf(t));
      let rec = b.proxyIps[ip];
      if (!rec) {
        let inherit = 0;
        if (Object.keys(b.proxyIps).length >= MAX_PROXY_IPS) {
          // Space-saving eviction: the lightest IP makes room and the newcomer INHERITS its count, so
          // a heavy newcomer climbs past the rest instead of being re-admitted at zero every time.
          let minIp = null, min = Infinity;
          for (const [k, v] of Object.entries(b.proxyIps)) if (v.n < min) { min = v.n; minIp = k; }
          if (minIp) { inherit = min; delete b.proxyIps[minIp]; }
        }
        rec = b.proxyIps[ip] = { n: inherit, eps: {} };
      }
      rec.n += count; bump(rec.eps, endpoint, count);

      // Hourly per-IP: calls (the fan-out, for display) and REQUESTS (what the alert counts: a busy page
      // that polls once a minute can send ~20 signatures a request, so fan-out says little about how often a client calls).
      // Same space-saving rule at a smaller bound, ordered by requests; only the request count is
      // inherited (an over-estimate by at most the lightest IP's requests — it errs toward alerting only
      // when 80 IPs are already busy), the call count simply starts at what was seen.
      const hb = hourBucket(hourOf(t));
      if (!hb.proxyReqs) hb.proxyReqs = {};          // buckets persisted before this counter
      let inheritReqs = 0;
      if (hb.proxyIps[ip] == null && Object.keys(hb.proxyIps).length >= MAX_HOUR_IPS) {
        let minIp = null, min = Infinity;
        for (const k of Object.keys(hb.proxyIps)) { const v = hb.proxyReqs[k] || 0; if (v < min) { min = v; minIp = k; } }
        if (minIp) { inheritReqs = min; delete hb.proxyIps[minIp]; delete hb.proxyReqs[minIp]; }
      }
      hb.proxyIps[ip] = (hb.proxyIps[ip] || 0) + count;
      hb.proxyReqs[ip] = (hb.proxyReqs[ip] || inheritReqs) + 1;
      dirty = true;
    } catch (_) {}
  }

  function flush() { if (!dirty) return; try { prune(); store.set(KV_KEY, { days, hours, hourTotals, countingSince }); } catch (_) {} dirty = false; }
  let timer = null;
  if (deps.autoFlush !== false) { timer = setInterval(flush, 30000); if (timer.unref) timer.unref(); }

  function summary(nDays = 7, topN = 25) {
    const dates = Object.keys(days).sort().slice(-nDays);
    const methods = {}, callers = {}, endpoints = {}, keys = {}, proxyIps = {};
    let total = 0;
    const series = [];
    for (const d of dates) {
      const b = days[d];
      series.push({ date: d, total: b.total });
      total += b.total;
      for (const [k, v] of Object.entries(b.methods)) bump(methods, k, v);
      for (const [k, v] of Object.entries(b.callers)) bump(callers, k, v);
      for (const [k, v] of Object.entries(b.endpoints || {})) bump(endpoints, k, v);
      for (const [k, v] of Object.entries(b.keys || {})) bump(keys, k, v);
      for (const [ip, v] of Object.entries(b.proxyIps || {})) {
        const t = proxyIps[ip] || (proxyIps[ip] = { n: 0, eps: {} });
        t.n += v.n; for (const [e, c] of Object.entries(v.eps || {})) bump(t.eps, e, c);
      }
    }
    const proxyList = Object.entries(proxyIps).sort((a, b) => b[1].n - a[1].n).slice(0, topN)
      .map(([ip, v]) => ({ ip, n: v.n, endpoints: topOf(v.eps, 4) }));
    const proxyTotal = Object.values(proxyIps).reduce((s, v) => s + v.n, 0);
    const proxyIpVals = Object.values(proxyIps).map(v => v.n).sort((a, b) => b - a);
    const share = (n) => proxyTotal ? +(proxyIpVals.slice(0, n).reduce((s, x) => s + x, 0) / proxyTotal * 100).toFixed(1) : 0;
    return {
      rangeDays: nDays,
      note: "Attributes Helius calls by our subsystem. caller 'sdk' = Orca/Meteora SDK + web3.js Connection reads (the liquidity engine). 'batch' = batched calls. proxyIps covers ONLY the public raw proxies (helius-rpc / helius-tx) — that's where external farming would show.",
      total,
      series,
      topMethods: topOf(methods, 20),
      topCallers: topOf(callers, 25),
      keysUsed: keys,                           // which key served the calls: k1 / k2 / other / nonhelius
      endpointsServed: endpoints,               // failover visibility (primary vs backup vs public node)
      proxy: {
        totalCalls: proxyTotal,
        distinctIps: Object.keys(proxyIps).length,
        concentration: { topIpPct: share(1), top5IpPct: share(5) },
        topIps: proxyList,
      },
    };
  }

  // ── Hourly reads (the spike monitor's input; also served by GET /api/helius-usage) ──────────────
  // The hour ids that exist in the 48 h detail, oldest first.
  function hourIds() { return Object.keys(hours).sort(); }
  function hourDetail(h) { return hours[h] || null; }
  function hourTotalsMap() { return hourTotals; }
  function dayTotals() { const o = {}; for (const [d, b] of Object.entries(days)) o[d] = b.total; return o; }
  function dayDetail(d) { return days[d] || null; }
  function countingSinceDay() { return countingSince; }

  // Hourly series for the API: last `n` hours (default all 48), with the top callers of each.
  function hourly(n = KEEP_HOURS, topN = 5) {
    return Object.keys(hours).sort().slice(-n).map((h) => {
      const b = hours[h];
      const topIp = topOf(b.proxyIps || {}, 1)[0] || null;
      return { hour: h, total: b.total, topCallers: topOf(b.callers, topN), keys: b.keys || {}, topProxyIp: topIp ? { ip: topIp.k, n: topIp.v, requests: (b.proxyReqs || {})[topIp.k] || 0 } : null };
    });
  }

  function reset() { days = {}; hours = {}; hourTotals = {}; dirty = false; }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return {
    note, noteBody, noteFetch, noteProxy, hfetch, fetchAs, summary, flush, hourly,
    hourIds, hourDetail, hourTotalsMap, dayTotals, dayDetail, countingSinceDay, reset, stop,
    _state: () => ({ days, hours, hourTotals }),
  };
}

const inst = create();

module.exports = Object.assign({}, inst, {
  create,
  // pure helpers, exported for the monitor and the tests
  callerFromId, keyTagOf, restMethodOf, medianOf, hourOf, dayOf, topOf,
  LIMITS: { KEEP_DAYS, KEEP_HOURS, KEEP_HOUR_TOTALS, MAX_PROXY_IPS, MAX_CALLERS, MAX_HOUR_CALLERS, MAX_HOUR_IPS, MAX_METHODS },
});
