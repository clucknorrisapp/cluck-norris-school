// Cluck Norris — Seeker app shell (increment 1, docs/SEEKER_APP_PLAN.md).
//
// A phone-shaped entry surface, built fresh for a phone — not the desktop tool pages reflowed:
// safe-area insets, a bottom nav, >=44px tap targets, no site-wide nav pill or desktop chrome.
// Hash routing (HashRouter) is load-bearing, not a style choice: this bundle ships INSIDE the
// Capacitor app with no server behind it to rewrite a deep path back to index.html, so every
// route must resolve client-side off the `#` fragment (CLKN-SEEKER's DELIVERY-CONTRACT.md).
//
// Increment 2 (docs/SEEKER_APP_PLAN.md): Rent Reclaim is now the real, read-side pane
// (RentReclaim.jsx) — enumerate + classify only, no signing (that's increment 3). The wallet
// control in the header exercises the shared, MWA-aware registry (public/cluck-wallet.js) end to
// end (connect/disconnect through window.CluckWallet) and now feeds the connected address to
// Rent Reclaim's scan.
//
// Increment 3: Ask Cluck (AskCluck.jsx) is real content too.
//
// Increment 4: Wallet Checkup (WalletCheckup.jsx) is the last of the three tabs to go real — a
// read-only, free, ungated scan over GET /api/wallet-checkup. All three bottom-nav tabs are now
// real panes; the shared placeholder <Pane> ("Coming soon") this comment used to describe is gone.
import React from "react";
import { HashRouter, NavLink, useLocation } from "react-router-dom";
import { t, useI18nReady } from "./i18n.js";
import { focusHeadingSoon } from "./a11y.jsx";
// ⚠️ THE EDITION. vite.config.js aliases "@seeker-edition" to src/seeker/edition/full.jsx (the
// Solana Seeker dApp Store app — every tool, a wallet) or to src/seeker/edition/edu.jsx (the
// Google Play / iOS app — education only, no wallet, compiled out rather than hidden). Each
// module declares its own tabs, routes, wallet and footer, and the education one never imports a
// wallet pane at all — the safety argument is its import list, not a conditional in this file.
// Read both headers before touching the shape of this shell.
import { useWallet, HeaderExtra, TABS, EditionRoutes, Footer } from "@seeker-edition";

// The 🌐 language picker lives in the header, not floating over the page (owner, 2026-09-25: it
// "randomly moves from bottom right to up higher", and its menu ran off the top of the screen).
// public/i18n.js builds the picker; this empty slot is where it docks. Whichever renders first,
// the other completes the move: i18n.js looks for [data-clkn-lang-host] when it injects, and this
// effect hands the slot over if the picker already exists. React renders no children into the
// slot, so it never removes the node i18n.js puts there.
function LangHost() {
  const ref = React.useRef(null);
  React.useEffect(() => {
    try { if (window.__clknLangDockInto && ref.current) window.__clknLangDockInto(ref.current); } catch (_) {}
  }, []);
  return <div className="seeker-langhost" data-clkn-lang-host="1" ref={ref} />;
}

// "Skip to main content" — the first Tab stop, shown on focus (seeker.css .seeker-skip). The header
// carries the language picker and the wallet control, so a keyboard user would otherwise tab
// through both on every screen before reaching content (WCAG 2.4.1). It focuses <main> directly
// instead of following the "#seeker-main" fragment, because a fragment would change the HashRouter
// route.
function SkipLink() {
  useI18nReady();
  return (
    <a
      className="seeker-skip"
      href="#seeker-main"
      onClick={(e) => {
        e.preventDefault();
        const m = document.getElementById("seeker-main");
        if (m) { try { m.focus({ preventScroll: true }); m.scrollIntoView({ block: "start" }); } catch (_) {} }
      }}
    >{t("Skip to main content")}</a>
  );
}

function Header({ wallet }) {
  useI18nReady();
  return (
    <header className="seeker-header">
      <div className="seeker-brand-wrap" data-clkn-avoid="1">
        <img className="seeker-brand-logo" src="/cluck-norris.png" alt="" decoding="async" />
        <div className="seeker-brand">Cluck Norris</div>
      </div>
      <LangHost />
      <HeaderExtra wallet={wallet} />
    </header>
  );
}

// ⚠️ THE SCHOOL LEADS in both editions — the first tab is /school (AGENTS.md's flagship list; the
// app once shipped landing on /tools with no school in it). Each edition's TABS starts there.
// A tab may name its own dictionary key when its English label is ambiguous. "Ask" is the case:
// the school dictionaries translate "Ask" as the ORDER-BOOK term (a sell order — the Library's
// glossary uses it), so the tab read "Ask (orden de venta)" in Spanish (owner, 2026-09-25).
function tabLabel(tab) {
  if (tab.i18nKey) { const v = t(tab.i18nKey); if (v !== tab.i18nKey) return v; }
  return t(tab.label);
}

function BottomNav() {
  useI18nReady();
  return (
    <nav className="seeker-nav" aria-label={t("Primary")}>
      {TABS.map((tab) => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.to === "/tools" || tab.to === "/school"}
          className={({ isActive }) => "seeker-navbtn" + (isActive ? " active" : "")}
        >
          <span className="seeker-navicon" aria-hidden="true">{tab.icon}</span>
          <span className="seeker-navlabel">{tabLabel(tab)}</span>
        </NavLink>
      ))}
    </nav>
  );
}

// ⚠️ A NEW SCREEN OPENS AT THE TOP. The document is what scrolls in this shell (not .seeker-main),
// and the router never reset it, so a screen inherited the scroll position of the one before:
// opening the Library from the card at the foot of the School home landed at the BOTTOM of the
// Library (owner, 2026-09-25: "it defaulted at bottom of the list and had to scroll up"). Keyed on
// the PATH only — a lesson's steps and a quiz's questions change no route, so their own scroll
// handling (School.jsx) is untouched. Both scrollers are reset in case a layout ever makes
// .seeker-main the one that scrolls.
//
// ⚠️ A NEW SCREEN IS ANNOUNCED (WCAG 2.4.3 / 2.4.2 / 4.1.3). A tab swaps the whole page; sighted users
// see it, a TalkBack user heard only the tab's aria-current change and keyboard focus stayed in the
// bottom bar. After the scroll reset, focus moves to the new screen's h1 (tabindex=-1, so it never
// joins the Tab order) — the screen reader reads it, which IS the announcement — and the document
// title becomes "<h1> - Cluck Norris". Skipped on first load and on the "/" → "/school" redirect so
// opening the app does not steal focus, and the title is still set there.
function ScrollToTopOnRoute() {
  const { pathname } = useLocation();
  const prev = React.useRef(null);
  React.useEffect(() => {
    try { window.scrollTo(0, 0); } catch (_) {}
    try { const m = document.querySelector(".seeker-main"); if (m) m.scrollTop = 0; } catch (_) {}
    const from = prev.current;
    prev.current = pathname;
    const setTitle = (h) => {
      try {
        let name = "";
        if (h) {
          // The heading's emoji are aria-hidden decoration; keep them out of the tab title too.
          const c = h.cloneNode(true);
          c.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
          name = (c.textContent || "").replace(/\s+/g, " ").trim();
        }
        document.title = name ? name + " - Cluck Norris" : "Cluck Norris";
      } catch (_) {}
    };
    const quiet = from === null || from === "/";
    focusHeadingSoon(document.querySelector(".seeker-main"), "h1", setTitle, quiet);
  }, [pathname]);
  return null;
}

export default function App() {
  const wallet = useWallet();
  return (
    <HashRouter>
      <ScrollToTopOnRoute />
      <SkipLink />
      <div className="seeker-shell">
        <Header wallet={wallet} />
        <main className="seeker-main" id="seeker-main" tabIndex={-1}>
          <EditionRoutes wallet={wallet} />
          <Footer />
        </main>
        <BottomNav />
      </div>
    </HashRouter>
  );
}
