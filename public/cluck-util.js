/* Cluck Norris — shared browser helpers.
 *
 * WHY THIS EXISTS: the same four functions had been re-typed on nearly every tool
 * page, and the copies had drifted. Two of the drifts mattered:
 *
 *   esc()  — 16 copies, FOUR of which did not escape the single quote
 *            (buyspecial-dashboard, buyspecial-optin, locker-room, stats). Those
 *            pages happened to be safe because they interpolate into double-quoted
 *            attributes — but they render attacker-controlled token metadata
 *            (symbol, name, icon URL), so they were one single-quoted attribute
 *            away from a live XSS. The version here escapes & < > " ' always.
 *
 *   rpc()  — 6 copies, one of which (buyspecial-dashboard) returned the raw
 *            JSON-RPC envelope instead of throwing on `error`, so failures came
 *            back as undefined further down instead of surfacing.
 *
 * ⚠️ public/ is NOT statically mounted — this file needs its explicit app.get
 * route in server.js, and the <script src> tag must come BEFORE any code that
 * calls these.
 */
(function (global) {
  "use strict";

  // Escape for HTML text AND attribute contexts. The single quote is included on
  // purpose: without it, a value landing in a single-quoted attribute can break
  // out. Token names/symbols come from chain metadata and are attacker-set.
  var ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ESC_MAP[c]; });
  }

  // JSON-RPC through our own proxy (which holds the key and enforces a
  // method allow-list). Throws on a JSON-RPC error so callers can't silently
  // carry on with undefined.
  //
  // ⚠️ TWO KINDS OF THROW, AND ON A SEND THEY MEAN OPPOSITE THINGS. This function throws when
  // the NODE answered with a JSON-RPC error — it received the request and refused it — and it
  // also throws when the fetch never completed or the body was not JSON (a dropped mobile
  // connection, a 502 or 524 with an HTML body from the edge). For a read those are the same
  // "no answer". For `sendTransaction` they are not: the first proves the transaction did not
  // enter the cluster, the second proves nothing at all — it may well have landed.
  //
  // Two independent adversarial reviews found the same P0 built on not distinguishing them: a
  // transport failure was reported as "nothing was locked / nothing was burned", with a retry
  // button, after the transaction had landed. So a node-answered error is TAGGED, and callers
  // that move money branch on the tag (the wallet app's signing seam). ⚠️ Do NOT name that file
  // by path here: this module ships in the education-only store bundles, which assert that no
  // reference to the wallet app's tree survives in them. Additive: every existing caller sees
  // the same Error with the same message.
  //
  // ⚠️ THE TAG MEANS "REFUSED" ONLY BELOW HTTP 500 (security review R3-PX-01). Solana's own
  // JSON-RPC refusals come back 200, and our proxy's refusals of a send are 4xx. A 5xx carrying a
  // JSON error body is NOT a refusal: our route answers 500 when its upstream fetch threw after the
  // send may have left, and passes an upstream 503 on as 502 — the transaction may have landed.
  // The old rule tagged any JSON `error` whatever the status, so those reached the signing code as
  // "the node said no, nothing landed, retrying is safe", and a retry paid / swapped / burned twice.
  // So a 5xx is a TRANSPORT failure here: no `rpcError`, and on a send no `notForwarded` either,
  // whatever its body says (`ambiguous: true` instead). A READ refused with a 5xx keeps its
  // not-forwarded wait hint — a read has nothing to send twice. A JSON body with no `error` on a
  // non-2xx status is thrown as a transport failure too, never returned as an empty result.
  //
  // ⚠️ A 429 CARRYING `error.data.notAccepted` IS NEITHER (security review round 5). It is the RPC
  // node's own rate limit (Helius's 1 sendTransaction a second), relayed by our route: the request was
  // NOT accepted, so on a send the SAME signed bytes may simply be sent again after `retryAfterSec` —
  // one signature executes once, so there is nothing to pay twice, and there is no reason to ask the
  // person for a new signature. Tagged `notAccepted` (with `retryAfterSec`), believed ONLY at HTTP 429.
  // sendOutcome() below names the three outcomes (no page resends on it yet — the Seeker app and the
  // Airdropper have their own same-bytes resend; a web page that sends once says "not sent").
  async function rpc(method, params, url) {
    var r = await fetch(url || "/api/helius-rpc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params }),
    });
    var status = typeof r.status === "number" ? r.status : 200;
    var answered = status < 500;   // below 500 the node or our proxy ANSWERED; at 500 and above, nobody can say
    var d = await r.json();
    if (d && d.error) {
      var err = new Error(d.error.message || "RPC error");
      if (answered) err.rpcError = true;   // the node (or our proxy) answered, and said no
      else err.ambiguous = true;           // the outcome is unknown: a send may have landed
      err.rpcCode = d.error.code;
      err.httpStatus = status;
      // Our proxy's own refusal: the request never left this server (so a refused send was NOT
      // sent, and the SAME signed bytes may be resent), and it says when to come back. Never
      // believed for a send at 5xx (see above).
      var data = d.error.data;
      if (data && data.notForwarded === true && (answered || method !== "sendTransaction")) {
        err.notForwarded = true;
        var ra = Number(data.retryAfterSec != null ? data.retryAfterSec : d.retryAfterSec);
        if (isFinite(ra) && ra > 0) err.retryAfterSec = ra;
      }
      // The node's own rate limit, relayed by our route (429 only): NOT accepted — resend the same bytes.
      if (status === 429 && data && data.notAccepted === true) {
        err.notAccepted = true;
        var na = Number(data.retryAfterSec != null ? data.retryAfterSec : d.retryAfterSec);
        err.retryAfterSec = isFinite(na) && na > 0 ? na : 1;
      }
      throw err;
    }
    if (status < 200 || status >= 300) {
      var te = new Error("RPC answered HTTP " + status);
      te.ambiguous = true; te.httpStatus = status;
      throw te;
    }
    return d.result;
  }

  // Did a SEND that threw `e` provably NOT happen? True only for a refusal the node or our proxy
  // ANSWERED below HTTP 500 (the tag set above). Everything else — a 5xx, a non-JSON body, a dropped
  // connection, a wallet error — may have landed. Pages that move money ask this, never `e.rpcError`
  // alone (an older copy of this file tagged 5xx too).
  function sendRefused(e) {
    return !!(e && e.rpcError === true && !(Number(e.httpStatus) >= 500));
  }

  // The THREE outcomes of a send that threw `e`. Keep them apart — each asks for a different thing:
  //   "notAccepted"  the RPC node rate-limited it (HTTP 429 + error.data.notAccepted from our route): it
  //                  was NOT taken. Send the SAME signed bytes again after e.retryAfterSec. Never build
  //                  or sign a new transaction for it — that would be a second payment if the first
  //                  later went out some other way, and it costs the person another approval.
  //   "refused"      answered no below HTTP 500: the node refused the transaction (a 200 JSON-RPC
  //                  error — preflight, bad blockhash) or our proxy refused it before forwarding
  //                  (e.notForwarded; a busy refusal carries e.retryAfterSec, and the same bytes may go
  //                  again after it). It did not land.
  //   "ambiguous"    everything else — a 5xx, a non-JSON body, a dropped connection, a wallet error: it
  //                  MAY have landed. Hold, keep the signature, let the chain decide; never resend blind.
  // sendRefused(e) is true for both of the first two: neither landed.
  function sendOutcome(e) {
    if (!sendRefused(e)) return "ambiguous";
    if (e.notAccepted === true && Number(e.httpStatus) === 429) return "notAccepted";
    return "refused";
  }

  function shortAddr(a, head, tail) {
    a = String(a || "");
    head = head || 4; tail = tail || 4;
    return a.length > head + tail + 2 ? a.slice(0, head) + "…" + a.slice(-tail) : a;
  }

  // Compact number: 1.23B / 4.56M / 7.8K / 123.
  function fmt(n) {
    n = Number(n) || 0;
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return Math.round(n).toLocaleString();
  }

  // Money. fmt() rounds to whole numbers, which is right for token counts and wrong for dollars —
  // an $82.54 claim rendering as "83" is a number nobody can reconcile against their wallet.
  // Returns null rather than "$0.00" when there is no usable price: a missing feed must not be
  // shown as a worthless bag. Callers render nothing on null.
  function fmtUsd(n) {
    n = Number(n);
    if (!isFinite(n) || n <= 0) return null;
    if (n >= 1000) return "$" + Math.round(n).toLocaleString();          // cents are noise up here
    if (n >= 1) return "$" + n.toFixed(2);
    if (n >= 0.01) return "$" + n.toFixed(3);
    // Sub-cent: show enough significant digits to be meaningful instead of "$0.00".
    return "$" + n.toPrecision(3).replace(/e[-+]\d+$/i, "");
  }

  // BigInt-safe amount formatting. `Number(rawString)` silently loses precision the moment a raw
  // on-chain amount (a lock weight, a large token balance) passes Number.MAX_SAFE_INTEGER — this
  // does the base-units → decimal conversion and thousands-grouping with string/BigInt math only,
  // exact at any size, matching the "string surgery, never division" rule the Project Hub's
  // server-side public-view module's rawToUi already follows (lib.hub.public.js).
  function rawAmount(raw, decimals, maxFrac) {
    decimals = decimals > 0 ? decimals : 0;
    maxFrac = maxFrac == null ? 2 : maxFrac;
    var s = String(raw == null ? "0" : raw).trim();
    var neg = s.charAt(0) === "-"; if (neg) s = s.slice(1);
    s = s.replace(/[^0-9]/g, "") || "0";
    var w, f;
    if (decimals <= 0) { w = s; f = ""; }
    else {
      if (s.length <= decimals) s = new Array(decimals - s.length + 2).join("0") + s;
      w = s.slice(0, s.length - decimals); f = s.slice(s.length - decimals);
    }
    if (f.length > maxFrac) {
      var keep = f.slice(0, maxFrac);
      if (f.charAt(maxFrac) >= "5") {
        var bumped = (BigInt(w || "0") * (maxFrac > 0 ? BigInt("1" + new Array(maxFrac + 1).join("0")) : 1n) + BigInt(keep || "0") + 1n).toString();
        if (maxFrac > 0) {
          while (bumped.length <= maxFrac) bumped = "0" + bumped;
          w = bumped.slice(0, bumped.length - maxFrac); keep = bumped.slice(bumped.length - maxFrac);
        } else { w = bumped; keep = ""; }
      }
      f = keep;
    }
    f = f.replace(/0+$/, "");
    w = w.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg && (w !== "0" || f) ? "-" : "") + w + (f ? "." + f : "");
  }

  // Clipboard with the execCommand fallback — navigator.clipboard is unavailable
  // on insecure origins and inside some wallet webviews.
  function copyText(text) {
    return new Promise(function (resolve) {
      var done = function () { resolve(true); };
      var fallback = function () {
        try {
          var ta = document.createElement("textarea");
          ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
          document.body.appendChild(ta); ta.focus(); ta.select();
          document.execCommand("copy"); document.body.removeChild(ta); done();
        } catch (e) { resolve(false); }
      };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, fallback);
        } else fallback();
      } catch (e) { fallback(); }
    });
  }

  // A URL SAFE TO PUT IN AN href. esc() escapes HTML; it does NOT restrict the URL SCHEME, and
  // escaping is not a defence here. `javascript:alert(document.domain)` contains none of & < > " '
  // so esc() returns it byte-for-byte. Even when a payload DOES contain quotes and esc() escapes
  // them, the HTML parser decodes &#39; back to ' before the URL is used — so the script still
  // runs. The scheme is the thing that has to be checked.
  //
  // The old autopsy page solved this for itself with a private safeUrl() and nothing else got it —
  // jupverify-admin.html rendered a PUBLIC, unauthenticated submitter's Website/Icon/Telegram
  // fields as live anchors in a page holding the admin key in sessionStorage. That is the
  // "check every form, not one form" trap in CLAUDE.md, so this lives HERE, once, shared.
  //
  // Returns "#" for anything that is not http(s) — never the original string, so a caller cannot
  // accidentally pass the dangerous value through. The result is escaped, ready for an attribute.
  function safeUrl(u) {
    var t = String(u == null ? "" : u).trim();
    return /^https?:\/\//i.test(t) ? esc(t) : "#";
  }

  var U = global.CluckUtil = { esc: esc, safeUrl: safeUrl, rpc: rpc, sendRefused: sendRefused, sendOutcome: sendOutcome, shortAddr: shortAddr, fmt: fmt, fmtUsd: fmtUsd, rawAmount: rawAmount, copyText: copyText };

  // ══════════════════════════════════════════════════════════════════════════════════════════
  // ACCESSIBILITY HELPERS (WCAG 2.2 AA, 2026-12-22). The page authors' contract — what to call,
  // when, and the markup patterns around it — is docs/ACCESSIBILITY.md. Everything below is
  // ADDITIVE: none of the functions above changed. This file ships inside the pinned store
  // bundles, so nothing here may name a wallet tool, a page path or our ticker.
  //
  //   announce(msg, {assertive, lang})          one shared polite + assertive live-region pair
  //   dialog.open(el, {...}) / dialog.close(el)  role=dialog, aria-modal, focus in, Tab trapped,
  //                                              Escape, background inert, focus returned
  //   drawer(el, {...}) -> {open, close, toggle, isOpen}   off-canvas panel; closed = not tabbable
  //   fieldError(input, msg, {...}) / clearFieldError(input)   aria-invalid + aria-describedby
  //   labelField(input, textOrElement) / bindLabels(root)      name a field from visible text
  //   focusAfter(target, {...})                 focus a heading/region after a render (never <body>)
  //   liveRegion(el, {assertive})               make an existing status box a live region
  //   watchStatus(root, selector, {...})        say every status node a page's own code rewrites
  //   srText(text) / copyButton(text, label)    small template helpers
  //   reducedMotion()                           OS setting OR the shell's "Pause animations" choice
  //
  // ⚠️ Nothing at load time may assume a real DOM: two Node tests run this file in a bare vm
  // sandbox whose `document` has one or two stub methods. Every DOM touch is inside a function
  // a page calls, or behind the guarded init() at the bottom.
  // ══════════════════════════════════════════════════════════════════════════════════════════
  var doc = global.document;
  var SR_ONLY = "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;" +
    "clip:rect(0,0,0,0);clip-path:inset(50%);white-space:nowrap;border:0";
  var HAS_INERT = typeof HTMLElement !== "undefined" && "inert" in HTMLElement.prototype;
  var LIVE_HOST = "ck-live";

  function raf(fn) { return (global.requestAnimationFrame || function (f) { return setTimeout(f, 16); })(fn); }
  function onReady(fn) {
    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", fn, { once: true });
    else fn();
  }
  // Accepts an element, a CSS selector, or a bare id ("m-title" or "#m-title").
  function resolve(x, within) {
    if (!x) return null;
    if (typeof x !== "string") return x.nodeType === 1 ? x : null;   // an Event passed as an opener → ignored
    var byId = doc.getElementById(x.replace(/^#/, ""));
    if (byId) return byId;
    try { return (within || doc).querySelector(x); } catch (_) { return null; }
  }
  var idSeq = 0;
  function ensureId(el, prefix) {
    if (!el.id) { do { el.id = (prefix || "ck") + "-" + (++idSeq); } while (doc.querySelectorAll("#" + el.id).length > 1); }
    return el.id;
  }
  function addToken(el, attr, token) {
    var cur = (el.getAttribute(attr) || "").split(/\s+/).filter(Boolean);
    if (cur.indexOf(token) < 0) cur.push(token);
    el.setAttribute(attr, cur.join(" "));
  }
  function removeToken(el, attr, token) {
    var cur = (el.getAttribute(attr) || "").split(/\s+/).filter(function (t) { return t && t !== token; });
    if (cur.length) el.setAttribute(attr, cur.join(" ")); else el.removeAttribute(attr);
  }
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) return false;
    var cs = global.getComputedStyle ? global.getComputedStyle(el) : null;
    return !cs || cs.visibility !== "hidden";
  }
  var NATIVE_FOCUSABLE = "a[href],area[href],button,input:not([type=hidden]),select,textarea,iframe,summary," +
    "audio[controls],video[controls],[contenteditable]:not([contenteditable=false])";
  var TABBABLE = NATIVE_FOCUSABLE + ",[tabindex]";
  function tabbables(root) {
    return Array.prototype.filter.call(root.querySelectorAll(TABBABLE), function (el) {
      if (el.disabled || el.tabIndex < 0) return false;
      if (el.closest("[inert]") && !root.closest("[inert]")) return false;
      return isVisible(el);
    });
  }
  // Focus anything. A non-focusable target (a heading, a results region) gets tabindex=-1 first —
  // reachable by script, still out of the Tab sequence.
  function focusEl(el, opts) {
    if (!el) return false;
    if (!el.matches(NATIVE_FOCUSABLE) && !el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    try { el.focus({ preventScroll: !!(opts && opts.preventScroll) }); } catch (_) { try { el.focus(); } catch (__) {} }
    return doc.activeElement === el;
  }

  // ── announce(): 4.1.3 Status Messages ────────────────────────────────────────────────────────
  // One polite region (role=status) and one assertive region (role=alert), created once at
  // DOMContentLoaded (a region added in the same moment as its text is often not read, so they
  // exist before the first message). The region is cleared, then written on a short delay, so the
  // same message twice is read twice. Each message is cleared after `clearAfter` ms so a
  // screen-reader user browsing to the end of the page does not trip over a stale one.
  //
  // Language: the regions are skipped by the page translator (it would swap the text a beat later
  // and the message would be read twice). Instead the message is looked up in the language
  // runtime's dictionaries here. If no translation exists on a non-English page the message is
  // marked lang="en" so the screen reader uses an English voice rather than mispronouncing it.
  // A caller passing text it has ALREADY translated passes {lang: "<code>"}.
  function liveHost() {
    var host = doc.getElementById(LIVE_HOST);
    if (host || !doc.body) return host;
    host = doc.createElement("div");
    host.id = LIVE_HOST;
    host.setAttribute("data-read-skip", "1");     // the Listen button never reads it
    host.setAttribute("data-i18n-skip", "1");     // the page translator never rewrites it
    host.setAttribute("translate", "no");
    host.style.cssText = SR_ONLY;
    ["polite", "assertive"].forEach(function (kind) {
      var r = doc.createElement("div");
      r.id = LIVE_HOST + "-" + kind;
      r.setAttribute("role", kind === "assertive" ? "alert" : "status");
      r.setAttribute("aria-live", kind);
      r.setAttribute("aria-atomic", "true");
      host.appendChild(r);
    });
    host.__ckBorn = Date.now();
    doc.body.appendChild(host);
    return host;
  }
  function translateMsg(msg) {
    var I = global.CLKN_I18N;
    if (!I || !I.lang || I.lang === "en") return { text: msg, lang: null };
    var v = (I.dict && I.dict[msg]) || (I.mt && I.mt[msg]);
    if (v && v !== msg) return { text: v, lang: null };
    return { text: msg, lang: "en" };
  }
  var annTimers = {};
  var PICTO = null;
  try { PICTO = new RegExp("[\\p{Extended_Pictographic}\\u200d\\ufe0f]", "gu"); } catch (_) {}
  function stripPictographs(text) {
    return PICTO ? String(text).replace(PICTO, "").replace(/\s+/g, " ").trim() : String(text);
  }
  function announce(message, opts) {
    opts = opts || {};
    var msg = String(message == null ? "" : message).replace(/\s+/g, " ").trim();
    if (!msg || !doc || !doc.createElement) return;
    onReady(function () {
      var host = liveHost(); if (!host) return;
      var kind = opts.assertive ? "assertive" : "polite";
      var region = doc.getElementById(LIVE_HOST + "-" + kind); if (!region) return;
      var t = opts.lang ? { text: msg, lang: opts.lang } : translateMsg(msg);
      // A pictograph in an announcement is read as its name ("crystal ball", "warning sign"). The
      // markup keeps its emoji aria-hidden; text taken from textContent still carries them.
      t = { text: stripPictographs(t.text) || t.text, lang: t.lang };
      clearTimeout(annTimers[kind]); clearTimeout(annTimers[kind + ":clear"]);
      region.textContent = "";
      var fresh = Date.now() - (host.__ckBorn || 0) < 400;
      annTimers[kind] = setTimeout(function () {
        var span = doc.createElement("span");
        if (t.lang) span.setAttribute("lang", t.lang);
        span.textContent = t.text;
        region.appendChild(span);
        annTimers[kind + ":clear"] = setTimeout(function () { region.textContent = ""; }, opts.clearAfter || 12000);
      }, fresh ? 300 : 90);
    });
  }
  // Make a page's own, already-present status box a live region (for in-place text that should be
  // read where it is, e.g. a pass card's status line). It must exist, empty, BEFORE text is written.
  function liveRegion(el, opts) {
    el = resolve(el); if (!el) return null;
    opts = opts || {};
    el.setAttribute("role", opts.assertive ? "alert" : "status");
    el.setAttribute("aria-live", opts.assertive ? "assertive" : "polite");
    el.setAttribute("aria-atomic", opts.atomic === false ? "false" : "true");
    return el;
  }

  // watchStatus(root, selector, opts) — for a page that writes results with className + textContent
  // in many places: ONE MutationObserver on `root` says each status node that changes. Returns the
  // observer (call .disconnect() to stop). A node with role="alert" is skipped (it announces itself)
  // and the same text twice within 1.5 s is said once.
  //   selector        what a status node is, e.g. ".msg, #tokenInfo"; changes inside a match count
  //   opts.assertive  true | false | function(el) -> boolean   (default: el has class err, bad or error)
  //   opts.text       function(el) -> string                     (default: the node's own text)
  //   opts.pick       function(root, records) -> element|null    replaces `selector` (e.g. the newest card)
  //   opts.subtree    watch descendants too (default true)
  function watchStatus(root, selector, opts) {
    root = resolve(root); opts = opts || {};
    if (!root || typeof global.MutationObserver !== "function") return null;
    var lastT = "", lastAt = 0;
    function loud(el) {
      if (typeof opts.assertive === "function") return !!opts.assertive(el);
      if (opts.assertive === true || opts.assertive === false) return opts.assertive;
      return !!(el.classList && /(^|\s)(err|bad|error)(\s|$)/.test(el.className));
    }
    function say(el) {
      if (!el || (el.getAttribute && el.getAttribute("role") === "alert")) return;
      var t = String(opts.text ? opts.text(el) : el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 400);
      if (!t) return;
      var now = Date.now();
      if (t === lastT && now - lastAt < 1500) return;
      lastT = t; lastAt = now;
      announce(t, { assertive: loud(el) });
    }
    var mo = new global.MutationObserver(function (records) {
      var el = null;
      if (typeof opts.pick === "function") { el = opts.pick(root, records); }
      else {
        records.forEach(function (m) {
          var n = m.target && m.target.nodeType === 3 ? m.target.parentNode : m.target;
          var hit = n && n.closest && selector ? n.closest(selector) : null;
          if (hit) { el = hit; return; }
          Array.prototype.forEach.call(m.addedNodes || [], function (a) {
            if (a.nodeType !== 1 || !selector) return;
            var q = a.matches(selector) ? a : a.querySelector(selector);
            if (q && (q.textContent || "").trim()) el = q;
          });
        });
      }
      say(el);
    });
    mo.observe(root, { childList: true, characterData: true, subtree: opts.subtree !== false });
    return mo;
  }

  // ── dialog: 4.1.2 / 2.4.3 / 2.1.2 ────────────────────────────────────────────────────────────
  // The page keeps its own way of SHOWING the sheet (a class, style.display, [hidden] — whatever
  // it does today) and puts the matching HIDE in onClose. Then:
  //   open:  show it yourself, then  CluckUtil.dialog.open(sheet, { initialFocus, onClose })
  //   close: CluckUtil.dialog.close(sheet)  → calls onClose("api"), restores the background and
  //          returns focus to the control that opened it.
  // Escape and any [data-ck-close] button inside close it too (onClose gets "escape" / "button");
  // onClose returning false for those keeps it open — e.g. while a wallet is signing.
  // Native <dialog> elements are opened with showModal() and closed with .close().
  var stack = [];
  var INERT_MARK = "data-ck-inert";
  function recFor(el) { for (var i = 0; i < stack.length; i++) if (stack[i].el === el) return stack[i]; return null; }
  function markBackground(top) {
    Array.prototype.forEach.call(doc.querySelectorAll("[" + INERT_MARK + "]"), function (n) {
      var how = n.getAttribute(INERT_MARK);
      if (how.indexOf("i") >= 0) n.removeAttribute("inert");
      if (how.indexOf("h") >= 0) n.removeAttribute("aria-hidden");
      n.removeAttribute(INERT_MARK);
    });
    if (!top) return;
    // Everything that is not the dialog or one of its ancestors becomes inert: siblings at every
    // level from the dialog up to <body>. The shared live regions stay live (a dialog's own
    // "signing…" message must still be read). Without `inert` support (pre-2023 browsers) the
    // siblings get aria-hidden and the Tab trap below keeps keyboard focus in.
    for (var node = top.el; node && node !== doc.body && node.parentNode; node = node.parentNode) {
      Array.prototype.forEach.call(node.parentNode.children, function (sib) {
        if (sib === node || sib.id === LIVE_HOST || /^(SCRIPT|STYLE|LINK|TEMPLATE|NOSCRIPT|META)$/.test(sib.tagName)) return;
        var how = "";
        if (HAS_INERT) { if (!sib.hasAttribute("inert")) { sib.setAttribute("inert", ""); how += "i"; } }
        else if (sib.getAttribute("aria-hidden") !== "true") { sib.setAttribute("aria-hidden", "true"); how += "h"; }
        if (how) sib.setAttribute(INERT_MARK, how);
      });
    }
  }
  // Focus "belongs to the background" when it sits in a node we made inert / aria-hidden, or on
  // <body>. Anything else outside the dialog (a wallet's own in-page overlay appended after the
  // dialog opened) is left alone rather than fought over.
  function inBackground(n) {
    if (!n || n === doc.body || n === doc.documentElement) return true;
    return !!(n.closest && n.closest("[" + INERT_MARK + "]"));
  }
  function onDialogKey(e) {
    var top = stack[stack.length - 1]; if (!top || e.isComposing) return;
    if (e.key === "Escape" || e.key === "Esc") {
      if (top.opts.closeOnEscape === false) return;
      e.preventDefault(); e.stopPropagation();
      closeDialog(top.el, "escape");
      return;
    }
    if (e.key !== "Tab") return;
    var f = tabbables(top.el), a = doc.activeElement;
    if (!top.el.contains(a) && !inBackground(a)) return;
    if (!f.length) { e.preventDefault(); focusEl(top.el, { preventScroll: true }); return; }
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (a === first || !top.el.contains(a))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (a === last || !top.el.contains(a))) { e.preventDefault(); first.focus(); }
  }
  function onDialogFocusIn(e) {
    var top = stack[stack.length - 1]; if (!top) return;
    var t = e.target;
    if (!t || top.el.contains(t) || !inBackground(t)) return;
    var f = tabbables(top.el);
    focusEl(f[0] || top.el, { preventScroll: true });
  }
  function onDialogClick(e) {
    var top = stack[stack.length - 1]; if (!top) return;
    var b = e.target && e.target.closest && e.target.closest("[data-ck-close]");
    if (b && top.el.contains(b)) { e.preventDefault(); closeDialog(top.el, "button"); }
  }
  var dialogBound = false;
  function bindDialogEvents() {
    if (dialogBound) return; dialogBound = true;
    doc.addEventListener("keydown", onDialogKey, true);
    doc.addEventListener("focusin", onDialogFocusIn, true);
    doc.addEventListener("click", onDialogClick, true);
  }
  function openDialog(el, opts) {
    el = resolve(el); if (!el) return null;
    opts = opts || {};
    var existing = recFor(el);
    if (existing) { existing.opts = opts; return el; }
    var opener = resolve(opts.opener) || doc.activeElement;
    var rec = { el: el, opts: opts, opener: opener && opener !== doc.body ? opener : null, native: false, added: [] };
    if (el.tagName === "DIALOG" && typeof el.showModal === "function" && !el.open) {
      try { el.showModal(); rec.native = true; } catch (_) {}
      rec.onCancel = function (ev) { ev.preventDefault(); closeDialog(el, "escape"); };
      el.addEventListener("cancel", rec.onCancel);
    }
    if (el.hidden) el.hidden = false;
    if (el.tagName !== "DIALOG" && !el.getAttribute("role")) { el.setAttribute("role", opts.alert ? "alertdialog" : "dialog"); rec.added.push("role"); }
    if (!el.hasAttribute("aria-modal")) { el.setAttribute("aria-modal", "true"); rec.added.push("aria-modal"); }
    var title = resolve(opts.labelledBy, el);
    var preset = (el.getAttribute("aria-labelledby") || "").split(/\s+/)[0];
    if (!title && preset) title = doc.getElementById(preset);
    else if (!title && !opts.label && !el.hasAttribute("aria-label")) title = el.querySelector("[data-ck-dialog-title],h1,h2,h3,h4");
    if (title && (!preset || opts.labelledBy)) el.setAttribute("aria-labelledby", ensureId(title, "ck-dialog-title"));
    else if (!title && opts.label) el.setAttribute("aria-label", opts.label);
    var desc = resolve(opts.describedBy, el);
    if (desc) el.setAttribute("aria-describedby", ensureId(desc, "ck-dialog-desc"));
    stack.push(rec);
    markBackground(rec);
    bindDialogEvents();
    // Initial focus: what the caller names (pass the Cancel button for anything irreversible) →
    // an [autofocus] element → the title, so a screen reader starts reading at the top of the
    // sheet and reaches the consequence text before the buttons → the first control → the sheet.
    var target = resolve(opts.initialFocus, el) || el.querySelector("[autofocus]") || title || tabbables(el)[0] || el;
    var tries = 0;
    (function attempt() {
      if (recFor(el) !== rec) return;
      if (isVisible(target) || ++tries > 6) { focusEl(target, { preventScroll: !!opts.preventScroll }); return; }
      raf(attempt);
    })();
    return el;
  }
  function closeDialog(el, reason) {
    el = resolve(el);
    var rec = el && recFor(el);
    if (!rec || rec.closing) return false;
    reason = reason || "api";
    rec.closing = true;
    if (rec.opts.onClose) {
      var r;
      try { r = rec.opts.onClose(reason); } catch (err) { setTimeout(function () { throw err; }); }
      if (r === false && reason !== "api") { rec.closing = false; return false; }
    }
    stack.splice(stack.indexOf(rec), 1);
    if (rec.onCancel) el.removeEventListener("cancel", rec.onCancel);
    if (rec.native && el.open) { try { el.close(); } catch (_) {} }
    rec.added.forEach(function (a) { el.removeAttribute(a); });
    markBackground(stack[stack.length - 1] || null);
    if (rec.opts.returnFocus !== false) {
      var back = resolve(rec.opts.returnFocus) || rec.opener;
      var usable = back && back.isConnected && !back.disabled && isVisible(back) && !(back.closest && back.closest("[inert]"));
      if (usable) focusEl(back);
      else focusAfter(rec.opts.fallbackFocus || "main h1, [role=main] h1, h1, main, [role=main]");
    }
    return true;
  }
  var dialog = {
    open: openDialog,
    close: function (el) { return closeDialog(el, "api"); },
    isOpen: function (el) { return !!recFor(resolve(el)); },
    top: function () { var t = stack[stack.length - 1]; return t ? t.el : null; }
  };

  // ── drawer(): an off-canvas panel that slides in and out ─────────────────────────────────────
  // A transform:translateX(100%) panel is visually gone but every control in it stays in the Tab
  // order and in the screen reader's reading order. Closed here means inert + aria-hidden at once,
  // and visibility:hidden once the slide-out transition has had time to finish (hideDelay, default
  // 320 ms) — that last part is what keeps the panel out of Tab order on browsers with no `inert`.
  // modal:true (default) — the panel behaves as a dialog (trap, Escape, inert background).
  // modal:false — focus moves in and comes back, Escape closes it, the page stays usable.
  function drawer(el, opts) {
    el = resolve(el); if (!el) return null;
    opts = opts || {};
    var modal = opts.modal !== false;
    var toggles = [].concat(opts.toggle || []).map(function (t) { return resolve(t); }).filter(Boolean);
    var openFlag = false, hideTimer = null, opener = null;
    ensureId(el, "ck-drawer");
    function setToggles() {
      toggles.forEach(function (t) { t.setAttribute("aria-expanded", openFlag ? "true" : "false"); t.setAttribute("aria-controls", el.id); });
    }
    function showVisual() {
      clearTimeout(hideTimer);
      el.style.visibility = ""; el.removeAttribute("aria-hidden"); el.removeAttribute("inert");
      if (opts.openClass) el.classList.add(opts.openClass);
      if (opts.onOpen) { try { opts.onOpen(); } catch (err) { setTimeout(function () { throw err; }); } }
    }
    function hideVisual(immediate) {
      if (opts.openClass) el.classList.remove(opts.openClass);
      el.setAttribute("aria-hidden", "true");
      if (HAS_INERT) el.setAttribute("inert", "");
      clearTimeout(hideTimer);
      if (immediate) el.style.visibility = "hidden";
      else hideTimer = setTimeout(function () { if (!openFlag) el.style.visibility = "hidden"; }, opts.hideDelay == null ? 320 : opts.hideDelay);
    }
    function onKey(e) { if ((e.key === "Escape" || e.key === "Esc") && openFlag && !modal) { e.stopPropagation(); ctrl.close("escape"); } }
    if (!modal) el.addEventListener("keydown", onKey);
    var ctrl = {
      open: function (from) {
        if (openFlag) return;
        openFlag = true; opener = resolve(from) || doc.activeElement;
        showVisual(); setToggles();
        if (modal) {
          openDialog(el, {
            opener: opener, labelledBy: opts.labelledBy, label: opts.label, initialFocus: opts.initialFocus,
            returnFocus: opts.returnFocus, fallbackFocus: opts.fallbackFocus,
            onClose: function (reason) {
              if (opts.onClose && opts.onClose(reason) === false && reason !== "api") return false;
              openFlag = false; hideVisual(); setToggles();
            }
          });
        } else {
          var target = resolve(opts.initialFocus, el) || tabbables(el)[0] || el;
          raf(function () { focusEl(target, { preventScroll: true }); });
        }
      },
      close: function (reason) {
        if (!openFlag) return;
        if (modal) { closeDialog(el, reason || "api"); return; }
        if (opts.onClose && opts.onClose(reason || "api") === false && reason && reason !== "api") return;
        openFlag = false; hideVisual(); setToggles();
        var back = resolve(opts.returnFocus) || opener;
        if (back && back.isConnected && isVisible(back) && !back.disabled) focusEl(back, { preventScroll: true });
      },
      toggle: function (from) { if (openFlag) ctrl.close(); else ctrl.open(from); },   // safe to pass as a listener: an Event is ignored
      isOpen: function () { return openFlag; },
      el: el
    };
    if (opts.startOpen) { openFlag = true; showVisual(); } else hideVisual(true);
    setToggles();
    return ctrl;
  }

  // ── field labels and errors: 1.3.1 / 3.3.1 / 3.3.2 ──────────────────────────────────────────
  // labelField(input, "Wallet address")        → aria-label (no visible label exists)
  // labelField(input, someLabelElement)        → <label for> when it is a <label>, else aria-labelledby
  function labelField(input, source) {
    input = resolve(input); if (!input || source == null) return input;
    if (typeof source === "string") { input.setAttribute("aria-label", source); return input; }
    if (source.tagName === "LABEL") source.htmlFor = ensureId(input, "ck-field");
    else addToken(input, "aria-labelledby", ensureId(source, "ck-label"));
    return input;
  }
  // Ties every <label> that has no `for` and wraps no control to the control right after it (its
  // next element sibling, or the only control inside that sibling). Returns how many it bound.
  // Adding for= in the markup is still the better fix; this is for templates and old pages.
  function bindLabels(root) {
    root = resolve(root) || doc;
    var n = 0;
    Array.prototype.forEach.call(root.querySelectorAll("label:not([for])"), function (lab) {
      if (lab.querySelector("input,select,textarea")) return;
      var sib = lab.nextElementSibling, c = null;
      if (!sib) return;
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(sib.tagName)) c = sib.type === "hidden" ? null : sib;
      else { var inner = sib.querySelectorAll("input:not([type=hidden]),select,textarea"); if (inner.length === 1) c = inner[0]; }
      if (!c || (c.labels && c.labels.length)) return;
      lab.htmlFor = ensureId(c, "ck-field"); n++;
    });
    return n;
  }
  // fieldError(input, "Paste a full 32–44 character address") — writes the message into a sibling
  // element (created once, id "<input id>-error", class ck-field-error), sets aria-invalid and adds
  // it to aria-describedby, and announces it (assertive). Cleared automatically on the next input.
  //   opts.focus      move focus to the field (do this for the FIRST invalid field on submit)
  //   opts.errorEl    an existing element to write into instead of creating one
  //   opts.after      element to insert the created message after (default: the field, or its
  //                   wrapper when the field sits in a flex/grid row, so the row layout survives)
  //   opts.announce   false to stay silent (e.g. you announce a summary yourself)
  function errorElFor(input, opts, create) {
    var el = resolve(opts && opts.errorEl) || resolve(input.getAttribute("data-ck-error-id") || "") ||
      doc.getElementById(ensureId(input, "ck-field") + "-error");
    if (el || !create) return el;
    el = doc.createElement("div");
    el.id = input.id + "-error";
    el.className = "ck-field-error";
    var anchor = resolve(opts && opts.after) || input.closest("label") || input;
    if (!(opts && opts.after) && anchor.parentNode && global.getComputedStyle) {
      var d = global.getComputedStyle(anchor.parentNode).display;
      if (/flex|grid/.test(d) && anchor.parentNode !== doc.body) anchor = anchor.parentNode;
    }
    anchor.parentNode.insertBefore(el, anchor.nextSibling);
    input.setAttribute("data-ck-error-id", el.id);
    return el;
  }
  function fieldError(input, message, opts) {
    input = resolve(input); if (!input) return null;
    opts = opts || {};
    var el = errorElFor(input, opts, true);
    el.textContent = String(message == null ? "" : message);
    input.setAttribute("aria-invalid", "true");
    addToken(input, "aria-describedby", el.id);
    if (opts.announce !== false) announce(message, { assertive: true });
    if (opts.focus) focusEl(input);
    if (!input.__ckErrClear) {
      input.__ckErrClear = function () { clearFieldError(input); };
      input.addEventListener("input", input.__ckErrClear);
      input.addEventListener("change", input.__ckErrClear);
    }
    return el;
  }
  function clearFieldError(input) {
    input = resolve(input); if (!input) return;
    var el = errorElFor(input, null, false);
    input.removeAttribute("aria-invalid");
    if (el) { el.textContent = ""; removeToken(input, "aria-describedby", el.id); }
  }

  // ── focusAfter(): never leave focus on <body> after a render ─────────────────────────────────
  // focusAfter("#results h2")  — call it right after the renderer swaps the content. A selector is
  // re-queried each frame (the renderer may still be replacing nodes) for up to ~10 frames.
  //   opts.announce   also announce a short summary ("Scan finished: 2 open approvals")
  //   opts.preventScroll
  function focusAfter(target, opts) {
    opts = opts || {};
    var tries = 0;
    (function attempt() {
      var el = resolve(target);
      if (el && isVisible(el)) {
        focusEl(el, opts);
        if (opts.announce) announce(opts.announce, { assertive: !!opts.assertive });
        return;
      }
      if (++tries < 10) raf(attempt);
      else if (opts.announce) announce(opts.announce, { assertive: !!opts.assertive });
    })();
  }

  // ── template helpers ─────────────────────────────────────────────────────────────────────────
  // srText("High risk: ") → a visually hidden span (escaped). Inline style too, so it stays hidden
  // on the rare page that does not load the theme sheet.
  function srText(text) { return '<span class="ck-sr-only" style="' + SR_ONLY + '">' + esc(text) + "</span>"; }
  // copyButton(fullMint, "Copy mint address " + shortAddr(fullMint)) → a real, focusable
  // <button> (not an href-less <a>). One delegated listener copies it and announces "Copied".
  //   opts.text      visible text (default "copy"; keep it inside the label for 2.5.3)
  //   opts.className extra classes (default "ck-linkbtn")
  function copyButton(text, label, opts) {
    opts = opts || {};
    return '<button type="button" class="' + esc(opts.className || "ck-linkbtn") + '" data-ck-copy="' + esc(text) +
      '" aria-label="' + esc(label || "Copy") + '">' + esc(opts.text || "copy") + "</button>";
  }
  function onCopyClick(e) {
    var b = e.target && e.target.closest && e.target.closest("button[data-ck-copy]");
    if (!b) return;
    var before = b.textContent;
    copyText(b.getAttribute("data-ck-copy")).then(function (ok) {
      announce(ok ? "Copied" : "Copy failed — select the text and copy it by hand", { assertive: !ok });
      if (ok) { b.textContent = "copied ✓"; setTimeout(function () { b.textContent = before; }, 1400); }
    });
  }
  function reducedMotion() {
    try {
      if (doc.documentElement.classList.contains("ck-calm")) return true;
      return !!(global.matchMedia && global.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (_) { return false; }
  }

  U.announce = announce;
  U.liveRegion = liveRegion;
  U.watchStatus = watchStatus;
  U.dialog = dialog;
  U.drawer = drawer;
  U.labelField = labelField;
  U.bindLabels = bindLabels;
  U.fieldError = fieldError;
  U.clearFieldError = clearFieldError;
  U.focusAfter = focusAfter;
  U.srText = srText;
  U.copyButton = copyButton;
  U.reducedMotion = reducedMotion;

  // Guarded init: the live regions exist before any message is written, and one delegated
  // listener serves every copyButton(). Skipped entirely in a non-browser sandbox.
  try {
    if (doc && typeof doc.addEventListener === "function" && typeof doc.getElementById === "function" && typeof doc.createElement === "function") {
      onReady(function () { try { liveHost(); } catch (_) {} });
      doc.addEventListener("click", onCopyClick);
    }
  } catch (_) {}
})(typeof globalThis !== "undefined" ? globalThis : window);
