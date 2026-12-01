// lib/helius-monitor.js — the Helius usage spike monitor and the daily digest.
//
// lib/helius-usage.js records; this one WATCHES. Every 10 minutes it reads the hourly buckets and
// tells the private operator chat (silent) when our own Helius traffic spikes:
//
//   total   the last FULL hour is above max(HELIUS_SPIKE_MIN_PER_HOUR, 600) AND above
//           HELIUS_SPIKE_FACTOR (3) × the median hourly total of the previous 7 days
//   caller  one caller label is above the same factor × ITS OWN median, and above a floor
//           (HELIUS_SPIKE_CALLER_MIN_PER_HOUR, 600)
//   proxy   one public-proxy IP made more than HELIUS_PROXY_IP_ALERT_PER_HOUR (2,000) REQUESTS in the
//           hour. Requests, not billed calls: a busy page that polls once a minute can send ~20 signatures a request every
//           minute, so fan-out would flag an ordinary visitor. The billed calls stay in the message.
//   pace    today's running total is on pace for more than 2 × the 7-day daily median
//           (and above HELIUS_SPIKE_MIN_PER_DAY, 7200), over COMPARABLE days only (see countingSince
//           in lib/helius-usage.js)
//
// A baseline with fewer than 6 hours of history is too thin to judge: total and caller checks stay
// silent. From 6 to 23 hours the limit is max(3 × floor, factor × the median of the hours seen).
//
// plus ONE digest line a day (~13:00 UTC): yesterday's total, change vs the 7-day median, top 3
// callers, the busiest proxy IP.
//
// ⚠️ What it cannot see: a Helius key used OUTSIDE our server never reaches lib/helius-usage, so a
// leaked key being drained from somewhere else is invisible here. This catches OUR spikes (a runaway
// loop, proxy farming). A leak needs Helius's own access-control rules on the key and the dashboard's
// usage alerts — docs/helius-usage-log.md, "Monitoring".
//
// Alert hygiene: a send that FAILED advances nothing (tgSend returns null on failure — the exact
// pattern scripts/broadcast-integrity-test.cjs exists to catch): the dedupe watermark and the digest
// date are written only after a send that returned a truthy result. One alert per condition per hour,
// and a sustained spike re-alerts at most every 6 hours. Caller labels and IPs on the public proxy are
// CLIENT-CONTROLLED text, so everything that reaches the message is escaped.
//
// Pure of I/O except through injected deps (store, send, now, env), so the test drives it with a
// fake clock and a fake sender and never touches /data or Telegram.

const usageLib = require("./helius-usage");

const STATE_KEY = "helius_monitor_v1";
const REALERT_MS = 6 * 3600 * 1000;
const MIN_CALLER_HOURS = 6;        // a caller's span (first non-zero hour to now) must reach this before its own median is used
const MIN_BASELINE_HOURS = 24;     // fewer baseline hours than this = "cold": only a very large spike alerts
const MIN_COLD_HOURS = 6;          // …and fewer than this = no judgement at all (the first hours after a deploy)
const COLD_MULT = 3;               // "very large" means COLD_MULT × the floor
const MAX_MSG_CHARS = 3800;        // Telegram refuses a message over 4,096 characters: stay well under
const MAX_LISTED = 10;             // IP lines and caller lines shown in one message
const MIN_BASELINE_DAYS = 3;
const MIN_PACE_HOURS = 6;          // don't project a day from its first few hours
const MAX_RECENT = 20;
const TICK_MS = 10 * 60 * 1000;
const MAX_ALERT_KEYS = 200;

const num = (v, d) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) && n > 0 ? n : d; };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmt = (n) => Math.round(n).toLocaleString("en-US");
const mult = (a, b) => (b > 0 ? (a / b).toFixed(1) + "×" : "n/a");

const SEE_NOTE = "This only sees calls made by OUR server. A key used from anywhere else (a leak) never shows here: for that, use Helius access-control rules and usage alerts on the key.";
const NEXT_STEP = "Next: check the Helius dashboard; if the calls are not ours, rotate the key.";
const IP_STEP = "Next: these are requests to our PUBLIC proxy, and a page left open or an Airdropper run counts too. If one IP keeps going, add a rate limit or block it; rotate the key only if the Helius dashboard shows calls we did not make.";

function thresholds(env) {
  return {
    off: String(env.HELIUS_SPIKE_ALERT_OFF || "") === "1",
    minPerHour: num(env.HELIUS_SPIKE_MIN_PER_HOUR, 600),
    factor: num(env.HELIUS_SPIKE_FACTOR, 3),
    callerMinPerHour: num(env.HELIUS_SPIKE_CALLER_MIN_PER_HOUR, 600),
    newCallerMinPerHour: num(env.HELIUS_SPIKE_NEW_CALLER_MIN_PER_HOUR, 5000),   // a label seen < 6 h: above the known steady bots (~3,240/h)
    proxyIpPerHour: num(env.HELIUS_PROXY_IP_ALERT_PER_HOUR, 2000),
    dailyFactor: num(env.HELIUS_SPIKE_DAILY_FACTOR, 2),
    minPerDay: num(env.HELIUS_SPIKE_MIN_PER_DAY, 7200),
    digestHourUtc: Math.min(23, Math.floor(num(env.HELIUS_DIGEST_HOUR_UTC, 13))),
    realertHours: REALERT_MS / 3600000,
  };
}

// deps: { usage, store:{get,set}, send(text)->Promise<truthy on delivered>, now:()=>ms, env, log }
function createMonitor(deps = {}) {
  const usage = deps.usage || usageLib;
  const store = deps.store || require("./kvstore");
  const send = deps.send;
  const now = deps.now || Date.now;
  const env = deps.env || process.env;
  const log = deps.log || ((...a) => console.warn(...a));

  let state = null;
  function loadState() {
    if (state) return state;
    let s = null;
    try { s = store.get(STATE_KEY, null); } catch (_) {}
    state = {
      alerts: (s && s.alerts && typeof s.alerts === "object") ? s.alerts : {},
      recent: (s && Array.isArray(s.recent)) ? s.recent : [],
      lastDigestDate: (s && s.lastDigestDate) || null,
      lastDigestAt: (s && s.lastDigestAt) || null,
      lastCheckAt: null, lastSendError: null,
    };
    return state;
  }
  function saveState() {
    const s = loadState();
    // bound the dedupe map: drop watermarks well past their re-alert window
    const cut = now() - 2 * REALERT_MS;
    for (const [k, v] of Object.entries(s.alerts)) if (!v || v.at < cut) delete s.alerts[k];
    const keys = Object.keys(s.alerts);
    if (keys.length > MAX_ALERT_KEYS) keys.sort((a, b) => s.alerts[a].at - s.alerts[b].at).slice(0, keys.length - MAX_ALERT_KEYS).forEach((k) => delete s.alerts[k]);
    if (s.recent.length > MAX_RECENT) s.recent = s.recent.slice(-MAX_RECENT);
    try { store.set(STATE_KEY, { alerts: s.alerts, recent: s.recent, lastDigestDate: s.lastDigestDate, lastDigestAt: s.lastDigestAt }); } catch (_) {}
  }

  // Daily totals that are comparable with today's: counted under the complete rules (see countingSince
  // in lib/helius-usage.js). The switch day itself is half old-counting, so it is left out too.
  function comparableDayTotals() {
    const all = usage.dayTotals();
    const since = typeof usage.countingSinceDay === "function" ? usage.countingSinceDay() : "";
    if (!since) return all;
    const o = {};
    for (const [d, v] of Object.entries(all)) if (d > since) o[d] = v;
    return o;
  }

  // ── Evaluation (pure reads) ──────────────────────────────────────────────────────────────────
  // Returns the findings for the last FULL hour (and today's pace). Each: { key, kind, ... }.
  function evaluate() {
    const cfg = thresholds(env);
    const t = now();
    const lastHour = usageLib.hourOf(t - 3600000);          // the previous clock hour
    const findings = [];
    const detail = usage.hourDetail(lastHour);
    const totals = usage.hourTotalsMap();

    // Baseline: hourly totals of the 168 hours BEFORE the last full hour (only hours that exist).
    const base = [];
    for (let i = 2; i <= 169; i++) { const v = totals[usageLib.hourOf(t - i * 3600000)]; if (v != null) base.push(v); }
    const warm = base.length >= MIN_BASELINE_HOURS;
    const baseMedian = usageLib.medianOf(base);

    if (detail) {
      // 1. total (silent until there are MIN_COLD_HOURS of history; cold = a higher floor, and either way
      //    never below factor × the median of the hours that exist)
      if (base.length >= MIN_COLD_HOURS) {
        const floor = warm ? cfg.minPerHour : cfg.minPerHour * COLD_MULT;
        const limit = Math.max(floor, cfg.factor * baseMedian);
        if (detail.total > limit) {
          findings.push({
            key: "total", kind: "total", hour: lastHour, n: detail.total, median: baseMedian, warm, limit, baseHours: base.length,
            topCallers: usageLib.topOf(detail.callers, 5),
            topIps: usageLib.topOf(detail.proxyIps || {}, 3),
          });
        }
      }
      // 2. one caller against its own history (the 48 h detail, zeros for hours it was silent)
      const prior = usage.hourIds().filter((h) => h < lastHour);
      const callerWarm = prior.length >= MIN_BASELINE_HOURS;
      if (prior.length >= MIN_COLD_HOURS) {
        for (const [caller, n] of Object.entries(detail.callers)) {
          const own = prior.map((h) => (usage.hourDetail(h).callers[caller] || 0));
          // A zero-filled window makes a steady NEW caller look infinite against a median of 0, so the
          // median is taken from the caller's first non-zero hour onward (silent hours after that count
          // as 0). A caller seen for fewer than MIN_CALLER_HOURS has no history to be a spike against:
          // it is judged against the higher absolute floor newCallerMinPerHour instead of being skipped.
          const first = own.findIndex((x) => x > 0);
          const span = first < 0 ? 0 : own.length - first;
          let cLimit, med = 0;
          if (span < MIN_CALLER_HOURS) cLimit = cfg.newCallerMinPerHour;
          else {
            med = usageLib.medianOf(own.slice(first));
            cLimit = Math.max(callerWarm ? cfg.callerMinPerHour : cfg.callerMinPerHour * COLD_MULT, cfg.factor * med);
          }
          if (n > cLimit) findings.push({ key: "caller:" + caller, kind: "caller", hour: lastHour, caller, n, median: med, warm: callerWarm, limit: cLimit });
        }
      }
      // 3. one public-proxy IP, by REQUESTS (the billed fan-out rides along for the message)
      for (const [ip, n] of Object.entries(detail.proxyReqs || {})) {
        if (n > cfg.proxyIpPerHour) findings.push({ key: "ip:" + ip, kind: "ip", hour: lastHour, ip, n, calls: (detail.proxyIps || {})[ip] || 0, limit: cfg.proxyIpPerHour });
      }
    }

    // 4. today's pace against the 7-day daily median
    const today = usageLib.dayOf(t);
    const allDayTotals = usage.dayTotals();
    const dayTotals = comparableDayTotals();
    const prevDays = [];
    for (let i = 1; i <= 7; i++) { const v = dayTotals[usageLib.dayOf(t - i * 86400000)]; if (v != null) prevDays.push(v); }
    const dailyMedian = usageLib.medianOf(prevDays);
    const d = new Date(t);
    const elapsedH = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
    if (prevDays.length >= MIN_BASELINE_DAYS && elapsedH >= MIN_PACE_HOURS && allDayTotals[today] != null) {
      const projected = allDayTotals[today] / (elapsedH / 24);
      if (projected > Math.max(cfg.minPerDay, cfg.dailyFactor * dailyMedian)) {
        findings.push({ key: "pace", kind: "pace", hour: lastHour, so_far: allDayTotals[today], projected, median: dailyMedian, elapsedH });
      }
    }
    return findings;
  }

  function line(f) {
    if (f.kind === "total") {
      const top = f.topCallers.map((c) => `${esc(c.k)} ${fmt(c.v)}`).join(" · ");
      const ips = f.topIps.length ? `\nTop proxy IPs: ${f.topIps.map((c) => `<code>${esc(c.k)}</code> ${fmt(c.v)}`).join(" · ")}` : "";
      return `• <b>Hourly total</b> (${esc(f.hour)}:00 UTC): <b>${fmt(f.n)}</b> calls, ${f.warm ? `${mult(f.n, f.median)} the 7-day hourly median (${fmt(f.median)})` : `${mult(f.n, f.median)} the median of the ${f.baseHours} hours seen so far (${fmt(f.median)}; under 24 h of baseline)`}; limit ${fmt(f.limit)}.\nTop callers: ${top || "none"}${ips}`;
    }
    if (f.kind === "caller") return `• <b>Caller</b> <code>${esc(f.caller)}</code>: ${fmt(f.n)} calls in ${esc(f.hour)}:00 UTC — its own median ${fmt(f.median)}${f.warm ? ` (${mult(f.n, f.median)})` : " (under 24 h of baseline)"}; limit ${fmt(f.limit)}.`;
    if (f.kind === "ip") return `• <b>Public-proxy IP</b> <code>${esc(f.ip)}</code>: ${fmt(f.n)} requests (${fmt(f.calls)} billed calls) in ${esc(f.hour)}:00 UTC; limit ${fmt(f.limit)} requests.`;
    return `• <b>Daily pace</b>: ${fmt(f.so_far)} calls so far today, on pace for ~${fmt(f.projected)} — ${mult(f.projected, f.median)} the 7-day daily median (${fmt(f.median)}).`;
  }

  // One message, always under Telegram's 4,096-character limit: the total and the pace first, then the
  // heaviest callers and IPs (at most MAX_LISTED of each, and only while the budget lasts), then a count
  // of what was left out. Every line is escaped and bounded, so the HTML can never be cut mid-tag.
  function alertText(findings) {
    const rank = { total: 0, pace: 1, caller: 2, ip: 3 };
    const sorted = findings.slice().sort((a, b) => (rank[a.kind] - rank[b.kind]) || ((b.n || b.so_far || 0) - (a.n || a.so_far || 0)));
    const onlyIps = sorted.every((f) => f.kind === "ip");
    const head = "🚨 <b>Helius usage spike</b>\n\n";
    const tail = `\n\n${onlyIps ? IP_STEP : NEXT_STEP}\n<i>${SEE_NOTE}</i>`;
    const reserve = 160;                                   // room for the "…and N more" line
    let used = head.length + tail.length + reserve;
    const lines = [], shown = { caller: 0, ip: 0 }, left = { caller: 0, ip: 0 };
    for (const f of sorted) {
      const l = line(f);
      const listed = f.kind === "caller" || f.kind === "ip";
      if (listed && (shown[f.kind] >= MAX_LISTED || used + l.length + 1 > MAX_MSG_CHARS)) { left[f.kind]++; continue; }
      lines.push(l); used += l.length + 1;
      if (listed) shown[f.kind]++;
    }
    if (left.caller || left.ip) {
      const bits = [];
      if (left.ip) bits.push(`${left.ip} more IP${left.ip === 1 ? "" : "s"}`);
      if (left.caller) bits.push(`${left.caller} more caller${left.caller === 1 ? "" : "s"}`);
      lines.push(`• …and ${bits.join(" and ")} (see /api/helius-usage).`);
    }
    const text = head + lines.join("\n") + tail;
    // Backstop: by construction this cannot trigger; a plain short message beats a refused one.
    return text.length <= 4000 ? text : `🚨 Helius usage spike: ${findings.length} findings (${findings.map((f) => f.kind).filter((k, i, a) => a.indexOf(k) === i).join(", ")}). See /api/helius-usage.`;
  }

  // Dedupe: one alert per condition per hour, and a sustained spike re-alerts at most every 6 h.
  // The 6 h window is the stricter of the two, so it alone enforces both: the same condition is
  // never sent twice inside it, whichever hour it is about.
  function due(f, t) {
    const last = loadState().alerts[f.key];
    return !last || t - last.at >= REALERT_MS;
  }

  async function safeSend(text) {
    try {
      const r = await send(text);
      loadState().lastSendError = r ? null : "send returned no message id";
      return !!r;
    } catch (e) {
      loadState().lastSendError = String(e && e.message || e).slice(0, 120);
      return false;
    }
  }

  // The 10-minute check. Returns { alerted, findings, sent, digest }. Never throws.
  async function tick() {
    const out = { alerted: [], findings: [], sent: false, digest: null };
    try {
      const cfg = thresholds(env);
      const s = loadState();
      s.lastCheckAt = now();
      if (cfg.off || typeof send !== "function") return out;
      const t = now();

      const findings = evaluate();
      out.findings = findings.map((f) => f.key);
      const fresh = findings.filter((f) => due(f, t));
      if (fresh.length) {
        const ok = await safeSend(alertText(fresh));
        if (ok) {
          out.sent = true;
          for (const f of fresh) {
            s.alerts[f.key] = { at: t, hour: f.hour, day: usageLib.dayOf(t) };
            out.alerted.push(f.key);
          }
          s.recent.push({ at: t, keys: out.alerted.slice(0, 10), headline: fresh[0].kind });
          saveState();
        } else {
          log("[helius-monitor] alert send failed — nothing marked sent, will retry next tick");
        }
      }
      out.digest = await digestIfDue();
    } catch (e) { try { log("[helius-monitor] tick failed:", e && e.message); } catch (_) {} }
    return out;
  }

  // ── The daily digest ─────────────────────────────────────────────────────────────────────────
  function buildDigest() {
    const t = now();
    const yDay = usageLib.dayOf(t - 86400000);
    const y = usage.dayDetail(yDay);
    if (!y) return null;
    const dayTotals = comparableDayTotals();
    const prev = [];
    for (let i = 2; i <= 8; i++) { const v = dayTotals[usageLib.dayOf(t - i * 86400000)]; if (v != null) prev.push(v); }
    const med = usageLib.medianOf(prev);
    let change;
    if (prev.length >= MIN_BASELINE_DAYS && med > 0) {
      const pct = (y.total - med) / med * 100;
      change = `${pct >= 0 ? "+" : ""}${pct.toFixed(0)}% vs the 7-day median (${fmt(med)})`;
    } else change = "no comparable baseline yet";
    const top = usageLib.topOf(y.callers, 3).map((c) => `${esc(c.k)} ${fmt(c.v)}`).join(" · ") || "none";
    const ips = Object.entries(y.proxyIps || {}).sort((a, b) => b[1].n - a[1].n)[0];
    const ipLine = ips ? `busiest proxy IP <code>${esc(ips[0])}</code> ${fmt(ips[1].n)}` : "no proxy traffic";
    return `📊 <b>Helius usage, ${esc(yDay)}</b>: ${fmt(y.total)} calls (${change}).\nTop callers: ${top}. ${ipLine}.\n<i>${SEE_NOTE}</i>`;
  }

  async function digestIfDue() {
    try {
      const cfg = thresholds(env);
      if (cfg.off || typeof send !== "function") return null;
      const s = loadState();
      const t = now();
      const today = usageLib.dayOf(t);
      if (new Date(t).getUTCHours() < cfg.digestHourUtc) return null;
      if (s.lastDigestDate === today) return null;
      const text = buildDigest();
      if (!text) return null;                       // no data for yesterday: nothing to say, try again next tick
      const ok = await safeSend(text);
      if (!ok) { log("[helius-monitor] digest send failed — date not marked, will retry next tick"); return { sent: false }; }
      s.lastDigestDate = today; s.lastDigestAt = t;
      saveState();
      return { sent: true };
    } catch (e) { return null; }
  }

  function status() {
    const s = loadState();
    const cfg = thresholds(env);
    return {
      enabled: !cfg.off && typeof send === "function",
      thresholds: cfg,
      lastCheckAt: s.lastCheckAt, lastSendError: s.lastSendError,
      lastDigestDate: s.lastDigestDate, lastDigestAt: s.lastDigestAt,
      recentAlerts: s.recent.slice(-MAX_RECENT),
      dedupeWatermarks: Object.fromEntries(Object.entries(s.alerts).slice(0, 50)),
      currentFindings: (() => { try { return evaluate().map((f) => ({ key: f.key, kind: f.kind, n: f.n != null ? f.n : f.so_far })); } catch (_) { return []; } })(),
    };
  }

  let timer = null, first = null;
  function start() {
    if (timer || thresholds(env).off) return false;
    timer = setInterval(() => { tick(); }, TICK_MS); if (timer.unref) timer.unref();
    first = setTimeout(() => { tick(); }, 90 * 1000); if (first.unref) first.unref();
    return true;
  }
  function stop() { if (timer) clearInterval(timer); if (first) clearTimeout(first); timer = first = null; }

  return { tick, evaluate, buildDigest, digestIfDue, status, start, stop, alertText, _state: () => loadState() };
}

module.exports = { createMonitor, thresholds, STATE_KEY, TICK_MS, REALERT_MS, esc };
