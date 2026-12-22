/* Cluck Norris — global floating nav: Home + (All Tools) + Ask Cluck, pinned
   top-center on every page that includes this script. One file controls all three.
   - Home hides when you're already at "/".
   - All Tools shows only on a tool page (so tools aren't dead-ends), hidden on /tools.
   - Ask Cluck hides on the Ask Cluck page itself (/ask-cluck, /crypto-school).
   Self-contained inline styles so it works even without theme.css.
   Add to a page with: <script defer src="/cluck-nav.js"></script>

   ACCESSIBILITY SHELL (2026-12-22, WCAG 2.2 AA — docs/ACCESSIBILITY.md is the contract). On
   EVERY page that loads this script, including the ones with their own nav (/, /education,
   /ask-cluck), it also:
   - puts a "Skip to main content" link first in <body> (2.4.1), landing on the page's <main>
     (or [role=main], #main; failing that the page's top-level .wrap/.ck-wrap/.app/#app, which it
     then marks role=main so the page has a main landmark at all — removed again the moment a
     real <main> appears);
   - inserts the nav bar right after it, so the bar that is drawn first is also reached first
     (2.4.3 — it used to be appended LAST, after the whole page);
   - adds the shared Help / Privacy / Terms / Accessibility line at the end of the page, the same
     place on every page (3.2.6 Consistent Help), with a "Pause animations" control (2.2.2) that
     sets html.ck-calm (theme.css stops every animation under it) and is remembered.
   A page opts out of the footer line with <html data-ck-footer="off">, or chooses where it goes
   with an empty <div data-ck-footer-slot></div>. */
(function () {
  // Embedded contexts get NOTHING — no nav bar, no Listen pill, no EN pill. /premium?embed=1
  // is rendered inside the autopsy page's iframe, and before this guard the fixed nav bar,
  // both floating pills and the padding-top injection all rendered INSIDE the frame, stacking
  // a second nav over the host page's own (2026-08-18 tools sweep).
  try {
    if (window !== window.top) return;
    if (new URLSearchParams(location.search).get("embed") === "1") return;
  } catch (e) { return; }   // cross-origin window.top access throws → we ARE embedded
  // "Pause animations" (footer control below) — applied before first paint of the body, so a user
  // who chose it does not get a burst of motion on every page load.
  try { if (localStorage.getItem("ck_calm") === "1") document.documentElement.classList.add("ck-calm"); } catch (_) {}
  // Load the global i18n runtime (中文/EN) on every page that includes this script
  // — BEFORE any early return below, so it runs even where the nav bar is hidden.
  if (!document.getElementById("clkn-i18n-js")) {
    var i18 = document.createElement("script");
    i18.id = "clkn-i18n-js"; i18.src = "/i18n.js"; i18.defer = true;
    (document.head || document.documentElement).appendChild(i18);
  }
  // Load the read-aloud (TTS) runtime too — a global "Listen" button on every page.
  if (!document.getElementById("clkn-read-js")) {
    var ra = document.createElement("script");
    ra.id = "clkn-read-js"; ra.src = "/read-aloud.js"; ra.defer = true;
    (document.head || document.documentElement).appendChild(ra);
  }
  // Shared collision-avoidance for the bottom-pinned floaters (the Listen bar bottom-left, the
  // language toggle bottom-right) now lives in its own file so the bundled store editions — which
  // have no nav script — can ship it too. See public/clkn-dock-float.js.
  if (!document.getElementById("clkn-dock-js")) {
    var df = document.createElement("script");
    df.id = "clkn-dock-js"; df.src = "/clkn-dock-float.js"; df.defer = true;
    (document.head || document.documentElement).appendChild(df);
  }
  var p = (location.pathname || "").replace(/\/+$/, "");
  // pages that belong to the Tools hub — get an "All Tools" back-link
  // Every route each tool answers on, aliases included — /snapshot, /clkn and
  // /alpha were missing, so those pages were nav dead-ends (2026-08-18 sweep). This list gates
  // only the "ALL TOOLS" back-chip on the page itself; it does NOT publicise a page anywhere.
  var TOOL_PAGES = ["/wallet-xray","/trace","/holders","/snapshot","/owners-snapshot","/owners",
    "/wallet-checkup","/security-coop","/hatchery","/airdrop","/firepit","/lp-scanner",
    "/clkn","/alpha",
    "/buyspecial","/locker-room","/rose","/liquidity","/liquidity-engine","/premium","/pool-monitor"];
  // Pages with their OWN header/nav — don't inject the floating bar there (the i18n
  // + read-aloud loaders above already ran, so the language switch & Listen button
  // still appear). Home + the Ask Cluck page own their nav.
  var ownNav = (p === "" || p === "/" || p === "/education" || p === "/ask-cluck" || p === "/crypto-school");
  var showHome  = !ownNav;
  var showTools = (TOOL_PAGES.indexOf(p) !== -1);
  var showAsk   = (showHome && p !== "/ask-cluck" && p !== "/crypto-school");
  var showBar   = (showHome || showTools || showAsk);

  // The emoji is decorative — aria-hidden, so a link is announced "Ask Cluck", not "fire Ask Cluck".
  function pill(href, icon, label, primary) {
    var a = document.createElement("a");
    a.href = href;
    a.innerHTML = '<span aria-hidden="true" style="font-size:14px;line-height:1">' + icon + '</span><span>' + label + '</span>';
    a.style.cssText = [
      "display:inline-flex", "align-items:center", "gap:6px",
      "font-family:'Anton','Chakra Petch',system-ui,sans-serif",
      "font-size:13px", "font-weight:400", "letter-spacing:.6px", "text-transform:uppercase",
      "text-decoration:none", "white-space:nowrap", "padding:8px 14px", "border-radius:999px",
      "transition:transform .12s,box-shadow .12s", "-webkit-tap-highlight-color:transparent",
      // White on the old #FF7A18→#E81E0E gradient was 2.61:1 at the orange end (axe cannot measure
      // a gradient, so it never reported this on the ~49 pages it rendered on). --cta-grad lives in
      // theme.css; the fallback is the same value for the one page that loads no theme sheet.
      primary
        ? "color:#fff;background:var(--cta-grad,linear-gradient(135deg,#C4450C,#B01E0B));border:1px solid rgba(255,182,39,.5);box-shadow:0 4px 16px rgba(232,30,14,.45)"
        : "color:#FFD9A0;background:rgba(26,15,8,.94);border:1px solid rgba(255,122,24,.45);box-shadow:0 4px 14px rgba(0,0,0,.45)"
    ].join(";");
    a.addEventListener("mouseenter", function () { a.style.transform = "translateY(-1px)"; });
    a.addEventListener("mouseleave", function () { a.style.transform = ""; });
    return a;
  }

  function inject() {
    if (document.getElementById("cluck-nav-bar") || !document.body) return;
    // On deep pages (not the homepage), this bar IS the nav — so hide each page's
    // own redundant back-to-home link and give the fixed bar clearance so it
    // doesn't overlap the page's top content. The bar NEVER wraps (a stacked bar
    // buried page titles on phones, found 2026-07-09): on narrow screens the pills
    // compact instead, and the clearance matches the single-row height. The bottom
    // padding keeps the floating Listen/language pills off the last card on mobile.
    if (showHome && !document.getElementById("cluck-nav-css")) {
      var st = document.createElement("style");
      st.id = "cluck-nav-css";
      // ⚠️ SCOPED TO LINKS THAT ACTUALLY POINT HOME. This used to be a bare
      // "a.back,a.back-home,a.home" and hid EVERY page-local back link on the site — which was
      // right only while every one of them said "← HOME". It is not right any more: 23 links
      // across public/ use these classes to go back to a SECTION index, not to the homepage —
      // ten Solana Room pages (→ /solana), nine Project Hub pages (→ /hub), and the tool pages
      // that return to /tools, /airdrop and /wallet-xray. All of them rendered at height 0 with
      // nothing reporting it, so a reader deep in the Hub or the Solana Room had no way back to
      // where they came from except the browser's own Back button (found 2026-09-20, owner).
      // Only a link that genuinely duplicates the bar's own Home pill is hidden now.
      st.textContent = "a.back[href='/'],a.back-home[href='/'],a.home[href='/']," +
        "a.back[href='./index.html'],a.back-home[href='./index.html'],a.home[href='./index.html']," +
        "a.back[href='https://clucknorris.app/'],a.back-home[href='https://clucknorris.app/']," +
        "a.home[href='https://clucknorris.app/']{display:none!important}" +
        ".wrap{padding-top:calc(58px + env(safe-area-inset-top,0px))!important}" +
        "#cluck-nav-bar{flex-wrap:nowrap!important}" +
        "@media (max-width:560px){" +
          "#cluck-nav-bar a{font-size:11px!important;padding:7px 10px!important;gap:4px!important;letter-spacing:.4px!important}" +
          "#cluck-nav-bar a span:first-child{font-size:12px!important}" +
          // The standalone footer line carries its own bottom clearance for the two pills, so the
          // body padding is only needed when that footer is not the last thing on the page.
          (footerOwnsClearance ? "" : "body{padding-bottom:calc(72px + env(safe-area-inset-bottom,0px))}") +
        "}";
      document.head.appendChild(st);
    }
    // <nav>, not <div> — this bar is the page's persistent navigation on every page it renders
    // on (Home / All Tools / Ask Cluck), and it was the only candidate for a real <nav> landmark
    // on the pages that have no navigation of their own (a page-local back link duplicating it
    // gets hidden by the CSS just below). Semantics only — a <nav> is block-level exactly like a
    // <div>, so this changes nothing visually anywhere it renders (2026-09-18 Hub a11y pass).
    var bar = document.createElement("nav");
    bar.id = "cluck-nav-bar";
    bar.setAttribute("aria-label", "Cluck Norris");
    bar.style.cssText = ["position:fixed", "top:calc(12px + env(safe-area-inset-top,0px))", "left:50%", "transform:translateX(-50%)",
      "z-index:2147483000", "display:flex", "gap:8px", "align-items:center", "flex-wrap:nowrap",
      "justify-content:center", "max-width:96vw"].join(";");
    if (showHome)  bar.appendChild(pill("/", "🏠", "Home", false));
    if (showTools) bar.appendChild(pill("/tools", "🛠️", "All Tools", false));
    if (showAsk)   bar.appendChild(pill("/ask-cluck", "🔥", "Ask Cluck", true));
    // FIRST in the DOM (right after the skip link), not last: the bar is drawn at the top, so it
    // must be reached first by Tab and by a screen reader. position:fixed, so nothing moves.
    var skip = document.getElementById("ck-skip");
    document.body.insertBefore(bar, skip ? skip.nextSibling : document.body.firstChild);
    // Pages without a .wrap container get no CSS clearance — pad the body directly.
    if (showHome && !document.querySelector(".wrap")) {
      var cur = parseInt(getComputedStyle(document.body).paddingTop, 10) || 0;
      if (cur < 54) document.body.style.paddingTop = "calc(" + (cur + 54) + "px + env(safe-area-inset-top,0px))";
    }
  }

  // ── accessibility shell (every page, own-nav pages included) ────────────────────────────────
  var footerOwnsClearance = false;
  function themeLoaded() {
    try { return !!getComputedStyle(document.documentElement).getPropertyValue("--focus").trim(); } catch (_) { return false; }
  }
  function rendered(el) { return !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length)); }
  var CONTENT = "body > .wrap, body > .ck-wrap, body > .app, body > #app";
  function realMain() {
    var m = document.querySelectorAll("main, [role=main]");
    for (var i = 0; i < m.length; i++) if (m[i].getAttribute("data-ck-main") !== "fallback") return m[i];
    return null;
  }
  // No <main> on the page (56 routes at the 2026-12-22 audit): mark the page's one top-level
  // content container as the main landmark. Never the React mount (#root) — the app renders its
  // own. Undone as soon as a real <main> shows up, so a page that later gains one never ends up
  // with two (or one nested in the other).
  // A container that holds the page's own banner or contentinfo (the homepage's hero <header> and
  // closing <footer>) is the WHOLE page, not its main content — marking it main would nest those
  // landmarks inside main. Such a page gets no fallback; its builder adds a real <main>.
  var PAGE_LANDMARK = "header, footer, [role=banner], [role=contentinfo]";
  var SECTIONING = "article, aside, main, nav, section, [role=main], [role=navigation], [role=region], [role=complementary], [role=article]";
  function holdsPageLandmark(c) {
    var l = c.querySelectorAll(PAGE_LANDMARK);
    for (var i = 0; i < l.length; i++) {
      var s = l[i].parentElement && l[i].parentElement.closest(SECTIONING);
      if (!s || !c.contains(s) || s === c) return true;
    }
    return false;
  }
  function fallbackMain() {
    if (realMain() || document.querySelector("[data-ck-main]")) return;
    var c = document.querySelector(CONTENT);
    if (!c || c.closest("nav,header,footer") || holdsPageLandmark(c)) return;
    c.setAttribute("role", "main");
    c.setAttribute("data-ck-main", "fallback");
  }
  function dropFallbackMain() {
    var f = document.querySelector("[data-ck-main=fallback]");
    if (f && realMain()) { f.removeAttribute("role"); f.removeAttribute("data-ck-main"); }
    pointSkip();
  }
  function skipTarget() {
    var m = realMain() || document.querySelector("[data-ck-main], #main");
    if (m && rendered(m)) return m;
    return document.querySelector(CONTENT + ", body > #root") || document.querySelector("h1");
  }
  // The link's href names the element it lands on (an id is added when it has none), so the link
  // still works as a plain in-page anchor, and checkers can see its target exists.
  function pointSkip() {
    var a = document.getElementById("ck-skip"), t = skipTarget();
    if (!a || !t) return t;
    if (!t.id) t.id = "ck-main";
    a.setAttribute("href", "#" + t.id);
    return t;
  }
  function injectSkip() {
    if (document.getElementById("ck-skip")) return;
    var a = document.createElement("a");
    a.id = "ck-skip"; a.className = "ck-skip"; a.href = "#ck-main";
    a.textContent = "Skip to main content";
    a.setAttribute("data-read-skip", "1");
    if (!themeLoaded()) {
      // No theme sheet on this page: hide it until focused with inline styles instead.
      var hide = "position:fixed;top:8px;left:8px;z-index:2147483647;transform:translateY(-200%);padding:10px 16px;background:#0b0c0e;color:#FFEFE0;border:2px solid #FFB627;border-radius:10px;font:700 15px system-ui,sans-serif";
      a.style.cssText = hide;
      a.addEventListener("focus", function () { a.style.transform = "none"; });
      a.addEventListener("blur", function () { a.style.transform = "translateY(-200%)"; });
    }
    // The target is looked up at click time (the React school renders its <main> after load), and
    // the hash is left alone — the school routes on location.hash (/school#library).
    a.addEventListener("click", function (e) {
      e.preventDefault();
      var t = pointSkip(); if (!t) return;
      t.setAttribute("data-ck-skip-target", "");
      if (!t.hasAttribute("tabindex")) {
        t.setAttribute("tabindex", "-1");
        t.addEventListener("blur", function rm() { t.removeAttribute("tabindex"); t.removeEventListener("blur", rm); });
      }
      try { t.focus({ preventScroll: true }); } catch (_) { t.focus(); }
      try { t.scrollIntoView({ block: "start" }); } catch (_) {}
    });
    document.body.insertBefore(a, document.body.firstChild);
  }
  // The page's own closing <footer>, if it has one we can join (not inside the React mount —
  // React owns those nodes — and not a footer that belongs to an article/section/dialog).
  function pageFooter() {
    var fs = document.querySelectorAll("footer");
    for (var i = fs.length - 1; i >= 0; i--) {
      var f = fs[i];
      if (f.id === "ck-site-footer" || !rendered(f)) continue;
      if (f.closest("#root,[data-reactroot],article,aside,nav,section,dialog,[role=dialog],template")) continue;
      return f;
    }
    return null;
  }
  // A full-screen app (/ask-cluck: one viewport-tall .app that scrolls inside itself). A footer
  // appended under it would give the page a document scroll it never had, and on a phone the chat
  // feed's scroll would chain into it and slide the composer away. Such a page gets the line only
  // where it offers a [data-ck-footer-slot]; otherwise none.
  function fullScreenApp() {
    var a = document.querySelector("body > .app, body > #app");
    if (!a) return false;
    var cs = getComputedStyle(a);
    return (cs.overflowY === "hidden" || cs.overflow === "hidden") && a.getBoundingClientRect().height >= window.innerHeight - 2;
  }
  var CALM_PAUSE = "Pause animations", CALM_PLAY = "Play animations";
  function placeFooter() {
    if (document.getElementById("ck-site-footer")) return;
    var de = document.documentElement;
    if (de.getAttribute("data-ck-footer") === "off" || document.body.getAttribute("data-ck-footer") === "off") return;
    var slot = document.querySelector("[data-ck-footer-slot]");
    var host = slot ? null : pageFooter();
    if (!slot && !host && fullScreenApp()) return;
    var inline = !!(slot || host);
    var wrap = document.createElement(inline ? "div" : "footer");
    wrap.id = "ck-site-footer";
    wrap.className = "ck-site-footer" + (inline ? " ck-inline" : "");
    wrap.setAttribute("data-read-skip", "1");   // the Listen button reads the page, not its chrome
    var calm = de.classList.contains("ck-calm");
    // Contact is shown as TEXT (owner, 2026-12-22): a mailto is only a convenience — plenty of
    // people have no mail client wired to the browser. translate="no": an address is not prose.
    wrap.innerHTML =
      '<nav aria-label="Help and legal"><ul class="ck-legal-row">' +
        '<li><span class="ck-help-label">Need help?</span> ' +
          '<a class="ck-mail" href="mailto:clucknorrisapp@gmail.com" translate="no" data-i18n-skip="1">clucknorrisapp@gmail.com</a></li>' +
        '<li><a href="/privacy">Privacy Policy</a></li>' +
        '<li><a href="/terms">Terms of Use</a></li>' +
        '<li><a href="/accessibility">Accessibility</a></li>' +
        '<li><button type="button" id="ck-calm-btn">' + (calm ? CALM_PLAY : CALM_PAUSE) + '</button></li>' +
      '</ul></nav>';
    if (!themeLoaded()) wrap.style.cssText = "text-align:center;padding:14px 16px 72px;font:13px system-ui,sans-serif;color:#C9A892";
    (slot || host || document.body).appendChild(wrap);
    footerOwnsClearance = !inline;
    var btn = document.getElementById("ck-calm-btn");
    if (btn) btn.addEventListener("click", function () {
      var on = !de.classList.contains("ck-calm");
      de.classList.toggle("ck-calm", on);
      try { localStorage.setItem("ck_calm", on ? "1" : "0"); } catch (_) {}
      btn.textContent = on ? CALM_PLAY : CALM_PAUSE;
      // A page that animates from script (canvas embers) can listen for this and stop too.
      try { window.dispatchEvent(new CustomEvent("ck:motion", { detail: { calm: on } })); } catch (_) {}
    });
  }
  function shell() {
    if (!document.body) return;
    injectSkip();
    fallbackMain();
    pointSkip();
    placeFooter();
    if (showBar) inject();
    // A page that renders its own <main> late (or a builder adding one) retires the fallback.
    setTimeout(dropFallbackMain, 1500);
    window.addEventListener("load", function () { dropFallbackMain(); setTimeout(dropFallbackMain, 2500); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", shell);
  else shell();
})();
