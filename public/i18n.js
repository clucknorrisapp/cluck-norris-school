/* Cluck Norris — i18n runtime.
   Two layers, so a language mode is COMPLETE, not piecemeal:
   1) Curated phrase-map dictionaries (/i18n/<lang>.json + <lang>.school.json) —
      high-quality, exact, priority.
   2) Machine-translation fallback (/api/i18n/translate, Claude + durable cache) —
      fills EVERYTHING else (any visible string), cached in localStorage so repeat
      views are instant. Tickers/addresses/numbers/code are never translated.
   Works on static HTML AND the React app (MutationObserver). English = no-op.
   A floating EN / 中文 / Español picker is injected on every page. */
(function () {
  var LANGS = [
    { code: "en", label: "English",  short: "EN",   html: "en" },
    { code: "zh", label: "中文",      short: "中文", html: "zh-CN" },
    { code: "es", label: "Español",  short: "ES",   html: "es" },
    { code: "it", label: "Italiano", short: "IT",   html: "it" },
    { code: "pt", label: "Português", short: "PT",  html: "pt" },
    { code: "vi", label: "Tiếng Việt", short: "VI", html: "vi" },
    { code: "hi", label: "हिन्दी",     short: "HI", html: "hi" },
    { code: "ko", label: "한국어",      short: "KO", html: "ko" },
    { code: "tr", label: "Türkçe",   short: "TR", html: "tr" },
    { code: "id", label: "Bahasa Indonesia", short: "ID", html: "id" }
  ];
  var SUPPORTED = {}; LANGS.forEach(function (L) { SUPPORTED[L.code] = L; });
  function detect() {
    try {
      var saved = localStorage.getItem("clkn_lang");
      if (saved && SUPPORTED[saved]) return saved;
      var navs = navigator.languages || [navigator.language || "en"];
      for (var i = 0; i < navs.length; i++) {
        var l = String(navs[i] || "").toLowerCase();
        if (l.indexOf("zh") === 0) return "zh";
        if (l.indexOf("es") === 0) return "es";
        if (l.indexOf("it") === 0) return "it";
        if (l.indexOf("pt") === 0) return "pt";
        if (l.indexOf("vi") === 0) return "vi";
        if (l.indexOf("hi") === 0) return "hi";
        if (l.indexOf("ko") === 0) return "ko";
        if (l.indexOf("tr") === 0) return "tr";
        if (l.indexOf("id") === 0 || l.indexOf("in") === 0 && l.length === 2) return "id";
      }
    } catch (_) {}
    return "en";
  }
  var lang = detect();
  try { if (!localStorage.getItem("clkn_lang")) localStorage.setItem("clkn_lang", lang); } catch (_) {}
  // <html lang> says what language the page IS IN, and a screen reader picks its voice from it.
  // It used to be set to the chosen language right here, before a single string was translated —
  // so a page whose translation was slow, failed, or hit the daily machine-translation cap read
  // its English text in a Chinese or Hindi voice (WCAG 3.1.1, audit 2026-12-22). Now: English is
  // set at once (nothing to wait for); any other language is set only when the first translated
  // string is actually on the page (markTranslated below), and a string still waiting for, or
  // denied, a translation carries lang="<source>" on its element (3.1.2).
  var SRC_LANG = "en";
  try { SRC_LANG = document.documentElement.getAttribute("lang") || "en"; } catch (_) {}
  var pageLangSet = false;
  function markTranslated() {
    if (pageLangSet) return; pageLangSet = true;
    try { document.documentElement.setAttribute("lang", (SUPPORTED[lang] || SUPPORTED.en).html); } catch (_) {}
  }
  if (lang === "en") markTranslated();
  // The word "Language" in each picker language — the toggle's accessible name ("Language: EN
  // (English)"), so the visible "EN" is inside the name (2.5.3) and the purpose is spoken.
  var LANG_WORD = { en: "Language", zh: "语言", es: "Idioma", it: "Lingua", pt: "Idioma", vi: "Ngôn ngữ",
    hi: "भाषा", ko: "언어", tr: "Dil", id: "Bahasa" };

  function shortOf(c) { return (SUPPORTED[c] || SUPPORTED.en).short; }
  // Accessibility (2026-12-22): a disclosure button (aria-expanded + aria-controls) followed IN THE
  // DOM by its list, so Tab goes button → languages (the list used to sit before the button, so it
  // was only reachable backwards with Shift+Tab). Escape closes and returns focus to the button;
  // Up/Down move through the list; Tab out closes it. Each language name carries its own lang
  // attribute so a screen reader says "Español" in Spanish, and the current one is aria-current.
  // After a pick, focus comes back to the button on the reloaded page.
  function injectToggle() {
    if (document.getElementById("clkn-lang-toggle") || !document.body) return;
    var cur = SUPPORTED[lang] || SUPPORTED.en, word = LANG_WORD[lang] || LANG_WORD.en;
    var wrap = document.createElement("div");
    wrap.id = "clkn-lang-toggle";
    wrap.setAttribute("data-i18n-skip", "1");
    wrap.setAttribute("translate", "no");
    // A small labelled landmark: content outside every landmark is invisible to landmark navigation.
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", word);
    wrap.style.cssText = ["position:fixed", "bottom:calc(14px + env(safe-area-inset-bottom,0px))", "right:12px",
      "z-index:2147483600", "font-family:'Chakra Petch',system-ui,sans-serif"].join(";");
    var menu = document.createElement("div");
    menu.id = "clkn-lang-menu";
    menu.style.cssText = ["position:absolute", "bottom:46px", "right:0", "display:none", "flex-direction:column",
      "gap:3px", "background:#140b06", "border:1px solid rgba(255,122,24,.45)", "border-radius:12px",
      "padding:6px", "box-shadow:0 8px 24px rgba(0,0,0,.55)", "min-width:124px"].join(";");
    LANGS.forEach(function (L) {
      var it = document.createElement("button");
      it.type = "button";
      it.textContent = L.label;
      it.setAttribute("lang", L.html);
      if (L.code === lang) {
        it.setAttribute("aria-current", "true");
        var tick = document.createElement("span");          // the visible tick, silent to AT
        tick.setAttribute("aria-hidden", "true"); tick.textContent = "  ✓";
        it.appendChild(tick);
      }
      it.style.cssText = ["text-align:left", "font:inherit", "font-size:13px", "font-weight:700",
        "color:" + (L.code === lang ? "#FFB627" : "#FFD9A0"), "background:" + (L.code === lang ? "rgba(255,122,24,.14)" : "transparent"),
        "border:0", "border-radius:8px", "padding:8px 12px", "cursor:pointer", "white-space:nowrap"].join(";");
      it.addEventListener("click", function (e) {
        e.stopPropagation();
        if (L.code === lang) { closeMenu(true); return; }
        try { localStorage.setItem("clkn_lang", L.code); } catch (_) {}
        try { sessionStorage.setItem("clkn_lang_refocus", "1"); } catch (_) {}
        location.reload();
      });
      menu.appendChild(it);
    });
    var btn = document.createElement("button");
    btn.type = "button";
    var globe = document.createElement("span");
    globe.setAttribute("aria-hidden", "true"); globe.textContent = "🌐 ";
    btn.appendChild(globe); btn.appendChild(document.createTextNode(shortOf(lang)));
    btn.title = "Language · 语言 · Idioma";
    // The visible "EN" leads the name (2.5.3 Label in Name: speech users say what they see), the
    // full language name follows: "Language: EN (English)".
    btn.setAttribute("aria-label", word + ": " + cur.short + (cur.short !== cur.label ? " (" + cur.label + ")" : ""));
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-controls", menu.id);
    btn.style.cssText = ["font:inherit", "font-size:13px", "font-weight:700", "letter-spacing:.5px", "color:#FFD9A0",
      "background:rgba(26,15,8,.96)", "border:1px solid rgba(255,122,24,.55)", "border-radius:999px",
      "padding:8px 13px", "cursor:pointer", "box-shadow:0 4px 16px rgba(0,0,0,.5)", "-webkit-tap-highlight-color:transparent"].join(";");
    // Open the menu toward whichever side has room. It used to always open UPWARD from the pill,
    // and a pill lifted clear of page text (clkn-dock-float.js) sent the seven-language list off
    // the top of an iPhone screen (owner, 2026-09-25). Docked in a header it opens downward; a
    // list that fits neither way is capped to the larger side and scrolls.
    function placeMenu() {
      menu.style.top = "auto"; menu.style.bottom = "auto"; menu.style.maxHeight = "none"; menu.style.overflowY = "visible";
      var r = btn.getBoundingClientRect(), h = menu.scrollHeight, vh = window.innerHeight || 0;
      var header = document.querySelector("#cluck-nav-bar,.seeker-header");
      var topLimit = (header && !header.contains(wrap) ? header.getBoundingClientRect().bottom : 0) + 8;
      var above = r.top - topLimit - 6, below = vh - r.bottom - 8 - 6;
      var nav = document.querySelector(".seeker-nav");
      if (nav) below = nav.getBoundingClientRect().top - r.bottom - 8 - 6;
      var down = wrap.__clknHeaderDocked ? below >= Math.min(h, 120) || below >= above : (h > above && below > above);
      if (down) menu.style.top = (r.height + 6) + "px"; else menu.style.bottom = (r.height + 6) + "px";
      var room = Math.max(80, down ? below : above);
      if (h > room) { menu.style.maxHeight = room + "px"; menu.style.overflowY = "auto"; }
    }
    function isOpen() { return menu.style.display !== "none"; }
    function items() { return Array.prototype.slice.call(menu.querySelectorAll("button")); }
    function openMenu() { menu.style.display = "flex"; placeMenu(); btn.setAttribute("aria-expanded", "true"); }
    function closeMenu(focusBtn) {
      menu.style.display = "none"; btn.setAttribute("aria-expanded", "false");
      if (focusBtn) try { btn.focus(); } catch (_) {}
    }
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!isOpen()) openMenu(); else closeMenu(false);
    });
    document.addEventListener("click", function () { if (isOpen()) closeMenu(false); });
    wrap.addEventListener("keydown", function (e) {
      var k = e.key;
      if ((k === "Escape" || k === "Esc") && isOpen()) { e.preventDefault(); e.stopPropagation(); closeMenu(true); return; }
      if (k !== "ArrowDown" && k !== "ArrowUp" && k !== "Home" && k !== "End") return;
      var list = items(), at = list.indexOf(document.activeElement);
      if (!isOpen()) { if (k === "ArrowDown" || k === "ArrowUp") openMenu(); else return; }
      e.preventDefault();
      var next = k === "Home" ? 0 : k === "End" ? list.length - 1
        : at < 0 ? Math.max(0, list.indexOf(menu.querySelector("[aria-current]")))
        : (at + (k === "ArrowDown" ? 1 : -1) + list.length) % list.length;
      if (list[next]) list[next].focus();
    });
    // Tabbing out of the picker closes it. Only when focus moved to a real element: a click that
    // focuses nothing (Safari does not focus buttons on click) is handled by the document listener.
    wrap.addEventListener("focusout", function (e) {
      if (isOpen() && e.relatedTarget && !wrap.contains(e.relatedTarget)) closeMenu(false);
    });
    menu.style.display = "none";
    wrap.appendChild(btn); wrap.appendChild(menu);
    try {
      if (sessionStorage.getItem("clkn_lang_refocus") === "1") {
        sessionStorage.removeItem("clkn_lang_refocus");
        setTimeout(function () { if (!document.activeElement || document.activeElement === document.body) try { btn.focus(); } catch (_) {} }, 0);
      }
    } catch (_) {}
    window.__clknLangToggleEl = wrap;
    // A shell with a header (the phone app) gives the picker a fixed home there instead of a
    // floating pill: it no longer moves as content scrolls under it (owner, 2026-09-25: "it randomly
    // moves from bottom right to up higher"). Whichever of this script and the shell's header
    // renders first, the other side completes the dock — see window.__clknLangDockInto below.
    var host = document.querySelector("[data-clkn-lang-host]");
    if (host) { dockInto(host); return; }
    document.body.appendChild(wrap);
    // lift above any bottom-anchored composer (helper lives in the nav script, which loaded us)
    if (window.__clknDockFloat) window.__clknDockFloat(wrap);
  }
  // Move the picker into a header slot and take it out of the floating system for good:
  // __clknHeaderDocked makes clkn-dock-float.js leave it alone, and the inline !important
  // position/bottom/right beat the shell's own !important floating rules.
  function dockInto(host) {
    var wrap = window.__clknLangToggleEl;
    if (!wrap || !host) return;
    wrap.__clknHeaderDocked = 1;
    wrap.style.setProperty("position", "relative", "important");
    wrap.style.setProperty("bottom", "auto", "important");
    wrap.style.setProperty("right", "auto", "important");
    wrap.style.setProperty("z-index", "2147483600");
    if (wrap.parentNode !== host) host.appendChild(wrap);
  }
  window.__clknLangDockInto = dockInto;
  function onReady(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn);
    else fn();
  }

  // English → no translation, just the picker.
  if (lang === "en") { onReady(injectToggle); window.CLKN_I18N = { lang: "en" }; return; }

  // ---- caches ----
  var DICT = {};                                   // curated (loaded below)
  var MTKEY = "clkn_mt_" + lang, MT = {};          // machine-translation cache (localStorage-backed)
  try { MT = JSON.parse(localStorage.getItem(MTKEY) || "{}") || {}; } catch (_) { MT = {}; }
  var seen = (typeof WeakSet !== "undefined") ? new WeakSet() : null;     // text nodes finalized
  var setVal = (typeof WeakMap !== "undefined") ? new WeakMap() : null;   // node -> value we wrote (to ignore our own mutations)
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, TEXTAREA: 1, SVG: 1, KBD: 1, SAMP: 1 };
  var BAD_CHILD = "a,br,span,div,p,ul,ol,li,section,article,header,footer,nav,table,tbody,tr,button,input,textarea,select,img,svg,label,form,h1,h2,h3,h4,h5,h6";
  // Whole-node tickers/acronyms are never sent for translation. Our own ticker is NOT on this
  // list on purpose: this file ships inside the education edition of the app, whose bundle
  // scan refuses the bare word (store-edition v1.1.0 — the app names no token of ours). A lone
  // node holding our ticker on the website goes to the translator once and comes back unchanged.
  var TICKER = {}; "SOL USDC USDT JUP cbBTC BTC ETH SOLUSD NFT LP AMM DeFi MEV APR APY TVL IL DEX CEX SPL DAO USD".split(" ").forEach(function (t) { TICKER[t] = 1; });

  function norm(s) { return (s || "").replace(/\s+/g, " ").trim(); }
  function curated(key) { var v = DICT[key]; return (v && v !== key) ? v : null; }
  function lookup(key) { var v = curated(key); if (v != null) return v; var m = MT[key]; return (m && m !== key) ? m : null; }
  function translatable(key) {
    if (!key || key.length < 2) return false;
    if (!/[A-Za-z]/.test(key)) return false;                       // needs a latin letter (English source)
    if (TICKER[key] || TICKER[key.replace(/^\$/, "")]) return false;
    if (/^https?:\/\//i.test(key) || /^www\./i.test(key)) return false;
    if (/^[1-9A-HJ-NP-Za-km-z]{25,90}$/.test(key)) return false;   // base58 address or transaction signature (87-88)
    if (/^[\d.,%\s$+\-x/:#×•·()]+$/.test(key)) return false;        // pure number/symbols
    return true;
  }
  function setNode(node, value) { node.nodeValue = value; if (seen) seen.add(node); if (setVal) setVal.set(node, value); markTranslated(); }
  // An element whose text is still English while the page is (becoming) another language says so:
  // lang="<source>" on it while its machine translation is pending, removed when the translation
  // lands, and LEFT in place if it never does (request failed, daily cap reached). Counted per
  // element, because one element can hold several pending text nodes. An element that already had
  // its own lang attribute is never touched.
  var pendingLang = (typeof WeakMap !== "undefined") ? new WeakMap() : null;
  function holdLang(el) {
    if (!pendingLang || !el || el.nodeType !== 1) return;
    var n = pendingLang.get(el);
    if (n == null) {
      if (el.hasAttribute("lang") && !el.hasAttribute("data-i18n-lang")) return;
      el.setAttribute("lang", SRC_LANG); el.setAttribute("data-i18n-lang", "1"); n = 0;
    }
    pendingLang.set(el, n + 1);
  }
  function releaseLang(el) {
    if (!pendingLang || !el || el.nodeType !== 1) return;
    var n = pendingLang.get(el);
    if (n == null) return;
    if (n <= 1) { pendingLang.delete(el); if (el.getAttribute("data-i18n-lang")) { el.removeAttribute("lang"); el.removeAttribute("data-i18n-lang"); } }
    else pendingLang.set(el, n - 1);
  }
  function ancestorSkipped(node) {
    var p = node.parentNode;
    while (p && p.nodeType === 1) {
      if (SKIP[p.tagName]) return true;
      if (p.hasAttribute && (p.hasAttribute("data-i18n-skip") || p.getAttribute("translate") === "no" || p.isContentEditable)) return true;
      p = p.parentNode;
    }
    return false;
  }

  // ---- MT pending queue (batched, debounced) ----
  var pending = {};   // key -> [applyFn]
  var flushTimer = null;
  function queueMT(key, fn) { if (!pending[key]) pending[key] = []; pending[key].push(fn); if (!flushTimer) flushTimer = setTimeout(flush, 350); }
  function flush() {
    flushTimer = null;
    var all = Object.keys(pending); if (!all.length) return;
    var batch = all.slice(0, 60), fns = {};
    batch.forEach(function (k) { fns[k] = pending[k]; delete pending[k]; });
    fetch("/api/i18n/translate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lang: lang, texts: batch }) })
      .then(function (r) { return r.ok ? r.json() : { map: {} }; })
      .then(function (d) {
        var map = (d && d.map) || {}, changed = false;
        batch.forEach(function (k) {
          var tr = map[k];
          if (tr && tr !== k) { MT[k] = tr; changed = true; (fns[k] || []).forEach(function (fn) { try { fn(tr); } catch (_) {} }); }
        });
        if (changed) { try { localStorage.setItem(MTKEY, JSON.stringify(MT)); } catch (_) {} }
        if (Object.keys(pending).length && !flushTimer) flushTimer = setTimeout(flush, 350);
      })
      .catch(function () {});
  }

  function translateText(node) {
    if (!node || node.nodeType !== 3) return;
    if (seen && seen.has(node)) return;
    var raw = node.nodeValue, key = norm(raw);
    if (!key) { if (seen) seen.add(node); return; }
    if (ancestorSkipped(node)) { if (seen) seen.add(node); return; }
    var lead = raw.match(/^\s*/)[0], trail = raw.match(/\s*$/)[0];
    var v = lookup(key);
    if (v != null) { setNode(node, lead + v + trail); return; }
    if (translatable(key)) {
      var host = node.parentElement; holdLang(host);
      queueMT(key, function (tr) { if (node.parentNode) setNode(node, lead + tr + trail); releaseLang(host); });
    }
    if (seen) seen.add(node);
  }
  function applyEl(el, tr) {
    el.textContent = tr; el.setAttribute("data-i18n-t", "1");
    var c = el.firstChild; if (c) { if (seen) seen.add(c); if (setVal) setVal.set(c, tr); }
    markTranslated();
  }
  function translateEl(el) {
    if (!el.children || el.children.length === 0) return;          // pure text → text-node pass
    if (el.getAttribute("data-i18n-t")) return;
    if (el.querySelector(BAD_CHILD)) return;                        // container / styled / functional → leave
    if (ancestorSkipped(el) || el.hasAttribute("data-i18n-skip") || el.getAttribute("translate") === "no") return;
    var key = norm(el.textContent); if (!key) return;
    var v = lookup(key);
    if (v != null) { applyEl(el, v); return; }
    if (translatable(key)) { el.setAttribute("data-i18n-t", "1"); holdLang(el); queueMT(key, function (tr) { applyEl(el, tr); releaseLang(el); }); }
  }
  function translateAttrs(el) {
    if (!el || el.nodeType !== 1 || !el.getAttribute) return;
    ["placeholder", "title", "aria-label"].forEach(function (a) {
      if (el.hasAttribute(a)) {
        var key = norm(el.getAttribute(a)); var v = lookup(key);
        if (v != null) el.setAttribute(a, v);
        else if (translatable(key)) queueMT(key, function (tr) { el.setAttribute(a, tr); });
      }
    });
    if (el.tagName === "INPUT" && (el.type === "button" || el.type === "submit") && el.value) {
      var k = norm(el.value), vv = lookup(k);
      if (vv != null) el.value = vv; else if (translatable(k)) queueMT(k, function (tr) { el.value = tr; });
    }
  }
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { translateText(root); return; }
    if (root.nodeType !== 1) return;
    if (SKIP[root.tagName] || (root.hasAttribute && (root.hasAttribute("data-i18n-skip") || root.getAttribute("translate") === "no"))) return;
    translateAttrs(root);
    if (root.querySelectorAll) {
      // element-level pass: phrases split only by inline formatting (<b>/<em>…)
      var els = root.querySelectorAll("p,li,h1,h2,h3,h4,h5,h6,div,figcaption,blockquote,dd,dt,th,td");
      for (var i = 0; i < els.length; i++) translateEl(els[i]);
      var ae = root.querySelectorAll("[placeholder],[title],[aria-label],input[type=button],input[type=submit]");
      for (var j = 0; j < ae.length; j++) translateAttrs(ae[j]);
    }
    // text-node pass for everything else
    var tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var batch = [], n;
    while ((n = tw.nextNode())) batch.push(n);
    for (var k = 0; k < batch.length; k++) translateText(batch[k]);
  }

  function start() {
    injectToggle();
    walk(document.body);
    if (window.MutationObserver) {
      var mo = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var m = muts[i];
          if (m.type === "characterData") {
            var nd = m.target;
            if (setVal && setVal.get(nd) === nd.nodeValue) continue;   // our own write — ignore
            if (seen) seen.delete(nd);
            translateText(nd);
          } else if (m.addedNodes) {
            for (var j = 0; j < m.addedNodes.length; j++) walk(m.addedNodes[j]);
          }
        }
      });
      try { mo.observe(document.body, { childList: true, subtree: true, characterData: true }); } catch (_) {}
    }
  }

  function loadDict(name) {
    return fetch("/i18n/" + name + ".json").then(function (r) { return r.ok ? r.json() : {}; }).catch(function () { return {}; });
  }
  var jobs = [loadDict(lang)];
  // The curriculum dictionary must load on EVERY route that renders the school SPA, not
  // just /school. /lp-lab and /lplab serve the same app at a different path — so for six
  // languages the LP Lab rendered in English on the one page we promote with its own
  // social card, and then burned the daily machine-translation budget re-translating
  // strings that were already professionally translated in <lang>.school.json.
  var _p = (location.pathname || "");
  var _packs = {};
  if (_p.indexOf("/school") === 0 || _p.indexOf("/lp-lab") === 0 || _p.indexOf("/lplab") === 0) _packs.school = 1;
  // A shell may DECLARE the packs it needs, for the case the path rule above cannot see: a
  // hash-routed bundle. The Seeker app's path is always "/" and its school is at "#/school", so
  // the pathname rule never fired and six languages machine-translated lesson prose that was
  // already professionally translated in <lang>.school.json (Codex, PR #390). Sniffing the hash
  // instead would be racy — the app boots at "#/" and redirects to "#/school" after this runs —
  // so the shell declares it: <html data-i18n-packs="school">.
  //
  // ⚠️ NOT a blanket "always load everything": <lang>.school.json is ~1MB raw / ~356KB gzipped,
  // and putting it on the website's homepage for every Spanish visitor would be a real
  // regression. Only a shell that IS the school declares it.
  //
  // ⚠️ KNOWN GAP, stated rather than papered over: on the WEBSITE this is still decided once, at
  // load. Someone who lands on "/" and then client-navigates to /school does not get the curated
  // pack for that visit. That predates this change and is unchanged by it; fixing it needs a
  // lazy merge plus a re-walk of nodes that were already machine-translated, which is a bigger
  // change than this PR should carry.
  try {
    var _decl = (document.documentElement.getAttribute("data-i18n-packs") || "").split(/\s+/);
    // Whitelisted charset, not because this attribute is attacker-controlled (it is our own
    // shell markup) but because the value becomes a URL path — a typo should 404 a dictionary,
    // never escape the /i18n/ directory.
    for (var _i = 0; _i < _decl.length; _i++) if (/^[a-z][a-z0-9-]*$/.test(_decl[_i])) _packs[_decl[_i]] = 1;
  } catch (_) {}
  for (var _k in _packs) if (_packs.hasOwnProperty(_k)) jobs.push(loadDict(lang + "." + _k));
  /* STORE:OUT */ if ((location.pathname || "").indexOf("/locker-room") === 0) jobs.push(loadDict(lang + ".locker")); /* /STORE:OUT */
  Promise.all(jobs)
    .then(function (parts) {
      DICT = {};
      parts.forEach(function (p) { for (var k in p) DICT[k] = p[k]; });
      window.CLKN_I18N = { lang: lang, dict: DICT, mt: MT };
      // Announce it. A React surface that rendered BEFORE this resolved (the Seeker shell's
      // school on a direct lesson launch) has no other way to learn the dictionary is here —
      // polling with a timeout misses a slow load for good (Codex, PR #390 round 9).
      try { window.dispatchEvent(new CustomEvent("clkn:i18n-ready", { detail: { lang: lang } })); } catch (_) {}
      onReady(start);
    })
    .catch(function () { onReady(injectToggle); });
})();
