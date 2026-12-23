// Shared primitives extracted from App.jsx so lazy-loaded sections can reuse them
// without importing the whole app (which would defeat code-splitting). Keep this
import { STORE, api } from "./edition.js";
// module dependency-light: constants + small presentational components only.
import { useState, useEffect, useRef } from "react";

export const CLKN_MINT = "DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS";

// ── Accessibility primitives (docs/ACCESSIBILITY.md) ───────────────────────────────────────────
// The school is one React screen machine, so the shell's helpers (public/cluck-util.js, loaded by
// index.html before this bundle) are reached through these thin, guarded wrappers — a missing
// helper must never break a lesson.

// Text that only assistive tech reads ("Passed", "opens in a new tab"). theme.css .ck-sr-only.
export function Sr({ children }) { return <span className="ck-sr-only">{children}</span>; }
// A decorative glyph or emoji: kept on screen, hidden from screen readers ("🏫", "→", "✓" when the
// same meaning is already in words beside it).
export function Deco({ children, style }) { return <span aria-hidden="true" style={style}>{children}</span>; }
// Say something through the shell's shared live regions. The English string is the i18n key, so a
// curated translation is announced when one exists (CluckUtil.announce does the lookup).
export function say(msg, opts) {
  try { if (typeof window !== "undefined" && window.CluckUtil && window.CluckUtil.announce) window.CluckUtil.announce(msg, opts); } catch (e) {}
}
// The curated / machine translation of an English string, for text React writes outside the DOM
// the translator walks (document.title). English when there is none, or before i18n has loaded.
export function tr(s) {
  try {
    const I = typeof window !== "undefined" && window.CLKN_I18N;
    if (I && I.lang && I.lang !== "en") { const v = (I.dict && I.dict[s]) || (I.mt && I.mt[s]); if (v) return v; }
  } catch (e) {}
  return s;
}
// Focus without scrolling — every programmatic focus in the school uses this, because the quiz's
// own scroll positioning (src/shared/scrollReveal.js) must not be undone by a focus() scroll.
export function focusNoScroll(el) {
  if (!el) return;
  try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (_) {} }
}
// Label colour for text drawn ON a solid fill (a lesson-coloured button): white, or the theme's
// near-black when white would fall under 4.5:1 (white on #FF7A18 is 2.6:1, on #3B82F6 3.7:1).
function lum(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  let h = m[1]; if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const ch = [0, 2, 4].map((i) => { const v = parseInt(h.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
export const INK = "#1a0f08";
export function onColor(hex) {
  const L = lum(hex);
  if (L == null) return "#fff";
  return 1.05 / (L + 0.05) >= 4.5 ? "#fff" : INK;
}
// The designed text colour on a fill when it reaches 4.5:1, else onColor(fill) — so a chip keeps
// its look wherever it already passes (gold on the HEADMASTER black) and only the failing ones move.
export function textOn(fill, preferred) {
  const a = lum(fill), b = lum(preferred);
  if (a == null || b == null) return onColor(fill);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5 ? preferred : onColor(fill);
}
// role=progressbar props for a drawn bar. The label is an English i18n key (aria-label is
// translated by public/i18n.js); the numbers are read by the screen reader itself.
export function progressProps(now, max, label) {
  const n = Math.max(0, Math.min(now, max));
  // valuetext as bare numbers ("3 / 21"), like the stepper's counter — read instead of a bare
  // percentage, and it needs no translation per count.
  return { role: "progressbar", "aria-valuemin": 0, "aria-valuemax": max, "aria-valuenow": n, "aria-valuetext": n + " / " + max, "aria-label": label };
}
// Announce a translated English key followed by a language-neutral tail (numbers, a symbol):
// sayT("Quote updated", "192,000 CLKN"). The key is translated here so the whole message is read
// in the page's voice when a translation exists, and in English when it does not.
export function sayT(key, tail, opts) {
  const t = tr(key);
  const msg = tail ? t + ": " + tail : t;
  let lang;
  try { const I = window.CLKN_I18N; if (I && I.lang && I.lang !== "en") lang = t !== key ? I.lang : "en"; } catch (e) {}
  say(msg, Object.assign({}, opts || {}, lang ? { lang } : {}));
}
// A calculator's results, said once the learner stops moving a control (4.1.3). An aria-live on
// the results grid would read every step of a held arrow key; this waits for a pause, then says
// what those elements show now (label, value, label, value… and any warning). The text is read
// from the screen AFTER i18n.js has translated it, so it goes out with the page's own lang rather
// than being looked up again. Skips the first render: nothing has changed yet.
export function useSayResult(refs, deps, delay = 900) {
  let key = "";
  try { key = JSON.stringify(deps); } catch (e) { key = String(Math.random()); }
  const untouched = useRef(key);   // a value compare, not a "mounted" flag: StrictMode re-runs effects
  useEffect(() => {
    if (untouched.current === key) return;
    untouched.current = null;
    const id = setTimeout(() => {
      const parts = [];
      for (const r of refs) { const el = r && r.current; if (el && el.isConnected) parts.push(...String(el.innerText || "").split(/\n+/)); }
      const t = parts.map((x) => x.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").replace(/\s+/g, " ").trim())
        .filter((x) => /[\p{L}\p{N}]/u.test(x)).join(", ");
      let lang = "en";
      try { lang = document.documentElement.getAttribute("lang") || "en"; } catch (e) {}
      if (t) say(t, { lang });
    }, delay);
    return () => clearTimeout(id);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
}

// Screen focus (2.4.3): when the learner moves to another screen, focus goes to that screen's h1
// so a screen reader starts there and Tab continues from the top of the new content. App calls
// focusScreenHeading() after every screen change; a screen that is still loading (the lazy Library
// and LP Lab chunks) has no h1 yet, so the request is parked and the H1 takes it when it mounts.
let pendingScreenFocus = 0;
export function focusScreenHeading() {
  const h = typeof document !== "undefined" && document.querySelector("main h1");
  if (h) { pendingScreenFocus = 0; focusNoScroll(h); }
  else pendingScreenFocus = Date.now();
}
export function H1({ children, style, className, id }) {
  const ref = useRef(null);
  useEffect(() => {
    if (pendingScreenFocus && Date.now() - pendingScreenFocus < 15000 && ref.current) { pendingScreenFocus = 0; focusNoScroll(ref.current); }
  }, []);
  return <h1 ref={ref} id={id} tabIndex={-1} className={className} style={style}>{children}</h1>;
}

// The answer buttons of one quiz question — shared by the belt course, the Incubator and the LP
// Lab so the three can't drift. A group named by the question heading. Picking is instant (one
// press answers), so these are buttons, not radios: arrow keys on a radio group would submit an
// answer by accident. Once answered, every option is aria-disabled (still focusable, so focus
// never falls to <body>) and the right and the chosen ones say so in WORDS, not colour alone.
//   optionStyle(i, {answered, isRight, isMine}) → the call site's own look.
//   letter: prefix "A", "B"… (the belt course and LP Lab); letterStyle(i, state) styles it.
export function QuizOptions({ labelledBy, options, correct, sel, onPick, optionStyle, letter, letterStyle, letterSuffix, style }) {
  const answered = sel !== null && sel !== undefined;
  return (
    <div role="group" aria-labelledby={labelledBy} style={style}>
      {options.map((opt, i) => {
        const isRight = answered && i === correct, isMine = answered && i === sel;
        const st = { answered, isRight, isMine };
        return (
          <button key={i} type="button" data-quiz-option="1" aria-disabled={answered ? "true" : undefined}
            onClick={() => { if (!answered) onPick(i); }} style={optionStyle(i, st)}>
            {letter && <span style={letterStyle ? letterStyle(i, st) : undefined}>{String.fromCharCode(65 + i)}{letterSuffix || ""}</span>}
            <span style={{ flex: "1 1 0", minWidth: 0 }}>{opt}</span>
            {(isRight || isMine) && (
              <span style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6, flexBasis: "100%", width: "100%" }}>
                {isMine && <span style={badge(isRight)}><Deco>{isRight ? "✓ " : "✗ "}</Deco>Your answer</span>}
                {isRight && <span style={badge(true)}><Deco>{"✓ "}</Deco>Correct answer</span>}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
function badge(ok) {
  return { display: "inline-block", fontFamily: "var(--body)", fontSize: 12.5, fontWeight: 700, letterSpacing: 0.3, lineHeight: 1.3,
    padding: "2px 8px", borderRadius: 999, color: ok ? "#6EE7B7" : "#FCA5A5",
    background: ok ? "rgba(16,185,129,0.14)" : "rgba(239,68,68,0.14)", border: `1px solid ${ok ? "rgba(110,231,183,0.45)" : "rgba(252,165,165,0.45)"}` };
}
// After an answer: the verdict line is a heading that takes focus (no scroll), so a keyboard user
// is right above the explanation and the Next button and a screen reader hears the verdict.
// Before an answer (quiz start, Next) the question heading takes it instead — the Next button the
// learner pressed has just unmounted, and focus must not fall back to <body>.
export function useQuizFocus(sel, qi, verdictRef, questionRef, active) {
  const answered = sel !== null && sel !== undefined;
  useEffect(() => {
    if (!active) return;
    let id2 = 0;
    const id = requestAnimationFrame(() => { id2 = requestAnimationFrame(() => focusNoScroll(answered ? verdictRef.current : questionRef.current)); });
    return () => { cancelAnimationFrame(id); cancelAnimationFrame(id2); };
  }, [answered, qi, active]);
}
export const JUPITER_REFERRAL = "A4fSbCMAya9rLWY4incNYaVfhYA9mpCownbFEW3dUZAg";
export const LOGO_B64 = "/cluck-norris-logo.jpg";
const _DESK = typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(min-width: 1024px)").matches;
export const COL  = _DESK ? 900 : 520;
export const COLW = _DESK ? 920 : 540;
export const READ = _DESK ? 640 : 520;
// LP lesson count for progress stats without eager-loading the lazy LP Lab chunk.
// Keep in sync with LP_LESSONS in src/sections/LPLab.jsx.
export const LP_LESSONS_COUNT = 15;

// RootCrak — our third-party security-scan partner. ONE source of truth for the grade/score,
// the links, and the handle, so the footer badge and the /rootcrak page can never disagree.
// The grade/score are a STATIC snapshot: if a rescan moves them, update HERE (and the vanilla
// badge in public/home.html, which can't import this) — the verifyUrl always shows live truth.
export const ROOTCRAK = {
  grade: "A+",
  score: 99,
  verifyUrl: "https://rootcrak.com/verify/clucknorris.app",
  // The store edition credits the partner without a referral parameter (education-only app, no
  // monetisation funnels); the website keeps the standing referral ask.
  referral: STORE ? "https://rootcrak.com/" : "https://rootcrak.com/?ref=clucknorris",
  handle: "@ro0TCr4k",
  handleUrl: "https://x.com/ro0TCr4k",
};

// The green "A+ · SECURITY · ROOTCRAK" pill, rendered from ROOTCRAK so it can't drift out of
// sync with the number. Links to the live verify page. Reused by the app footer and /rootcrak.
export function RootCrakBadge({ style }) {
  return (
    <a href={ROOTCRAK.verifyUrl} target="_blank" rel="noopener noreferrer"
       title={`Security verified by RootCrak — ${ROOTCRAK.grade} · ${ROOTCRAK.score}/100`}
       style={{display:"inline-flex",alignItems:"center",gap:8,minHeight:28,background:"#0f0f0f",border:"1px solid #3a3a3a",borderRadius:6,padding:"5px 11px",textDecoration:"none",...style}}>
      <span style={{fontFamily:"var(--body)",fontSize:15,fontWeight:900,color:"#22c55e",lineHeight:1}}>{ROOTCRAK.grade}</span>
      <span aria-hidden="true" style={{width:1,height:14,background:"#444"}}/>
      <span style={{fontFamily:"var(--body)",fontSize:11,fontWeight:600,color:"#B3B3B3",letterSpacing:0.5}}>SECURITY</span>
      <span style={{fontFamily:"var(--body)",fontSize:11,fontWeight:700,letterSpacing:0.5}}><span style={{color:"#fff"}}>ROOT</span><span style={{color:"#22c55e"}}>CRAK</span></span>
      <Sr>(opens in a new tab)</Sr>
    </a>
  );
}

export function MintAddress({ compact }) {
  const [copied, setCopied] = useState(false);
  function copy() {
    let p;
    try { p = navigator.clipboard ? navigator.clipboard.writeText(CLKN_MINT) : null; } catch (e) { p = null; }
    const done = (ok) => {
      say(ok ? "Copied" : "Copy failed — select the text and copy it by hand", { assertive: !ok });
      if (ok) { setCopied(true); setTimeout(() => setCopied(false), 2000); }
    };
    if (p && p.then) p.then(() => done(true), () => done(false)); else done(!!p);
  }
  // A real <button> (it was a clickable <div>: no keyboard, no role). Its visible text is its name.
  if (compact) return (
    <button type="button" onClick={copy} style={{display:"inline-flex",alignItems:"center",gap:6,minHeight:28,background:"rgba(255,122,24,0.06)",border:"1px solid rgba(255,122,24,0.35)",borderRadius:8,padding:"5px 10px",cursor:"pointer",font:"inherit"}}>
      <span style={{fontFamily:"var(--disp)",fontSize:11,color:"var(--muted)",letterSpacing:1}}>CA:</span>
      <span style={{fontFamily:"var(--mono)",fontSize:12,color:"#B8BEC8"}}>{CLKN_MINT.slice(0,8)}...{CLKN_MINT.slice(-6)}</span>
      <span style={{fontFamily:"var(--disp)",fontSize:11,color:copied?"#34D399":"#FF7A18",letterSpacing:1}}>{copied?"✓ COPIED":"COPY"}</span>
    </button>
  );
  return (
    <button type="button" onClick={copy} style={{display:"block",width:"100%",textAlign:"left",font:"inherit",background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.3)",borderRadius:10,padding:"10px 14px",cursor:"pointer",marginTop:8}}>
      <span style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:4}}>
        <span style={{fontFamily:"var(--disp)",fontSize:11,color:"var(--muted)",letterSpacing:2}}>CONTRACT ADDRESS</span>
        <span style={{fontFamily:"var(--disp)",fontSize:11,color:copied?"#34D399":"#FF7A18",letterSpacing:1}}>{copied?"✓ COPIED":"TAP TO COPY"}</span>
      </span>
      <span style={{display:"block",fontFamily:"var(--mono)",fontSize:12.5,color:"#D1D5DB",wordBreak:"break-all",lineHeight:1.6}}>{CLKN_MINT}</span>
    </button>
  );
}

// The Jupiter Plugin is about 1 MB, so it is fetched only when someone presses a buy button, not on
// every school visit. Used by JupiterSwapButton alone, so the store edition tree-shakes it away.
let jupiterLoading = null;
function loadJupiter() {
  if (window.Jupiter) return Promise.resolve();
  if (!jupiterLoading) {
    jupiterLoading = new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = "https://plugin.jup.ag/plugin-v1.js";
      el.onload = () => (window.Jupiter ? resolve() : reject(new Error("no plugin")));
      el.onerror = () => reject(new Error("load failed"));
      document.head.appendChild(el);
    }).catch((e) => { jupiterLoading = null; throw e; });
  }
  return jupiterLoading;
}

export function JupiterSwapButton({ label, style }) {
  const inited = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function openSwap() {
    if (busy) return;
    if (!window.Jupiter) {
      setBusy(true); setFailed(false); say("Loading");
      try { await loadJupiter(); }
      catch (_) { setBusy(false); setFailed(true); say("The swap window could not load.", { assertive: true }); return; }
      setBusy(false);
    }
    if (!inited.current) {
      // Jupiter Plugin (plugin-v1.js): init ONCE — re-initing on every open broke it.
      // referralAccount/referralFee live INSIDE formProps (not top-level). Output locked
      // to CLKN so it's a dedicated "buy CLKN" widget. swapMode "ExactIn" = user enters
      // the SOL/USDC amount to spend.
      window.Jupiter.init({
        displayMode: "modal",
        formProps: {
          initialOutputMint: CLKN_MINT,
          fixedOutputMint: true,
          swapMode: "ExactIn",
          // Referral fee OFF until the referral account is initialized under the Plugin's
          // referral project (DkiqsTrw1u1bYFumumC7sCG2S8K25qc2v). Frictionless buy meanwhile.
        },
        defaultExplorer: "Solscan",
      });
      inited.current = true;
    }
    window.Jupiter.resume();                // init mounts; resume opens (and re-opens later)
  }

  return (
    <>
      <button type="button" onClick={openSwap} aria-busy={busy ? "true" : undefined} style={style}>
        {label}
      </button>
      {failed && (
        <p style={{ margin: "0 0 10px", textAlign: "center", fontFamily: "var(--body)", fontSize: 13.5, color: "#D1D5DB" }}>
          <span>The swap window could not load.</span>{" "}
          <a href={JUPITER_TRADE_LINK} target="_blank" rel="noopener noreferrer" style={{ color: "#FFB627", textDecoration: "underline" }}>Open it on Jupiter instead<Sr> (opens in a new tab)</Sr></a>
        </p>
      )}
    </>
  );
}


export const JUPITER_TRADE_LINK = "https://jup.ag/tokens/DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS";
export const TELEGRAM_LINK = "https://t.me/FireChicken007";

// The paid "unlock 20 more questions" door — send 500.xyz CLKN by hand, poll the
// chain for it — was retired 2026-07-30 (owner's call: the send-and-wait flow
// complicated every gated tool for no real uptake). Ask Cluck keeps its free daily
// allowance; when it runs out you simply come back tomorrow. AutoVerify,
// CluckUnlock and generateUnlockAmount lived here and went with it.


const DAILY_LIMIT = 10;
const STORAGE_KEY = "cluck_questions";

function getQuestionsToday() {
  const today = new Date().toDateString();
  const fresh = { count: 0, limit: DAILY_LIMIT, date: today };
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return fresh;
    const data = JSON.parse(stored);
    if (!data || typeof data !== "object" || Array.isArray(data)) return fresh;
    if (data.date !== today) return fresh;
    const count = Number(data.count);
    const limit = Number(data.limit);
    return {
      count: Number.isFinite(count) && count > 0 ? count : 0,
      limit: Number.isFinite(limit) && limit > 0 ? limit : DAILY_LIMIT,
      date: today
    };
  } catch(e) { return fresh; }
}

function incrementQuestions() {
  const data = getQuestionsToday();
  const updated = { count: data.count + 1, limit: data.limit, date: new Date().toDateString() };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(updated)); } catch(e) {}
  return updated;
}

let askSeq = 0;
export function AskCluck({ context, compact }) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [questionsLeft, setQuestionsLeft] = useState(() => {
    const today = getQuestionsToday();
    return today.limit - today.count;
  });
  const [expanded, setExpanded] = useState(false);
  // One id per instance (a lesson can show two of these) for the label / status / answer ties.
  const [uid] = useState(() => "ask" + (++askSeq));
  const inputRef = useRef(null);
  const openerRef = useRef(null);
  const answerRef = useRef(null);
  const wasExpanded = useRef(false);
  // Opening the panel puts the caret in the question field; closing it returns focus to the
  // button that opened it (2.4.3) instead of dropping it on <body>.
  useEffect(() => {
    if (expanded) focusNoScroll(inputRef.current);
    else if (wasExpanded.current) focusNoScroll(openerRef.current);
    wasExpanded.current = expanded;
  }, [expanded]);

  async function askQuestion() {
    if (!question.trim() && !loading && questionsLeft > 0) {
      // The button stays focusable (aria-disabled): pressing it empty says why and returns to the field.
      say("Type a question first.", { assertive: true });
      try { inputRef.current && inputRef.current.focus(); } catch (e) {}
      return;
    }
    if (!question.trim() || loading || questionsLeft <= 0) return;
    setLoading(true);
    setAnswer(null);
    setFailed(false);
    let text = null, bad = false;
    try {
      const res = await fetch(api("/api/ask-cluck"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, context, lang: (function(){ try { if (window.CLKN_I18N && window.CLKN_I18N.lang) return window.CLKN_I18N.lang; var s = localStorage.getItem("clkn_lang"); if (s) return s; } catch(e){} var _l=(navigator.language||"").toLowerCase().slice(0,2); return ["zh","es","hi","it","pt","vi","ko","tr","id"].indexOf(_l)!==-1?_l:"en"; })() })
      });
      const data = await res.json();
      if (data.success) {
        text = data.answer;
        const updated = incrementQuestions();
        setQuestionsLeft(updated.limit - updated.count);
      } else {
        text = "Cluck Norris is unavailable right now. Hit the books instead."; bad = true;
      }
    } catch(e) {
      text = "Something went wrong in the schoolyard. Try again."; bad = true;
    }
    setAnswer(text);
    setFailed(bad);
    setLoading(false);
    // Nothing to announce here: the answer box below is a live region and reads it where it lands.
  }
  const clean = (t) => String(t || "").replace(/\*\*([^*]+)\*\*/g, (_,x)=>x).replace(/\*([^*]+)\*/g, (_,x)=>x);

  if (compact && !expanded && questionsLeft > 0) return (
    <button ref={openerRef} type="button" aria-expanded="false" onClick={()=>setExpanded(true)} style={{
      display:"flex",alignItems:"center",gap:8,background:"rgba(255,122,24,0.1)",
      border:"1px solid rgba(255,122,24,0.4)",borderRadius:10,padding:"10px 14px",
      width:"100%",cursor:"pointer",marginTop:12
    }}>
      <img src={LOGO_B64} alt="" style={{width:28,height:28,borderRadius:"50%",objectFit:"cover"}}/>
      <span style={{display:"block",textAlign:"left",flex:1}}>
        <span style={{display:"block",fontFamily:"var(--disp)",fontSize:13,fontWeight:700,color:"#FF7A18",letterSpacing:1}}>ASK CLUCK NORRIS</span>
        <span style={{display:"block",fontFamily:"var(--disp)",fontSize:13.5,color:"#B8BEC8",letterSpacing:1}}>Need clarification? Ask the professor. ({questionsLeft} left today)</span>
      </span>
      <span aria-hidden="true" style={{color:"#FF7A18",fontSize:15.5}}>→</span>
    </button>
  );

  return (
    <section aria-labelledby={uid + "-h"} style={{background:"rgba(255,122,24,0.06)",border:"1px solid rgba(255,122,24,0.25)",borderRadius:12,padding:16,marginTop:12,overflow:"hidden",minWidth:0,maxWidth:"100%",boxSizing:"border-box"}}>
      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:12}}>
        <img src={LOGO_B64} alt="" style={{width:36,height:36,borderRadius:"50%",objectFit:"cover",border:"2px solid #FF7A18"}}/>
        <div>
          <div id={uid + "-h"} style={{fontFamily:"var(--disp)",fontSize:15,fontWeight:700,color:"#FF7A18",letterSpacing:1}}>ASK CLUCK NORRIS</div>
          <div style={{fontFamily:"var(--disp)",fontSize:12.5,color:"var(--muted)",letterSpacing:1}}>
            {questionsLeft > 0 ? `${questionsLeft} questions remaining today` : "Daily limit reached — come back tomorrow"}
          </div>
        </div>
        {compact && <button type="button" onClick={()=>setExpanded(false)} aria-label="Close" style={{marginLeft:"auto",minWidth:32,minHeight:32,background:"none",border:"none",color:"#B8BEC8",cursor:"pointer",fontSize:16}}>✕</button>}
      </div>

      {questionsLeft > 0 ? (
        <>
          {/* A visible label (it was placeholder-only) — the placeholder is a hint, not the name. */}
          <label htmlFor={uid + "-q"} style={{display:"block",fontFamily:"var(--body)",fontSize:13.5,fontWeight:600,color:"var(--sub)",marginBottom:6}}>Your question</label>
          <div style={{display:"flex",gap:8,marginBottom:10}}>
            <div style={{flex:1,position:"relative"}}>
              <input
                ref={inputRef}
                id={uid + "-q"}
                value={question}
                onChange={e=>setQuestion(e.target.value)}
                onKeyDown={e=>e.key==="Enter"&&askQuestion()}
                placeholder="Ask anything about crypto, DeFi, or this lesson..."
                maxLength={2000}
                aria-describedby={uid + "-hint"}
                style={{width:"100%",background:"rgba(255,122,24,0.07)",border:"1px solid var(--field-border)",borderRadius:8,padding:question?"10px 40px 10px 12px":"10px 12px",color:"#F9FAFB",fontFamily:"var(--disp)",fontSize:15,boxSizing:"border-box"}}
              />
              {question && (
                <button
                  type="button"
                  onClick={()=>{setQuestion("");focusNoScroll(inputRef.current);}}
                  aria-label="Clear question"
                  title="Clear"
                  style={{position:"absolute",right:4,top:"50%",transform:"translateY(-50%)",background:"rgba(255,122,24,0.18)",border:"1px solid rgba(255,122,24,0.4)",borderRadius:"50%",width:28,height:28,display:"flex",alignItems:"center",justifyContent:"center",color:"#D1D5DB",cursor:"pointer",fontSize:13,fontFamily:"var(--body)",padding:0,lineHeight:1}}
                >✕</button>
              )}
            </div>
            {/* Busy = aria-disabled, not disabled: a disabled button that has focus drops it to <body>. */}
            <button type="button" onClick={askQuestion} aria-disabled={!question.trim()||loading ? "true" : undefined} aria-busy={loading ? "true" : undefined} style={{background:question.trim()&&!loading?"var(--cta-grad)":"#3a3a3f",border:"none",borderRadius:8,padding:"9px 14px",minHeight:40,fontFamily:"var(--disp)",fontSize:13,fontWeight:700,color:question.trim()&&!loading?"var(--on-cta)":"#B3B3B8",cursor:question.trim()&&!loading?"pointer":"default",letterSpacing:1,whiteSpace:"nowrap"}}>
              {loading ? "ASKING…" : "ASK →"}
            </button>
          </div>
          <div id={uid + "-hint"} style={{fontFamily:"var(--disp)",fontSize:13,color:"#B8BEC8",letterSpacing:1,marginBottom:(answer||loading)?10:0}}>
            Don't abuse Cluck Norris's generosity — it's not very common. <Deco>🐔</Deco>
          </div>
        </>
      ) : (
        <div style={{background:"rgba(255,122,24,0.06)",border:"1px solid rgba(255,122,24,0.25)",borderRadius:12,padding:16,marginTop:8}}>
          <div style={{fontFamily:"var(--disp)",fontSize:13.5,color:"#FFB627",letterSpacing:1.5,marginBottom:6}}>THAT'S THE LOT FOR TODAY</div>
          <p style={{margin:0,fontSize:14.5,color:"#EAD8C8",lineHeight:1.7}}>
            Cluck Norris has answered his {DAILY_LIMIT} questions for the day. Your allowance
            resets at midnight UTC — come back then and he'll pick up where you left off.
          </p>
          <p style={{margin:"10px 0 0",fontSize:13.5,color:"#C9A892",lineHeight:1.65}}>
            In the meantime the whole curriculum, the Library and every free tool are still
            open — nothing here is behind the question limit.
          </p>
        </div>
      )}

      {/* The answer box is a polite live region that exists BEFORE its text arrives, so the reply
          is read as it lands (4.1.3). While waiting it says so in words, not just "...". */}
      <div ref={answerRef} role="status" aria-live="polite" aria-atomic="true" id={uid + "-a"}>
        {loading && (
          <div style={{fontFamily:"var(--body)",fontSize:14,color:"var(--sub)",padding:"4px 2px"}}>Cluck is thinking…</div>
        )}
        {answer && (
          <div style={{background:failed?"rgba(239,68,68,0.08)":"rgba(255,122,24,0.06)",border:`1px solid ${failed?"rgba(248,113,113,0.5)":"rgba(255,122,24,0.2)"}`,borderRadius:10,padding:"12px 14px",overflow:"hidden",minWidth:0}}>
            <div style={{display:"flex",gap:8,alignItems:"flex-start",minWidth:0}}>
              <span aria-hidden="true" style={{fontSize:16,flexShrink:0}}>{failed?"⚠️":"🐔"}</span>
              <p style={{margin:0,fontSize:15,color:failed?"var(--red-text)":"#D1D5DB",lineHeight:1.8,fontFamily:"inherit",wordBreak:"break-word",overflowWrap:"break-word",whiteSpace:"pre-wrap"}}>
                {!failed && <Sr>Cluck Norris says: </Sr>}{clean(answer)}
              </p>
            </div>
          </div>
        )}
      </div>
      {answer && (
        <div style={{display:"flex",flexWrap:"wrap",alignItems:"center",gap:4}}>
          <button type="button" onClick={()=>{setAnswer(null);setFailed(false);setQuestion("");focusNoScroll(inputRef.current);}} style={{marginTop:8,minHeight:32,padding:"4px 6px",background:"none",border:"none",color:"#FFB627",fontFamily:"var(--disp)",fontSize:12.5,letterSpacing:1,cursor:"pointer"}}>
            ASK ANOTHER <Deco>→</Deco>
          </button>
          {STORE && <ReportAnswer question={question} answer={answer}/>}   {/* a SIBLING, never inside the button */}
        </div>
      )}
    </section>
  );
}


// STORE edition only: report an AI-generated answer (Google Play's generative-AI policy asks for
// in-app reporting). Sends the question, the answer and a reason to /api/ask-cluck/report — no
// identity, no device id; the owner reads reports with the admin key.
function ReportAnswer({ question, answer }) {
  const [state, setState] = useState("idle");   // idle | pick | sent | failed
  const REASONS = [["inaccurate","Inaccurate or misleading"],["harmful","Harmful or unsafe advice"],["offensive","Offensive"],["other","Something else"]];
  async function send(reason) {
    setState("sending");
    try {
      const r = await fetch(api("/api/ask-cluck/report"), { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ question, answer, reason }) });
      setState(r.ok ? "sent" : "failed");
    } catch (e) { setState("failed"); }
  }
  if (state === "sent") return <div role="status" style={{marginTop:8,fontSize:12.5,color:"#6EE7B7"}}>Thanks — reported. AI answers can be wrong; the curriculum is the source of truth.</div>;
  if (state === "failed") return <div role="alert" style={{marginTop:8,fontSize:12.5,color:"#FCD34D"}}>Could not send the report — try again later.</div>;
  if (state === "pick" || state === "sending") return (
    <div style={{marginTop:8,display:"flex",flexWrap:"wrap",gap:6}}>
      {REASONS.map(([k,label]) => <button type="button" key={k} aria-disabled={state==="sending"?"true":undefined} onClick={()=>{ if(state!=="sending") send(k); }} style={{background:"rgba(255,122,24,0.08)",border:"1px solid rgba(255,122,24,0.4)",borderRadius:6,padding:"5px 9px",minHeight:28,color:"#D1D5DB",fontSize:12.5,cursor:"pointer"}}>{label}</button>)}
    </div>
  );
  return <button type="button" onClick={()=>setState("pick")} style={{marginTop:8,marginLeft:12,minHeight:32,padding:"4px 6px",background:"none",border:"none",color:"#B8BEC8",fontFamily:"var(--disp)",fontSize:12.5,letterSpacing:1,cursor:"pointer"}}><Deco>⚑ </Deco>REPORT THIS ANSWER</button>;
}
