import { useState, useEffect, useMemo, useRef, lazy, Suspense } from "react";
import { CLKN_MINT, JUPITER_TRADE_LINK, LOGO_B64, COL, READ, MintAddress, JupiterSwapButton, AskCluck, LP_LESSONS_COUNT, RootCrakBadge, ROOTCRAK,
  Sr, Deco, say, sayT, tr, focusNoScroll, onColor, textOn, progressProps, focusScreenHeading, H1, QuizOptions, useQuizFocus } from "./shared.jsx";
import { STORE, api, STORE_PAGES } from "./edition.js";
import { revealQuizResult, revealUnderClear } from "./shared/scrollReveal.js";
import WebLessonStepper from "./shared/WebLessonStepper.jsx";
import { clearStep } from "./shared/lessonSteps.js";

// ── quiz auto-scroll (window-scrolling pages) ──────────────────────────────────────────────────
// Owner (2026-09-24): "that has been a problem even in the web app … we need to address that
// across all platforms" — the same ask as the Seeker app's school quiz (src/seeker/school/
// School.jsx), reusing the same helper so the two can't drift. The page itself scrolls (no inner
// pane here), and TWO things sit fixed above the content: the app's own sticky in-page header
// (`[data-cluck-top-clear]`, reserves real flow space, so it is present here even though it
// scrolls out) and the floating `#cluck-nav-bar` pill (`position:fixed`, injected by
// public/cluck-nav.js, sits on top of everything). The clear line is whichever sits lower.
function quizTopClearY() {
  let y = 0;
  const bar = document.getElementById("cluck-nav-bar");
  if (bar) y = Math.max(y, bar.getBoundingClientRect().bottom);
  const header = document.querySelector("[data-cluck-top-clear]");
  if (header) y = Math.max(y, header.getBoundingClientRect().bottom);
  return y;
}
const Library = lazy(() => import("./sections/Library.jsx"));
const LPLab = lazy(() => import("./sections/LPLab.jsx"));
const SOL_MINT = "So11111111111111111111111111111111111111112";
const LAMPORTS_PER_SOL = 1_000_000_000;

// Read-aloud (public/read-aloud.js) has no page-navigation hook of its own — it only listens for
// beforeunload, which never fires on an in-SPA screen change. Call this on every screen/lesson/
// quiz transition so it doesn't keep reading a screen the learner has already left (P2-106).
// Guarded: CLKN_READ may not exist yet, or at all on non-school pages.
function stopRead(){ try{ if(typeof window!=="undefined"&&window.CLKN_READ&&window.CLKN_READ.stop) window.CLKN_READ.stop(); }catch(e){} }

import { sessionId, track, flushTrackQueue } from "./track.js";
const trackId=(prefix,id)=>track(prefix+":"+String(id).toLowerCase().replace(/[^a-z0-9-]/g,"").slice(0,48));
// #key=value out of the URL hash, or null. Deep links into one screen: #lesson=<id>, #library=<id>.
// The hash can carry more than one pair, "&"-joined (E6: #lesson=<id>&from=hub:<project>), so
// this splits on "&" and matches the part starting with "key=" rather than assuming key is first.
function hashParam(key){
  try{
    const h=(window.location.hash||"").replace(/^#/,"");
    const part=h.split("&").find(p=>p.startsWith(key+"="));
    return part?decodeURIComponent(part.slice(key.length+1)).slice(0,48):null;
  }
  catch(e){ return null; }
}
// E6: the school → Hub bridge. A Hub project page links a locking lesson with
// "&from=hub:<projectId>" (lib/hub/teach.js lessonHref, public/hub.html `lessons()`) so a
// finished lesson can bridge the learner back to THAT project instead of the generic /hub index,
// and so the read can be attributed (POST /api/track "hub_lesson_read:<project>"). Validated
// against the same id shape the Hub itself enforces (server.js hubProjects()); anything else is
// treated as "arrived with no Hub context" rather than trusted verbatim.
const HUB_FROM_RE=/^hub:([a-z0-9][a-z0-9-]{0,31})$/i;
function hubFromParam(){
  const raw=hashParam("from");
  if(!raw) return null;
  const m=HUB_FROM_RE.exec(raw);
  return m?m[1].toLowerCase():null;
}

// "Now go look at a real one." Every core lesson points at the tool that shows its concept live
// and the Library piece that goes deeper. This is the bridge from Educate to Build in one line
// per lesson; the funnel showed a third of lesson-1 passers never opened lesson 2, and the
// report card offered nothing but a button. Tool links are hidden in the STORE edition (no
// wallet, no tools there). Library links open the topic directly via #library=<id>.
// Tool links live behind the build-time STORE constant so the store bundle never carries the
// excluded pages' paths — the store-edition verifier scans the built assets for them (the
// runtime `!STORE` check alone left "/locker-room" in the Google Play bundle, CI 2026-09-15).
const LESSON_TOOLS = STORE ? {} : {
  lp:          {href:"/lp-lab",          label:"Go deeper in the LP Lab"},
  rugs:        {href:"/wallet-checkup",  label:"Check a wallet for the traps you just learned"},
  wallets:     {href:"/wallet-checkup",  label:"Scan your own wallet for lingering approvals"},
  slippage:    {href:"/lp-lab",          label:"See price impact on a real pool"},
  tokenomics:  {href:"/holders",         label:"See a real token's holders, pools and locks"},
  marketcap:   {href:"/holders",         label:"Check supply and holders on a live token"},
  dex:         {href:"/lp-lab",          label:"How the pools behind a DEX work"},
  onchain:     {href:"/wallet-xray",     label:"Run X-Ray on any wallet"},
  staking:     {href:"/locker-room",     label:"See real locks on Jupiter Lock"},
  memecoins:   {href:"/listing-checkup", label:"Check a meme token's listings against the chain"},
  signing:     {href:"/wallet-checkup",  label:"Find approvals you already signed, and revoke them"},
  fakeseeker:  {href:"/wallet-checkup",  label:"Check a wallet for approvals a claim page left behind"},
};
// Library pieces ship in every edition (the Library is part of the school).
const LESSON_READ={
  lp:          {id:"impermanent-loss",      label:"Impermanent loss, with the numbers"},
  rugs:        {id:"token-research",        label:"How to research a token"},
  volatility:  {id:"psychology",            label:"Trading psychology"},
  wallets:     {id:"wallet-security",       label:"Wallet security deep dive"},
  slippage:    {id:"price-impact",          label:"Price impact & slippage"},
  tokenomics:  {id:"token-research",        label:"How to research a token"},
  marketcap:   {id:"token-research",        label:"How to research a token"},
  dex:         {id:"amm",                   label:"How AMMs work"},
  onchain:     {id:"solscan",               label:"Reading Solscan like a pro"},
  staking:     {id:"fee-sharing",           label:"Fee sharing & LP earnings"},
  bags:        {id:"dynamic-bonding-curve", label:"Dynamic bonding curves"},
  memecoins:   {id:"psychology",            label:"Trading psychology"},
  seedphrase:  {id:"wallet-security",       label:"Wallet security deep dive"},
  inheritance: {id:"wallet-security",       label:"Wallet security deep dive"},
  poisoning:   {id:"wallet-security",       label:"Wallet security deep dive"},
  signing:     {id:"wallet-security",       label:"Wallet security deep dive"},
  token2022:   {id:"token-research",        label:"How to research a token"},
  simswap:     {id:"wallet-security",       label:"Wallet security deep dive"},
  fakeseeker:  {id:"wallet-security",       label:"Wallet security deep dive"},
};
function LessonLinks({lesson:l}){
  const tool=LESSON_TOOLS[l.id], read=LESSON_READ[l.id];
  const items=[];
  if(tool) items.push({href:tool.href,icon:"🔧",label:tool.label,kind:"tool"});
  if(read) items.push({href:(STORE?"./":"/school")+"#library="+read.id,icon:"📚",label:read.label,kind:"read"});
  if(!items.length) return null;
  return(
    <div style={{background:"rgba(255,182,39,0.06)",border:"1px solid rgba(255,182,39,0.22)",borderRadius:12,padding:"12px 14px",margin:"0 0 14px",textAlign:"left"}}>
      <h3 style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:2,color:"#FFB627",margin:"0 0 8px"}}>NOW GO LOOK AT A REAL ONE</h3>
      <div style={{display:"flex",flexDirection:"column",gap:6}}>
        {items.map(it=>(
          <a key={it.kind} href={it.href} onClick={()=>trackId("lesson_link_"+it.kind,l.id)} style={{display:"block",color:"#FFEFE0",textDecoration:"none",fontSize:14.5,lineHeight:1.5,padding:"8px 10px",background:"rgba(0,0,0,0.25)",borderRadius:8,border:"1px solid rgba(255,182,39,0.3)"}}><Deco>{it.icon} </Deco>{it.label}<Deco> →</Deco></a>
        ))}
      </div>
    </div>
  );
}

// E6: the school → Hub bridge — the one Educate→Earn number we can show honestly (a real learner
// reading real material before a real decision, not a promise of anything paid). Six of these ids
// are the LESSONS ids lib/hub/teach.js LESSON_MAP maps its six pre-lock questions onto; kept as a
// literal set here (rather than importing the CommonJS lib into the Vite bundle) and pinned by
// scripts/hub-teach-test.cjs's C4 guard, which fails the build if any of those ids stops
// resolving to a real lesson. Update both places together if the lesson map ever changes.
// Y2 adds a seventh, "receipt" — the post-payment mirror of the other six: they explain what a
// holder should know BEFORE locking, this one explains what a holder should know AFTER being
// paid. It is not one of teach.js's six pre-lock questions (nothing to explain before a receipt
// exists), so it stays out of LESSON_MAP; it only needs the same finish-screen bridge.
const LOCK_LESSON_IDS=new Set(["tokenomics","wallets","staking","lp","volatility","rugs","receipt"]);
// The report-card card that offers the bridge. STORE carries no Hub (no wallet, no on-chain
// programs there) so it folds out entirely at build time — same `STORE ? null : …` pattern
// src/edition.js documents for LESSON_TOOLS, so the excluded href can't survive into that bundle.
function HubBridge({lesson:l,hubFrom}){
  if(!LOCK_LESSON_IDS.has(l.id)) return null;
  return STORE ? null : (
    <div style={{background:"rgba(103,232,249,0.06)",border:"1px solid rgba(103,232,249,0.25)",borderRadius:12,padding:"12px 14px",margin:"0 0 14px",textAlign:"left"}}>
      <h3 style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:2,color:"#67E8F9",margin:"0 0 8px"}}>READY TO LOCK?</h3>
      <a href={hubFrom?("/hub/"+encodeURIComponent(hubFrom)):"/hub"} onClick={()=>trackId("hub_bridge_click",l.id)} style={{display:"block",color:"#FFEFE0",textDecoration:"none",fontSize:14.5,lineHeight:1.5,padding:"8px 10px",background:"rgba(0,0,0,0.25)",borderRadius:8,border:"1px solid rgba(103,232,249,0.18)"}}>{"See a project's published terms and receipts"}<Deco> →</Deco></a>
    </div>
  );
}

// Colosseum W9 part 2: the generic front door to the Hub demo — shown on the school landing
// AND every lesson's finish screen, unlike HubBridge above which only bridges the six locking
// lessons to a real project's page. This one point at the no-wallet DRY RUN fixture (/hub/demo,
// E2) so a learner who hasn't reached a locking lesson yet — or never will — still sees the
// Educate → Earn bridge once. Fires `hub_door_click:school` (POST /api/track, lib/traction.js
// recordHubDoorClick) so W9's report can count learners who crossed over, denominated against
// /school's own page views. STORE carries no Hub at all, so this folds out entirely at build
// time — same `STORE ? null : …` pattern as HubBridge/LESSON_TOOLS.
function HubDemoDoor(){
  return STORE ? null : (
    <div style={{background:"rgba(103,232,249,0.05)",border:"1px solid rgba(103,232,249,0.16)",borderRadius:12,padding:"10px 14px",margin:"0 0 14px",textAlign:"left"}}>
      <a href="/hub/demo" onClick={()=>track("hub_door_click:school")} style={{display:"block",color:"#67E8F9",textDecoration:"none",fontSize:14,lineHeight:1.5}}>{"See how a project's rewards are actually paid"}<Deco> →</Deco></a>
    </div>
  );
}

// Y2: the receipt lesson's OWN finish-screen card — on top of the generic HubBridge/HubDemoDoor
// above, a learner who just finished "Read a Payout Receipt" gets a direct link into an actual
// DRY RUN receipt (E2's no-wallet fixture, /hub/demo) and into the browser-side reproduce tool
// (Y1, /hub/verify) so the lesson's own worked example is one click away, not a promise to go
// find it later. Only ever shown on this one lesson. STORE carries no Hub at all, so this folds
// out entirely at build time — same `STORE ? null : …` pattern as HubBridge/HubDemoDoor.
// BB5: each link fires the SAME `hub_bridge_click` event with {from:"receipt", to:…} — a fixed
// allowlist enforced server-side (lib/traction.js HUB_BRIDGE_FROM/HUB_BRIDGE_TO) — instead of
// three ad hoc event names, so the counts show up as one measured funnel in the traction report.
function ReceiptLessonBridge({lesson:l}){
  if(l.id!=="receipt") return null;
  return STORE ? null : (
    <div style={{background:"rgba(103,232,249,0.05)",border:"1px solid rgba(103,232,249,0.16)",borderRadius:12,padding:"10px 14px",margin:"0 0 14px",textAlign:"left",display:"flex",flexDirection:"column",gap:6}}>
      <a href="/hub/demo/r/rcpt-a" onClick={()=>track("hub_bridge_click",{from:"receipt",to:"demo-receipt"})} style={{color:"#67E8F9",textDecoration:"none",fontSize:14,lineHeight:1.5}}>{"Open a real receipt and check it, line by line"}<Deco> →</Deco></a>
      <a href="/hub/verify" onClick={()=>track("hub_bridge_click",{from:"receipt",to:"verify"})} style={{color:"#67E8F9",textDecoration:"none",fontSize:14,lineHeight:1.5}}>{"Reproduce it yourself, in your own browser"}<Deco> →</Deco></a>
      <a href="/hub/trust" onClick={()=>track("hub_bridge_click",{from:"receipt",to:"trust"})} style={{color:"#67E8F9",textDecoration:"none",fontSize:14,lineHeight:1.5}}>{"See what none of this proves"}<Deco> →</Deco></a>
    </div>
  );
}

// The rent lesson's own finish-screen card — same pattern as ReceiptLessonBridge above. Two
// destinations rather than one, and neither is a Library topic or the generic "go look at a
// real tool" slot (LESSON_TOOLS/LESSON_READ), so it gets its own tiny component instead of
// overloading those maps: the full-mechanics explainer (/solana/rent — the byte math, the
// SIMD-0437 rollout schedule, the sources) and the actual close-an-account tool (/firepit).
// Tracked as its own funnel event (not hub_bridge_click — that name is reserved for the
// Educate→Hub bridge and its server-side from/to allowlist, lib/traction.js) so a click here
// can't be silently dropped by a check meant for a different funnel. STORE carries no wallet
// tools, so this folds out entirely at build time — same `STORE ? null : …` pattern as the
// other lesson bridges.
function RentLessonBridge({lesson:l}){
  if(l.id!=="rent") return null;
  return STORE ? null : (
    <div style={{background:"rgba(103,232,249,0.05)",border:"1px solid rgba(103,232,249,0.16)",borderRadius:12,padding:"10px 14px",margin:"0 0 14px",textAlign:"left",display:"flex",flexDirection:"column",gap:6}}>
      <a href="/solana/rent" onClick={()=>track("rent_lesson_link:mechanics")} style={{color:"#67E8F9",textDecoration:"none",fontSize:14,lineHeight:1.5}}>{"See the full mechanics — the byte math, the rollout schedule, the sources"}<Deco> →</Deco></a>
      <a href="/firepit" onClick={()=>track("rent_lesson_link:firepit")} style={{color:"#67E8F9",textDecoration:"none",fontSize:14,lineHeight:1.5}}>{"Close an account you're finished with, safely"}<Deco> →</Deco></a>
    </div>
  );
}

const LESSONS = [
  // ── EXISTING (expanded questions) ──────────────────────────

  {
    id: "lp", belt: "FRESHMAN", icon: "💧", title: "Liquidity Pools",
    quote: "Cluck Norris doesn't chase liquidity… he BECOMES it.",
    color: "#3B82F6", glow: "rgba(59,130,246,0.4)",
    intro: "Most Solana DEXs (Jupiter routes, Raydium, Orca) are AMMs: every trade pulls from a Liquidity Pool — a smart contract holding two tokens — instead of matching an order book. LP providers earn fees from every swap. A few on-chain DEXs (OpenBook, Phoenix) still use order books, but you keep your own keys either way.",
    concepts: [
      { term: "Liquidity Pool", def: "A smart contract holding two tokens (e.g. SOL/USDC) that traders swap against." },
      { term: "LP Provider", def: "Someone who deposits tokens into a pool and earns a share of every trading fee." },
      { term: "Trading Fees", def: "Usually 0.25-1% per swap, split proportionally among all LP providers." },
      { term: "Impermanent Loss", def: "When token prices diverge, your pool share shifts — you may end up with less than just holding." },
      { term: "AMM", def: "Automated Market Maker — the algorithm that prices trades based on pool ratios instead of order books." },
    ],
    questions: [
      { q: "What do liquidity providers earn?", options: ["Free NFT airdrops", "A share of trading fees", "Tokens from the dev wallet", "Nothing — it's charity"], correct: 1, explanation: "LP providers earn a cut of every swap fee. The more volume through the pool, the more you earn." },
      { q: "What is Impermanent Loss?", options: ["Losing your wallet password to a phishing attack", "A rug pull executed by the project developers", "Value loss when token prices diverge vs. just holding", "Gas fees gradually eating your LP profits over time"], correct: 2, explanation: "IL happens when the price ratio of your pooled tokens changes. It's 'impermanent' because it can reverse if prices converge." },
      { q: "What does a Liquidity Pool replace?", options: ["A bank account", "A traditional order book", "Your hardware wallet", "A CEX listing"], correct: 1, explanation: "AMM-style DEXs (most of them) use liquidity pools instead of a traditional order book — though a few on-chain DEXs like OpenBook and Phoenix still run one." },
      { q: "What is an AMM?", options: ["A type of hardware wallet built for DeFi power users", "An algorithm that prices trades based on pool ratios", "A centralized exchange's automatic matching feature", "A token burning mechanism"], correct: 1, explanation: "AMM stands for Automated Market Maker. It uses a mathematical formula to price trades based on the ratio of tokens in the pool." },
      { q: "If a pool has equal value of SOL and USDC, and SOL price doubles, what happens to an LP provider?", options: ["They double their money since both tokens went up", "They experience impermanent loss vs just holding the two tokens", "Nothing changes — they still hold the same tokens", "They earn double the fees from increased volume"], correct: 1, explanation: "When prices diverge, the AMM rebalances the pool automatically. You end up with less of the token that went up and more of the one that didn't — impermanent loss." },
    ],
  },

  {
    id: "rugs", belt: "SOPHOMORE", icon: "⚠️", title: "Rugs & Scams",
    quote: "Cluck Norris doesn't get rugged… he STUDIES the rug.",
    color: "#EF4444", glow: "rgba(239,68,68,0.4)",
    intro: "In crypto, a rug pull is when devs drain liquidity or dump tokens, leaving holders with worthless bags. Knowing the red flags is your first line of defense.",
    concepts: [
      { term: "Rug Pull", def: "Devs remove all liquidity or dump tokens suddenly, crashing the price to zero." },
      { term: "Liquidity Lock", def: "LP tokens locked in a time contract — proves devs can't pull liquidity early." },
      { term: "Dev Wallet", def: "The wallet that deployed the token. Large allocations here = major red flag." },
      { term: "Honeypot", def: "A contract that lets you buy but blocks selling. You're trapped the moment you enter." },
      { term: "Social Engineering", def: "Manipulating people psychologically to gain trust before executing a scam." },
    ],
    questions: [
      { q: "What is a honeypot token?", options: ["A token that pays honey as rewards", "A contract you can buy but not sell", "A token with locked liquidity", "A governance voting token"], correct: 1, explanation: "Honeypots are coded to block sell transactions. Once you buy, your funds are stuck. Always test with a small amount first." },
      { q: "Why is a liquidity lock important?", options: ["It makes the token more expensive", "It means the dev can't remove liquidity early", "It freezes trading for everyone", "It guarantees price increase"], correct: 1, explanation: "A liquidity lock proves devs committed their LP for a period of time — they physically can't rug before the lock expires." },
      { q: "Which is a major red flag on a new token?", options: ["Active community on X/Twitter", "Locked liquidity for 6+ months", "Dev wallet holds 40% of supply", "Listed on a DEX aggregator"], correct: 2, explanation: "Concentrated dev wallet = concentrated dump risk. If they hold 40%, one sell can collapse the price." },
      { q: "A project DMs you saying you won a giveaway and need to connect your wallet to claim. What do you do?", options: ["Connect immediately — free money!", "Ignore and report — it's a scam", "Ask for more details first", "Share it with friends"], correct: 1, explanation: "Unsolicited DMs asking you to connect your wallet are almost always phishing scams. Legitimate projects don't give away tokens through cold DMs." },
      { q: "What is social engineering in crypto?", options: ["Building a social media presence to promote a project", "Psychologically manipulating people to gain trust before scamming them", "Community governance voting on protocol changes", "Influencer marketing campaigns on crypto Twitter"], correct: 1, explanation: "Social engineering is when scammers build fake relationships or urgency to trick you into giving up access to your wallet or funds." },
    ],
  },

  {
    id: "volatility", belt: "JUNIOR", icon: "📈", title: "Volatility & Weak Hands",
    quote: "Volatility doesn't break warriors… it BUILDS them.",
    color: "#FFB627", glow: "rgba(255,182,39,0.4)",
    intro: "Crypto moves fast. 50% drops in hours. 10x runs overnight. Money is lost both ways: panic-selling a good project at the bottom, and refusing to sell a project that's actually broken. The skill is telling those two apart.",
    concepts: [
      { term: "Volatility", def: "The rate at which a price moves up or down. High vol = big swings both ways." },
      { term: "Weak Hands", def: "Traders who sell at the first sign of red, usually locking in losses at the worst moment." },
      { term: "Diamond Hands", def: "Holding through extreme volatility without panic selling." },
      { term: "Stop Loss", def: "A pre-set price where you automatically sell to limit downside. Discipline over emotion." },
      { term: "Dollar Cost Averaging", def: "Buying fixed amounts at regular intervals regardless of price. Reduces timing risk." },
    ],
    questions: [
      { q: "What do weak hands do during a price dip?", options: ["Buy more at a discount", "Wait and analyze", "Panic sell, locking in losses", "Stake their tokens"], correct: 2, explanation: "Weak hands react emotionally — they sell a sound project the moment it dips, often right before recovery. The discipline is holding through volatility when nothing has actually changed about the project." },
      { q: "What is a stop loss?", options: ["A way to stop losing friends in crypto", "A pre-set automatic sell to limit downside", "A lock on your wallet", "A fee charged by DEXs"], correct: 1, explanation: "A stop loss removes emotion from the equation. You pre-decide your exit — the market doesn't get to decide for you." },
      { q: "High volatility means:", options: ["The token is always going up", "Large price swings in both directions", "The project is a scam", "Low trading volume"], correct: 1, explanation: "Volatility is neutral — it means big moves happen. That means big gains AND big losses are both possible." },
      { q: "What is Dollar Cost Averaging (DCA)?", options: ["Buying all at once at the lowest price", "Buying fixed amounts at regular intervals regardless of price", "Selling in small increments to avoid market impact", "Averaging your losses across multiple losing trades"], correct: 1, explanation: "DCA removes the pressure of timing the market. You buy $50 every week whether price is up or down — over time it averages out your entry price." },
      { q: "A token drops 60% in a day. A disciplined trader would:", options: ["Immediately sell everything", "Find out WHY it dropped before doing anything", "Tell everyone to panic", "Never look at the chart again"], correct: 1, explanation: "A 60% drop is information. It could be market-wide noise — or a hack, a vesting unlock, or a whale heading for the exit. A disciplined trader finds out the cause first. Only once you know WHY can you decide whether to buy, hold, or cut it." },
    ],
  },

  {
    id: "wallets", belt: "SENIOR", icon: "🔐", title: "Wallets & Keys",
    quote: "Not your keys, not your coins. Cluck Norris never forgets this.",
    color: "#10B981", glow: "rgba(16,185,129,0.4)",
    intro: "Your wallet doesn't hold tokens — the blockchain does. Your wallet holds the KEYS that prove ownership. Lose the keys, lose everything. Forever.",
    concepts: [
      { term: "Private Key", def: "A secret string that gives full control over your wallet. Never share it. Ever." },
      { term: "Seed Phrase", def: "12-24 words that regenerate your private key. Write it on paper. Never digitally." },
      { term: "Custodial Wallet", def: "An exchange holds your keys. Convenient but risky — 'not your keys, not your coins.'" },
      { term: "Non-Custodial Wallet", def: "You hold your own keys. Full control. Full responsibility. Phantom, Backpack, etc." },
      { term: "Hardware Wallet", def: "A physical device that stores your private key offline. Most secure option for large holdings." },
    ],
    questions: [
      { q: "What does 'not your keys, not your coins' mean?", options: ["You need a physical key to access crypto", "If an exchange holds your keys, they control your funds", "Lost keys can be recovered by support", "Private keys are optional for retail users"], correct: 1, explanation: "When a CEX holds your keys, they actually control your funds. If they go bankrupt or freeze withdrawals — you have no recourse." },
      { q: "Where should you store your seed phrase?", options: ["Screenshot on your phone", "Google Drive folder", "Written on paper, stored offline", "Emailed to yourself"], correct: 2, explanation: "Seed phrases stored digitally can be hacked. Paper doesn't get hacked. Store it offline, somewhere safe." },
      { q: "What is a non-custodial wallet?", options: ["A wallet run by a bank", "A wallet where you control your own private keys", "A wallet with no fees", "A wallet locked by the government"], correct: 1, explanation: "Non-custodial means YOU hold the keys. Phantom, Backpack, and Solflare are non-custodial Solana wallets." },
      { q: "Why is a hardware wallet more secure than a software wallet?", options: ["It's faster at signing transactions than software wallets", "It stores your private key offline, away from internet threats", "It's cheaper to use than custodial services long-term", "It connects to more blockchains via specialized firmware"], correct: 1, explanation: "Hardware wallets keep your private key on a physical device that never touches the internet. Even if your computer is hacked, your keys are safe." },
      { q: "Someone online says they can recover your lost crypto if you give them your seed phrase. What do you do?", options: ["Give them the first 6 words only", "Trust them — they're a professional", "Never share your seed phrase with anyone, ever", "Share it only if they have good reviews"], correct: 2, explanation: "Your seed phrase gives complete control of your wallet. Anyone who asks for it is trying to steal your funds. No legitimate service ever needs your seed phrase." },
    ],
  },

  {
    id: "slippage", belt: "GRADUATE", icon: "🤖", title: "Slippage & MEV",
    quote: "Cluck Norris doesn't get sandwiched. He IS the sandwich.",
    color: "#06B6D4", glow: "rgba(6,182,212,0.4)",
    intro: "Every time you swap on a DEX, bots are watching. They can see your trade and rush to get their own transaction ordered right in front of it — buying first to push the price up, so you buy higher, then selling into you. It's called a sandwich attack. Knowing this changes how you trade.",
    concepts: [
      { term: "Slippage", def: "The difference between the price you expect and the price you actually get." },
      { term: "MEV", def: "Maximal Extractable Value — profit bots extract by reordering transactions within a block." },
      { term: "Sandwich Attack", def: "A bot buys before your trade (raising price), lets you buy higher, then sells for profit." },
      { term: "Slippage Tolerance", def: "The max % price change you'll accept. Set too high = bot target. Too low = failed trade." },
      { term: "Front-running", def: "A bot sees your pending transaction and executes the same trade first to profit from your price impact." },
    ],
    questions: [
      { q: "What is a sandwich attack?", options: ["A bot buys before and sells after your trade to profit at your expense", "A hack that drains your wallet via malicious dApp approval", "A phishing attack delivered through Telegram DMs", "When two tokens merge into one via a protocol upgrade"], correct: 0, explanation: "Sandwich bots front-run your swap, then back-run it. You pay more, they profit. Setting tight slippage is your defense." },
      { q: "What does setting a LOW slippage tolerance do?", options: ["Makes your trade execute faster than the network average", "Protects you from sandwich attacks but may cause failed transactions", "Gives you a better price always regardless of pool depth", "Reduces gas fees by skipping intermediate routing hops"], correct: 1, explanation: "Low slippage = trade only executes if price stays close to what you expect. Bots can't profitably sandwich you, but you risk the trade failing." },
      { q: "What does MEV stand for?", options: ["Maximum Exchange Value", "Maximal Extractable Value", "Market Execution Volume", "Minimum Entry Variance"], correct: 1, explanation: "MEV is profit extracted by validators or bots who control transaction ordering." },
      { q: "What is front-running?", options: ["Being first to buy a new token launch at the lowest price", "A bot executing the same trade as you but before your transaction confirms", "Running away from a bad investment before it crashes further", "Early access to a token presale via whitelist allocations"], correct: 1, explanation: "Front-running bots watch for large pending trades and rush to get their own transaction ordered first, profiting from the price impact your trade will cause. On Ethereum they do this via the public mempool; Solana has no public mempool, so bots race transaction ordering at the validator instead." },
      { q: "On Solana, MEV is:", options: ["Impossible on Solana because of its parallel execution", "Very real — sandwich bots pay validators for ordering instead of watching a public mempool", "More severe than on Ethereum due to lower block times", "Only affects large traders moving over $100K per swap"], correct: 1, explanation: "Solana has no public mempool, so bots cannot watch pending trades the Ethereum way — but they pay validators for transaction ordering (Jito bundles), and sandwich attacks on Jupiter and Raydium routes are common, especially during launches. Speed does not remove MEV. Tight slippage is your defence." },
    ],
  },

  {
    id: "tokenomics", belt: "POST-GRAD", icon: "📊", title: "Tokenomics",
    quote: "Cluck Norris reads the whitepaper. Then he reads it again.",
    color: "#FF7A18", glow: "rgba(255,122,24,0.4)",
    intro: "Tokenomics is the economics of a token — supply, distribution, vesting, and inflation. A token with bad tokenomics will dump no matter how good the project is.",
    concepts: [
      { term: "Total Supply", def: "The max number of tokens that will ever exist." },
      { term: "Circulating Supply", def: "How many tokens are actually tradeable right now." },
      { term: "Vesting Schedule", def: "A lock-up period for team/investor tokens. Watch unlock dates." },
      { term: "Token Distribution", def: "How tokens are split between team, investors, community, treasury." },
      { term: "Burn Mechanism", def: "Permanently removing tokens from circulation to reduce supply over time." },
    ],
    questions: [
      { q: "Why does vesting schedule matter to traders?", options: ["It determines the protocol's staking reward rate", "It shows when locked team/investor tokens unlock and can be sold", "It controls how gas fees are distributed to validators", "It sets the initial token price during the launch event"], correct: 1, explanation: "When a vesting cliff hits, millions of insider tokens unlock. If team or VCs sell, price can crash hard." },
      { q: "A token has 1 trillion total supply and costs $0.001. Is it cheap?", options: ["Yes — anything under a penny has obvious upside", "No — supply determines real value, not price per token", "Yes, a low unit price always means more room to grow", "Can't tell without checking the chart and recent volume"], correct: 1, explanation: "1 trillion tokens × $0.001 = a $1B market cap. A sub-penny price tells you nothing on its own — supply is what makes a project big or small." },
      { q: "What is circulating supply?", options: ["Total tokens ever created", "Tokens currently tradeable in the market", "Tokens held by the dev team", "Tokens burned forever"], correct: 1, explanation: "Circulating supply is what's actually on the market. Market cap = price × circulating supply." },
      { q: "What does a burn mechanism do?", options: ["Destroys the project permanently by removing all tokens", "Permanently removes tokens from circulation reducing supply", "Freezes trading temporarily during scheduled burn events", "Sends tokens to the dev wallet for redistribution later"], correct: 1, explanation: "Burning tokens reduces supply over time. If demand stays the same and supply decreases, price pressure is upward. A burn on a token nobody wants changes nothing — demand still has to be there." },
      { q: "A token has 5% team allocation with a 4-year vesting schedule. Is this good or bad?", options: ["Bad — team should have more tokens", "Good — low alloc with long vesting", "Irrelevant to price", "Bad — 4 years is too long"], correct: 1, explanation: "Low team allocation with long vesting is a green flag. It means the team can't dump on holders early and is incentivized to build long-term value." },
      { q: "What happens to price when a large vesting unlock occurs?", options: ["Price always goes up since more holders join the market", "Price often drops as insiders sell their newly unlocked tokens", "Nothing — efficient markets have already priced it in fully", "Trading is halted across all DEXs until distribution finishes"], correct: 1, explanation: "Vesting unlocks create sell pressure. Even if markets partially price it in, the actual unlock often causes a price dip as insiders take profits." },
    ],
  },

  {
    id: "marketcap", belt: "TENURED", icon: "💰", title: "Market Cap vs Price",
    quote: "Price is what you pay. Market cap is what you're really buying.",
    color: "#EC4899", glow: "rgba(236,72,153,0.4)",
    intro: "The biggest beginner mistake in crypto: thinking a $0.001 token is cheaper than $50,000 BTC. Price per token means nothing. Market cap is everything.",
    concepts: [
      { term: "Market Cap", def: "Price × Circulating Supply. The real size of a project." },
      { term: "FDV", def: "Fully Diluted Valuation — Price × the full supply, counting every token that will ever exist (including locked and not-yet-released ones)." },
      { term: "Price Per Token", def: "Meaningless without supply context." },
      { term: "Low Cap vs Large Cap", def: "Low cap (<$10M) = more upside, more risk. Large cap (>$1B) = more stable, harder to 10x." },
      { term: "Liquidity vs Market Cap", def: "A $10M market cap token with $50K liquidity can't absorb large buys without massive price impact." },
    ],
    questions: [
      { q: "Token A: $0.001 price, 1 trillion supply. Token B: $100 price, 100,000 supply. Which has the higher market cap?", options: ["Token A — lower price means cheaper", "Token B — higher price means more valuable", "Token A — $1B market cap vs Token B's $10M", "They are the same"], correct: 2, explanation: "Token A: $0.001 × 1T = $1B. Token B: $100 × 100K = $10M. Price per token is meaningless." },
      { q: "What does FDV tell you?", options: ["Current market cap based only on circulating supply", "What market cap would be if all tokens were in circulation", "The project's annualized revenue from protocol fees", "How many unique wallets currently hold the token"], correct: 1, explanation: "FDV uses total supply including locked tokens. High FDV vs market cap = lots of potential sell pressure ahead." },
      { q: "For a $1M investment to 100x, what must happen?", options: ["Go from any size to $100M", "Grow by $100M from current market cap", "The market cap must also 100x", "Only price needs to 100x"], correct: 2, explanation: "Your return is tied to market cap growth. A project at $500M market cap needs $50B to 100x — much harder." },
      { q: "A token has a $1M market cap but only $10K in liquidity. What does this mean?", options: ["It's a great low cap opportunity for early entry", "Even a small buy will cause massive price impact — very risky", "The token is primed to moon on the next volume spike", "Liquidity doesn't matter for long-term holders"], correct: 1, explanation: "Low liquidity means your buy moves the price dramatically — and selling is even harder. You could buy in easily but be trapped when trying to exit." },
      { q: "Why is FDV often higher than market cap?", options: ["Because the project is structurally overvalued at launch", "Because many tokens are locked, vesting, or not yet released", "Because cumulative trading fees inflate the FDV calculation", "FDV is always equal to market cap for fixed-supply tokens"], correct: 1, explanation: "FDV accounts for ALL tokens that will ever exist. Locked team tokens, vesting allocations, and unreleased supply all count toward FDV but not market cap." },
      { q: "A project has $100M market cap and $1B FDV. What does this signal?", options: ["Strong project worth buying ahead of the next narrative", "90% of tokens are still locked — massive future sell pressure likely", "The project is undervalued relative to comparable peers", "FDV doesn't matter for tokens with under $200M market cap"], correct: 1, explanation: "When FDV is 10x market cap, it means 90% of tokens haven't hit the market yet. As they unlock, sustained sell pressure can suppress price for years." },
    ],
  },

  {
    id: "dex", belt: "HEADMASTER", icon: "⚔️", title: "DEX vs CEX",
    quote: "CEX asks permission. DEX asks no one. Cluck Norris chooses wisely.",
    color: "#8B5CF6", glow: "rgba(139,92,246,0.4)",
    intro: "Two ways to trade crypto. CEX is the on-ramp — easy, regulated, ID required. DEX is the frontier — permissionless, self-custody, always open.",
    concepts: [
      { term: "CEX", def: "Centralized Exchange (Coinbase, Binance). Requires ID. Holds your keys. Regulated." },
      { term: "DEX", def: "Decentralized Exchange (Jupiter, Raydium). No ID. You keep your keys. No central operator who can freeze you out." },
      { term: "KYC", def: "Know Your Customer — identity verification required by CEXs." },
      { term: "Order Book", def: "Matches buyers and sellers at specific prices. Standard on CEXs; a few on-chain Solana DEXs (OpenBook, Phoenix) use one too." },
      { term: "Self-Custody", def: "You control your own keys. No third party can freeze or seize your funds." },
    ],
    questions: [
      { q: "What does a CEX require that a DEX does not?", options: ["A crypto wallet", "SOL for gas fees", "Identity verification (KYC)", "A liquidity pool deposit"], correct: 2, explanation: "CEXs are regulated businesses — they require ID. DEXs are permissionless smart contracts. No ID, no account." },
      { q: "What is slippage on a DEX?", options: ["Accidentally sending to the wrong wallet", "The difference between expected and actual trade price", "A fee charged by the DEX team on every swap routed", "When your wallet disconnects mid-trade and re-broadcasts the tx"], correct: 1, explanation: "Low liquidity = high slippage. For small-cap tokens, even a modest trade can move the price significantly." },
      { q: "Which is always available 24/7 with no downtime?", options: ["CEX — they have server farms", "Both are always on", "DEX — it's a smart contract on the blockchain", "Neither"], correct: 2, explanation: "The DEX smart contract has no maintenance windows and no company that can freeze your account — it runs as long as the blockchain does. Two honest caveats: the website front-end you use to reach it can still go down or be hacked, and the blockchain itself can have outages (Solana has had them). 'Decentralized' is not the same as 'never fails.'" },
      { q: "What is the biggest risk of keeping funds on a CEX?", options: ["High trading fees eating into returns over time", "The CEX can freeze withdrawals, get hacked, or go bankrupt", "Slow transaction speeds during high-volume market events", "Limited token selection compared to on-chain DEXs"], correct: 1, explanation: "FTX, Celsius, and many others showed the risk — when a CEX fails, user funds can disappear overnight. Not your keys, not your coins." },
      { q: "What does self-custody mean?", options: ["Keeping a paper backup of your seed phrase in a home safe", "Controlling your own private keys with no third party involvement", "Using a regulated custodian instead of an exchange wallet", "Storing crypto on a regulated CEX with cold-storage backing"], correct: 1, explanation: "Self-custody means you hold your own keys. No exchange, no bank, no government can freeze or seize your funds without physical access to your device." },
    ],
  },

  // ── NEW LESSONS ────────────────────────────────────────────

  {
    id: "onchain", belt: "PROFESSOR", icon: "🔍", title: "On-Chain Analysis",
    quote: "The blockchain never lies. Cluck Norris reads it like a book.",
    color: "#14B8A6", glow: "rgba(20,184,166,0.4)",
    intro: "Every transaction on Solana is public and permanent. On-chain analysis means reading this data to understand who is buying, who is selling, where the smart money is going, and whether a project is healthy or dying. This is the edge most retail traders never develop.",
    concepts: [
      { term: "Wallet Tracking", def: "Monitoring specific wallet addresses to see when whales buy, sell, or move tokens." },
      { term: "Transaction History", def: "Every swap, transfer, and interaction a wallet has ever made — all public on-chain." },
      { term: "Solscan / Solana Explorer", def: "Block explorers that let you read Solana transaction data in human-readable form." },
      { term: "Whale Wallet", def: "A wallet holding a large amount of a token. When whales move, price often follows." },
      { term: "Smart Money", def: "Wallets consistently making profitable trades — often early VCs, insiders, or skilled traders." },
    ],
    questions: [
      { q: "What can on-chain analysis reveal that price charts cannot?", options: ["Future price predictions based on on-chain momentum", "Who is actually buying and selling, and in what size", "The dev team's identity and KYC verification status", "When the next bull market starts based on flow data"], correct: 1, explanation: "Price charts show the result of trading activity. On-chain data shows who is doing it — whether whales are accumulating, insiders are dumping, or smart money is entering." },
      { q: "What is a block explorer?", options: ["A tool to find newly launched tokens on a chain", "A website that lets you read all blockchain transaction data", "A real-time crypto price tracker across major DEXs", "A wallet recovery tool for compromised seed phrases"], correct: 1, explanation: "Solscan and Solana Explorer let you look up any wallet address, transaction, or token on Solana. Everything is public — no account needed." },
      { q: "A whale wallet you track just bought $500K of a token you've never heard of. What should you do?", options: ["Immediately buy as much as possible to ride the whale's trade", "Research the token and understand why before making any decision", "Short the token aggressively — whales always dump within hours", "Ignore it — whale wallets are always wrong"], correct: 1, explanation: "Whale activity is a signal worth investigating — but not a guaranteed buy signal. Research what the token is first. Whales can also be wrong, or already planning to exit." },
      { q: "What does it mean when multiple new wallets buy a token right before a major price spike?", options: ["Pure coincidence", "Possible insider trading or coordinated buying", "The token is about to rug", "Healthy organic growth"], correct: 1, explanation: "When fresh wallets with no history suddenly appear right before a pump, it often suggests insider knowledge or coordinated activity. This is a yellow flag worth noting." },
      { q: "On Solana, all transactions are:", options: ["Private unless you share them", "Public and permanently visible to anyone", "Only visible to wallet owners", "Deleted after 30 days"], correct: 1, explanation: "The blockchain is a public ledger. Every transaction you've ever made is permanently visible to anyone with a block explorer. There is no privacy on-chain without specific privacy tools." },
      { q: "What is 'smart money' in crypto?", options: ["Stablecoins held in DeFi yield protocols only", "Wallets that consistently make profitable early trades", "Money held by professional desks on regulated exchanges", "Any wallet with over $1M in total token holdings"], correct: 1, explanation: "Smart money wallets consistently buy early and exit before crashes. Tracking them doesn't guarantee copying their success — they have information advantages you don't — but it's valuable signal." },
      { q: "A token's top 10 wallets hold 80% of supply. Is this a red flag?", options: ["No — concentration is normal for early-stage tokens", "Yes — extreme concentration means a few wallets can crash the price at will", "Only if one single wallet holds the entire 80%", "No — it means strong conviction holders backing the project"], correct: 1, explanation: "Highly concentrated supply is a major risk. If the top 10 holders decide to sell simultaneously, no amount of buying pressure can stop the crash. Always check token distribution." },
    ],
  },

  {
    id: "staking", belt: "DEAN", icon: "🌾", title: "Staking & Yield Farming",
    quote: "Cluck Norris doesn't just hold. He puts his bags to work.",
    color: "#84CC16", glow: "rgba(132,204,22,0.4)",
    intro: "Staking and yield farming let your crypto work for you while you hold. But high APY comes with real risks that most beginners ignore. Understanding what you're actually earning — and what you're risking — is the difference between growing wealth and losing it.",
    concepts: [
      { term: "Staking", def: "Locking tokens to support a network or protocol in exchange for rewards." },
      { term: "APY", def: "Annual Percentage Yield — the yearly return on your staked or farmed assets." },
      { term: "Yield Farming", def: "Providing liquidity to DeFi protocols in exchange for token rewards, often at high APY." },
      { term: "Inflationary Rewards", def: "When staking rewards are paid by minting new tokens — diluting all existing holders." },
      { term: "Lock-up Period", def: "Time you must wait before unstaking. You can't sell during this period." },
    ],
    questions: [
      { q: "What does staking mean?", options: ["Selling tokens for a profit while keeping a reserve", "Locking tokens to support a network in exchange for rewards", "Providing liquidity to a DEX pool in exchange for fees", "Holding tokens in a cold wallet to earn protocol rewards"], correct: 1, explanation: "Staking involves locking your tokens in a protocol — either to validate transactions (proof of stake) or to earn protocol rewards. In return you receive staking rewards." },
      { q: "A protocol offers 500% APY. What is the most likely explanation?", options: ["The protocol is extremely profitable from real fee revenue", "The rewards are paid in new tokens being minted — heavily inflationary", "It's a guaranteed safe investment backed by treasury reserves", "The team is giving away their own treasury to bootstrap adoption"], correct: 1, explanation: "Extremely high APY is almost always funded by token inflation. The protocol mints new tokens to pay you — but this dilutes the token's value. Your 500% APY might be worth very little if the token crashes." },
      { q: "What is impermanent loss in yield farming?", options: ["Losing your farming equipment to a smart contract bug", "Value loss compared to just holding when token prices diverge in an LP", "A penalty for unstaking before the farming period ends", "Taxes owed on harvested farming rewards each cycle"], correct: 1, explanation: "When you provide liquidity and token prices diverge, the AMM rebalances your position. You end up with less of the token that went up. This loss is 'impermanent' but can become permanent if you exit." },
      { q: "What is a lock-up period?", options: ["When a token is frozen by regulators during an investigation", "The time you must wait before you can unstake and access your tokens", "A security feature on hardware wallets requiring delayed signing", "When trading is paused on a DEX during a contract upgrade"], correct: 1, explanation: "Many staking protocols require you to lock your tokens for days, weeks, or months. During a crash, you cannot sell — this is a critical risk to understand before staking." },
      { q: "What does APY stand for?", options: ["Annual Protocol Yield", "Average Price Yesterday", "Annual Percentage Yield", "Asset Price Value"], correct: 2, explanation: "APY is Annual Percentage Yield — your projected return over a full year including compounding. Compare this to APR (Annual Percentage Rate) which doesn't include compounding." },
      { q: "You stake a token earning 100% APY. The token loses 80% of its value over the year. What happened?", options: ["You doubled your money through compounded staking rewards", "You lost money — token price decline exceeded your staking rewards", "You broke even — the 100% APY offset the 80% price drop", "You earned 20% net profit after fees and price impact"], correct: 1, explanation: "APY is paid in the token you're earning. Start with $100, earn 100% APY → you hold 2× the tokens. But the token's price fell 80%: twice the tokens at one-fifth the price = $40. You're down 60%, despite the '100% APY.' Always weigh token price risk against the headline yield." },
      { q: "What is the safest type of yield in DeFi?", options: ["The highest APY available among audited protocols", "Yield from real protocol fees (not token emissions)", "Yield from newly launched protocols offering boosted rewards", "Yield paid in governance tokens of the protocol you're using"], correct: 1, explanation: "Real yield — paid from actual protocol fee revenue rather than token inflation — is the most sustainable. It's usually lower APY but backed by real economic activity, not just token printing." },
    ],
  },

  {
    id: "bags", belt: "CHANCELLOR", icon: "🎒", title: "How Bags.fm Works",
    quote: "Cluck Norris was born on Bags.fm. He knows the rules.",
    color: "#FF7A18", glow: "rgba(255,122,24,0.4)",
    intro: "Bags.fm is a Solana token launchpad where creators earn 1% of all trading volume forever. Understanding how it works — from launch to graduation to fee claiming — gives you an edge when evaluating any Bags.fm token.",
    concepts: [
      { term: "DBC (Dynamic Bonding Curve)", def: "The initial launch mechanism. Price increases as more tokens are bought along a curve." },
      { term: "Graduation", def: "When a token raises enough SOL on the bonding curve to migrate to a full Meteora DAMM V2 liquidity pool." },
      { term: "Creator Fees", def: "1% of all trading volume goes to the token creator — forever, whether they're active or not." },
      { term: "Partner Ref Code", def: "A referral code that earns a % of platform fees when users trade through your link." },
      { term: "Meteora DAMM V2", def: "The graduated liquidity pool — deeper liquidity, tighter spreads, more professional trading environment." },
    ],
    questions: [
      { q: "What is the DBC phase on Bags.fm?", options: ["A special governance vote held before token graduation", "The initial bonding curve launch phase where price rises with each buy", "A decentralized exchange listing event after graduation", "A bug bounty program offered by the Bags.fm protocol team"], correct: 1, explanation: "DBC stands for Dynamic Bonding Curve. When a token launches on Bags.fm, it starts on a bonding curve — each buy raises the price slightly. Once enough SOL is raised, it graduates to a full liquidity pool." },
      { q: "What does graduation mean on Bags.fm?", options: ["The dev team formally exits the project after launch", "The token migrates from bonding curve to a full Meteora liquidity pool", "The token gets listed on Coinbase after passing the curve", "Trading is permanently locked after the bonding curve fills"], correct: 1, explanation: "Graduation is a milestone — it means the token raised enough initial liquidity to move to Meteora DAMM V2, a professional AMM pool. Graduated tokens have deeper liquidity and more stable trading." },
      { q: "How much do Bags.fm creators earn from trading volume?", options: ["0.1%", "0.5%", "1%", "5%"], correct: 2, explanation: "Creators earn 1% of all trading volume on their token — forever. This means the more people trade your token, the more you earn, even if you never touch the project again." },
      { q: "What is a partner ref code on Bags.fm?", options: ["A discount code for launching tokens", "A referral code that earns a % of platform fees", "A verification badge", "An API access code"], correct: 1, explanation: "A partner ref code earns a share of platform fees when other people's tokens are launched or traded through your link — it's a referral mechanism, separate from the fees a token earns on its own trading." },
      { q: "What is Meteora DAMM V2?", options: ["A Solana validator operated by the Meteora protocol", "A graduated liquidity pool providing deeper, more stable trading", "A token burning mechanism built into the Meteora protocol", "A CEX listing program run by Meteora for graduated tokens"], correct: 1, explanation: "Meteora DAMM V2 is where Bags.fm tokens go after graduation. It is Meteora's dynamic AMM — a constant-product style pool with configurable, dynamic fees (not concentrated liquidity; that is Meteora's DLMM). It gives the token a real two-sided pool with deeper liquidity and better trading conditions than the bonding curve." },
      { q: "If a Bags.fm token never graduates, what happens?", options: ["It automatically lists on Raydium", "It stays on the bonding curve indefinitely", "The dev gets their SOL back", "It becomes a stable coin"], correct: 1, explanation: "Not every Bags.fm token graduates. If a token doesn't attract enough buying pressure to fill the bonding curve, it stays there indefinitely. Many tokens fail at this stage — research is critical." },
      { q: "Where does a Bags.fm token's own project revenue actually come from?", options: ["Its partner ref code earning on its own trades", "The creator fee — a cut of every trade of that token", "Selling the team's token allocation", "Bags.fm tokens earn no revenue"], correct: 1, explanation: "A token's project revenue is the creator fee — roughly 1% of every trade of that token. A partner ref code is a separate thing that earns from OTHER projects routed through it, not the token's own trades." + (STORE ? "" : " CLKN reinvests 100% of its creator fee back into buying CLKN.") },
    ],
  },

  {
    id: "memecoins", belt: "EMERITUS", icon: "🐸", title: "Memecoins & Culture",
    quote: "Cluck Norris IS a memecoin. He respects the game.",
    color: "#A855F7", glow: "rgba(168,85,247,0.4)",
    intro: "Memecoins are the most volatile, most dangerous, and most exciting corner of crypto. They have no utility — their value is entirely driven by community, narrative, and timing. Understanding how they work is how you survive them.",
    concepts: [
      { term: "Memecoin", def: "A token with no inherent utility — value is driven purely by community, narrative, and speculation." },
      { term: "Narrative", def: "The story or theme driving a memecoin's momentum. Dog coins, political figures, viral memes." },
      { term: "Community", def: "The single most important factor in a memecoin's success. A strong community creates buying pressure and holds through dips." },
      { term: "Pump and Dump", def: "Coordinated buying to raise price followed by coordinated selling — leaving late buyers holding worthless bags." },
      { term: "Degen Trading", def: "High-risk, high-reward trading strategy focused on early memecoin entries with small position sizes." },
    ],
    questions: [
      { q: "What gives a memecoin its value?", options: ["Real-world utility and revenue", "Community belief, narrative, and speculation", "Developer credentials", "Smart contract complexity"], correct: 1, explanation: "Memecoins have no fundamental value — no product, no revenue, no utility. Their value is entirely narrative-driven. The meme, the community, and the timing determine everything." },
      { q: "What is the most important factor in a memecoin's long-term survival?", options: ["The initial launch price relative to the project's FDV", "A strong, engaged community that believes in the narrative", "CEX listings on top-tier exchanges like Binance or Coinbase", "The dev team's smart contract coding ability"], correct: 1, explanation: "Memecoins that survive are held together by community. When the community believes and holds through dips, the token has a chance. When community leaves, it's over — no fundamentals to fall back on." },
      { q: "What is a pump and dump scheme?", options: ["A legitimate trading strategy used by professional desks", "Coordinated buying to inflate price, then coordinated selling", "A type of yield farming with rotating LP incentives", "How all crypto tokens work during early price discovery"], correct: 1, explanation: "Pump and dump groups coordinate buying to create artificial price spikes, then exit simultaneously. Late buyers — usually retail — are left holding worthless tokens. This is illegal in traditional markets but common in crypto." },
      { q: "What does degen trading mean?", options: ["Trading on insider information from project teams", "High-risk early entries into speculative tokens with small position sizes", "Day trading on CEXs with maximum leverage enabled", "Trading on vibes alone without any research or analysis"], correct: 1, explanation: "Degen (degenerate) trading is high-risk speculation — usually early entries into memecoins or new launches. Experienced degens use small position sizes, take profits early, and accept that most bets will fail." },
      { q: "You find a brand new memecoin at a $10K market cap with a funny meme. What is the correct risk management approach?", options: ["Put in everything — small cap = maximum upside", "Only invest what you can completely afford to lose — treat it like a lottery ticket", "Avoid it entirely — small caps are always scams", "Wait until it reaches $1M market cap to confirm legitimacy"], correct: 1, explanation: "Ultra small cap memecoins are essentially lottery tickets. The upside can be enormous but the probability of failure is very high. Only ever invest what you can afford to completely lose — because you probably will." },
      { q: "What is narrative in memecoin culture?", options: ["The project's technical whitepaper and developer roadmap", "The story or theme driving community excitement and buying pressure", "The dev team's public statement on their vision", "The token's smart contract code and audit results"], correct: 1, explanation: "Narrative is everything in memecoin culture. 'Dog with hat', political figures, AI themes, animal coins — when a narrative captures the zeitgeist, it drives viral spread and buying pressure. Without narrative, there's nothing." },
      { q: STORE ? "A memecoin ships with a real product behind it. What makes it different from a typical memecoin?" : "CLKN is a memecoin built on Bags.fm. What makes it different from a typical memecoin?", options: ["It has a working DeFi product", "It has a real education platform behind it", "It has a fixed supply", "It's backed by real assets"], correct: 1, explanation: STORE ? "A token that pairs itself with an actual utility layer — a school, a working toolkit — has something a pure memecoin does not. That doesn't make it safe: like any memecoin it can still go to zero. But a token doing real work is rarer than one that isn't." : "CLKN pairs the token with an actual utility layer — the School of Crypto Hard Knocks — and reinvests its creator fee back into the token. That doesn't make it safe: like any memecoin it can still go to zero. But a token doing real work is rarer than one that isn't." },
    ],
  },

  // ── CUSTODY: the two ways people lose everything without ever being hacked ──────────────
  // "Wallets & Keys" covers what a seed phrase IS. These cover what happens to it: storing it so
  // it survives you, and what your family can do if you are not there to use it. Nobody teaches
  // the second one, and it is where a real share of all lost crypto has gone.
  {
    id: "seedphrase", belt: "LAUREATE", icon: "📝", title: "Seed Phrase Survival",
    quote: "Cluck Norris memorised his seed phrase. Then he wrote it down anyway, because he isn't an idiot.",
    color: "#F59E0B", glow: "rgba(245,158,11,0.4)",
    intro: "Your seed phrase is not a password. A password can be reset by someone who can prove who you are. A seed phrase cannot. It is the wallet itself, written down — anyone holding those words owns everything in it, from anywhere, forever, and there is nobody to appeal to. Far more crypto has been lost to bad backups than to hackers.",
    concepts: [
      { term: "Seed Phrase", def: "12 or 24 words in a fixed order that regenerate every key in your wallet. Order matters. There is no 'forgot my phrase' link, and no support desk that can help." },
      { term: "The Digital Trap", def: "A screenshot, a notes app, a photo, a password manager, a cloud backup, a chat to yourself. All of these have drained real people. Your phone quietly uploads your photos — that is the point of it." },
      { term: "Paper vs Metal", def: "Paper burns, floods, fades and gets thrown out by someone tidying up. Stamped steel survives a house fire. If losing it would genuinely hurt, use metal." },
      { term: "Passphrase (25th word)", def: "An optional extra word that turns your seed into a completely DIFFERENT wallet. Real protection if someone finds your words — and permanent loss if you forget it, because the seed alone will not open it." },
      { term: "Test Restore", def: "Restoring your backup into a fresh wallet BEFORE it holds real money. An untested backup is a guess, and people discover the guess was wrong at the worst possible moment." },
      { term: "Splitting a Seed", def: "Cutting your 24 words into two halves of 12 is NOT half the risk — each half shrinks the guessing problem enormously. Proper splitting schemes exist precisely because the obvious approach is weak." },
    ],
    questions: [
      { q: "Which of these is a safe place for a seed phrase?", options: ["A photo in your phone's gallery", "A note in your password manager", "Written or stamped on something physical, stored offline", "A draft email to yourself"], correct: 2, explanation: "Anything on a device that touches the internet can be reached — by malware, by a cloud breach, or by someone who picks up your unlocked phone. Photos are the worst of these because phones upload them automatically. Offline and physical is the baseline." },
      { q: "What does adding a passphrase — the optional '25th word' — actually do?", options: ["Adds a PIN screen to your existing wallet", "Creates an entirely different wallet that the seed alone will not open", "Encrypts your seed phrase file", "Lets you recover the wallet if you lose some words"], correct: 1, explanation: "The passphrase combines with your seed to derive a different wallet. Someone who steals your 24 words gets an empty wallet. But forget the passphrase and your funds are unreachable even though you still have every word — this protection cuts both ways." },
      { q: "You split your 24 words into two halves and store them in two locations. How much harder is your wallet to crack?", options: ["Twice as hard — two locations means two break-ins", "Far less than you would expect — each half massively narrows the search", "Completely uncrackable, this is best practice", "It makes no difference either way"], correct: 1, explanation: "It feels like halving the risk and it isn't. Finding 12 of 24 words leaves a vastly smaller problem than starting from nothing, and you have now doubled the number of places you can permanently lose half your backup. Splitting done properly needs a scheme designed for it, not scissors." },
      { q: "Why restore your backup into a fresh wallet before funding it?", options: ["It registers the wallet on the blockchain", "It proves the backup actually works while a mistake is still cheap", "It speeds up future transactions", "It is required by most wallet apps"], correct: 1, explanation: "A word written down wrong, a missing word, an unreadable letter, the wrong order — none of these announce themselves. You find out when you try to restore, and by then the mistake costs whatever the wallet holds. Test it while it holds nothing." },
      { q: "Wallet support messages you: they need your seed phrase to fix a failed transaction. What is happening?", options: ["Normal troubleshooting — send the words", "Send only the first twelve, that half is harmless", "It is a theft attempt. No legitimate service ever needs your seed phrase", "Type it into their website but never into chat"], correct: 2, explanation: "There is no exception to this and there never will be. No wallet, no exchange, no support agent, no airdrop, no 'validation' page needs your seed phrase for any reason. The request itself is the entire scam — everything around it is decoration." },
    ],
  },
  {
    id: "inheritance", belt: "LEGACY", icon: "🕯️", title: "If Something Happens To You",
    quote: "Cluck Norris cannot be killed. Your seed phrase can, and it takes your family's inheritance with it.",
    color: "#A78BFA", glow: "rgba(167,139,250,0.4)",
    intro: "A bank has a process for death. Paperwork, a death certificate, a next of kin, someone to call. A blockchain has none of that. If nobody living can reach your seed phrase, those coins do not go to your family — they stop existing for everyone, permanently. A large share of all lost crypto was never stolen. It was simply never passed on.",
    concepts: [
      { term: "No Next of Kin", def: "There is no account to close, no branch to visit, no form to file. A wallet nobody can open is not frozen or held in trust — it is gone, and nobody on earth can change that." },
      { term: "Wills Become Public", def: "In many countries a will becomes a public record once it goes through probate. Writing your seed phrase into your will can publish it to anyone who asks for a copy. Never put the words themselves in a will." },
      { term: "Letter of Instruction", def: "A sealed document that explains WHAT exists and WHERE to find it — which wallets, which devices, who to ask for help — without containing the secret itself. The map, kept separately from the key." },
      { term: "Multisig", def: "A wallet that needs, say, 2 of 3 keys to move anything. A partner and a lawyer together can act; neither alone can steal, and neither alone losing a key is fatal." },
      { term: "Dead-Man's Switch", def: "A service that releases your secrets if you stop checking in. Convenient, and also a single point of failure someone can attack, and a thing that fires by accident when you are on holiday with no signal." },
      { term: "The Practice Run", def: "Can the person you chose actually do it — find the words, install the wallet, restore it? Walk them through it while you are alive. Almost nobody does this, and it is the step that decides whether any of the rest worked." },
    ],
    questions: [
      { q: "You die tomorrow and nobody can reach your seed phrase. What happens to your crypto?", options: ["It returns to the network and is redistributed", "Your next of kin can claim it with a death certificate", "It stays in the wallet forever and nobody can ever move it", "The wallet provider releases it to your estate after a waiting period"], correct: 2, explanation: "The coins remain visible on-chain for anyone to look at, and unreachable by everyone for the rest of time. There is no authority holding a spare key, because the entire design is that no such authority exists. This is the trade you accepted when you took custody." },
      { q: "Why is writing your seed phrase into your will a bad idea?", options: ["Wills cannot legally include digital assets", "A will often becomes a public record in probate, exposing the phrase", "The phrase expires when the will is signed", "Executors are not permitted to handle crypto"], correct: 1, explanation: "In many jurisdictions a probated will becomes a public document that anyone can request. Your will should point to where the phrase is kept and who can help — it should never contain the words. Talk to an estate professional where you live about how to do this properly." },
      { q: "What is a letter of instruction meant to contain?", options: ["Your seed phrase, sealed in an envelope", "What exists and where to find it, without the secret itself", "A list of your exchange passwords", "A signed transfer of your wallet"], correct: 1, explanation: "It is the map, not the key. Which wallets exist, which device or safe holds the backup, who understands crypto well enough to help, and what your wishes are. Kept somewhere your family will actually look, and separate from the backup itself." },
      { q: "What does a 2-of-3 multisig give an inheritance plan that a single seed phrase cannot?", options: ["Faster transactions when the owner dies", "Recovery by trusted people together, with no one person able to steal", "Automatic conversion of tokens to cash", "Legal recognition by the courts"], correct: 1, explanation: "Splitting authority means your partner and your lawyer can act together, but neither can act alone — and losing one key does not end the story. It removes both failure modes of a single phrase: one person who can steal everything, or one lost backup that ends everything." },
      { q: "Which step do people most often skip, and most regret skipping?", options: ["Buying a hardware wallet", "Actually telling someone the crypto exists and checking they could reach it", "Diversifying across several blockchains", "Writing the phrase on metal rather than paper"], correct: 1, explanation: "A perfect backup in a safe nobody knows about is the same as no backup. The plan has to survive contact with a grieving family who may not know crypto exists at all. Tell someone it exists, tell them where the instructions are, and walk them through a restore while you still can." },
    ],
  },

  // COLOSSEUM Y2: what a real rewards receipt actually is, drawn straight from the Project Hub
  // entities (lib/hub/teach.js, lib/hub/explain.js) rather than authored copy about a hypothetical.
  // Earn only ever means capability here: nothing in this lesson promises a rate or a return.
  {
    id: "receipt", belt: "BURSAR", icon: "🧾", title: "Read a Payout Receipt",
    quote: "Cluck Norris doesn't take anyone's word for it. He runs the numbers himself.",
    color: "#67E8F9", glow: "rgba(103,232,249,0.4)",
    intro: "A payout receipt is not a promise — it's a record of money that already moved, with the numbers behind it published so nobody has to take your word, our word, or the project's word for it. A real one names which rules paid it, why the wallet qualified, what its term earned, and the exact transaction that sent it. If a receipt's own math does not add up to the number it claims to pay, that mismatch is the whole story — and the point of publishing everything is that a stranger can find it, not just us.",
    concepts: [
      { term: "Program Version & Hash", def: "Every payout runs under a published program version — the exact term rules in force at the time. Its hash is a fingerprint of those rules: change one number in the terms and the hash changes too. A receipt names the version that paid it, so you check the rules that actually applied, not whatever the page shows today." },
      { term: "Eligibility & Reason Codes", def: "Before anything accrues, the program checks whether a lock actually qualifies — right token, non-cancelable, term long enough. Each check leaves a reason code behind it, so 'why didn't this hour pay me' has a checkable answer instead of a shrug." },
      { term: "Term & Multiplier", def: "How long you committed decides your rate: 1x at the minimum term, rising toward the top rate at the maximum. That multiplier is fixed by the published rule the day you locked — not chosen after the fact, and not the day you got paid." },
      { term: "Pro-Rata Share of a Period", def: "Every hour, that hour's pool splits across everyone who qualified — your share is your locked amount times your term, divided by everyone else's. It moves: down when more people lock, up when locks end. Nobody promised a fixed number, because the pool is shared, not fixed." },
      { term: "Settlement Entry", def: "The actual transaction that sent the tokens — look it up on any explorer yourself. A real receipt separates what was OWED for a period from what was actually APPLIED to it; a partial payment's difference carries forward as a remainder, never quietly written off as excess." },
      { term: "Reproduce It Yourself", def: "The program version, the accrual periods, and the ledger behind a receipt are all published. A script on your own machine — or a page in your own browser — can re-run that arithmetic from those published inputs and land on the same number, offline, without asking anyone to be trusted." },
    ],
    questions: [
      { q: "You re-run a receipt's published inputs yourself and get a different total than the receipt claims. What does that mismatch mean?", options: ["Rounding — safe to ignore", "Nothing — the amount was adjusted afterward and that's fine", "A real finding: something in the published inputs or the receipt does not reconcile, and it should be reported, not assumed correct", "The receipt automatically becomes void on-chain"], correct: 2, explanation: "A mismatch is a genuine signal, not noise. It means what actually shipped doesn't reconcile with the inputs published for it — a bug, a bad input, or worse. The entire point of publishing the raw materials is that a stranger can catch this instead of taking the number on faith." },
      { q: "A program page says its receipts are \"reproducible from published inputs.\" What does that specific claim mean?", options: ["The same thing as \"independently verified\" — an outside party already confirmed it", "Anyone can run the same public numbers through the same public method and land on the same answer, without trusting anyone's word for it", "The Cluck Norris team personally checked every receipt by hand", "It is mathematically impossible for the receipt to ever be wrong"], correct: 1, explanation: "\"Reproducible\" is a narrower, more honest claim than \"verified.\" It means the inputs and the method are both public, so you can run it yourself instead of trusting someone's say-so. It only upgrades to \"independently committed\" once something outside the project — like an on-chain memo — has actually observed the commitment. That is a stronger, later claim, never assumed in advance." },
      { q: "A receipt shows a reason code next to an hour that earned nothing. What is a reason code actually telling you?", options: ["A random error the system generated", "Which specific published eligibility rule that hour's check failed or passed — an audit trail, not a guess", "The current market price of the reward token", "How much the settlement transaction cost in fees"], correct: 1, explanation: "Every eligibility check the program runs — right token, non-cancelable, term met — leaves a code behind its outcome. That turns \"why didn't this hour pay me\" into an answer you can check against the published rule yourself, not a mystery someone has to explain to you." },
      { q: "What does a program version's hash actually commit to?", options: ["The current price of the reward token", "The exact term rules in force when your accrual ran — edit the terms even slightly and the hash changes too", "Your wallet's balance at the moment you locked", "How many other wallets are currently locked"], correct: 1, explanation: "The hash fingerprints the rules themselves — the term range, the multiplier curve, everything a program version fixes. It has nothing to do with balances or prices. Naming a receipt's version and hash lets you check the rules that actually applied to it, not the ones a page happens to show today." },
      { q: "You lock tokens into a rewards program. Is locking the same thing as selling them?", options: ["Yes — once locked, they're effectively gone", "No — a lock immobilizes tokens for a set time under published terms; nothing is sold, and you own them the whole time", "It depends on which reward token you're paid in", "Only if the multiplier is above 1x"], correct: 1, explanation: "A lock is a public promise not to move tokens for a period — an on-chain escrow you can go open and inspect yourself. It is not a transfer of ownership or a swap for something else. You remain the owner the entire time; you've only committed not to touch them until the date, which is exactly what makes the promise checkable in the first place." },
    ],
  },

  // Solana's reduced-rent rollout (SIMD-0437) landed in stages through 2026-09; the facts and
  // numbers here are the SAME single source of truth as public/solana-rent.html and
  // public/rent-math.js (BILLABLE_BYTES=293, the STAGES schedule) — never re-derived. The point
  // of the lesson is the two things a headline gets wrong: it's a refund of your OWN deposit,
  // not free money, and the "claim it" scam wave is exactly as predictable as every past one.
  {
    id: "rent", belt: "REGISTRAR", icon: "🏦", title: "The Deposit You Didn't Know You Made",
    quote: "Cluck Norris doesn't pay rent. He collects the deposit back.",
    color: "#FBBF24", glow: "rgba(251,191,36,0.4)",
    intro: "Open a token account and your wallet balance drops by a fraction of a SOL, before you've bought anything. That's not a fee. It's a rent-exempt deposit — Solana requires it so the account's data stays paid for, and it comes back to you when you're done with the account. Nobody explains this the first time it happens, so it feels like money vanishing into the network. It never left. It's still yours.",
    concepts: [
      { term: "Rent-Exempt Deposit", def: "A refundable amount of SOL locked when an account is created — not a fee, not spent. It's sized to the account's data, and it's returned to you when the account is closed." },
      { term: "Billable Bytes", def: "What actually gets priced: a standard SPL token account holds 165 bytes of data, plus a fixed 128-byte account-overhead allowance Solana also charges rent on — 293 billable bytes in total." },
      { term: "SIMD-0437 (Reduced Rent)", def: "The network upgrade cutting the per-byte rate in stages — live on mainnet since Sep 3, 2026, with the remaining steps expected around November 2026 — heading toward roughly a 90% cut from the original rate." },
      { term: "Closing an Account", def: "Returns the account's ENTIRE current rent-exempt deposit to its owner. It only makes sense once you're actually finished holding that token — you'd need to pay the deposit again to reopen it." },
      { term: "WithdrawExcessLamports", def: "A newer instruction that pulls out only the surplus above today's required minimum, without closing the account or touching your token balance. The account owner signs it, and it can never take the account below the current minimum." },
      { term: "The 'Free SOL' Scam", def: "A predictable wave of fake claim sites cashing in on real news about the rent cut. Nobody needs your seed phrase, a token delegate approval, or a SOL 'unlock fee' to hand back a deposit that was always yours." },
    ],
    questions: [
      { q: "You open a fresh token account and a small amount of SOL leaves your wallet immediately, before any trade happens. What is that SOL?", options: ["A network fee that's gone for good", "A refundable rent-exempt deposit sized to the account's data", "A tip paid to the token's creator", "A charge from the wallet app, not the network"], correct: 1, explanation: "It's a rent-exempt deposit, not a fee — the network requires it so the account's data stays paid for. It's sized to the account, and it's still yours: you get it back when you close the account." },
      { q: "A standard SPL token account holds 165 bytes of data. Why is the rent-exempt deposit actually priced on 293 bytes?", options: ["165 bytes was outdated, and 293 is the corrected figure", "Solana also charges rent on a fixed 128-byte account-overhead allowance, on top of the 165 bytes of data", "293 bytes includes a safety buffer added by wallet apps", "128 bytes is unrelated metadata with no connection to the deposit"], correct: 1, explanation: "165 bytes of token-account data plus a fixed 128-byte account-overhead allowance Solana also charges rent on equals 293 billable bytes — the number the deposit is actually calculated against." },
      { q: "Solana is cutting the rent-exempt rate in stages. A headline says 'hundreds of thousands of SOL unlocked.' What is that number actually counting?", options: ["SOL created out of nothing by the upgrade", "The whole network's accounts added together — your own share is a fraction of a cent", "Only accounts that were about to be deleted", "A one-time bonus paid out to validators"], correct: 1, explanation: "Nothing new is being created. The rate drop applies across every token account on the network, and adding all of that up produces a big-sounding total — your own share of it is currently a fraction of a cent per account." },
      { q: "You're completely done with a token and will never hold it again. What does closing that account return to you?", options: ["Nothing — the deposit is gone once the account exists", "Only the difference between the old rate and today's rate", "The account's entire current rent-exempt deposit", "Half the deposit, with the rest kept by validators"], correct: 2, explanation: "Closing an account you're finished with returns the WHOLE rent-exempt deposit it's currently holding — worth more per account than only pulling out the surplus." },
      { q: "You still hold a token and want the account to stay open, but rates have dropped since you opened it. What does WithdrawExcessLamports actually do?", options: ["Closes the account and returns everything", "Moves out only the surplus above today's required minimum, without closing the account or touching your token balance", "Converts the surplus into more of the token automatically", "Requires selling your token balance first"], correct: 1, explanation: "It's a narrower tool than closing an account: it withdraws only the surplus above the current minimum, leaves the account open, never touches your token balance, and can never take the account below what's currently required. The account owner has to sign it." },
      { q: "A site tells you to sign a message and approve a token delegate to 'claim your reduced-rent refund.' What is actually happening?", options: ["Normal procedure — sites need a delegate to send a refund", "This is the exact scam the rent cut invites — nobody needs your seed phrase, a delegate approval, or an 'unlock fee' to return a deposit that was already yours", "It's fine as long as the site looks professional", "You should send a small amount of SOL first to prove you're not a bot"], correct: 1, explanation: "This is the predictable next wave — the same way every past airdrop bred a wave of fake claim pages. Real amounts today are fractions of a cent per account. Anything asking for a delegate, a seed phrase, or SOL up front to 'unlock' your own money is lying. Close the tab." },
    ],
  },

  // ── SAFETY BLOCK (2026-09-29, owner pick from the school review) ──────────────────────────
  // Five ways people actually lose money today that the school did not teach: the lookalike
  // address, the signature they did not read, the token that can reach into their wallet, the
  // phone number that unlocks everything, and the scam wave that follows a device launch. Each
  // one is written from what the chain or the device actually does, not from a headline. Facts
  // that are checkable are stated so they can be checked: program ids, mint addresses, the one
  // store URL. Nothing here promises a return, and "Earn" never appears.
  {
    id: "poisoning", belt: "PROCTOR", icon: "🪤", title: "Address Poisoning",
    quote: "Cluck Norris reads all 44 characters. Every time.",
    color: "#F87171", glow: "rgba(248,113,113,0.4)",
    intro: "Your wallet shows an address as its first four characters, three dots, and its last four. Attackers know that. They generate an address whose ends match one you use, send you a worthless transfer from it so it lands in your history, and wait for you to copy it from there. No hack, no malware, no signature — you send the money yourself, to the wrong door, and nobody can bring it back. It works because the shortened address that looks right is the only thing you checked.",
    concepts: [
      { term: "The Lookalike", def: "An address ground out by a script until its first and last characters match an address you use — your exchange deposit, your other wallet, a friend. Matching four at each end takes minutes on an ordinary laptop. Everything in the middle is different, and the middle is the part nobody reads." },
      { term: "The Poison Transfer", def: "The attacker sends you a tiny amount — dust, or a worthless token — FROM the lookalike. Nothing is stolen at that moment. The whole point is that the lookalike now sits in your transaction history, one tap away from being copied." },
      { term: "Copy From History", def: "The theft itself: you copy the recent address, the ends match what you remember, and you send the real amount to it. A blockchain transfer has no reversal, no chargeback, and no support desk. The money belongs to the attacker the second it confirms." },
      { term: "Fake Tokens With Real Names", def: "Tokens named after coins you hold, dropped into your wallet unasked. Some are poison — a familiar-looking address in your history. Some link to a claim site in their name or description. Hide them. Never swap them, never visit the link." },
      { term: "Save It Once", def: "Put every address you send to regularly into your wallet's address book, from the destination's own screen — the exchange's deposit page, your hardware wallet's display, a QR code. Then send to the saved contact, never to a line in your history." },
      { term: "The Test Send", def: "First time to a new address, send a small amount, wait for it to land, and check it arrived where you meant. Then send the rest. The few seconds it costs are the entire difference between losing a test amount and losing everything." },
    ],
    questions: [
      { q: "An address in your recent history starts and ends with exactly the same characters as your exchange deposit address. What can you actually conclude?", options: ["It's the same address — the ends are unique", "Nothing yet — only the characters in the middle prove it's the same address", "It's safe if you've sent to it before", "It's the exchange's backup address"], correct: 1, explanation: "Matching ends are exactly what an attacker manufactures, and they're all a shortened address shows you. Two addresses are the same only when every character matches. Compare the middle, or better, don't copy from history at all." },
      { q: "You receive 0.000001 SOL from an address you've never seen. Nothing else happened. Why would anyone bother?", options: ["A network reward for holding SOL", "A wallet test the exchange runs automatically", "To plant a lookalike address in your history for you to copy later", "A mistake by a stranger"], correct: 2, explanation: "Dust costs the attacker almost nothing and it isn't the theft — it's the bait. It puts an address they control into the list you'll scroll through next time you send. The money moves later, when you copy it yourself." },
      { q: "Where should you copy a deposit address from?", options: ["Your transaction history — it's the most recent", "A screenshot someone sent you", "The destination's own screen or a contact you saved from it", "Whichever copy has the right first four characters"], correct: 2, explanation: "History is the one place an attacker can put something. The exchange's deposit page, your hardware wallet's screen, a QR code, or a contact you saved from one of those are places they can't reach. Copy from the source, and save it once." },
      { q: "How hard is it to generate an address whose first four and last four characters match yours?", options: ["Practically impossible — addresses are random", "Only possible for well-funded groups", "Minutes on an ordinary computer", "It requires access to your wallet"], correct: 2, explanation: "Generating keypairs is cheap and the search only has to match eight characters, not forty-four. Free tools exist to grind a prefix and suffix. Longer matches cost more time, which is why attackers settle for the ends your wallet shows and nothing more." },
      { q: "A token named after a coin you hold appears in your wallet. You didn't buy it. What's the safe move?", options: ["Swap it to SOL — free money", "Visit the site in its description to claim it", "Hide it and leave it alone", "Send it back to the address it came from"], correct: 2, explanation: "An unasked-for token is an advert at best and a trap at worst. Swapping it, opening its link, or sending it anywhere means interacting with something an attacker built. Hiding it costs nothing and closes every door they left open." },
      { q: "You realise you sent funds to a poisoned address ten minutes ago. What can be done?", options: ["The network can reverse it within an hour", "Your wallet provider can freeze the recipient", "Nothing — the transfer is final, which is why the test send exists", "Report it and the exchange will refund you"], correct: 2, explanation: "There is no reversal on a blockchain, and no wallet or exchange can reach into an address they don't control. Every defence in this lesson sits before the send, because nothing works after it. A small test amount is the last cheap mistake you get to make." },
    ],
  },
  {
    id: "signing", belt: "PROVOST", icon: "🔏", title: "Read Before You Sign",
    quote: "Cluck Norris never signs blind. He reads the preview — and he still doesn't take it on faith.",
    color: "#60A5FA", glow: "rgba(96,165,250,0.4)",
    intro: "Nearly every theft from a connected wallet is a signature the owner gave. Your wallet runs a transaction against the chain before you approve it and shows you what would change — what leaves, what arrives, what permissions move. A drainer's whole job is to get you past that screen without reading it. The preview is not a formality. It's your best look at what a transaction would do — a prediction, not a promise.",
    concepts: [
      { term: "The Simulation Preview", def: "Before you sign, the wallet simulates the transaction and lists the expected balance changes — minus this much SOL, plus this many tokens. Read every line that leaves your wallet and compare it to what you meant to do. If it doesn't match, or if anything is hidden or rushed, the answer is no. A match is not a guarantee: the simulation runs against the chain as it is now, which can change before your transaction lands, and attackers try to game previews." },
      { term: "Simulation Failed", def: "The wallet couldn't predict what the transaction does. A site's own transactions almost always simulate. On a site you don't know, a prompt that can't be previewed is a stop sign, not a glitch to click through. Drainers deliberately break simulation so the preview shows nothing." },
      { term: "Approve Is Not Transfer", def: "A delegate approval lets a program move up to an amount of your tokens LATER, without asking again. Nothing leaves when you sign, so the preview looks harmless. That's why drainers ask for approvals. Wallet Checkup exists to find and revoke the ones you already gave." },
      { term: "Authority Changes", def: "Some instructions don't move tokens — they move who owns the account that holds them. Set authority, assign, close account. The preview shows no balance change because ownership itself is what moves, and everything in the account goes with it." },
      { term: "Message vs Transaction", def: "Signing a plain-text message — a login nonce, a proof of ownership — cannot move funds by itself. But if the text you're asked to sign is unreadable — a wall of characters, a base64 blob — it may be a transaction or an order dressed as a message. If you can't read it, don't sign it." },
      { term: "Durable Nonce", def: "A normal transaction expires in about a minute. One built with a durable nonce stays valid until it's used, so an attacker can hold your signature and cash it in whenever they like. Wallets flag it. If you didn't set one up yourself, refuse." },
    ],
    questions: [
      { q: "The preview shows minus 0.00001 SOL, no tokens leaving, and a line that reads 'approve delegate: unlimited'. Safe?", options: ["Yes — almost nothing leaves", "No — it's permission for a program to take your tokens later, without asking", "Yes, as long as the site is popular", "Only unsafe if the amount is large"], correct: 1, explanation: "Nothing leaves at signing, which is the trick. An unlimited delegate approval lets whoever controls that program move your tokens at any time afterwards. The tiny SOL is just the fee. Refuse, and if you've signed one before, revoke it." },
      { q: "A site you've never used shows a signing prompt and the wallet says 'simulation failed'. What now?", options: ["Sign — simulations fail all the time", "Sign, but with a small amount", "Close the tab — a transaction that can't be previewed on an unknown site is the pattern drainers use", "Try again until it simulates"], correct: 2, explanation: "Legitimate transactions simulate. Breaking simulation is a deliberate technique to blank the preview so you sign what you can't see. On an unfamiliar site that is enough on its own. Leave." },
      { q: "The wallet warns that a transaction changes the owner of one of your token accounts. Nothing else moves. What does that mean?", options: ["A harmless account update", "The tokens in that account go to whoever the new owner is", "Only the account name changes", "The transaction will fail anyway"], correct: 1, explanation: "Tokens belong to whoever owns the account that holds them. Change the owner and every token inside changes hands, with no transfer line in the preview to warn you. An owner change you didn't ask for is a theft in progress." },
      { q: "A site asks you to sign the message 'Sign in to Example — nonce 8f2a1c'. Can that signature move your funds?", options: ["Yes — any signature can", "No — a readable plain-text message proves ownership, it can't transfer anything by itself", "Only if you sign it twice", "Only on weekends"], correct: 1, explanation: "A plain, readable message is how sites prove you hold a wallet without asking for anything. It isn't a transaction and can't spend. The danger is a 'message' you can't read, which may be a transaction in disguise. Readable text: fine. Unreadable blob: no." },
      { q: "A mint page says: 'Sign twice quickly — the first signature always fails.' What is really happening?", options: ["A known wallet bug, do as it says", "The first signature is the drain and the second is cover", "The site is checking your connection", "You need a newer wallet"], correct: 1, explanation: "There is no wallet bug that needs two signatures. The line exists to rush you past the first preview, which is the one that empties your wallet. Anything that tells you to sign fast is telling you not to read." },
      { q: "What is the single habit that stops most of these?", options: ["Use a different browser", "Read every line that leaves your wallet before you approve, and stop if anything doesn't match what you meant to do", "Only use sites with a padlock", "Keep less than 1 SOL in the wallet"], correct: 1, explanation: "The preview is your best look at what a transaction would do — a prediction, not a promise. Every drainer technique — broken simulation, approvals, authority changes, rushed double-signing — is a way to get you past it. Read it, match it to your intent, and refuse anything you didn't ask for or can't make sense of." },
    ],
  },
  {
    id: "token2022", belt: "WARDEN", icon: "🧬", title: "Token-2022: Read the Extensions",
    quote: "Cluck Norris checks what a token can do to him before he checks what it can do for him.",
    color: "#34D399", glow: "rgba(52,211,153,0.4)",
    intro: "Solana has two token programs. The original SPL program does one thing: move tokens. Token-2022 adds optional extensions, chosen when the mint is created — and some of them give the creator powers over your wallet, not just theirs. A permanent delegate can take tokens out of any holder's account. A transfer hook can refuse your sell. A transfer fee can tax every move. None of this is hidden: every extension is written on the mint, readable on any explorer, before you buy. Which extensions exist is fixed at the start; who holds their authorities can change, so read both.",
    concepts: [
      { term: "Two Token Programs", def: "Legacy SPL tokens live under the program that starts 'Tokenkeg…'. Token-2022 tokens live under the one that starts 'TokenzQd…'. Explorers label the program on the mint page, and any extensions sit right below it. That page is the token's rulebook." },
      { term: "Permanent Delegate", def: "An address that can transfer or burn tokens from ANY holder's account without that holder's signature. Whether a mint has this extension is fixed at creation; who holds the role is not — the current delegate can hand it to someone else or give it up entirely. Legitimate for a stablecoin that must be able to seize funds under a court order. On a memecoin it means whoever holds the role can empty every bag whenever they choose." },
      { term: "Transfer Hook", def: "A program that runs on every transfer and can reject it. Real uses: royalties, allowlists. The abuse: a hook that lets buys through and fails sells — a honeypot that looks like a normal chart until you try to leave." },
      { term: "Transfer Fee", def: "A percentage taken on every transfer, up to a maximum per transfer, both set by a fee authority. The authority can change the rate and the maximum, and the change takes effect after a delay of about two epochs (a few days). Check the rate and the maximum today, and whether a fee authority exists that could raise them tomorrow." },
      { term: "Freeze & Default State", def: "A freeze authority can freeze your token account so nothing moves — that exists on legacy SPL too. Token-2022 adds a default account state: if it's 'frozen', every new holder starts frozen and needs the creator to thaw them. That is a permission-to-sell switch." },
      { term: "The Rest of the List", def: "Non-transferable makes a token soulbound — it can never leave the wallet it was minted to. Mint close authority, metadata pointer and interest-bearing display are mostly housekeeping. The question for each one is the same: who holds the authority, and can it change." },
    ],
    questions: [
      { q: "A memecoin's mint shows a permanent delegate extension pointing at the creator's wallet. What can that wallet do?", options: ["Nothing — it's a display setting", "Pause trading for an hour", "Move or burn tokens from any holder's account, without their signature, at any time", "Only reclaim tokens that were airdropped"], correct: 2, explanation: "That's the whole definition of the extension. It's built for compliance on regulated assets, where seizure is the point. On a token with no such reason to exist, it is a drain that hasn't been used yet." },
      { q: "You bought a token easily. Every sell fails with a program error while other people's buys keep landing. What fits?", options: ["The pool is out of SOL", "Network congestion", "A transfer hook or frozen account is refusing sells — a honeypot", "Your wallet needs updating"], correct: 2, explanation: "Buys pass, sells fail, and the chart looks healthy because nobody can exit. Both a hook that rejects transfers and a frozen account produce exactly this. The extensions on the mint would have shown it before the buy." },
      { q: "A token's transfer fee is 1% today. Is that the number to plan around?", options: ["Yes — fees are fixed at creation", "No — check whether a fee authority exists; it can change both the rate and the per-transfer maximum", "Fees only apply to sells", "Fees are refunded to holders"], correct: 1, explanation: "The rate and the per-transfer maximum are both set by a fee authority and can be changed, taking effect after a delay of about two epochs. Read all three: the rate now, the maximum, and whether anyone holds the authority to move them. A fee that can go to 100% is a lock with a delay." },
      { q: "Where do you find out which extensions a token has?", options: ["Only by asking the team", "On the mint account's page on an explorer, or in a token checker, before you buy", "By buying a small amount and trying to sell", "In the token's website FAQ"], correct: 1, explanation: "Extensions are data on the mint account, public and permanent. Explorers list them; checkers like RugCheck and the school's own tools read them. The team's word is not the source. The mint is." },
      { q: "Is a token being Token-2022 a red flag on its own?", options: ["Yes — always avoid it", "No — the program is standard; what matters is which extensions are set and who holds their authorities", "Only for tokens over a year old", "Yes, unless it's a stablecoin"], correct: 1, explanation: "Plenty of legitimate tokens use Token-2022 with no dangerous extensions at all. Judging the program instead of the extensions gets you both false alarms and missed drains. Open the mint and read what's actually enabled." },
      { q: "A mint's default account state is 'frozen'. What does a new buyer get?", options: ["A discount on the first transfer", "A token account that can't move anything until the creator thaws it", "Automatic staking", "Nothing different"], correct: 1, explanation: "Every new holder starts frozen. Whether you can ever sell depends on someone else choosing to thaw you. That's not decentralised anything — it's a permission slip, and you don't hold it." },
    ],
  },
  {
    id: "simswap", belt: "MARSHAL", icon: "📵", title: "The SIM Swap",
    quote: "Cluck Norris's phone number can't open anything. Neither should yours.",
    color: "#FB923C", glow: "rgba(251,146,60,0.4)",
    intro: "Your phone number is a key. If someone can talk your carrier into moving it to their SIM, every 'text me a code' login is theirs: the exchange, the email, and the password resets for both. It happens with a phone call and a few facts about you bought from a data breach. Self-custody doesn't make you immune — the email that holds your exchange, your cloud backup and your notes app is still a number away.",
    concepts: [
      { term: "The Port-Out", def: "The attacker contacts your carrier pretending to be you, with details from a breach, and has your number moved to a SIM they hold. Your phone drops to 'No Service' in a place with full coverage. That is the alarm, and it's the only one you get." },
      { term: "SMS Codes Go to the Number", def: "A code sent by text goes to whoever holds the number, not the phone in your pocket. Anything protected only by SMS is protected by the carrier's call centre and nothing else." },
      { term: "Codes Made on the Device", def: "An authenticator app generates codes on the phone itself; a hardware security key or passkey signs the login locally. Neither travels with the number. Move every exchange and every email account onto one of these and turn SMS off." },
      { term: "Port-Out PIN & Number Lock", def: "Most carriers offer a PIN or an account lock that must be given before a number can be moved. It's free, it takes five minutes, and almost nobody sets it. Set it." },
      { term: "Email Is the Root", def: "Every account resets through your email. It needs the strongest login you own, no phone-number recovery, and ideally it's an address you use for nothing else. If the attacker gets the inbox, the rest is paperwork." },
      { term: "The First Ten Minutes", def: "Signal dies for no reason: assume the swap. From another device, call the carrier, log into your email and exchanges, change passwords, log out every session. Funds on a hardware wallet are untouched — the seed was never near the number. Everything on an exchange is a race." },
    ],
    questions: [
      { q: "Your phone shows 'No Service' in the middle of a city where it always works. First move?", options: ["Restart the phone and wait", "Assume a SIM swap: call the carrier from another phone and lock your email and exchange accounts", "Buy a new SIM tomorrow", "Ignore it — outages happen"], correct: 1, explanation: "The dead signal is the moment the number moved. Every minute after that, codes are arriving on someone else's phone. Treat it as an attack until the carrier proves otherwise; you lose nothing if you were wrong and everything if you weren't." },
      { q: "Which second factor survives a SIM swap?", options: ["A code sent by text", "A code sent by voice call", "An authenticator app or a hardware security key", "A longer password"], correct: 2, explanation: "Text and voice codes follow the number. An app generates the code on your device, and a security key signs the login on the key. Neither can be ported by a carrier, which is the entire point." },
      { q: "What does a successful SIM swap NOT give the attacker?", options: ["Your exchange login, if it uses SMS codes", "Your email, if it uses SMS recovery", "The seed phrase of a hardware wallet that has never touched the internet", "Password resets on sites tied to your number"], correct: 2, explanation: "A SIM swap reaches everything that trusts your number. A seed written on steel in a drawer trusts nothing. That's the difference between an exchange balance, which is a race, and self-custody done properly, which isn't affected at all." },
      { q: "Why does your email account matter more than any single exchange?", options: ["Exchanges don't use email", "Because every other account resets through it — own the inbox, own the rest", "It doesn't; exchanges hold the money", "Email can't be protected"], correct: 1, explanation: "Password resets land in the inbox. An attacker with your email doesn't need your exchange password, your social login or your notes app password — they request new ones. Protect the root first, with the strongest factor you have and no phone-number recovery." },
      { q: "What is a carrier port-out PIN?", options: ["The PIN to unlock your phone", "A code the carrier must be given before your number can be moved to another SIM", "Your voicemail password", "A code for international roaming"], correct: 1, explanation: "It's the one control that sits at the exact point of attack: the carrier's own move-this-number process. Free, quick, and it turns a phone call with your date of birth into a dead end." },
      { q: "Who gets targeted?", options: ["Only people with millions", "Only exchange employees", "Anyone whose name, number and interest in crypto can be found together — a post about holdings is enough", "Nobody; it's very rare"], correct: 2, explanation: "Breached data links names to numbers. A public post about a bag, a handle in a trading group, a screenshot with a balance — that's the targeting list. Keep your number off your public identity and your holdings off your feed." },
    ],
  },
  {
    id: "fakeseeker", belt: "TRUSTEE", icon: "📱", title: "Fake Seeker & Solana Mobile Offers",
    quote: "Cluck Norris bought his Seeker from one place. It wasn't a DM.",
    color: "#A3E635", glow: "rgba(163,230,53,0.4)",
    intro: "When a phone launches with a token attached, a scam wave launches with it: discount pre-orders in your DMs, pages that 'claim your SKR', support accounts that need your seed to fix something, second-hand devices that arrive with a wallet already set up. Everything real about the Seeker is checkable at one domain — solanamobile.com — and the token has one mint address. Everything else has to earn your trust, and almost none of it can.",
    concepts: [
      { term: "One Storefront", def: "The device is sold at store.solanamobile.com. A pre-order link in a reply, a 'last units at 40% off' DM, a group-buy in a chat — none of those are the store. Type the address yourself. A link someone sent you is exactly as trustworthy as the person who sent it." },
      { term: "The Claim Page", def: "Any page that says 'claim your SKR', 'unlock your genesis token' or 'verify your Seeker' and then asks you to connect and sign is running the same play as every fake airdrop before it. A real claim never needs your seed phrase, a delegate approval, or a fee paid first. The real SKR mint starts 'SKRbvo6G…' — compare it on the official site, character by character." },
      { term: "Fake Support, Fake Accounts", def: "Impersonators sit in the replies under every official post and DM anyone who looks confused. Official accounts don't DM you first and never ask for a seed phrase. Check the handle one character at a time; a capital I and a lowercase l look the same on purpose." },
      { term: "The Pre-Seeded Phone", def: "A second-hand or 'unboxed' Seeker that arrives with a wallet already created and a seed card in the box. The seller kept a copy. Factory reset it and generate your own seed in the device's Seed Vault — the same rule as a hardware wallet that arrives with the recovery words already written in." },
      { term: "Install From the dApp Store", def: "Apps for the Seeker come from the dApp Store on the device. An app file sent as a link, or a copycat listing with the same icon and one letter changed, is a drainer wearing a logo. Sideloading a wallet app is handing your keys to whoever built it." },
      { term: "Send One, Get Two", def: "Every launch brings the giveaway: send SOL to this address and receive double back, 'sponsored by' the company. Nobody doubles your money. The address takes your SOL and the post gets deleted." },
    ],
    questions: [
      { q: "A DM offers a Seeker at 40% off through a link, 'only 12 left'. What is it?", options: ["An authorised reseller promotion", "A scam — the device is sold at one store, and a discount link in a DM is not it", "Legitimate if the account has a blue check", "Worth trying with a small deposit"], correct: 1, explanation: "Scarcity plus a link plus a DM is the whole template. The store is a domain you type yourself. A checkmark can be bought or stolen; a URL in your own address bar can't." },
      { q: "A page says your Seeker qualifies for an SKR claim and asks you to approve a token delegate to receive it. What's happening?", options: ["Standard procedure for token distribution", "A drainer — a real claim never needs a delegate approval, a seed phrase or an upfront fee", "Safe if the page uses the official logo", "Safe if the delegate amount is small"], correct: 1, explanation: "Approvals let a program move your tokens later; nothing about receiving a token requires that. The page is asking for the thing that empties your wallet, dressed as the thing that fills it. Close it and revoke anything you already signed." },
      { q: "Your second-hand Seeker arrives with a wallet already set up and the recovery words on a card in the box. What do you do?", options: ["Use it — the seller was being helpful", "Move a small amount in to test it first", "Factory reset the phone and create your own seed in Seed Vault", "Just change the wallet's password"], correct: 2, explanation: "A seed someone else wrote down is a seed someone else holds. Any funds you put in it are theirs the moment they choose. Wipe the device, generate a fresh seed yourself, and never use recovery words you didn't create." },
      { q: "Where should apps for the Seeker come from?", options: ["Any link the developer posts", "The dApp Store on the device", "A file shared in the project's group chat", "Whichever source has the newest version"], correct: 1, explanation: "The store on the device is where apps are reviewed and listed under the developer's own name. A file from a link skips all of that. For a wallet app in particular, sideloading means trusting whoever packaged the file with every key on the phone." },
      { q: "A 'Solana Mobile Support' account DMs you: your SKR claim failed and they need your seed phrase to fix it. What's true?", options: ["Support sometimes needs the seed for hardware issues", "It's a scam — no support team, anywhere, ever needs your seed phrase", "Send only the first half of the words", "Legitimate if they message first"], correct: 1, explanation: "The request itself is the entire scam, same as every wallet, exchange and airdrop before it. There is no support task that requires the words. An account that asks for them has told you exactly what it is." },
      { q: "A post says: send 1 SOL to this address and get 2 back, a Solana Mobile launch promo. What is it?", options: ["A real promotion with limited funds", "A giveaway you should test with a small amount", "A theft — nobody doubles your money, and the address keeps whatever you send", "Legitimate if it's pinned"], correct: 2, explanation: "The oldest crypto scam there is, re-skinned for each launch. Anything you send is gone, the post disappears, and there was never a second SOL. Real launches don't ask you to pay to be paid." },
    ],
  },
];


// ── Shuffle question options ──
function shuffleOptions(question) {
  const indices = question.options.map((_, i) => i);
  // Fisher-Yates shuffle
  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const newOptions = indices.map(i => question.options[i]);
  const newCorrect = indices.indexOf(question.correct);
  return { ...question, options: newOptions, correct: newCorrect };
}

const BELT_BG   = { "FRESHMAN":"#F0F0F0","SOPHOMORE":"#FFB627","JUNIOR":"#FF7A18","SENIOR":"#10B981","GRADUATE":"#06B6D4","POST-GRAD":"#92400E","TENURED":"#DC2626","HEADMASTER":"#1a0f08","PROFESSOR":"#14B8A6","DEAN":"#84CC16","CHANCELLOR":"#FF7A18","EMERITUS":"#A855F7","LAUREATE":"#C026D3","LEGACY":"#7C3AED","BURSAR":"#67E8F9","REGISTRAR":"#FBBF24","PROCTOR":"#B45309","PROVOST":"#0F766E","WARDEN":"#475569","MARSHAL":"#BE123C","TRUSTEE":"#1D4ED8" };
const BELT_TEXT = { "FRESHMAN":"#1a0f08","SOPHOMORE":"#1a0f08","JUNIOR":"#fff","SENIOR":"#fff","GRADUATE":"#fff","POST-GRAD":"#fff","TENURED":"#fff","HEADMASTER":"#FFB627","PROFESSOR":"#fff","DEAN":"#1a0f08","CHANCELLOR":"#fff","EMERITUS":"#fff","LAUREATE":"#fff","LEGACY":"#fff","BURSAR":"#1a0f08","REGISTRAR":"#1a0f08","PROCTOR":"#fff","PROVOST":"#fff","WARDEN":"#fff","MARSHAL":"#fff","TRUSTEE":"#fff" };
function Belt({belt,small}){return(<span data-read-skip="1" style={{display:"inline-block",background:BELT_BG[belt],color:textOn(BELT_BG[belt]||"#1a0f08",BELT_TEXT[belt]||"#fff"),fontFamily:"'Anton',sans-serif",fontSize:small?11:12,fontWeight:700,letterSpacing:1.5,padding:small?"2px 6px":"3px 10px",borderRadius:3,border:"none",textTransform:"uppercase"}}>{belt}</span>);}




// ── CLKN INCUBATOR ──
// Derived, never hand-written: the landing used to hard-code "12 CLASSES • 72 EXAMS" and
// "6 BEGINNER LESSONS" while the real numbers were 70 and 7. Counting at render means the
// headline can't drift from the curriculum again.
const QUIZ_QUESTION_COUNT = LESSONS.reduce((n, l) => n + ((l.questions && l.questions.length) || 0), 0);

const INCUBATOR_LESSONS = [
  {
    id: "wallet",
    icon: "🥚",
    title: "What is a Wallet?",
    color: "#5B8DD6",
    intro: "In crypto, a wallet doesn't hold money — it holds KEYS. Your wallet is basically a password manager for your crypto. There are two keys you need to know about.",
    concepts: [
      { term: "Public Key", def: "Like your home address — you can share it with anyone so they can send you crypto. It's safe to show." },
      { term: "Private Key / Seed Phrase", def: "Like the key to your front door. NEVER share this with anyone. Whoever has it owns your crypto." },
      { term: "Non-Custodial Wallet", def: "A wallet where YOU control the keys. Examples: Phantom, MetaMask. You are your own bank." },
      { term: "Custodial Wallet", def: "A wallet controlled by a company (like a Coinbase exchange account). They hold your keys — if they go down, you could lose access." },
    ],
    questions: [
      { q: "Your public key is like your home address — safe to share so people can send you crypto.", options: ["True", "False"], correct: 0, explanation: "Your public key is safe to share. It's how others send crypto to you. Never confuse it with your private key or seed phrase." },
      { q: "You should share your seed phrase with customer support if they ask for it.", options: ["True", "False"], correct: 1, explanation: "NEVER share your seed phrase with anyone — ever. Legitimate support teams will never ask for it. Anyone asking is trying to steal your crypto." },
      { q: "With a non-custodial wallet, who controls your crypto?", options: ["The wallet company", "You do"], correct: 1, explanation: "Non-custodial means YOU hold the keys. No company can freeze or take your funds. With great power comes great responsibility — back up your seed phrase!" },
    ],
  },
  {
    id: "tokens",
    icon: "🐣",
    title: "What is a Token?",
    color: "#34D399",
    intro: "You've probably heard 'coin' and 'token' used interchangeably — but they're different. Understanding this helps you know what you're actually buying.",
    concepts: [
      { term: "Coin", def: "A native cryptocurrency that powers its own blockchain. Examples: SOL (Solana), ETH (Ethereum), BTC (Bitcoin)." },
      { term: "Token", def: STORE ? "A crypto asset built ON TOP of an existing blockchain. USDC on Solana is a token — it lives on Solana's blockchain. Tokens don't have their own blockchain." : "A crypto asset built ON TOP of an existing blockchain. CLKN is a token built on Solana. Tokens don't have their own blockchain." },
      { term: "Mint Address", def: "The unique ID of a token on Solana — like a social security number for the token. Used to identify the exact token you're buying." },
      { term: "Supply", def: "The total number of tokens that exist. A fixed supply means no more can ever be created." },
    ],
    questions: [
      { q: "SOL is a token built on the Ethereum blockchain.", options: ["True", "False"], correct: 1, explanation: "SOL is actually the native coin of the Solana blockchain — not Ethereum. Tokens are built ON a blockchain, while coins ARE the blockchain's currency." },
      { q: STORE ? "What is USDC on Solana?" : "What is CLKN?", options: ["A coin with its own blockchain", "A token built on Solana"], correct: 1, explanation: STORE ? "USDC on Solana is a token — it lives on the Solana blockchain and uses SOL for transaction fees. It doesn't have its own blockchain." : "CLKN is a Solana token — it lives on the Solana blockchain and uses SOL for transactions. It doesn't have its own blockchain." },
      { q: "Why does a token's mint address matter?", options: ["It shows how much the token is worth based on current supply", "It uniquely identifies the exact token so you don't buy a fake copy"], correct: 1, explanation: "Scammers create fake tokens with similar names. The mint address is the only guaranteed way to confirm you have the right token. Always verify!" },
    ],
  },
  {
    id: "ramps",
    icon: "🏦",
    title: "On-Ramps & Off-Ramps",
    color: "#FF7A18",
    intro: "Before you can do anything in crypto you have to get some — and one day you'll want to cash some out. The bridge between regular money and crypto is called a ramp. Knowing how ramps work is genuinely step one.",
    concepts: [
      { term: "On-Ramp", def: "Any service that turns government money — dollars, euros — into crypto. It's your way in: connect a bank account or card, buy crypto, and it lands in a wallet." },
      { term: "Off-Ramp", def: "The reverse trip — turning crypto back into regular money in your bank. You sell crypto for cash and withdraw it. Always understand your exit before you need it." },
      { term: "Centralized Exchange (CEX)", def: "The most common ramp. Companies like Coinbase, Kraken, and Binance let you buy crypto with a bank transfer or card — then you can withdraw it to your own wallet. A CEX works as both an on-ramp and an off-ramp." },
      { term: "KYC & Fees", def: "By law, ramps must verify your identity — KYC, 'Know Your Customer' — so expect to upload a photo ID. Ramps also charge fees; instant card-buy services like MoonPay are fast but cost more. Always check the fee before you confirm." },
    ],
    questions: [
      { q: "An on-ramp is any service that turns regular money, like dollars, into crypto.", options: ["True", "False"], correct: 0, explanation: "An on-ramp is your entry point — connect a bank or card, buy crypto, and it arrives in your wallet. The off-ramp is the same trip in reverse, back to cash." },
      { q: "You can buy crypto on a major exchange like Coinbase without ever verifying your identity.", options: ["True", "False"], correct: 1, explanation: "False. By law, on-ramps must do KYC — Know Your Customer — so expect to upload a photo ID. Any 'exchange' that skips identity checks entirely is a red flag." },
      { q: "Why should you understand off-ramps before you put any money in?", options: ["Off-ramps only matter if the investment loses money", "So you know exactly how to cash out — the fees, the wait, the steps — before you ever need to"], correct: 1, explanation: "Always know your exit. Understanding how to convert crypto back to cash before you need to means no panic and no nasty surprises when it's time to take profit." },
    ],
  },
  {
    id: "dex",
    icon: "🌱",
    title: "What is a DEX?",
    color: "#FFB627",
    intro: "A DEX (Decentralized Exchange) lets you trade crypto directly from your wallet — no account, no ID, no bank. Think of it as a vending machine instead of a cashier.",
    concepts: [
      { term: "DEX", def: "Decentralized Exchange. A platform where you trade directly from your wallet using smart contracts. No company controls it." },
      { term: "CEX", def: "Centralized Exchange. A company (like Coinbase or Binance) that holds your crypto and processes trades. Requires an account and ID." },
      { term: "Smart Contract", def: "A self-executing program on the blockchain. When you trade on a DEX, a smart contract handles the swap automatically — no middleman." },
      { term: "Permissionless", def: "Anyone can use a DEX without approval. No application, no waiting, no ID required. Just connect your wallet and trade." },
      { term: "Network Fee (Gas)", def: "Every action on a blockchain — a trade, a transfer — costs a small fee paid in that chain's native coin (SOL on Solana, ETH on Ethereum). It's called gas. Always keep a little of the native coin in your wallet to cover it." },
    ],
    questions: [
      { q: "To use a DEX you need to create an account and verify your identity.", options: ["True", "False"], correct: 1, explanation: "DEXs are permissionless — just connect your wallet and trade. No signup, no ID, no approval needed. That's the beauty of DeFi." },
      { q: "On a DEX, who processes your trade?", options: ["A company employee", "A smart contract on the blockchain"], correct: 1, explanation: "Smart contracts automatically execute trades based on code. No human is involved — which means no one can stop your trade or freeze your funds." },
      { q: "Which is safer from company bankruptcy?", options: ["CEX (Centralized Exchange)", "DEX (Decentralized Exchange)"], correct: 1, explanation: "FTX, Celsius, and others showed the risk of CEXs — when they fail, user funds disappear. A DEX can't go bankrupt because no company holds your funds." },
    ],
  },
  {
    id: "liquidity",
    icon: "💧",
    title: "What is Liquidity?",
    color: "#06B6D4",
    intro: "Liquidity is basically how easy it is to buy or sell something without moving the price. More liquidity = smoother trades. Less liquidity = bigger price swings.",
    concepts: [
      { term: "Liquidity", def: "The amount of crypto available for trading. High liquidity = easy to buy/sell at stable prices. Low liquidity = prices jump around a lot." },
      { term: "Liquidity Pool", def: "A pot of two tokens locked in a smart contract that traders swap against. LP providers deposit tokens and earn fees from every trade." },
      { term: "Slippage", def: "When the price you actually get differs from the price you saw — because the market moved between you submitting the trade and it executing. Worse on low-liquidity tokens." },
      { term: "Price Impact", def: "How much YOUR trade moves the price. A big buy in a small pool pushes the price up significantly." },
    ],
    questions: [
      { q: "A token with $500 in liquidity is easier to trade without price impact than one with $500,000.", options: ["True", "False"], correct: 1, explanation: "More liquidity means your trade is a smaller percentage of the pool, causing less price impact. Low liquidity tokens can move dramatically on even small trades." },
      { q: "What is slippage?", options: ["A fee charged by the DEX on top of the swap price", "The difference between expected price and actual price you receive"], correct: 1, explanation: "Slippage happens because prices change between when you submit a trade and when it executes. High slippage tolerance protects against failed transactions but exposes you to worse prices." },
      { q: "You want to buy a token. Which pool is safer to trade in?", options: ["Pool with $1,000 liquidity", "Pool with $100,000 liquidity"], correct: 1, explanation: "More liquidity means less price impact on your trade. A $1,000 pool could move dramatically on a $100 buy. Always check liquidity before trading." },
    ],
  },
  {
    id: "marketcap",
    icon: "📈",
    title: "What is Market Cap?",
    color: "#A78BFA",
    intro: "Price alone doesn't tell you how big a project is. A token at $0.000001 could be worth more overall than one at $100. Market cap is the real measure.",
    concepts: [
      { term: "Market Cap", def: "Price × Circulating Supply. This is the true size of a project. A $0.00001 token with 1 trillion supply has a $10M market cap." },
      { term: "Circulating Supply", def: "The number of tokens actually available to trade right now. Locked or unvested tokens don't count." },
      { term: "FDV (Fully Diluted Valuation)", def: "Price × Total Supply (including tokens not yet released). Shows what the market cap would be if all tokens existed today." },
      { term: "Price vs Value", def: "A cheap price doesn't mean a good deal. Always check market cap. A $0.001 token with $1B market cap has less room to grow than a $10 token with $1M market cap." },
    ],
    questions: [
      { q: "Token A costs $100 and Token B costs $0.001. Token A is definitely the bigger project.", options: ["True", "False"], correct: 1, explanation: "Price means nothing without supply context. Token B could have a trillion tokens in supply making it worth far more overall. Always check market cap, not just price." },
      { q: "What is market cap?", options: ["The highest price a token has ever reached", "Price multiplied by circulating supply"], correct: 1, explanation: "Market cap = price × circulating supply. It's the most important metric for comparing project sizes. Two tokens at the same price can have wildly different market caps." },
      { q: "A token has a $500K market cap. What does that mean?", options: ["The project raised $500K in its initial funding round", "The total value of all circulating tokens is $500K"], correct: 1, explanation: "Market cap represents the current total value of all tokens in circulation at today's price. It's not money raised — it's market valuation." },
    ],
  },
  {
    id: "safety",
    icon: "🔑",
    title: "Staying Safe in Crypto",
    color: "#F87171",
    intro: "Crypto has no customer service hotline. No chargebacks. No refunds. Once your crypto is gone, it's gone. These basics will protect you from the most common traps.",
    concepts: [
      { term: "Rug Pull", def: "When developers abandon a project and take all the liquidity, leaving holders with worthless tokens. Research the team and check if liquidity is locked." },
      { term: "Phishing", def: "Fake websites or DMs designed to steal your seed phrase or private key. Always verify URLs. Never click links from strangers." },
      { term: "DYOR", def: "Do Your Own Research. Never invest based on hype or someone else's advice alone. Read, verify, think critically." },
      { term: "Mint Authority", def: "If a token's mint authority isn't revoked, the creator can print unlimited new tokens and crash the price. Check this before buying." },
    ],
    questions: [
      { q: "Someone DMs you on Telegram offering to help recover your wallet — you should share your seed phrase with them.", options: ["True", "False"], correct: 1, explanation: "NEVER. This is the most common scam in crypto. No legitimate person will ever need your seed phrase. Anyone asking for it is trying to steal everything in your wallet." },
      { q: "Locked liquidity on a token means:", options: ["The token can't be traded until the lock period expires", "Devs can't pull the trading liquidity for a set time"], correct: 1, explanation: "Locked liquidity is a major trust signal. It means devs physically cannot drain the pool during the lock period. Always check if liquidity is locked before buying." },
      { q: "What does DYOR mean?", options: ["Do Your Own Research", "Don't Yield On Returns"], correct: 0, explanation: "Do Your Own Research. In crypto, you are your own bank and your own analyst. Never rely solely on influencers, Telegram groups, or random advice. Verify everything yourself." },
    ],
  },
];

function Incubator({ onComplete, onBack }) {
  const [lessonIdx, setLessonIdx] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("incubator_progress") || "{}");
      const comp = Array.isArray(saved?.completed) ? saved.completed : [];
      const next = INCUBATOR_LESSONS.findIndex(l => !comp.includes(l.id));
      return next === -1 ? 0 : next;
    } catch(e) { return 0; }
  });
  const [phase, setPhase] = useState(() => {
    // A returning learner who already finished every lesson (findIndex above returns -1) goes
    // straight to the completion screen instead of being silently restarted at Lesson 1 (P2-107).
    try {
      const saved = JSON.parse(localStorage.getItem("incubator_progress") || "{}");
      const comp = Array.isArray(saved?.completed) ? saved.completed : [];
      return INCUBATOR_LESSONS.every(l => comp.includes(l.id)) ? "complete" : "intro";
    } catch(e) { return "intro"; }
  }); // intro | quiz | complete
  const [qi, setQi] = useState(0);
  const [sel, setSel] = useState(null);
  const [showExp, setShowExp] = useState(false);
  const [completed, setCompleted] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem("incubator_progress") || "{}");
      return Array.isArray(parsed?.completed) ? parsed.completed : [];
    } catch(e) { return []; }
  });

  const lesson = INCUBATOR_LESSONS[lessonIdx];
  const shuffledIncubatorQs = useMemo(() => lesson ? lesson.questions.map(shuffleOptions) : [], [lessonIdx]);
  const q = shuffledIncubatorQs[qi];
  useEffect(()=>{stopRead();},[phase,qi,lessonIdx]);
  // The title follows the lesson (2.4.2): it stayed "The Incubator" from lesson 1 through the quiz and lesson 2.
  useEffect(()=>{ if(!lesson||phase==="complete") return; try { document.title=tr(lesson.title)+" – "+tr("Cluck Norris School"); } catch(_){} },[lessonIdx,phase]);

  // Quiz auto-scroll refs — see "quiz auto-scroll" near the top of this file.
  const quizHeadRef = useRef(null);
  const explainRef = useRef(null);
  const nextBtnRef = useRef(null);
  const completeRef = useRef(null);
  // Focus targets (2.4.3): the question heading, the verdict after an answer, and the next
  // lesson's title / the completion heading when the screen under the learner changes.
  const questionRef = useRef(null);
  const verdictRef = useRef(null);
  const completeHeadRef = useRef(null);
  useQuizFocus(sel, qi, verdictRef, questionRef, phase === "quiz");
  const acted = useRef(false);   // set by next(): only a learner's own step moves focus, never a mount
  useEffect(() => {
    if (!acted.current || phase !== "intro") return;
    window.scrollTo(0, 0);
    const id = requestAnimationFrame(() => focusNoScroll(document.querySelector("main h1")));
    return () => cancelAnimationFrame(id);
  }, [lessonIdx]);

  useEffect(() => {
    if (phase !== "quiz" || sel === null) return;
    let raf1 = requestAnimationFrame(() => {
      raf1 = requestAnimationFrame(() => {
        if (!explainRef.current || !nextBtnRef.current) return;
        revealQuizResult({ scrollEl: window, resultEl: explainRef.current, actionEl: nextBtnRef.current, topClearY: quizTopClearY(), bottomClearY: window.innerHeight });
      });
    });
    return () => cancelAnimationFrame(raf1);
  }, [phase, sel]);

  useEffect(() => {
    if (phase !== "quiz" || sel !== null) return;
    let raf1 = requestAnimationFrame(() => {
      raf1 = requestAnimationFrame(() => {
        if (!quizHeadRef.current) return;
        revealUnderClear({ scrollEl: window, el: quizHeadRef.current, topClearY: quizTopClearY() });
      });
    });
    return () => cancelAnimationFrame(raf1);
  }, [phase, qi, lessonIdx]);

  useEffect(() => {
    if (phase !== "complete") return;
    let raf1 = requestAnimationFrame(() => {
      raf1 = requestAnimationFrame(() => {
        if (!completeRef.current) return;
        revealUnderClear({ scrollEl: window, el: completeRef.current, topClearY: quizTopClearY() });
        if (acted.current) focusNoScroll(completeHeadRef.current);
      });
    });
    return () => cancelAnimationFrame(raf1);
  }, [phase]);

  function pick(i) {
    if (sel !== null) return;
    setSel(i);
    setShowExp(true);
  }

  function next() {
    acted.current = true;
    if (qi + 1 < lesson.questions.length) {
      setQi(qi + 1);
      setSel(null);
      setShowExp(false);
    } else {
      // Lesson complete — the next visit to this lesson opens at the top, not on its last step.
      clearStep("basics:" + lesson.id);
      const newCompleted = completed.includes(lesson.id) ? completed : [...completed, lesson.id];
      setCompleted(newCompleted);
      try { localStorage.setItem("incubator_progress", JSON.stringify({ completed: newCompleted })); } catch(e) {}
      if (lessonIdx + 1 < INCUBATOR_LESSONS.length) {
        setLessonIdx(lessonIdx + 1);
        setPhase("intro");
        setQi(0);
        setSel(null);
        setShowExp(false);
      } else {
        setPhase("complete");
      }
    }
  }

  // Completion screen
  if (phase === "complete") return (
    <div style={{padding:"0 16px 40px",maxWidth:READ,margin:"0 auto",textAlign:"center"}} ref={completeRef}>
      <div aria-hidden="true" style={{fontSize:60,marginBottom:16}}>🐔</div>
      <div style={{fontFamily:"'Anton',sans-serif",fontSize:13,letterSpacing:4,color:"#7FA7E3",marginBottom:8}}>INCUBATOR COMPLETE</div>
      <h1 ref={completeHeadRef} tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:28,fontWeight:900,color:"#F9FAFB",margin:"0 0 8px",lineHeight:1}}>YOU'VE HATCHED!</h1>
      <p style={{fontFamily:"'Anton',sans-serif",fontSize:15.5,color:"#9CA3AF",marginBottom:24,fontStyle:"italic",lineHeight:1.6}}>
        "Every legend started somewhere. Now step into the real Hard Knocks."
      </p>
      <div style={{background:"rgba(91,141,214,0.08)",border:"1px solid rgba(91,141,214,0.3)",borderRadius:12,padding:20,marginBottom:24}}>
        <div aria-hidden="true" style={{display:"flex",justifyContent:"center",gap:12,flexWrap:"wrap"}}>
          {INCUBATOR_LESSONS.map(l=>(
            <div key={l.id} style={{textAlign:"center"}}>
              <div style={{fontSize:24}}>{l.icon}</div>
              <div style={{fontFamily:"'Anton',sans-serif",fontSize:12,color:"#7FA7E3",letterSpacing:1,marginTop:2}}>✓</div>
            </div>
          ))}
        </div>
        <div style={{fontFamily:"'Anton',sans-serif",fontSize:15,color:"#9CA3AF",marginTop:12,letterSpacing:1}}>{INCUBATOR_LESSONS.length} LESSONS COMPLETED</div>
      </div>
      <button type="button" onClick={onComplete} style={{width:"100%",background:"#5B8DD6",border:"none",borderRadius:10,padding:"16px",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:onColor("#5B8DD6"),letterSpacing:3,cursor:"pointer",boxShadow:"0 6px 20px rgba(91,141,214,0.22)",marginBottom:10}}>
        🏫 ENTER THE SCHOOL OF HARD KNOCKS
      </button>
      <button type="button" onClick={onBack} style={{minHeight:32,background:"none",border:"none",color:"var(--muted)",fontFamily:"'Anton',sans-serif",fontSize:13,letterSpacing:2,cursor:"pointer"}}>
        ← BACK
      </button>
    </div>
  );

  // Intro/concept screen
  if (phase === "intro") return (
    <div style={{padding:"0 16px 40px",maxWidth:READ,margin:"0 auto"}}>
      {/* Progress dots */}
      <ol aria-label="Incubator lessons" style={{display:"flex",gap:6,justifyContent:"center",marginBottom:20,padding:0,listStyle:"none"}}>
        {INCUBATOR_LESSONS.map((l,i)=>(
          <li key={l.id} aria-current={i===lessonIdx?"step":undefined} style={{width:28,height:28,borderRadius:"50%",background:completed.includes(l.id)?"rgba(91,141,214,0.3)":i===lessonIdx?lesson.color:"rgba(255,122,24,0.18)",border:`2px solid ${completed.includes(l.id)?"#5B8DD6":i===lessonIdx?lesson.color:"rgba(255,255,255,0.35)"}`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:13.5}}>
            <Deco>{completed.includes(l.id) ? "✓" : l.icon}</Deco>
            <Sr>{l.title}</Sr>{completed.includes(l.id) && <Sr>Completed</Sr>}
          </li>
        ))}
      </ol>
      {/* Lesson stepper (owner 2026-09-25: "Yes all of website"): the opening, whose intro is the
          explanation, then the terms, which carry the quick check. src/shared/WebLessonStepper.jsx. */}
      <WebLessonStepper
        key={"basics:"+lesson.id}
        storeKey={"basics:"+lesson.id}
        color={lesson.color}
        onStepChange={stopRead}
        hiddenTitle={<H1 className="ck-sr-only">{lesson.title}</H1>}
        steps={[
          {label:"", node:(
            <div style={{textAlign:"center"}}>
              <div aria-hidden="true" style={{fontSize:40,marginBottom:8}}>{lesson.icon}</div>
              <div data-read-skip="1" style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,letterSpacing:3,color:lesson.color,marginBottom:4}}>LESSON {lessonIdx+1} OF {INCUBATOR_LESSONS.length}</div>
              <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:26,fontWeight:900,color:"#F9FAFB",margin:"0 0 12px"}}>{lesson.title}</H1>
              <p style={{color:"#9CA3AF",fontSize:15.5,lineHeight:1.7,margin:0}}>{lesson.intro}</p>
            </div>
          )},
          {label:"The terms that matter", node:(<>
            <div style={{display:"flex",flexDirection:"column",gap:10,marginBottom:12}}>
              {lesson.concepts.map(c=>(
                <div key={c.term} style={{background:"rgba(255,122,24,0.05)",border:`1px solid ${lesson.color}30`,borderRadius:10,padding:"12px 14px"}}>
                  <div style={{fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:lesson.color,marginBottom:4}}>{c.term}</div>
                  <div style={{fontSize:15,color:"#9CA3AF",lineHeight:1.6}}>{c.def}</div>
                </div>
              ))}
            </div>
            <AskCluck context={lesson.title} compact={true}/>
          </>)},
        ]}
        finish={
          <button type="button" onClick={()=>setPhase("quiz")} style={{width:"100%",height:"100%",background:lesson.color,border:"none",borderRadius:10,padding:"14px",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:onColor(lesson.color),letterSpacing:3,cursor:"pointer"}}>
            ✅ QUICK CHECK →
          </button>
        }
      />
      <button type="button" onClick={onBack} style={{display:"block",margin:"12px auto 0",minHeight:32,background:"none",border:"none",color:"var(--muted)",fontFamily:"'Anton',sans-serif",fontSize:12.5,letterSpacing:2,cursor:"pointer"}}>
        ← BACK TO ENTRANCE
      </button>
    </div>
  );

  // Quiz screen
  return (
    <div style={{padding:"0 16px 40px",maxWidth:READ,margin:"0 auto"}}>
      <div style={{marginBottom:16}} ref={quizHeadRef}>
        <div data-read-skip="1" style={{display:"flex",justifyContent:"space-between",fontSize:12.5,color:"var(--muted)",fontFamily:"'Anton',sans-serif",letterSpacing:1,marginBottom:5}}>
          <H1 style={{margin:0,font:"inherit",color:lesson.color}}><Deco>{lesson.icon} </Deco>{lesson.title.toUpperCase()}</H1>
          <span>Q {qi+1} OF {lesson.questions.length}</span>
        </div>
        <div {...progressProps(qi, lesson.questions.length, "Quiz progress")} style={{height:4,background:"rgba(255,122,24,0.18)",borderRadius:2}}>
          <div style={{height:"100%",width:`${(qi/lesson.questions.length)*100}%`,background:lesson.color,borderRadius:2}}/>
        </div>
      </div>
      <div style={{background:"rgba(255,122,24,0.05)",border:`1px solid ${lesson.color}40`,borderRadius:12,padding:20,marginBottom:14}}>
        <h2 id={"incq-"+lesson.id+"-"+qi} ref={questionRef} tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:18,fontWeight:400,color:"#F9FAFB",margin:0,lineHeight:1.4}}>{q.q}</h2>
      </div>
      <QuizOptions labelledBy={"incq-"+lesson.id+"-"+qi} options={q.options} correct={q.correct} sel={sel} onPick={pick}
        style={{display:"flex",flexDirection:"column",gap:8,marginBottom:16}}
        optionStyle={(i,{answered,isRight,isMine})=>{
          let bg="rgba(255,122,24,0.05)",border="1px solid rgba(255,122,24,0.35)",color="#D1D5DB",ring=null;
          if(isRight){bg="rgba(16,185,129,0.15)";border="1px solid #10B981";ring="#10B981";color="#6EE7B7";}
          else if(isMine){bg="rgba(239,68,68,0.15)";border="1px solid #EF4444";ring="#EF4444";color="#FCA5A5";}
          return {background:bg,border,boxShadow:ring?`inset 0 0 0 1px ${ring}`:"none",borderRadius:10,padding:"14px",color,cursor:answered?"default":"pointer",textAlign:"left",fontSize:15,fontWeight:600};
        }}/>
      {showExp&&(<div ref={explainRef} data-quiz-explain="1">
        <div style={{background:sel===q.correct?"rgba(16,185,129,0.08)":"rgba(239,68,68,0.08)",border:`1px solid ${sel===q.correct?"#10B981":"#EF4444"}`,borderRadius:10,padding:14,marginBottom:12}}>
          <h3 ref={verdictRef} tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:1,color:sel===q.correct?"#34D399":"#F87171",margin:"0 0 5px"}}>{sel===q.correct?"✓ CORRECT!":"✗ NOT QUITE — HERE'S WHY:"}</h3>
          {sel!==q.correct&&<Sr><span>Correct answer</span>: {q.options[q.correct]}.</Sr>}
          <p style={{margin:0,color:"#D1D5DB",fontSize:15,lineHeight:1.6}}>{q.explanation}</p>
        </div>
        <AskCluck context={lesson.title} compact={true}/>
        <button type="button" ref={nextBtnRef} data-quiz-next="1" onClick={next} style={{width:"100%",background:lesson.color,border:"none",borderRadius:10,padding:"13px",fontFamily:"'Anton',sans-serif",fontSize:15.5,fontWeight:700,color:onColor(lesson.color),letterSpacing:2,cursor:"pointer",marginTop:8}}>
          {qi+1<lesson.questions.length?"NEXT QUESTION →":"NEXT LESSON →"}
        </button>
      </div>)}
    </div>
  );
}

// Snapshot the learner's local progress so it can ride along on a claim and
// show up as "coursework" on their permanent transcript. All browser-local;
// counts only, no answers.
function readCoursework() {
  const arr = (k) => { try { const v = JSON.parse(localStorage.getItem(k) || "null"); return Array.isArray(v) ? v : []; } catch(e) { return []; } };
  const lpLabCount = () => { try {
    const v = JSON.parse(localStorage.getItem("lplab_completed") || "null");
    if (Array.isArray(v)) return v.length;                       // legacy: bare index array
    return (v && Array.isArray(v.ids)) ? v.ids.length : 0;       // current: {v:2, ids:[...]}
  } catch(e) { return 0; } };
  let incubator = 0;
  try { const v = JSON.parse(localStorage.getItem("incubator_progress") || "{}"); incubator = Array.isArray(v.completed) ? v.completed.length : 0; } catch(e) {}
  return {
    belts: arr("clkn_completed").length, beltsTotal: LESSONS.length,
    incubator, incubatorTotal: INCUBATOR_LESSONS.length,
    // LP Lab progress moved from a bare index array to {v:2, ids:[...]} (see LPLab.jsx — index
    // keying silently reassigned everyone's ticks whenever a lesson was inserted or reordered).
    // Read BOTH shapes: arr() alone returns [] for the new one, which would quietly report zero
    // LP Lab lessons on the transcript for every learner who has done them.
    lpLab: lpLabCount(), lpLabTotal: LP_LESSONS_COUNT,
  };
}

// Live reinvestment tracker — itemized CLKN creator-fee claims from the Bags API.
// Renders nothing until real claim data loads, so the page never shows an empty card.
function ReinvestmentFeed() {
  const [claims, setClaims] = useState(null);
  const [claimCount, setClaimCount] = useState(0);
  useEffect(() => {
    fetch(api("/api/reinvestment"))
      .then(r => r.json())
      .then(d => {
        if (d && d.success && Array.isArray(d.claims) && d.claims.length) {
          setClaims(d.claims);
          setClaimCount(d.claimCount || d.claims.length);
        } else { setClaims([]); }
      })
      .catch(() => setClaims([]));
  }, []);
  if (!claims || claims.length === 0) return null;
  return (
    <details style={{background:"rgba(16,185,129,0.04)",border:"1px solid rgba(16,185,129,0.3)",borderRadius:12,padding:16,marginBottom:12}}>
      <summary style={{cursor:"pointer",minHeight:24,fontFamily:"'Anton',sans-serif",fontSize:12.5,letterSpacing:3,color:"#6EE7B7"}}><Deco>🔁 </Deco>100% FEE REINVESTMENT · {claimCount} CLAIMS</summary>
      <div style={{fontFamily:"var(--body)",fontSize:13,color:"#9CA3AF",lineHeight:1.6,marginBottom:10}}>
        Every creator fee the project claims off Bags goes straight back into buying CLKN. Each row is a real on-chain claim — tap to verify it.
      </div>
      <div style={{maxHeight:260,overflowY:"auto"}}>
      {claims.map((c, i) => {
        let date = c.timestamp;
        try { date = new Date(c.timestamp).toLocaleDateString(undefined, {month:"short",day:"numeric",year:"numeric"}); } catch(e) {}
        return (
          <a key={i} href={`https://solscan.io/tx/${c.signature}`} target="_blank" rel="noreferrer"
            style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,padding:"8px 0",borderTop:"1px solid rgba(255,122,24,0.16)",textDecoration:"none"}}>
            <span style={{fontFamily:"'Courier New',monospace",fontSize:13,color:"#9CA3AF"}}>{date}</span>
            <span style={{fontFamily:"'Courier New',monospace",fontSize:13.5,color:"#6EE7B7",fontWeight:700}}>{Number(c.sol).toFixed(4)} SOL</span>
            <span style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:1,color:"#FFB627"}}>VERIFY<Deco> ↗</Deco><Sr> (opens in a new tab)</Sr></span>
          </a>
        );
      })}
      </div>
    </details>
  );
}

function CLKNWidget() {
  const [lastUpdated, setLastUpdated] = useState(null);
  const [solAmount, setSolAmount] = useState("1");
  const [quote, setQuote] = useState(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState(null);
  const [slippage, setSlippage] = useState(1);
  const [dexData, setDexData] = useState(null);
  const [holderCount, setHolderCount] = useState(null);
  const [fees, setFees] = useState(null);
  const [supply, setSupply] = useState(null);
  const [copied, setCopied] = useState(false);

  async function fetchDex() {
    try {
      const res = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${CLKN_MINT}`);
      const data = await res.json();
      if (data && data.length > 0) {
        // Find the most liquid pair
        const pair = data.sort((a,b) => (b.liquidity?.usd||0) - (a.liquidity?.usd||0))[0];
        setDexData(pair);
      }
    } catch (e) {}
  }

  async function fetchHelius() {
    try {
      const holdersRes = await fetch(api(`/api/holders?mint=${CLKN_MINT}`));
      const holdersData = await holdersRes.json();
      if (holdersData.success) setHolderCount(holdersData.holderCount);
    } catch (e) { console.log("Holders error:", e.message); }
    try {
      const feesRes = await fetch(api(`/api/fees`));
      const feesData = await feesRes.json();
      if (feesData.success) setFees(feesData.response);
    } catch (e) { console.log("Fees error:", e.message); }
    try {
      const supplyRes = await fetch(api(`/api/supply`));
      const supplyData = await supplyRes.json();
      if (Number.isFinite(supplyData?.circulatingSupply)) setSupply(supplyData.circulatingSupply);
    } catch (e) { console.log("Supply error:", e.message); }
  }

  async function fetchData() {
    try {
      fetchDex();
      fetchHelius();
      setLastUpdated(new Date());
    } catch (e) {}
  }

  async function fetchQuote(sol) {
    const num = parseFloat(sol);
    if (!num || num <= 0) { setQuote(null); return null; }
    try {
      setQuoteLoading(true);
      setQuoteError(null);
      const lamports = Math.floor(num * LAMPORTS_PER_SOL);
      const slippageBps = Math.round(slippage * 100);
      const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${SOL_MINT}&outputMint=${CLKN_MINT}&amount=${lamports}&slippageBps=${slippageBps}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.outAmount) { setQuote(data); return data; }
      setQuoteError("Quote unavailable");
      return false;
    } catch (e) {
      setQuoteError("Could not fetch quote");
      return false;
    } finally {
      setQuoteLoading(false);
    }
  }

  // fetchQuote resolves to the new quote (or false) so the learner's OWN press can say the result;
  // the 30 s background refresh never announces (docs/ACCESSIBILITY.md 3.4).
  async function askQuote() {
    const q = await fetchQuote(solAmount);
    if (q && q.outAmount) sayT("Quote updated", `${parseFloat(solAmount)||1} SOL → ${parseInt(parseFloat(q.outAmount) / Math.pow(10, 9)).toLocaleString()} CLKN`);
    else if (q === false) say("Quote unavailable", { assertive: true });
  }

  useEffect(() => { fetchData(); const i = setInterval(fetchData, 30000); return () => clearInterval(i); }, []);

  // Track the latest amount in a ref so the 30s auto-refresh always uses the current input
  // rather than the stale "1" captured at first render.
  const solAmountRef = useRef(solAmount);
  useEffect(() => { solAmountRef.current = solAmount; }, [solAmount]);
  useEffect(() => {
    fetchQuote(solAmountRef.current);
    const i = setInterval(() => fetchQuote(solAmountRef.current), 30000);
    return () => clearInterval(i);
  }, [slippage]);

  const fmtNum = (n, dec=2) => n ? parseFloat(n).toLocaleString(undefined,{maximumFractionDigits:dec}) : "—";
  const shortKey = (k) => k ? `${k.slice(0,6)}...${k.slice(-4)}` : "Not active";

  // Derived display values (DexScreener + Helius supply). Prefer real circulating
  // market cap (supply × price) over DexScreener's marketCap/FDV.
  const price = dexData ? (parseFloat(dexData.priceUsd) || 0) : 0;
  const realMc = (supply && price > 0) ? supply * price
    : (dexData ? (parseFloat(dexData.marketCap) || parseFloat(dexData.fdv) || null) : null);
  const liqUsd = dexData?.liquidity?.usd || 0;
  function copyMint(){
    const done=(ok)=>{ say(ok?"Copied":"Copy failed — select the text and copy it by hand",{assertive:!ok}); if(ok){ setCopied(true); setTimeout(()=>setCopied(false),1500); } };
    try { const p=navigator.clipboard&&navigator.clipboard.writeText(CLKN_MINT); if(p&&p.then) p.then(()=>done(true),()=>done(false)); else done(!!p); } catch(_){ done(false); }
  }

  return (
    <div style={{padding:"0 16px 40px",maxWidth:COL,margin:"0 auto"}}>
      <div style={{textAlign:"center",marginBottom:18}}>
        <div style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:5,color:"#FF7A18",marginBottom:8}}>LIVE TOKEN DATA</div>
        <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:10,marginBottom:10}}>
          <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:30,fontWeight:400,color:"#F9FAFB",margin:0,letterSpacing:1}}>CLUCK NORRIS</H1>
          <span style={{fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:700,color:"#FFB627",background:"rgba(255,182,39,0.12)",border:"1px solid rgba(255,182,39,0.35)",borderRadius:6,padding:"3px 9px",letterSpacing:1}}>CLKN</span>
        </div>
        <div style={{display:"inline-flex",alignItems:"center",gap:7,background:"rgba(16,185,129,0.1)",border:"1px solid rgba(16,185,129,0.4)",borderRadius:20,padding:"4px 12px"}}>
          <div aria-hidden="true" style={{width:7,height:7,borderRadius:"50%",background:"#10B981",boxShadow:"0 0 8px #10B981",animation:"pulse 2s infinite"}}/>
          <span style={{fontFamily:"'Anton',sans-serif",fontSize:11.5,letterSpacing:2,color:"#10B981"}}>LIVE{lastUpdated?` · ${lastUpdated.toLocaleTimeString()}`:""}</span>
        </div>
      </div>

      {/* Hero price */}
      <div style={{background:"rgba(255,122,24,0.13)",border:"1px solid rgba(255,122,24,0.3)",borderRadius:16,padding:"22px 18px",marginBottom:12,textAlign:"center",boxShadow:"0 0 30px rgba(255,122,24,0.08)"}}>
        <div style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:3,color:"var(--muted)",marginBottom:8}}>CLKN PRICE (USD)</div>
        <div style={{fontFamily:"'Anton',sans-serif",fontSize:38,fontWeight:900,color:"#FFB627",lineHeight:1}}>{price>0?`$${price.toFixed(8)}`:"—"}</div>
        {(() => {
          const ch24 = dexData ? parseFloat(dexData.priceChange?.h24) : NaN;
          const ok = Number.isFinite(ch24);
          const c = !ok ? "#9CA3AF" : ch24>0?"#10B981":ch24<0?"var(--red-text)":"#9CA3AF";
          return (
            <div style={{display:"flex",justifyContent:"center",gap:18,marginTop:12,flexWrap:"wrap"}}>
              <span style={{fontFamily:"'Anton',sans-serif",fontSize:14,fontWeight:700,color:c}}>{ok?<><Deco>{ch24>0?"▲ ":ch24<0?"▼ ":""}</Deco>{`${ch24>0?"+":""}${ch24.toFixed(2)}%`}</>:"—"} <span style={{color:"var(--muted)",fontSize:11}}>24H</span></span>
              <span style={{fontFamily:"'Anton',sans-serif",fontSize:14,fontWeight:700,color:"#10B981"}}>{realMc?`$${fmtNum(realMc,0)}`:"—"} <span style={{color:"var(--muted)",fontSize:11}}>MKT CAP</span></span>
            </div>
          );
        })()}
      </div>

      {/* Key stats */}
      <div style={{display:"flex",gap:8,marginBottom:12}}>
        {[
          {label:"24H VOLUME", value: dexData?.volume?.h24 ? `$${fmtNum(dexData.volume.h24,0)}` : "—", color:"#A78BFA"},
          {label:"LIQUIDITY", value: liqUsd ? `$${fmtNum(liqUsd,0)}` : "—", color:"#06B6D4"},
          {label:"HOLDERS", value: holderCount!==null ? holderCount.toLocaleString() : "—", color:"#FFB627"},
        ].map(s=>(
          <div key={s.label} style={{flex:1,background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.18)",borderRadius:12,padding:"16px 6px",textAlign:"center"}}>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:1,color:"var(--muted)",marginBottom:8}}>{s.label}</div>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:21,fontWeight:700,color:s.color,lineHeight:1.05,whiteSpace:"nowrap"}}>{s.value}</div>
          </div>
        ))}
      </div>

      {/* Creator fees -> CLKN buybacks */}
      <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.22)",borderRadius:12,padding:16,marginBottom:12}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:10}}>
          <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:2,color:"#FF7A18",margin:0}}><Deco>💰 </Deco>CREATOR FEES → CLKN BUYBACKS</h2>
          <div style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,color:"#FFB627",letterSpacing:1}}>{fees ? `${(parseInt(fees)/1_000_000_000).toFixed(3)} SOL` : "—"}</div>
        </div>
        <ReinvestmentFeed />
      </div>

      {/* Market Activity — multi-timeframe price change + 24h buy/sell ratio */}
      {dexData && (
        <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.18)",borderRadius:12,padding:16,marginBottom:12}}>
          <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:3,color:"#FF7A18",margin:"0 0 12px"}}><Deco>📊 </Deco>MARKET ACTIVITY</h2>
          <div style={{display:"flex",gap:6,marginBottom:14}}>
            {[
              {label:"5M",  v: dexData.priceChange?.m5},
              {label:"1H",  v: dexData.priceChange?.h1},
              {label:"6H",  v: dexData.priceChange?.h6},
              {label:"24H", v: dexData.priceChange?.h24},
            ].map(t => {
              const n = parseFloat(t.v);
              const ok = Number.isFinite(n);
              const color = !ok ? "var(--muted)" : n > 0 ? "#10B981" : n < 0 ? "var(--red-text)" : "#9CA3AF";
              return (
                <div key={t.label} style={{flex:1,background:"rgba(255,122,24,0.06)",borderRadius:8,padding:"8px 4px",textAlign:"center"}}>
                  <div style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:1,color:"var(--muted)",marginBottom:4}}>{t.label}</div>
                  <div style={{fontFamily:"'Anton',sans-serif",fontSize:16,fontWeight:700,color,whiteSpace:"nowrap"}}>
                    {ok ? `${n>0?"+":""}${n.toFixed(2)}%` : "—"}
                  </div>
                </div>
              );
            })}
          </div>
          {dexData.txns?.h24 && (() => {
            const buys = parseInt(dexData.txns.h24.buys) || 0;
            const sells = parseInt(dexData.txns.h24.sells) || 0;
            const total = buys + sells;
            const buyPct = total > 0 ? (buys / total) * 100 : 50;
            return (
              <div>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6,fontFamily:"'Anton',sans-serif",fontSize:11.5,letterSpacing:1}}>
                  <span style={{color:"#10B981"}}><Deco>🟢 </Deco>{buys.toLocaleString()} BUYS</span>
                  <span style={{color:"var(--muted)"}}>24H · {total.toLocaleString()} TXNS</span>
                  <span style={{color:"var(--red-text)"}}>{sells.toLocaleString()} SELLS<Deco> 🔴</Deco></span>
                </div>
                <div aria-hidden="true" style={{height:6,background:"#EF4444",borderRadius:3,overflow:"hidden"}}>
                  <div style={{width:`${buyPct}%`,height:"100%",background:"#10B981",transition:"width 0.5s"}}/>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* Token Details */}
      <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.18)",borderRadius:12,padding:16,marginBottom:12}}>
        <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:3,color:"#FF7A18",margin:"0 0 12px"}}><Deco>🔎 </Deco>TOKEN DETAILS</h2>
        <div style={{display:"flex",flexDirection:"column",gap:6}}>
          {[
            {label:"CIRCULATING", value: supply ? `${fmtNum(supply,0)} CLKN` : "—", color:"#A78BFA"},
            {label:"FDV", value: (dexData && parseFloat(dexData.fdv)) ? `$${fmtNum(parseFloat(dexData.fdv),0)}` : "—", color:"#6EE7B7"},
            {label:"24H VOLUME", value: dexData?.volume?.h24 ? `$${fmtNum(dexData.volume.h24,0)}` : "—", color:"#A78BFA"},
          ].map(r=>(
            <div key={r.label} style={{background:"rgba(255,122,24,0.05)",borderRadius:8,padding:"9px 12px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <span style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:2,color:"var(--muted)"}}>{r.label}</span>
              <span style={{fontFamily:"monospace",fontSize:14,fontWeight:600,color:r.color}}>{r.value}</span>
            </div>
          ))}
          <button type="button" onClick={copyMint} style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.35)",borderRadius:8,padding:"9px 12px",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",width:"100%",textAlign:"left"}}>
            <span style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:2,color:"var(--muted)"}}>MINT</span>
            <span style={{fontFamily:"monospace",fontSize:13,color:copied?"#10B981":"#06B6D4"}}>{copied?"✓ COPIED":<>{shortKey(CLKN_MINT)} <span style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:1,color:"#FFB627"}}>COPY</span></>}</span>
          </button>
        </div>
        <div style={{display:"flex",gap:8,marginTop:12}}>
          <a href={`https://dexscreener.com/solana/${CLKN_MINT}`} target="_blank" rel="noreferrer" style={{flex:1,textAlign:"center",background:"rgba(255,122,24,0.08)",border:"1px solid rgba(255,122,24,0.4)",borderRadius:8,padding:"10px",fontFamily:"'Anton',sans-serif",fontSize:12,letterSpacing:1,color:"#FF7A18",textDecoration:"none"}}><Deco>📈 </Deco>CHART<Sr> (opens in a new tab)</Sr></a>
          <a href={`https://solscan.io/token/${CLKN_MINT}`} target="_blank" rel="noreferrer" style={{flex:1,textAlign:"center",background:"rgba(255,122,24,0.08)",border:"1px solid rgba(255,122,24,0.4)",borderRadius:8,padding:"10px",fontFamily:"'Anton',sans-serif",fontSize:12,letterSpacing:1,color:"#FF7A18",textDecoration:"none"}}><Deco>🔗 </Deco>SOLSCAN<Sr> (opens in a new tab)</Sr></a>
        </div>
      </div>

      {/* Live Quote */}
      <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.25)",borderRadius:12,padding:16,marginBottom:12}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
          <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:3,color:"#FF7A18",margin:0}}><Deco>💱 </Deco>LIVE TRADE QUOTE</h2>
          <div style={{display:"flex",alignItems:"center",gap:6}}>
            <span id="clkn-slip-lbl" style={{fontFamily:"'Anton',sans-serif",fontSize:11,color:"var(--muted)",letterSpacing:1}}>SLIPPAGE</span>
            <span role="group" aria-labelledby="clkn-slip-lbl" style={{display:"flex",gap:6}}>
            {[0.5,1,2,5].map(s=>(
              <button type="button" key={s} aria-pressed={slippage===s} onClick={()=>setSlippage(s)} style={{minWidth:28,minHeight:26,background:slippage===s?"rgba(255,122,24,0.3)":"rgba(255,122,24,0.07)",border:`${slippage===s?2:1}px solid ${slippage===s?"rgba(255,122,24,0.85)":"rgba(255,255,255,0.3)"}`,borderRadius:4,padding:"2px 6px",color:slippage===s?"#FFB627":"#B8BEC8",fontFamily:"'Anton',sans-serif",fontSize:11.5,cursor:"pointer"}}>
                {s}%
              </button>
            ))}
            </span>
          </div>
        </div>
        <div style={{background:"rgba(255,122,24,0.08)",borderRadius:10,padding:"14px 16px",marginBottom:12,textAlign:"center",border:"1px solid rgba(255,122,24,0.2)"}}>
          <div style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,color:"var(--muted)",letterSpacing:2,marginBottom:6}}>{parseFloat(solAmount)||1} SOL CURRENTLY BUYS</div>
          {quoteLoading && !quote ? (
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:24,color:"var(--muted)"}}><span aria-hidden="true">...</span><Sr>Loading</Sr></div>
          ) : quote ? (
            <div>
              <div style={{fontFamily:"'Anton',sans-serif",fontSize:28,fontWeight:900,color:"#FFB627",lineHeight:1}}>
                {parseInt(parseFloat(quote.outAmount) / Math.pow(10, 9)).toLocaleString()} CLKN
              </div>
              <div style={{marginTop:8,display:"flex",justifyContent:"center",gap:16,flexWrap:"wrap"}}>
                {(() => {
                  const SOL_PRICE_USD = dexData?.priceUsd && dexData?.priceNative ? parseFloat(dexData.priceUsd) / parseFloat(dexData.priceNative) : 150;
                  const tradeSizeUsd = parseFloat(solAmount||1) * SOL_PRICE_USD;
                  const liquidity = dexData?.liquidity?.usd || 0;
                  const realImpact = liquidity > 0 ? (tradeSizeUsd / liquidity) * 100 : null;
                  const impactColor = realImpact > 10 ? "var(--red-text)" : realImpact > 5 ? "#FFB627" : "#10B981";
                  return (
                    <>
                      {realImpact !== null && (
                        <div style={{fontFamily:"'Anton',sans-serif",fontSize:11.5,color:impactColor,letterSpacing:1,fontWeight:700}}>
                          IMPACT: ~{realImpact.toFixed(1)}%
                        </div>
                      )}
                      {quote.otherAmountThreshold && (
                        <div style={{fontFamily:"'Anton',sans-serif",fontSize:11.5,color:"#FFB627",letterSpacing:1}}>
                          MIN: {parseInt(parseFloat(quote.otherAmountThreshold) / Math.pow(10,9)).toLocaleString()} CLKN
                        </div>
                      )}
                      <div style={{fontFamily:"'Anton',sans-serif",fontSize:11.5,color:"var(--muted)",letterSpacing:1}}>
                        SLIP: {quote.slippageBps ? (quote.slippageBps/100).toFixed(1) : slippage}%
                      </div>
                    </>
                  );
                })()}
              </div>
            </div>
          ) : quoteError ? (
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:13.5,color:"var(--red-text)"}}><Deco>⚠ </Deco>{quoteError}</div>
          ) : null}
        </div>
        <label htmlFor="clkn-sol-amount" style={{display:"block",fontFamily:"var(--body)",fontSize:13.5,fontWeight:600,color:"var(--sub)",marginBottom:6}}>Amount of SOL</label>
        <div style={{display:"flex",gap:8,alignItems:"center"}}>
          <div style={{position:"relative",flex:1}}>
            <input
              id="clkn-sol-amount"
              type="number" min="0.001" step="0.1" value={solAmount} inputMode="decimal"
              onChange={e => setSolAmount(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") askQuote(); }}
              placeholder="Enter SOL amount"
              style={{width:"100%",background:"rgba(255,122,24,0.07)",border:"1px solid var(--field-border)",borderRadius:8,padding:"10px 40px 10px 14px",color:"#F9FAFB",fontFamily:"'Anton',sans-serif",fontSize:15.5,boxSizing:"border-box"}}
            />
            <span aria-hidden="true" style={{position:"absolute",right:12,top:"50%",transform:"translateY(-50%)",fontFamily:"'Anton',sans-serif",fontSize:12.5,color:"var(--muted)"}}>SOL</span>
          </div>
          <button type="button" onClick={askQuote} aria-busy={quoteLoading?"true":undefined} style={{background:"rgba(255,122,24,0.2)",border:"1px solid rgba(255,122,24,0.4)",borderRadius:8,padding:"10px 16px",color:"#FF7A18",fontFamily:"'Anton',sans-serif",fontSize:13,letterSpacing:2,cursor:"pointer",whiteSpace:"nowrap"}}>
            GET QUOTE
          </button>
        </div>
      </div>

      {/* Buy CLKN */}
      <JupiterSwapButton
        label="⚡ BUY CLKN ON JUPITER"
        style={{display:"block",width:"100%",background:"var(--cta-grad)",border:"none",borderRadius:10,padding:"14px",fontFamily:"'Anton',sans-serif",fontSize:15.5,fontWeight:700,color:"var(--on-cta)",letterSpacing:3,textAlign:"center",marginBottom:10,boxSizing:"border-box",cursor:"pointer",boxShadow:"0 0 28px rgba(255,122,24,0.45)"}}
      />
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"0 4px"}}>
        <span style={{fontFamily:"'Anton',sans-serif",fontSize:11,color:"var(--muted)",letterSpacing:1}}>
          {lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString()}` : ""}
        </span>
        <button type="button" onClick={()=>{fetchData();say("Token data refreshed");}} style={{minHeight:28,padding:"2px 6px",background:"none",border:"none",color:"#FF7A18",fontFamily:"'Anton',sans-serif",fontSize:11.5,letterSpacing:2,cursor:"pointer"}}>
          <Deco>↻ </Deco>REFRESH
        </button>
        <span style={{fontFamily:"'Anton',sans-serif",fontSize:11,color:"var(--muted)",letterSpacing:1}}>via DexScreener · Helius · Jupiter</span>
      </div>
    </div>
  );
}


function Landing({onStart,onIncubator,onContinueClass,onStartHere,onClaim,completed}){
  // Only ids that are real classes count (stored junk such as [null] starts nothing). The homepage's
  // "Continue" button (public/home.html) follows this same rule.
  const passedCount = LESSONS.filter(l=>completed.includes(l.id)).length;
  const pct=Math.round((passedCount/LESSONS.length)*100);
  let consecutive=0;
  for(let i=0;i<LESSONS.length;i++){ if(completed.includes(LESSONS[i].id)) consecutive++; else break; }
  const currentBelt = consecutive>0 ? LESSONS[consecutive-1].belt : null;
  const nextLesson = consecutive<LESSONS.length ? LESSONS[consecutive] : null;
  const allDone = !nextLesson;
  // The Incubator's own progress (read on each visit to the landing, which remounts). Ids that no
  // longer exist are ignored, so the count can never pass the number of lessons.
  let incSaved = [];
  try { const v = JSON.parse(localStorage.getItem("incubator_progress") || "{}"); if (Array.isArray(v?.completed)) incSaved = v.completed; } catch(e) {}
  const incDone = INCUBATOR_LESSONS.filter(l=>incSaved.includes(l.id)).length;
  const incNext = INCUBATOR_LESSONS.find(l=>!incSaved.includes(l.id));
  const courseStarted = passedCount>0;
  const started = courseStarted || incDone>0;
  // Where "Continue" goes: the next class once a class is passed, else the next Incubator lesson,
  // else (Incubator finished, no class yet) class 1. Null only when every class is passed.
  const resume = !started ? null
    : (!courseStarted && incNext) ? {title:incNext.title, go:onIncubator}
    : nextLesson ? {title:nextLesson.title, go:()=>onContinueClass(nextLesson.id)}
    : null;
  const primaryStyle = {background:"var(--cta-grad)",border:"none",borderRadius:10,padding:"14px 24px",maxWidth:"100%",fontFamily:"'Anton',sans-serif",fontSize:16,fontWeight:700,lineHeight:1.4,color:"var(--on-cta)",letterSpacing:2,textTransform:"uppercase",cursor:"pointer",boxShadow:"0 0 28px rgba(255,122,24,0.45)"};
  const linkStyle = {display:"block",margin:"10px auto 0",minHeight:32,padding:"4px 8px",background:"none",border:"none",fontFamily:"var(--body)",fontSize:15,color:"#FF7A18",textDecoration:"underline",textUnderlineOffset:3,cursor:"pointer"};
  const [lookupAddr, setLookupAddr] = useState("");
  // The transcript lookup used to grey VIEW out under 32 characters and do nothing on Enter — a
  // silent no-op. Now a short address says why, on the field, and is announced (3.3.1).
  const [lookupErr, setLookupErr] = useState("");
  const lookup = () => {
    const a = lookupAddr.trim();
    if (a.length < 32) { setLookupErr("Enter a full Solana wallet address (32 to 44 characters)."); say("Enter a full Solana wallet address (32 to 44 characters).", { assertive: true }); return; }
    setLookupErr("");
    window.open("/transcript/"+encodeURIComponent(a),"_blank","noopener");
  };
  const sectionH = {fontWeight:400,margin:0};
  return(
    <div style={{textAlign:"center",padding:"0 20px 40px",maxWidth:COL,margin:"0 auto"}}>
      {/* School header (slim — the big brand hero lives on the homepage now) */}
      <div style={{position:"relative",display:"inline-block",marginTop:6,marginBottom:8}}>
        <div style={{position:"absolute",inset:-14,background:"rgba(255,122,24,.22)",borderRadius:"50%"}}/>
        <img src={LOGO_B64} alt="" style={{width:134,height:134,objectFit:"cover",borderRadius:"50%",border:"3px solid #FF7A18",position:"relative",zIndex:1,filter:"drop-shadow(0 0 16px rgba(255,122,24,0.55))"}}/>
      </div>
      <div style={{fontFamily:"'Anton',sans-serif",fontSize:13.5,letterSpacing:4,color:"#FF7A18",marginBottom:6}}>SCHOOL OF CRYPTO HARD KNOCKS</div>
      <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:42,fontWeight:400,margin:"0 0 8px",color:"#FFB627",textTransform:"uppercase",letterSpacing:1,lineHeight:1}}>The School</H1>
      <p style={{color:"#9CA3AF",fontSize:15.5,lineHeight:1.6,margin:"0 auto 20px",maxWidth:420,fontStyle:"italic"}}>"No participation trophies. No hand-holding. Just hard knocks."</p>

      {/* Primary CTA. A first-time visitor is sent to the Incubator (plain words first; class 1 of
          the course opens on liquidity pools); a returning learner gets their next lesson. Every
          count is DERIVED from the lesson arrays, never typed. */}
      {!started ? (<>
        <button type="button" onClick={onIncubator} style={primaryStyle}>{`New to crypto? Start here: ${INCUBATOR_LESSONS.length} short lessons`}</button>
        <button type="button" onClick={onStart} style={linkStyle}>{`Already have a wallet? Take the ${LESSONS.length}-class course`}</button>
      </>) : resume ? (<>
        <button type="button" onClick={resume.go} style={primaryStyle}><Deco>📚 </Deco><span>Continue:</span> <span>{resume.title}</span></button>
        <button type="button" onClick={onStart} style={linkStyle}>{`See all ${LESSONS.length} classes`}</button>
      </>) : (
        <button type="button" onClick={onStart} style={primaryStyle}>{`See all ${LESSONS.length} classes`}</button>
      )}
      {incDone>0 && (
        <div style={{background:"rgba(91,141,214,0.08)",border:"1px solid rgba(91,141,214,0.4)",borderRadius:10,padding:"12px 16px",marginTop:14,textAlign:"left"}}>
          <div style={{display:"flex",justifyContent:"space-between",gap:10,flexWrap:"wrap",fontFamily:"var(--body)",fontSize:15,color:"#D1D5DB",marginBottom:8}}><span>Incubator lessons done</span><span>{`${incDone} / ${INCUBATOR_LESSONS.length}`}</span></div>
          <div {...progressProps(incDone, INCUBATOR_LESSONS.length, "Incubator progress")} style={{height:6,background:"rgba(91,141,214,0.22)",borderRadius:3,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.round((incDone/INCUBATOR_LESSONS.length)*100)}%`,background:"#7FA7E3",borderRadius:3}}/></div>
          {/* The primary button already continues the Incubator until a class is passed. */}
          {courseStarted && incNext && (
            <button type="button" onClick={onIncubator} style={{marginTop:10,minHeight:32,background:"rgba(91,141,214,0.14)",border:"1px solid rgba(91,141,214,0.6)",borderRadius:8,padding:"6px 14px",fontFamily:"'Anton',sans-serif",fontSize:13.5,letterSpacing:1,color:"#7FA7E3",cursor:"pointer"}}>Continue the Incubator</button>
          )}
        </div>
      )}
      <p style={{marginTop:12,fontSize:13.5,color:"var(--muted)",fontFamily:"'Anton',sans-serif",letterSpacing:2}}>{LESSONS.length} CLASSES • {QUIZ_QUESTION_COUNT} EXAMS • NO EXTRA CREDIT</p>
      {!STORE && (<a href="/classroom" style={{display:"inline-block",marginTop:2,fontFamily:"'Anton',sans-serif",fontSize:13.5,letterSpacing:1,color:"#FF7A18",textDecoration:"underline",textUnderlineOffset:3}}>🎓 Prefer a live teacher? Take it in the Classroom →</a>)}
      {STORE && (
        <button type="button" onClick={onStartHere} style={{width:"100%",boxSizing:"border-box",marginTop:14,background:"rgba(255,182,39,0.10)",border:"2px solid rgba(255,182,39,0.5)",borderRadius:12,padding:"14px 16px",display:"flex",alignItems:"center",gap:12,cursor:"pointer",textAlign:"left",boxShadow:"0 0 22px rgba(255,182,39,0.12)"}}>
          <img src={LOGO_B64} alt="" style={{width:40,height:40,borderRadius:"50%",objectFit:"cover",border:"2px solid #FFB627",flexShrink:0}}/>
          <span style={{flex:1}}>
            <span style={{display:"block",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:"#FFB627",letterSpacing:1}}>🐔 ASK CLUCK — YOUR AI TUTOR</span>
            <span style={{display:"block",fontFamily:"var(--body)",fontSize:13.5,color:"#D1D5DB",lineHeight:1.5}}>Not sure where to start? Ask anything about crypto, or let the concierge point you to the right lesson.</span>
          </span>
          <span aria-hidden="true" style={{color:"#FFB627",fontSize:18}}>›</span>
        </button>
      )}

      {/* YOUR PROGRESS — transcript, rank and certificate appear once a first class is passed; a
          first-time visitor sees only where to start. */}
      {courseStarted && (<>
      <div style={{background:"rgba(255,122,24,0.06)",border:"1px solid rgba(255,122,24,0.18)",borderRadius:10,padding:"14px 16px",marginTop:18,marginBottom:12,textAlign:"left"}}>
        <h2 style={{...sectionH,fontSize:13.5,color:"#9CA3AF",fontFamily:"'Anton',sans-serif",letterSpacing:1,marginBottom:6}}>📋 YOUR TRANSCRIPT</h2>
        <p style={{margin:"0 0 6px",fontFamily:"var(--body)",fontSize:15,color:"#D1D5DB"}}><span>{`${passedCount} / ${LESSONS.length}`}</span> <span>classes passed</span></p>
        <div {...progressProps(passedCount, LESSONS.length, "Course progress")} style={{height:6,background:"rgba(255,122,24,0.18)",borderRadius:3,overflow:"hidden"}}><div style={{height:"100%",width:`${pct}%`,background:"#FF7A18",borderRadius:3}}/></div>
      </div>
      {/* Rank */}
      <div style={{background:"rgba(255,122,24,0.08)",border:"1px solid rgba(255,122,24,0.3)",borderRadius:10,padding:"12px 16px",marginBottom:12}}>
        <h2 style={{...sectionH,fontFamily:"'Anton',sans-serif",fontSize:12.5,letterSpacing:3,color:"#FF7A18",marginBottom:8}}>CURRENT RANK</h2>
        {allDone ? (
          <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:10,flexWrap:"wrap"}}>
            <Belt belt={LESSONS[LESSONS.length-1].belt}/>
            <span style={{fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:"#FFB627",letterSpacing:1}}>🏆 SCHOOL COMPLETE</span>
            {/* THE WAY BACK TO THE DIPLOMA. setScreen("complete") fires in exactly one place —
                the frame the LAST lesson is newly passed — and "complete" is not in the SCREENS
                whitelist that a reload restores from. So a learner who finished all 12 classes and
                then refreshed, closed the tab, or simply came back later could never reach the
                claim form again: replaying a finished lesson does not re-trigger it (that path is
                gated on !completed.includes(id)), and the only other route out was "REPEAT THE
                YEAR", which wipes all 12. They had done everything right and could not be
                graduated. This button is the fix, and it is derived from `completed` rather than
                from a one-shot transition, so it survives any reload. */}
            <button type="button" onClick={onClaim} style={{fontFamily:"'Anton',sans-serif",fontSize:13,letterSpacing:1.5,
              background:"linear-gradient(90deg,#FF7A18,#FFB627)",color:"#1a1200",border:"none",
              borderRadius:8,padding:"8px 16px",cursor:"pointer"}}>🎓 CLAIM YOUR DIPLOMA</button>
          </div>
        ) : currentBelt ? (
          <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:10,flexWrap:"wrap"}}>
            <Belt belt={currentBelt}/>
            <span style={{fontFamily:"'Anton',sans-serif",fontSize:13.5,color:"#9CA3AF",letterSpacing:1}}>→ 1 lesson to</span>
            <Belt belt={nextLesson.belt} small/>
          </div>
        ) : (
          <div style={{textAlign:"center"}}>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:13.5,fontWeight:700,color:"#F9FAFB",letterSpacing:1,marginBottom:4}}>UNRANKED</div>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:13,color:"#9CA3AF",letterSpacing:1}}>Pass {nextLesson.title} to earn <Belt belt={nextLesson.belt} small/></div>
          </div>
        )}
      </div>

      {/* GRADUATE PERKS — the CLKN airdrop reward was retired 2026-08-27 (owner): on-chain
          reconciliation caught sybil farming (one operator claiming from multiple fresh wallets),
          and paying fake wallets dilutes real holders. State it plainly rather than deleting
          silently — honesty is the brand. Don't re-add a token reward without the owner asking. */}
      <div style={{background:"rgba(255,182,39,0.12)",border:"1px solid rgba(255,182,39,0.45)",borderRadius:12,padding:"16px 18px",marginBottom:14,textAlign:"left",boxShadow:"0 0 22px rgba(255,182,39,0.12)"}}>
        <h2 style={{...sectionH,fontFamily:"'Anton',sans-serif",fontSize:15.5,letterSpacing:1,color:"#FFB627",marginBottom:6}}>{STORE ? "🎓 CERTIFICATE OF COMPLETION" : "🎓 GRADUATE NFT + TRANSCRIPT"}</h2>
        {STORE ? (
        <p style={{fontFamily:"var(--body)",fontSize:15,color:"#D1D5DB",lineHeight:1.6,margin:0}}>
          Finish all {LESSONS.length} classes to earn a <b style={{color:"#FFB627"}}>certificate of completion</b> with a verification code — free, no wallet, no sign-up, nothing to buy.
        </p>
        ) : (<>
        <p style={{fontFamily:"var(--body)",fontSize:15,color:"#D1D5DB",lineHeight:1.6,margin:"0 0 11px"}}>
          Finish all {LESSONS.length} classes to mint an <b style={{color:"#FFB627"}}>on-chain graduation NFT</b> and a permanent, shareable transcript — free, minted to any Solana address you drop.
        </p>
        <p style={{fontFamily:"var(--body)",fontSize:13,color:"#9CA3AF",lineHeight:1.6,margin:0}}>
          The CLKN airdrop reward was taken down due to farming efforts — fake wallets were claiming it, and paying them would dilute real holders. The education stays free for everyone.
        </p>
        </>)}
      </div>
      </>)}

      {/* Colosseum W9 part 2: the front door to the Hub demo for existing learners — see
          HubDemoDoor's own comment above. Sits on the landing so it reaches everyone, not
          only learners who finish a lesson. */}
      <div style={{marginTop:14}}><HubDemoDoor/></div>

      {/* Incubator — beginners. A first-time visitor already has it as the primary button and anyone
          who has started it has the progress card above. */}
      {courseStarted && incDone===0 && (<>
      <button type="button" onClick={onIncubator} aria-describedby="incubator-sub" style={{width:"100%",boxSizing:"border-box",background:"rgba(255,122,24,0.08)",border:"2px solid rgba(255,122,24,0.4)",borderRadius:10,padding:"14px",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:"#FF7A18",letterSpacing:2,cursor:"pointer",marginBottom:4}}>
        🥚 CLKN INCUBATOR — NEW? START HERE
      </button>
      <p id="incubator-sub" style={{marginTop:2,fontSize:13,color:"var(--muted)",fontFamily:"'Anton',sans-serif",letterSpacing:1}}>{INCUBATOR_LESSONS.length} BEGINNER LESSONS · WALLETS, TOKENS &amp; SAFETY</p>
      </>)}

      {!STORE && (<>
      {/* Transcript lookup — a separate tool for checking someone's credential (an employer, or a
          graduate on a new phone), so it does not depend on this browser's own progress. */}
      <div style={{marginTop:22,paddingTop:18,borderTop:"1px solid rgba(255,122,24,0.09)"}}>
        <h2 style={{...sectionH,fontFamily:"'Anton',sans-serif",fontSize:12.5,color:"var(--muted)",letterSpacing:3,marginBottom:10}}>🎓 LOOK UP ANY TRANSCRIPT</h2>
        <p style={{margin:"0 auto 10px",maxWidth:440,fontFamily:"var(--body)",fontSize:13.5,color:"#D1D5DB",lineHeight:1.6}}>Checking someone's credential? Enter their wallet address.</p>
        <div style={{maxWidth:440,margin:"0 auto",textAlign:"left"}}>
          <label htmlFor="transcript-lookup" style={{display:"block",fontFamily:"var(--body)",fontSize:13.5,fontWeight:600,color:"var(--sub)",marginBottom:6}}>Wallet address</label>
          <div style={{display:"flex",gap:6}}>
            <input id="transcript-lookup" value={lookupAddr} onChange={e=>{setLookupAddr(e.target.value); if(lookupErr) setLookupErr("");}} onKeyDown={e=>{ if(e.key==="Enter") lookup(); }} placeholder="🎓 Look up a transcript by wallet address…" autoComplete="off" spellCheck={false}
              aria-invalid={lookupErr?"true":undefined} aria-describedby={lookupErr?"transcript-lookup-error":undefined}
              style={{flex:1,minWidth:0,background:"rgba(255,122,24,0.07)",border:"1px solid var(--field-border)",borderRadius:8,padding:"9px 12px",color:"#F9FAFB",fontFamily:"monospace",fontSize:13}}/>
            <button type="button" onClick={lookup} style={{background:"rgba(16,185,129,0.18)",border:"1px solid rgba(16,185,129,0.5)",borderRadius:8,padding:"9px 14px",fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:700,color:"#6EE7B7",letterSpacing:1,cursor:"pointer"}}>VIEW<Sr> (opens in a new tab)</Sr></button>
          </div>
          <div id="transcript-lookup-error" className="ck-field-error">{lookupErr}</div>
        </div>
      </div>
      </>)}
    </div>
  );
}

function Select({onSelect,completed}){
  return(
    <div style={{padding:"0 16px 40px",maxWidth:COL,margin:"0 auto"}}>
      <div style={{textAlign:"center",marginBottom:16}}>
        <img src={LOGO_B64} alt="" style={{width:72,height:72,objectFit:"cover",borderRadius:"50%",border:"2px solid #FF7A18",filter:"drop-shadow(0 0 12px rgba(255,122,24,0.5))",marginBottom:8}}/>
        <div style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,letterSpacing:4,color:"#FF7A18",marginBottom:4}}>PICK YOUR POISON</div>
        <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:28,fontWeight:400,color:"#FFB627",margin:0,letterSpacing:1}}>The Schoolyard</H1>
      </div>
      <div style={{background:"#1d110a",border:"1px solid rgba(255,122,24,0.28)",borderRadius:14,padding:"13px 16px",marginBottom:18,boxShadow:"0 8px 24px rgba(0,0,0,.4)"}}>
        <div style={{display:"flex",justifyContent:"space-between",fontFamily:"'Anton',sans-serif",fontSize:13,letterSpacing:1,color:"#C9A892",marginBottom:8}}><span>📋 YOUR PROGRESS</span><span>{completed.length}/{LESSONS.length} CLASSES PASSED</span></div>
        <div {...progressProps(completed.length, LESSONS.length, "Course progress")} style={{height:6,background:"rgba(255,122,24,0.12)",borderRadius:3,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.round((completed.length/LESSONS.length)*100)}%`,background:"#FF7A18",borderRadius:3}}/></div>
      </div>
      <ol aria-label="Classes" style={{display:"flex",flexDirection:"column",gap:10,margin:0,padding:0,listStyle:"none"}}>
        {LESSONS.map((l,i)=>{
          const done=completed.includes(l.id);
          // Full-prefix check, not just the immediately preceding lesson — a #lesson=<id> deep
          // link (Project Hub) can open and pass a lesson out of order without unlocking the
          // ones before it (P2-105).
          const locked=i>0&&!LESSONS.slice(0,i).every(pl=>completed.includes(pl.id));
          // A locked class used to be a silent no-op at half opacity (its text fell to ~2.5:1).
          // Now it stays readable, says LOCKED in words, is aria-disabled, and a press explains why.
          return(
            <li key={l.id}>
            <button type="button" aria-disabled={locked?"true":undefined} onClick={()=>{ if(locked) say("Locked. Pass the class before it first."); else onSelect(l.id); }} style={{width:"100%",background:locked?"#140b06":"#1d110a",border:`1px ${locked?"dashed":"solid"} ${done?l.color:locked?"rgba(255,255,255,0.28)":"rgba(255,122,24,0.4)"}`,borderRadius:14,padding:"15px 18px",cursor:locked?"not-allowed":"pointer",textAlign:"left",display:"flex",alignItems:"center",gap:14,boxShadow:done?`0 0 16px ${l.glow}`:"0 6px 18px rgba(0,0,0,.35)"}}>
              <span aria-hidden="true" style={{fontSize:24,minWidth:36,textAlign:"center",filter:locked?"grayscale(1)":"none"}}>{done?"✅":locked?"🔒":l.icon}</span>
              <span style={{display:"block",flex:1}}>
                <span style={{display:"flex",alignItems:"center",gap:8,marginBottom:3,flexWrap:"wrap"}}>
                  <span style={{fontFamily:"'Anton',sans-serif",fontSize:15,color:locked?"#C9A892":"#FFEFE0",fontWeight:600}}><span style={{color:locked?"#C9A892":"#FF7A18"}}>{i+1}.</span> {l.title}</span>
                  <Belt belt={l.belt} small/>
                  {done&&<Sr>Passed</Sr>}
                </span>
                <span style={{display:"block",fontSize:13,color:locked?"var(--muted)":"#A88A73",fontStyle:"italic"}}>"{l.quote.split("…")[0]}…"</span>
              </span>
              {locked
                ? <><span aria-hidden="true" style={{fontFamily:"'Anton',sans-serif",fontSize:12,letterSpacing:1.5,color:"var(--muted)"}}>LOCKED</span><Sr>Locked. Pass the class before it first.</Sr></>
                : <span aria-hidden="true" style={{color:l.color,fontSize:16}}>→</span>}
            </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Lesson({lesson:l,onComplete,onBack,hubFrom}){
  const [phase,setPhase]=useState("intro");
  const [qi,setQi]=useState(0);
  const [sel,setSel]=useState(null);
  const [answers,setAnswers]=useState([]);
  const [finalScore,setFinalScore]=useState(0);
  const [showExp,setShowExp]=useState(false);
  const [sessionId,setSessionId]=useState(0);
  const shuffledQuestions = useMemo(() => l.questions.map(shuffleOptions), [l.id, sessionId]);
  const q=shuffledQuestions[qi];
  useEffect(()=>{stopRead();},[phase,qi,l.id]);
  function pick(i){if(sel!==null)return;setSel(i);setShowExp(true);}
  function next(){
    const a=[...answers,sel===q.correct];
    setAnswers(a);
    if(qi+1<shuffledQuestions.length){setQi(qi+1);setSel(null);setShowExp(false);}
    else{setFinalScore(a.filter(Boolean).length);setPhase("result");}
  }
  function retry(){setSessionId(s=>s+1);setPhase("intro");setQi(0);setSel(null);setAnswers([]);setFinalScore(0);setShowExp(false);}

  // Quiz auto-scroll refs — see "quiz auto-scroll" near the top of this file.
  const quizHeadRef=useRef(null);
  const explainRef=useRef(null);
  const nextBtnRef=useRef(null);
  const resultRef=useRef(null);
  // Focus targets (2.4.3): question heading → verdict after answering → report-card heading.
  const questionRef=useRef(null);
  const verdictRef=useRef(null);
  const resultHeadRef=useRef(null);
  useQuizFocus(sel, qi, verdictRef, questionRef, phase==="quiz");

  useEffect(() => {
    if (phase !== "quiz" || sel === null) return;
    let raf1 = requestAnimationFrame(() => {
      raf1 = requestAnimationFrame(() => {
        if (!explainRef.current || !nextBtnRef.current) return;
        revealQuizResult({ scrollEl: window, resultEl: explainRef.current, actionEl: nextBtnRef.current, topClearY: quizTopClearY(), bottomClearY: window.innerHeight });
      });
    });
    return () => cancelAnimationFrame(raf1);
  }, [phase, sel]);

  useEffect(() => {
    if (phase !== "quiz" || sel !== null) return;
    let raf1 = requestAnimationFrame(() => {
      raf1 = requestAnimationFrame(() => {
        if (!quizHeadRef.current) return;
        revealUnderClear({ scrollEl: window, el: quizHeadRef.current, topClearY: quizTopClearY() });
      });
    });
    return () => cancelAnimationFrame(raf1);
  }, [phase, qi, l.id, sessionId]);

  useEffect(() => {
    if (phase !== "result") return;
    let raf1 = requestAnimationFrame(() => {
      raf1 = requestAnimationFrame(() => {
        if (!resultRef.current) return;
        revealUnderClear({ scrollEl: window, el: resultRef.current, topClearY: quizTopClearY() });
        focusNoScroll(resultHeadRef.current);
      });
    });
    return () => cancelAnimationFrame(raf1);
  }, [phase]);

  const score=phase==="result"?finalScore:answers.filter(Boolean).length;
  // Proportional pass mark (P2-108): a flat "score>=2" let a 7-question exam pass at ~29% while
  // a 5-question one needed 40%. ~67% (2 of 3) either way now — ceil() so a shorter quiz never
  // needs fewer than the 2-of-3 baseline, and a longer one needs the same bar or a hair stricter.
  const passed=score>=Math.ceil(l.questions.length*2/3);
  // A pass means the next visit opens this lesson at the top, not on its exam step.
  useEffect(()=>{ if(phase==="result"&&passed) clearStep("fundamentals:"+l.id); },[phase,passed,l.id]);

  // Lesson stepper (owner 2026-09-25: "Yes all of website"): the opening — belt, title, quote and
  // the intro, which IS the explanation — then the terms, which carry the exam button. See
  // src/shared/WebLessonStepper.jsx. A pass clears the remembered step (effect above).
  if(phase==="intro") return(
    <div style={{padding:"0 16px 40px",maxWidth:READ,margin:"0 auto"}}>
      <button type="button" onClick={onBack} style={{background:"none",border:"none",color:"var(--muted)",cursor:"pointer",fontFamily:"'Anton',sans-serif",fontSize:13,letterSpacing:2,marginBottom:18,padding:"4px 0",minHeight:32}}>← BACK</button>
      <WebLessonStepper
        key={"fundamentals:"+l.id}
        storeKey={"fundamentals:"+l.id}
        color={l.color}
        onStepChange={stopRead}
        hiddenTitle={<H1 className="ck-sr-only">{l.title}</H1>}
        steps={[
          {label:"", node:(<>
            <div style={{textAlign:"center",marginBottom:20}}>
              <div aria-hidden="true" style={{fontSize:40,marginBottom:6}}>{l.icon}</div>
              <Belt belt={l.belt}/>
              <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:28,fontWeight:400,color:"#F9FAFB",margin:"8px 0 4px"}}>{l.title}</H1>
              <p style={{fontFamily:"Georgia,serif",fontStyle:"italic",color:l.color,fontSize:15.5,margin:0,lineHeight:1.5}}>"{l.quote}"</p>
            </div>
            <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.16)",borderRadius:10,padding:16}}>
              <p style={{color:"#D1D5DB",fontSize:15.5,lineHeight:1.7,margin:0}}>{l.intro}</p>
            </div>
          </>)},
          {label:"The terms that matter", node:(
            <dl style={{display:"flex",flexDirection:"column",gap:8,margin:0}}>
              {l.concepts.map((c,i)=>(
                <div key={i} style={{background:"rgba(255,122,24,0.04)",borderLeft:`3px solid ${l.color}`,borderRadius:8,padding:"10px 14px"}}>
                  <dt style={{fontFamily:"'Anton',sans-serif",fontSize:13,color:l.color,letterSpacing:1,marginBottom:3}}>{c.term}</dt>
                  <dd style={{fontSize:13.5,color:"#9CA3AF",lineHeight:1.5,margin:0}}>{c.def}</dd>
                </div>
              ))}
            </dl>
          )},
        ]}
        finish={
          <button type="button" onClick={()=>{trackId("quiz_start",l.id);setPhase("quiz");}} style={{width:"100%",height:"100%",background:l.color,border:"none",borderRadius:10,padding:"14px",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:onColor(l.color),letterSpacing:3,cursor:"pointer",boxShadow:`0 0 20px ${l.glow}`}}>
            📝 TAKE THE EXAM
          </button>
        }
      />
    </div>
  );

  if(phase==="quiz") return(
    <div style={{padding:"0 16px 40px",maxWidth:READ,margin:"0 auto"}}>
      <div style={{marginBottom:20}} ref={quizHeadRef}>
        <div data-read-skip="1" style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",gap:10,fontFamily:"'Anton',sans-serif",letterSpacing:1,marginBottom:5}}>
          <H1 style={{margin:0,font:"inherit",color:l.color,fontSize:15,fontWeight:700,letterSpacing:1.5}}>{l.title.toUpperCase()}</H1><span style={{color:l.color,fontSize:13.5,fontWeight:700,whiteSpace:"nowrap"}}>QUESTION {qi+1} OF {shuffledQuestions.length} • {answers.filter(Boolean).length + (sel!==null && sel===q.correct ? 1 : 0)}/{shuffledQuestions.length} CORRECT</span>
        </div>
        <div {...progressProps(qi, l.questions.length, "Exam progress")} style={{height:4,background:"rgba(255,122,24,0.18)",borderRadius:2}}>
          <div style={{height:"100%",width:`${(qi/l.questions.length)*100}%`,background:l.color,borderRadius:2}}/>
        </div>
      </div>
      <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.18)",borderRadius:12,padding:20,marginBottom:14}}>
        <div data-read-skip="1" style={{fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:l.color,letterSpacing:2,marginBottom:8}}>QUESTION {qi+1}</div>
        <h2 id={"q-"+l.id+"-"+qi} ref={questionRef} tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:18,fontWeight:400,color:"#F9FAFB",margin:0,lineHeight:1.4}}>{q.q}</h2>
      </div>
      <QuizOptions labelledBy={"q-"+l.id+"-"+qi} options={q.options} correct={q.correct} sel={sel} onPick={pick} letter
        style={{display:"flex",flexDirection:"column",gap:8,marginBottom:16}}
        letterStyle={()=>({fontFamily:"'Anton',sans-serif",fontSize:13,color:"var(--muted)",minWidth:18})}
        optionStyle={(i,{answered,isRight,isMine})=>{
          let bg="rgba(255,122,24,0.05)",border="1px solid rgba(255,122,24,0.35)",color="#D1D5DB",ring=null;
          if(isRight){bg="rgba(16,185,129,0.15)";border="1px solid #10B981";ring="#10B981";color="#6EE7B7";}
          else if(isMine){bg="rgba(239,68,68,0.15)";border="1px solid #EF4444";ring="#EF4444";color="#FCA5A5";}
          return {background:bg,border,boxShadow:ring?`inset 0 0 0 1px ${ring}`:"none",borderRadius:10,padding:"12px 14px",color,cursor:answered?"default":"pointer",textAlign:"left",fontSize:15.5,display:"flex",flexWrap:"wrap",gap:10,alignItems:"center"};
        }}/>
      {showExp&&(<div ref={explainRef} data-quiz-explain="1">
        <div style={{background:sel===q.correct?"rgba(16,185,129,0.08)":"rgba(239,68,68,0.08)",border:`1px solid ${sel===q.correct?"#10B981":"#EF4444"}`,borderRadius:10,padding:14,marginBottom:12}}>
          <h3 ref={verdictRef} tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:1,color:sel===q.correct?"#34D399":"#F87171",margin:"0 0 5px"}}>{sel===q.correct?"✓ CORRECT  -  PROFESSOR NORRIS NOTES:":"✗ WRONG  -  PROFESSOR NORRIS CORRECTS YOU:"}</h3>
          {sel!==q.correct&&<Sr><span>Correct answer</span>: {String.fromCharCode(65+q.correct)}, {q.options[q.correct]}.</Sr>}
          <p style={{margin:0,color:"#D1D5DB",fontSize:15,lineHeight:1.6}}>{q.explanation}</p>
        </div>
        <AskCluck context={l.title} compact={true}/>
        <button type="button" ref={nextBtnRef} data-quiz-next="1" onClick={next} style={{width:"100%",background:l.color,border:"none",borderRadius:10,padding:"13px",fontFamily:"'Anton',sans-serif",fontSize:15.5,fontWeight:700,color:onColor(l.color),letterSpacing:2,cursor:"pointer",marginTop:8}}>
          {qi+1<l.questions.length?"NEXT QUESTION →":"SEE REPORT CARD →"}
        </button>
      </div>)}
    </div>
  );

  return(
    <div style={{padding:"0 16px 40px",maxWidth:READ,margin:"0 auto",textAlign:"center"}} ref={resultRef}>
      {/* The report card: the lesson's h1 (visually hidden — the verdict below is the headline),
          then the verdict as the heading that takes focus, then the score. */}
      <H1 className="ck-sr-only">{l.title}</H1>
      <div aria-hidden="true" style={{fontSize:56,marginBottom:12}}>{passed?"🏆":"💀"}</div>
      <h2 ref={resultHeadRef} tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:400,letterSpacing:4,color:passed?"#34D399":"#F87171",margin:"0 0 6px"}}>{passed?"CLASS PASSED":"DETENTION"}</h2>
      <p style={{fontFamily:"'Anton',sans-serif",fontSize:30,color:"#F9FAFB",margin:"0 0 8px"}}>{score}/{l.questions.length} Correct</p>
      <Belt belt={l.belt}/>
      <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.18)",borderRadius:12,padding:18,margin:"20px 0",textAlign:"left"}}>
        <h3 style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,fontWeight:400,letterSpacing:2,color:l.color,margin:"0 0 6px"}}>PROFESSOR NORRIS REMARKS:</h3>
        <p style={{fontFamily:"Georgia,serif",fontStyle:"italic",color:"#D1D5DB",fontSize:15,margin:0,lineHeight:1.6}}>
          {passed?`"${l.quote} Now you know why."`:`"This school has no participation trophies. Hit the books. Try again."`}
        </p>
      </div>
      <LessonLinks lesson={l}/>
      <HubBridge lesson={l} hubFrom={hubFrom}/>
      <ReceiptLessonBridge lesson={l}/>
      <RentLessonBridge lesson={l}/>
      <HubDemoDoor/>
      <div style={{display:"flex",gap:10}}>
        {!passed&&<button type="button" onClick={retry} style={{flex:1,background:"rgba(255,122,24,0.09)",border:"1px solid rgba(255,122,24,0.22)",borderRadius:10,padding:"13px",fontFamily:"'Anton',sans-serif",fontSize:15,color:"#D1D5DB",cursor:"pointer",letterSpacing:2}}>↩ RETAKE</button>}
        <button type="button" onClick={()=>onComplete(l.id,passed)} style={{flex:2,background:passed?"var(--cta-grad)":"rgba(239,68,68,0.2)",border:passed?"none":"1px solid rgba(248,113,113,0.5)",borderRadius:10,padding:"13px",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:"#fff",cursor:"pointer",letterSpacing:2,boxShadow:passed?`0 0 20px ${l.glow}`:"none"}}>
          {passed?"NEXT CLASS →":"BACK TO SCHOOLYARD"}
        </button>
      </div>
    </div>
  );
}

// The graduation screen. STORE: a certificate of completion with a verification code — the
// server checks the same progression ledger the wallet claim uses (lib/school-progress), issues
// one certificate per learner session, and never asks for a wallet. FULL: the wallet claim below.
function Complete(props){
  if (STORE) return <StoreCertificate onRestart={props.onRestart}/>;
  return <CompleteFull onRestart={props.onRestart}/>;
}
function StoreCertificate({onRestart}){
  const [cert, setCert] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [name, setName] = useState(()=>{ try { return localStorage.getItem("clkn_cert_name") || ""; } catch(e){ return ""; } });
  async function issue(){
    setBusy(true); setErr("");
    try {
      const res = await fetch(api("/api/claim/certificate"), { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ sid: sessionId(), coursework: readCoursework() }) });
      const d = await res.json().catch(()=>null);
      if (d && d.ok && d.certificate) { setCert(d.certificate); track("certificate_issued"); }
      else setErr((d && (d.detail || d.error)) || "The certificate could not be issued just now — try again in a moment.");
    } catch(e) { setErr("Network error — try again in a moment."); }
    setBusy(false);
  }
  useEffect(()=>{ issue(); },[]);
  const saveName=(v)=>{ setName(v); try { localStorage.setItem("clkn_cert_name", v); } catch(e){} };
  const share=async()=>{
    if(!cert) return;
    const text=`I completed the School of Crypto Hard Knocks — all ${LESSONS.length} classes. Certificate ${cert.id}: ${cert.verifyUrl}`;
    try { if (navigator.share) { await navigator.share({ title:"Certificate of Completion", text, url: cert.verifyUrl }); return; } } catch(e){}
    try { await navigator.clipboard.writeText(text); setErr("Copied to clipboard."); } catch(e){}
  };
  return(
    <div style={{maxWidth:COL,margin:"0 auto",padding:"0 18px 48px",textAlign:"center"}}>
      <div aria-hidden="true" style={{fontSize:44,marginBottom:6}}>🎓</div>
      <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:26,fontWeight:900,letterSpacing:1,margin:"0 0 6px",color:"#FFB627"}}>YOU GRADUATED</H1>
      <p style={{color:"#9CA3AF",fontSize:15,lineHeight:1.6,margin:"0 0 18px"}}>All {LESSONS.length} classes of the School of Crypto Hard Knocks. Free, no wallet, no sign-up — and nothing to buy.</p>
      <div style={{background:"rgba(212,175,55,0.08)",border:"1px solid rgba(212,175,55,0.35)",borderRadius:12,padding:18,marginBottom:14,textAlign:"left"}}>
        <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:400,letterSpacing:2,color:"#FFB627",margin:"0 0 8px"}}>CERTIFICATE OF COMPLETION</h2>
        <label htmlFor="cert-name" style={{display:"block",fontSize:12.5,color:"#9CA3AF",marginBottom:4}}>Name on the certificate (stays on this device — never sent anywhere)</label>
        <input id="cert-name" autoComplete="name" value={name} onChange={e=>saveName(e.target.value.slice(0,60))} placeholder="Your name (optional)" style={{width:"100%",background:"rgba(255,122,24,0.07)",border:"1px solid var(--field-border)",borderRadius:8,padding:"9px 12px",color:"#F9FAFB",fontSize:15,marginBottom:12}}/>
        {cert ? (
          <div style={{background:"#0f0a05",border:"1px solid rgba(255,182,39,0.35)",borderRadius:10,padding:"16px 14px"}}>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:3,color:"var(--muted)",marginBottom:6}}>CLUCK NORRIS · SCHOOL OF CRYPTO HARD KNOCKS</div>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:22,color:"#F9FAFB",marginBottom:4}}>{name.trim() || "A Hard Knocks graduate"}</div>
            <div style={{fontSize:14,color:"#D1D5DB",lineHeight:1.6}}>completed the {LESSONS.length}-class curriculum{cert.coursework && cert.coursework.lpLab ? ` and ${cert.coursework.lpLab} LP Lab lessons` : ""}.</div>
            <div style={{fontSize:12.5,color:"#9CA3AF",marginTop:8}}>Issued {new Date(cert.issuedAt).toLocaleDateString()} · Certificate ID <code style={{color:"#FFB627"}}>{cert.id}</code></div>
            <div style={{fontSize:12.5,color:"var(--muted)",marginTop:4,wordBreak:"break-all"}}>Verify: {cert.verifyUrl}</div>
          </div>
        ) : (
          <div role="status" style={{fontSize:14,color:"#9CA3AF"}}>{busy ? "Issuing your certificate…" : "Your certificate is not issued yet."}</div>
        )}
        <div role="status" aria-live="polite" style={{marginTop:err?10:0,fontSize:13,color:"#FCD34D",lineHeight:1.5}}>{err}</div>
        <div style={{display:"flex",gap:8,marginTop:12,flexWrap:"wrap"}}>
          {cert ? <button type="button" onClick={share} style={{flex:1,background:"var(--cta-grad)",border:"none",borderRadius:8,padding:"10px 14px",fontFamily:"'Anton',sans-serif",fontSize:14,color:"var(--on-cta)",letterSpacing:1,cursor:"pointer"}}>SHARE</button>
                : <button type="button" onClick={()=>{ if(!busy) issue(); }} aria-disabled={busy?"true":undefined} style={{flex:1,background:busy?"#3a3a3f":"var(--cta-grad)",border:"none",borderRadius:8,padding:"10px 14px",fontFamily:"'Anton',sans-serif",fontSize:14,color:busy?"#D1D5DB":"var(--on-cta)",letterSpacing:1,cursor:busy?"default":"pointer"}}>{busy?"ISSUING…":"TRY AGAIN"}</button>}
        </div>
      </div>
      <button type="button" onClick={onRestart} style={{width:"100%",background:"rgba(255,122,24,0.09)",border:"1px solid rgba(255,122,24,0.35)",borderRadius:10,padding:"13px",fontFamily:"'Anton',sans-serif",fontSize:15,color:"#D1D5DB",cursor:"pointer"}}>🔄 REPEAT THE YEAR</button>
    </div>
  );
}
function CompleteFull({onRestart}){
  const [wallet, setWallet] = useState("");
  const [claimed, setClaimed] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [isHolder, setIsHolder] = useState(false);
  const [holderBalance, setHolderBalance] = useState(0);
  const [slug, setSlug] = useState("");
  const [nft, setNft] = useState(null);
  const [claimError, setClaimError] = useState("");
  const walletRef = useRef(null);
  // An error is tied to the field (aria-invalid + aria-describedby), shown in words beside it, and
  // announced (3.3.1 / 4.1.3); the field takes focus so the learner can fix it straight away.
  const fail = (msg) => { setClaimError(msg); say(msg, { assertive: true }); focusNoScroll(walletRef.current); };
  // Success and the mint states are announced too — they appear far from the button pressed.
  const announced = useRef(false);

  async function claimSpot() {
    // Trim before both the check and the send. The client used to gate on raw length while
    // the server validates base58 — so an address pasted from mobile with a trailing space
    // or newline passed here and was rejected there.
    const addr = (wallet || "").trim();
    if (claiming) return;
    // The CLAIM button used to be disabled under 32 characters with no reason given.
    if (addr.length < 32) { fail(addr ? "That address is too short — a Solana wallet address is 32 to 44 characters." : "Enter your Solana wallet address first."); return; }
    setClaiming(true);
    setClaimError("");
    try {
      await flushTrackQueue();   // any lesson mark that never reached the ledger goes first
      const res = await fetch(api("/api/claim"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet: addr, source: "GRADUATION", coursework: readCoursework(), sid: sessionId() })
      });
      const data = await res.json().catch(() => ({}));
      // This used to setClaimed(true) unconditionally — and so did the catch. A 400, a 429,
      // or a redeploy mid-request showed "WALLET SUBMITTED — YOU'RE IN THE FLOCK" while
      // nothing had been recorded, with no error and no way to retry.
      if (!res.ok || !data.success) {
        fail(data.error || "Couldn't submit that — check the address and try again.");
        setClaiming(false);
        return;
      }
      track("claim_submit:graduation");
      // The mint was withheld because the server's ledger is short of this browser's own record
      // (a beacon that never landed). Re-send every lesson this device finished, live — the server
      // keeps the first sighting per lesson, so nothing genuine is rewritten — and the learner's
      // "try again" then has something to find.
      if (data.gate && /^(incomplete|no-progress|no-sid)$/.test(String(data.gate.code || ""))) {
        try {
          const done = JSON.parse(localStorage.getItem("clkn_completed") || "[]");
          if (Array.isArray(done)) done.forEach(id => trackId("lesson_complete", id));
        } catch(_) {}
      }
      setClaimed(true);
      setIsHolder(data.isHolder || false);
      setHolderBalance(data.balance || 0);
      setSlug(data.slug || "");
      setNft(data.nft || null);
      const n = data.nft || null;
      // The pending reason comes from the server (English); sayT translates the fixed part only.
      if (n && !n.ok && (n.reason || n.error)) sayT("Wallet submitted. Diploma mint pending", String(n.reason || n.error));
      else say(n && n.ok ? "Wallet submitted. Diploma minted to your wallet." : "Wallet submitted — you're in the flock.");
      // The form unmounts on success: focus the result heading, never <body>.
      requestAnimationFrame(() => focusNoScroll(document.getElementById("claim-result")));
    } catch(e) {
      fail("Network error — your progress is safe. Try again in a moment.");
    }
    setClaiming(false);
  }

  return(
    <div style={{padding:"0 16px 40px",maxWidth:COL,margin:"0 auto",textAlign:"center"}}>
      <div style={{position:"relative",display:"inline-block",marginBottom:12}}>
        <div aria-hidden="true" style={{position:"absolute",inset:-24,background:"rgba(255,122,24,.4)",borderRadius:"50%",animation:"pulse 2s infinite"}}/>
        <img src={LOGO_B64} alt="" style={{width:150,height:150,objectFit:"cover",borderRadius:"50%",border:"3px solid #FF7A18",position:"relative",zIndex:1,filter:"drop-shadow(0 0 30px rgba(255,122,24,0.8))"}}/>
      </div>
      <div style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,letterSpacing:6,color:"#FF7A18",marginBottom:6}}>GRADUATED. FEW MAKE IT.</div>
      <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:34,fontWeight:900,color:"#FFB627",margin:"0 0 6px"}}>HEADMASTER CERTIFIED</H1>
      <div aria-hidden="true" style={{fontSize:24,margin:"8px 0 16px"}}>🎓📜🏆</div>
      <div style={{background:"rgba(255,122,24,0.05)",border:"1px solid rgba(255,122,24,0.3)",borderRadius:12,padding:18,marginBottom:20,boxShadow:"0 0 28px rgba(255,122,24,0.2)"}}>
        <p style={{fontFamily:"Georgia,serif",fontStyle:"italic",color:"#FFB627",fontSize:16,margin:"0 0 10px",lineHeight:1.5}}>"You graduated from the Hard Knocks. Most dropped out. The blockchain remembers those who stayed."</p>
        <div style={{fontFamily:"'Anton',sans-serif",fontSize:12.5,color:"#FF7A18",letterSpacing:2}}> -  PROFESSOR NORRIS</div>
      </div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginBottom:20}}>
        {[[String(LESSONS.length),"CLASSES"],[String(QUIZ_QUESTION_COUNT),"EXAMS"],[String(LP_LESSONS_COUNT),"LP LAB LESSONS"]].map(([n,lb])=>(
          <div key={lb} style={{background:"rgba(255,122,24,0.06)",borderRadius:10,padding:"10px 6px",border:"1px solid rgba(255,122,24,0.16)"}}>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:22,color:"#FFB627"}}>{n}</div>
            <div style={{fontFamily:"'Anton',sans-serif",fontSize:11,letterSpacing:2,color:"var(--muted)"}}>{lb}</div>
          </div>
        ))}
      </div>

      {/* Wallet claim section */}
      <div style={{background:"rgba(212,175,55,0.08)",border:"1px solid rgba(212,175,55,0.3)",borderRadius:12,padding:18,marginBottom:16,textAlign:"left"}}>
        <div style={{textAlign:"center",marginBottom:12}}>
          <div aria-hidden="true" style={{fontSize:28,marginBottom:6}}>🏆</div>
          <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:"#FFB627",letterSpacing:2,margin:"0 0 4px"}}>YOU EARNED YOUR SPOT IN THE FLOCK</h2>
          <p style={{fontFamily:"'Anton',sans-serif",fontSize:13,color:"#9CA3AF",margin:0,lineHeight:1.6}}>
            Completing all {LESSONS.length} lessons is no small feat. Submit your Solana wallet to mint your on-chain graduation NFT and permanent transcript.
          </p>
        </div>
        {!claimed ? (
          <>
            <label htmlFor="claim-wallet" style={{display:"block",fontFamily:"var(--body)",fontSize:13.5,fontWeight:600,color:"var(--sub)",marginBottom:6}}>Your Solana wallet address</label>
            <input
              ref={walletRef}
              id="claim-wallet"
              value={wallet}
              onChange={e=>{setWallet(e.target.value); if(claimError) setClaimError("");}}
              onKeyDown={e=>{ if(e.key==="Enter") claimSpot(); }}
              placeholder="Your Solana wallet address..."
              autoComplete="off" spellCheck={false}
              aria-invalid={claimError?"true":undefined}
              aria-describedby={claimError?"claim-wallet-error":undefined}
              style={{width:"100%",background:"rgba(255,122,24,0.07)",border:"1px solid var(--field-border)",borderRadius:8,padding:"10px 12px",color:"#F9FAFB",fontFamily:"monospace",fontSize:13,marginBottom:claimError?0:10,boxSizing:"border-box"}}
            />
            <div id="claim-wallet-error" className="ck-field-error" style={{marginBottom:claimError?10:0}}>{claimError}</div>
            {/* Never disabled: a short address now gets a reason instead of a dead button.
                Busy = aria-disabled so focus stays on it while the claim is in flight. */}
            <button type="button" onClick={claimSpot} aria-disabled={claiming?"true":undefined} style={{width:"100%",background:wallet.trim().length>=32&&!claiming?"#FFB627":"#3a3a3f",border:"none",borderRadius:8,padding:"12px",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:wallet.trim().length>=32&&!claiming?"#1a0f08":"#D1D5DB",letterSpacing:2,cursor:claiming?"default":"pointer"}}>
              {claiming ? "SUBMITTING..." : "🏆 CLAIM YOUR SPOT"}
            </button>
          </>
        ) : (
          <div style={{textAlign:"center",padding:"8px 0"}}>
            {isHolder ? (
              <div>
                <div aria-hidden="true" style={{fontSize:36,marginBottom:8}}>🐔🔥</div>
                <h3 id="claim-result" tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:900,color:"#FFB627",letterSpacing:2,margin:"0 0 6px"}}>YOU'RE ALREADY IN THE FLOCK!</h3>
                <div style={{fontFamily:"'Anton',sans-serif",fontSize:13.5,color:"#FFB627",marginBottom:8}}>HOLDING {parseInt(holderBalance).toLocaleString()} CLKN</div>
                <p style={{fontSize:13.5,color:"#9CA3AF",lineHeight:1.7,margin:0}}>Cluck Norris sees you. You finished the whole curriculum AND you hold CLKN. The flock appreciates you. 🙏</p>
              </div>
            ) : (
              <div>
                <div aria-hidden="true" style={{fontSize:28,marginBottom:6}}>✅</div>
                <h3 id="claim-result" tabIndex={-1} style={{fontFamily:"'Anton',sans-serif",fontSize:13.5,fontWeight:400,color:"#34D399",letterSpacing:2,margin:"0 0 6px"}}>WALLET SUBMITTED — YOU'RE IN THE FLOCK</h3>
                <p style={{fontSize:13,color:"var(--muted)",lineHeight:1.7,margin:0}}>
                  You finished the Hard Knocks but don't hold CLKN yet. Pick some up and become a full member of the flock. 🐔
                </p>
                <div style={{display:"flex",gap:8,marginTop:10,justifyContent:"center"}}>
                  <a href={JUPITER_TRADE_LINK} target="_blank" rel="noreferrer" style={{background:"rgba(74,222,128,0.1)",border:"1px solid rgba(74,222,128,0.3)",borderRadius:8,padding:"6px 12px",textDecoration:"none",fontFamily:"'Anton',sans-serif",fontSize:12.5,color:"#4ADE80",letterSpacing:1}}>⚡ JUPITER<Sr> (opens in a new tab)</Sr></a>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {claimed && nft && nft.ok && (
        <div style={{background:"rgba(16,185,129,0.08)",border:"1px solid rgba(16,185,129,0.45)",borderRadius:10,padding:"14px",marginBottom:12,textAlign:"center",boxShadow:"0 0 24px rgba(16,185,129,0.18)"}}>
          <div aria-hidden="true" style={{fontSize:26,marginBottom:4}}>🎓⛓️</div>
          <div style={{fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:900,color:"#6EE7B7",letterSpacing:1,marginBottom:5}}>DIPLOMA MINTED TO YOUR WALLET</div>
          <p style={{fontSize:13,color:"#9CA3AF",lineHeight:1.65,margin:0}}>Your graduation diploma is now an on-chain NFT in your Solana wallet — permanent, verifiable, yours. Open Phantom or Solflare to see it. Earned, not bought. 🐔</p>
        </div>
      )}

      {/* Mint deferred (progress gate, daily budget, or a mint hiccup) — the claim itself
          succeeded and the transcript is saved; a retry re-runs just the mint. Was silent
          before, which read as "no NFT for you" with no explanation. */}
      {claimed && nft && !nft.ok && (nft.reason || nft.error) && (
        <div style={{background:"rgba(255,182,39,0.07)",border:"1px solid rgba(255,182,39,0.35)",borderRadius:10,padding:"14px",marginBottom:12,textAlign:"center"}}>
          <div aria-hidden="true" style={{fontSize:24,marginBottom:4}}>⏳</div>
          <div style={{fontFamily:"'Anton',sans-serif",fontSize:14,fontWeight:900,color:"#FFB627",letterSpacing:1,marginBottom:5}}>DIPLOMA MINT PENDING</div>
          <p style={{fontSize:12.5,color:"#9CA3AF",lineHeight:1.65,margin:"0 0 10px"}}>{nft.reason || nft.error}</p>
          <button type="button" onClick={claimSpot} aria-disabled={claiming?"true":undefined} style={{background:"rgba(255,182,39,0.12)",border:"1px solid rgba(255,182,39,0.4)",borderRadius:8,padding:"8px 16px",fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:700,color:"#FFB627",letterSpacing:1,cursor:claiming?"default":"pointer"}}>
            {claiming ? "RETRYING..." : "↻ TRY THE MINT AGAIN"}
          </button>
        </div>
      )}

      {claimed && slug && (
        <a href={`/transcript/${slug}`} target="_blank" rel="noreferrer" style={{display:"block",textDecoration:"none",background:"rgba(212,175,55,0.1)",border:"1px solid rgba(212,175,55,0.4)",borderRadius:10,padding:"12px",marginBottom:16,textAlign:"center",fontFamily:"'Anton',sans-serif",fontSize:13.5,fontWeight:700,color:"#FFB627",letterSpacing:2}}>
          🎓 VIEW YOUR PERMANENT TRANSCRIPT →<Sr> (opens in a new tab)</Sr>
        </a>
      )}

      <div style={{display:"flex",gap:10,marginBottom:16}}>
        <a href={JUPITER_TRADE_LINK} target="_blank" rel="noreferrer" style={{flex:1,background:"var(--cta-grad)",borderRadius:10,padding:"13px",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:"var(--on-cta)",letterSpacing:2,textDecoration:"none",textAlign:"center",boxShadow:"0 0 20px rgba(255,122,24,0.4)"}}>
          🔥 TRADE CLKN<Sr> (opens in a new tab)</Sr>
        </a>
        <button type="button" onClick={onRestart} style={{flex:1,background:"rgba(255,122,24,0.09)",border:"1px solid rgba(255,122,24,0.22)",borderRadius:10,padding:"13px",fontFamily:"'Anton',sans-serif",fontSize:15,color:"#D1D5DB",cursor:"pointer",letterSpacing:2}}>
          🔄 REPEAT THE YEAR
        </button>
      </div>
      <MintAddress/>
    </div>
  );
}

// ── "Where do I start?" concierge — mirrors the Telegram one: journey cards
// that route into the right part of the app, plus the app-aware Ask Cluck box.
// STORE edition: the one outbound pointer. Site ROOT only — never a deep link into a tool the
// edition does not carry — with neutral wording. Rendered as a real anchor so the wrapper can
// hand it to the system browser.
function WebPointer(){
  return (
    <a href="https://clucknorris.app" target="_blank" rel="noopener noreferrer" style={{display:"inline-block",background:"rgba(255,182,39,0.08)",border:"1px solid rgba(255,182,39,0.4)",borderRadius:8,padding:"9px 14px",fontFamily:"'Anton',sans-serif",fontSize:13.5,fontWeight:700,color:"#FFB627",letterSpacing:0.5,textDecoration:"none",margin:"0 6px 6px 0"}}><Deco>🌐 </Deco>The full toolkit lives on clucknorris.app<Deco> →</Deco><Sr> (opens in a new tab)</Sr></a>
  );
}
function StartHere({ onGo }){
  const [open,setOpen]=useState("new");
  // Same-site tool pages. In the store edition only the pages carried in the bundle exist, as
  // files beside index.html (see STORE_PAGES); everything else is compiled out below.
  const goIn=(url)=>()=>{ window.location.href = STORE ? (STORE_PAGES[url] || "./") : url; };
  const goExt=(url)=>()=>{ window.open(url,"_blank","noopener"); }; // external (Jupiter)
  // A leading emoji/symbol in a label is decoration (a screen reader would read "hatching chick").
  const splitIcon=(label)=>{ const m=/^([^\p{L}\p{N}"'(]+?)\s+(.+)$/u.exec(label); return m?[m[1],m[2]]:[null,label]; };
  const txt={color:"#D1D5DB",fontSize:13.5,lineHeight:1.7,margin:"0 0 10px"};
  const Act=({label,onClick,ext,color="#FFB627",bg="rgba(255,182,39,0.08)",bd="rgba(255,182,39,0.4)"})=>{
    const [icon,text]=splitIcon(label);
    return <button type="button" onClick={onClick} style={{background:bg,border:`1px solid ${bd}`,borderRadius:8,padding:"9px 14px",fontFamily:"'Anton',sans-serif",fontSize:13.5,fontWeight:700,color,letterSpacing:0.5,cursor:"pointer",margin:"0 6px 6px 0"}}>{icon&&<Deco>{icon} </Deco>}{text}{ext&&<Sr> (opens in a new tab)</Sr>}</button>;
  };
  const PATHS=[
    { key:"new", icon:"🐣", title:"Brand new to crypto", tag:"Start at the very beginning", body:()=>(<>
        <p style={txt}>Tiny, plain-English lessons first — what a wallet is, what a token is, how to stay safe. No wallet, no money, no sign-up needed to learn.</p>
        <Act label="🥚 Open the Incubator" onClick={()=>onGo("incubator")} color="#7FA7E3" bg="rgba(91,141,214,0.1)" bd="rgba(91,141,214,0.5)"/>
        <Act label={`📚 The ${LESSONS.length}-class course`} onClick={()=>onGo("select")}/>
      </>)},
    ...(STORE ? [] : [{ key:"coins", icon:"🧠", title:"Learn about a specific coin or chain", tag:"BTC · ETH · SOL · XRP · XLM & more", body:()=>(<>
        <p style={txt}>Plain-English deep-dives on the majors — how each one works, what its team is building right now, and the honest risks. Diversifying your understanding is discipline, not distraction. No hype, no shilling.</p>
        <Act label="₿ Bitcoin" onClick={goIn("/learn/btc")}/>
        <Act label="Ξ Ethereum" onClick={goIn("/learn/eth")}/>
        <Act label="◎ Solana" onClick={goIn("/learn/sol")}/>
        <Act label="✕ XRP" onClick={goIn("/learn/xrp")}/>
        <Act label="✦ Stellar" onClick={goIn("/learn/xlm")}/>
        <Act label="🧭 Every chain" onClick={goIn("/learn")} color="#6EE7B7" bg="rgba(16,185,129,0.1)" bd="rgba(16,185,129,0.4)"/>
      </>)}]),
    { key:"basics", icon:"📚", title:"I know the basics", tag:"Level up", body:()=>(<>
        <p style={txt}>{`Finish the ${LESSONS.length}-class course and earn a permanent, shareable transcript. Want depth on liquidity? The LP Lab has ${LP_LESSONS_COUNT} advanced lessons.`}</p>
        <Act label={`📚 ${LESSONS.length}-class course`} onClick={()=>onGo("select")}/>
        <Act label="⚗️ LP Lab" onClick={()=>onGo("lplab")} color="#6EE7B7" bg="rgba(16,185,129,0.1)" bd="rgba(16,185,129,0.4)"/>
      </>)},
    { key:"lp", icon:"💧", title:"Liquidity pools & LP investing", tag:"Earn fees, know the risks", body:()=>(<>
        <p style={txt}>The LP Lab is a {LP_LESSONS_COUNT}-lesson deep dive: AMMs, impermanent loss, concentrated liquidity, fees &amp; earnings, reading a pool, and building a real LP strategy — protocol-agnostic (Meteora, Raydium, Orca, Uniswap).</p>
        <Act label="⚗️ Open the LP Lab" onClick={()=>onGo("lplab")} color="#6EE7B7" bg="rgba(16,185,129,0.1)" bd="rgba(16,185,129,0.4)"/>
      </>)},
    { key:"research", icon:"🔬", title:STORE?"Token research tools":"Token research & CLKN tools", tag:"Vet anything on-chain", body:()=>(<>
        <p style={txt}>Free tools to check a token before you trust it. The chain shows <em>what</em>, never <em>why</em> — always DYOR.</p>
        {STORE && <p style={txt}>This edition carries the two read-only checkups below. The full research toolkit lives on the web.</p>}
        {!STORE && <Act label="🔍 Trace" onClick={goIn("/trace")}/>}
        <Act label="🔒 Wallet Checkup" onClick={goIn("/wallet-checkup")}/>
        {STORE && <Act label="📋 Listing Checkup" onClick={goIn("/listing-checkup")}/>}
        {!STORE && <Act label="🛠 All tools" onClick={goIn("/tools")}/>}
        {STORE && <WebPointer/>}
      </>)},
    ...(STORE ? [] : [{ key:"team", icon:"🚀", title:"I run a project or community", tag:"Locks, airdrops, listings", body:()=>(<>
        <p style={txt}>Lock tokens, airdrop holders, or get listed right — the project-team toolkit, free or unlocked by holding CLKN.</p>
        <Act label="🔒 Lock tokens" onClick={goIn("/locker-room#create")} color="#34D399" bg="rgba(16,185,129,0.1)" bd="rgba(16,185,129,0.4)"/>
        <Act label="🛠 All project tools" onClick={goIn("/tools#for-projects")}/>
      </>)}]),
    ...(STORE ? [] : [{ key:"about", icon:"🐔", title:"About Cluck Norris & CLKN", tag:"The story + where to buy", body:()=>(<>
        <p style={txt}>Cluck Norris is the free School of Crypto Hard Knocks + a Solana token-safety toolkit — born from the FireChicken (FCKN) community, now with real utility. CLKN unlocks premium tools — hold it and they're free. The school itself is always free.</p>
        <Act label="💸 Buy CLKN on Jupiter" ext onClick={goExt(JUPITER_TRADE_LINK)} color="#34D399" bg="rgba(16,185,129,0.14)" bd="rgba(16,185,129,0.5)"/>
        <Act label="📊 Token data & chart" onClick={()=>onGo("clkn")}/>
        <Act label="📜 About the project" onClick={goIn("/about")}/>
      </>)}]),
    { key:"explore", icon:"🧭", title:"Just exploring", tag:"The lay of the land", body:()=>(<>
        <p style={txt}>Poke around — here's everything in one place.</p>
        {!STORE && <Act label="🛠 All tools" onClick={goIn("/tools")}/>}
        <Act label="📖 The Library" onClick={()=>onGo("library")}/>
        <Act label="🏫 The school" onClick={()=>onGo("landing")}/>
        {STORE && <WebPointer/>}
      </>)},
    // STORE only: a graceful pointer instead of an absence. Neutral wording and the site ROOT as
    // the destination (never a deep link into a tool the store edition does not carry) — that is
    // the store-review line, and the build verifier's allow-list pins the host.
    ...(STORE ? [{ key:"web", icon:"🌐", title:"More on the web", tag:"The full site", body:()=>(<>
        <p style={txt}>This app is the school: the lessons, the Library, the LP Lab, the two read-only checkups and Ask Cluck. The rest of Cluck Norris — the wider research toolkit and the guides to specific coins and chains — lives on the website.</p>
        <WebPointer/>
      </>)}] : []),
  ];
  return(
    <div style={{maxWidth:COL,margin:"0 auto",padding:"0 18px 48px"}}>
      <div style={{textAlign:"center",marginBottom:18}}>
        <div aria-hidden="true" style={{fontSize:38,marginBottom:4}}>🐥</div>
        <H1 style={{fontFamily:"'Anton',sans-serif",fontSize:26,fontWeight:900,letterSpacing:1,margin:"0 0 4px",color:"#FFB627"}}>WHERE DO I START?</H1>
        <p style={{color:"#9CA3AF",fontSize:15.5,lineHeight:1.6,margin:0}}>The coop is a free crypto school + real token-research tools. Tell me where you're at and I'll point you the right way.</p>
      </div>
      {STORE && (
        <div style={{marginBottom:22}}>
          <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:400,letterSpacing:2,color:"#FFB627",textAlign:"center",margin:"0 0 2px"}}>🐔 ASK CLUCK — YOUR AI TUTOR</h2>
          <AskCluck context="Where do I start — app navigation and crypto basics"/>
        </div>
      )}
      <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:400,letterSpacing:2,color:"#FF7A18",textAlign:"center",margin:"0 0 10px"}}>WHERE ARE YOU ON YOUR CRYPTO JOURNEY?</h2>
      <div style={{display:"flex",flexDirection:"column",gap:8}}>
        {PATHS.map(p=>{
          const isOpen=open===p.key;
          return(
            <div key={p.key} data-ck-clip-focus="1" style={{background:isOpen?"rgba(255,122,24,0.07)":"rgba(255,122,24,0.05)",border:`1px solid ${isOpen?"rgba(255,122,24,0.6)":"rgba(255,122,24,0.35)"}`,borderRadius:12,overflow:"hidden"}}>
              <h3 style={{margin:0,font:"inherit"}}>
              <button type="button" aria-expanded={isOpen} aria-controls={"start-"+p.key} onClick={()=>setOpen(isOpen?null:p.key)} style={{width:"100%",display:"flex",alignItems:"center",gap:12,background:"none",border:"none",padding:"14px 16px",cursor:"pointer",textAlign:"left"}}>
                <span aria-hidden="true" style={{fontSize:24,flexShrink:0}}>{p.icon}</span>
                <span style={{flex:1}}>
                  <span style={{display:"block",fontFamily:"'Anton',sans-serif",fontSize:15,fontWeight:700,color:"#F9FAFB",letterSpacing:0.5}}>{p.title}</span>
                  <span style={{display:"block",fontFamily:"'Anton',sans-serif",fontSize:12,color:"var(--muted)",letterSpacing:0.5}}>{p.tag}</span>
                </span>
                <span aria-hidden="true" style={{color:"#FF7A18",fontSize:15.5,transform:isOpen?"rotate(90deg)":"none",transition:"transform .15s"}}>›</span>
              </button>
              </h3>
              <div id={"start-"+p.key} hidden={!isOpen} style={{padding:"0 16px 16px"}}>{isOpen&&p.body()}</div>
            </div>
          );
        })}
      </div>
      {!STORE && (
      <div style={{marginTop:22,borderTop:"1px solid rgba(255,122,24,0.16)",paddingTop:16}}>
        <h2 style={{fontFamily:"'Anton',sans-serif",fontSize:13,fontWeight:400,letterSpacing:2,color:"#FF7A18",textAlign:"center",margin:"0 0 8px"}}>🐔 STILL NOT SURE? ASK CLUCK ANYTHING</h2>
        <AskCluck context="Where do I start — app navigation and crypto basics" compact={true}/>
      </div>
      )}
    </div>
  );
}

// Where the URL says the learner is: the /lp-lab path, #lesson=<id>, #library[=<id>] or a screen
// name in the hash. Used on load AND on Back/Forward (popstate), so the browser's own history
// walks the school's screens.
const SCREENS_WEB=STORE?["library","incubator","lplab","select","start"]:["library","incubator","lplab","clkn","select","start"];
function screenFromLocation(){
  try {
    // Shareable deep-link PATHS, so a section can be sent as a clean URL instead of a #hash.
    // A hash is invisible to the server, which means it can't be given its own link-preview card
    // and gets dropped by anything that rewrites URLs. The server routes these paths to the SPA
    // shell (see the /lp-lab route in server.js); this is the client half that opens the section.
    const PATHS={"/lp-lab":"lplab","/lplab":"lplab"};
    const path=(window.location.pathname||"").replace(/\/+$/,"").toLowerCase();
    if(PATHS[path]) return {screen:"lplab",lessonId:null};
    const h=(window.location.hash||"").replace(/^#/,"");
    // #lesson=<id>[&from=hub:<project>] opens one lesson directly. The Project Hub links a
    // holder to the lesson that explains the button they are about to press (Addendum C); an
    // unknown id falls through to the normal landing rather than an empty lesson screen.
    const lp=hashParam("lesson");
    if(lp!=null&&LESSONS.some(l=>l.id===lp)) return {screen:"lesson",lessonId:lp};
    if(h.startsWith("library=")) return {screen:"library",lessonId:null};
    // STORE edition (1.0.3, "AI-correct"): the Concierge — journey cards + Ask Cluck — is the
    // landing surface, so the AI tutor is the first thing a new user meets. The website keeps
    // the school landing (its concierge lives on the homepage).
    return {screen:SCREENS_WEB.includes(h)?h:(STORE?"start":"landing"),lessonId:null};
  }
  catch(e){ return {screen:STORE?"start":"landing",lessonId:null}; }
}
// The URL a screen lives at. The path is kept (so /school stays /school, and a dev server's "/"
// stays "/"), except that leaving the /lp-lab path for another screen goes back to /school.
function screenUrl(screen,lessonId,hubFrom){
  const p=window.location.pathname||"/";
  const onLp=/^\/lp-?lab\/?$/i.test(p);
  if(screen==="lplab"&&onLp) return p+window.location.search;
  const base=(onLp?"/school":p)+window.location.search;
  if(screen==="landing") return base;
  if(screen==="lesson"&&lessonId) return base+"#lesson="+encodeURIComponent(lessonId)+(hubFrom?"&from=hub:"+hubFrom:"");
  return base+"#"+screen;
}
// document.title per screen (2.4.2) — "<screen> – Cluck Norris School"; a lesson is titled by name.
const BASE_TITLE=typeof document!=="undefined"?document.title:"Cluck Norris: School of Crypto Hard Knocks";
const SCREEN_TITLES={start:"Where do I start?",incubator:"The Incubator",clkn:"CLKN token data",lplab:"The LP Lab",library:"The Library",select:"The Schoolyard",complete:"Graduation"};

export default function App(){
  const [route,setRoute]=useState(screenFromLocation);
  const screen=route.screen;
  // setScreen keeps its old shape for every call site; a lesson id is set alongside it.
  const setScreen=(s)=>setRoute(r=>({screen:s,lessonId:r.lessonId}));
  const lessonId=route.lessonId;
  const setLessonId=(id)=>setRoute(r=>({screen:r.screen,lessonId:id}));
  // E6: which Hub project (if any) the learner arrived from, captured once on load — see
  // hubFromParam() above. Read the same way lessonId is: a lazy initializer, not a hashchange
  // listener, matching how deep links are handled everywhere else in this component.
  const [hubFrom]=useState(hubFromParam);
  const [completed,setCompleted]=useState(()=>{
    try {
      const s=localStorage.getItem("clkn_completed");
      if (!s) return [];
      const parsed = JSON.parse(s);
      return Array.isArray(parsed) ? parsed : [];
    } catch(e){ return []; }
  });
  const lesson=LESSONS.find(l=>l.id===lessonId);

  // Every screen change (2.4.2 / 2.4.3): a history entry (so Back returns to the previous screen
  // instead of leaving the school), a title naming the screen, the new screen opened at its top,
  // and focus on its h1 — never left on the control that just unmounted. The first render only
  // records the entry it booted on; Back/Forward (popstate) re-routes without pushing again.
  const popping=useRef(null);
  const firstRoute=useRef(true);
  useEffect(()=>{
    const onPop=(e)=>{
      const st=(e.state&&e.state.ckSchool)?{screen:e.state.screen,lessonId:e.state.lessonId||null}:screenFromLocation();
      if(st.screen==="lesson"&&!LESSONS.some(l=>l.id===st.lessonId)) return;
      popping.current=st.screen+"|"+(st.lessonId||"");
      setRoute(st);
    };
    window.addEventListener("popstate",onPop);
    return()=>window.removeEventListener("popstate",onPop);
  },[]);
  useEffect(()=>{
    const name=screen==="lesson"&&lesson?lesson.title:SCREEN_TITLES[screen];
    try { document.title=name?(tr(name)+" – "+tr("Cluck Norris School")):BASE_TITLE; } catch(_){}
    if(firstRoute.current){
      firstRoute.current=false;
      try { window.history.replaceState({...(window.history.state||{}),ckSchool:1,screen,lessonId},""); } catch(_){}
      return;
    }
    const key=screen+"|"+(lessonId||"");
    if(popping.current!==key){ try { window.history.pushState({ckSchool:1,screen,lessonId},"",screenUrl(screen,lessonId,hubFrom)); } catch(_){} }
    popping.current=null;
    window.scrollTo(0,0);
    focusScreenHeading();
  },[screen,lessonId]);

  // Stop any in-progress read-aloud on every top-level screen change (P2-106) — covers
  // setScreen/finish() everywhere they're called, without hunting down every call site.
  useEffect(()=>{stopRead();},[screen,lessonId]);

  useEffect(()=>{
    try { localStorage.setItem("clkn_completed",JSON.stringify(completed)); }
    catch(e){}
  },[completed]);

  // One-time backfill: lessons finished BEFORE the server-side progression ledger shipped
  // exist only in localStorage. Replay them once (bf:1) so those learners still pass the
  // graduation gate — the server grandfathers backfilled marks until its sunset date.
  useEffect(()=>{
    try{
      if(completed.length && !localStorage.getItem("clkn_sid_bf")){
        localStorage.setItem("clkn_sid_bf","1");
        completed.forEach(id=>track("lesson_complete:"+String(id).toLowerCase().replace(/[^a-z0-9-]/g,"").slice(0,48),{bf:1}));
      }
    }catch(_){}
  },[]);

  function finish(id,passed){
    // Every pass reports to the ledger, not only the first: a re-pass is how a learner whose
    // marks were replayed together (see flushTrackQueue) spreads their live record over real
    // minutes again. The server keeps the first sighting and records the re-pass separately.
    if(passed) trackId("lesson_complete",id);
    // E6: the one Educate→Earn number we can show honestly — a real learner who arrived from a
    // Hub project's page finished one of the seven lessons that teach locking, before any
    // decision to lock. Fires on every pass, not only the first (the server dedupes per
    // project/day/sid; re-reading counts too, same as lesson_complete above), and never in the
    // STORE edition (which carries no Hub, so hubFrom can never be set there anyway). BB5: the
    // `lesson` field lets lib/traction.js also break the total down per lesson (server-bounded to
    // LOCK_LESSON_IDS — see lib/traction.js KNOWN_LOCK_LESSON_IDS — so anything else is dropped).
    if(!STORE&&passed&&hubFrom&&LOCK_LESSON_IDS.has(id)) track("hub_lesson_read:"+hubFrom,{lesson:id});
    if(passed&&!completed.includes(id)){
      const next=[...completed,id];
      setCompleted(next);
      if(next.length===LESSONS.length){track("graduation");setScreen("complete");return;}
    }
    setScreen("select");
  }

  // One nav tab. aria-current marks the screen you are on; the cue on screen is the filled tab
  // PLUS a bar under it (not colour alone). The emoji is decoration.
  const tab=({id,go,icon,label,rgb,fg,extra})=>{
    const on=screen===id;
    return(
      <li key={id} style={{flex:1,display:"flex"}}>
        <button type="button" onClick={go} aria-current={on?"page":undefined} style={{flex:1,minHeight:36,background:on?`rgba(${rgb},0.25)`:`rgba(${rgb},0.06)`,border:`1px solid ${on?`rgba(${rgb},0.7)`:`rgba(${rgb},0.3)`}`,boxShadow:on?`inset 0 -3px 0 rgb(${rgb})`:"none",borderRadius:7,padding:"7px 2px",fontFamily:"var(--disp)",fontSize:12.5,fontWeight:700,color:on?"#FFEFE0":fg,letterSpacing:0.5,cursor:"pointer",...extra}}>
          <Deco>{icon} </Deco>{label}
        </button>
      </li>
    );
  };

  return(
    <div style={{minHeight:"100vh",background:"#0a0503",color:"#F9FAFB"}}>
      <style>{`
        @keyframes pulse{0%,100%{opacity:.6;transform:scale(1)}50%{opacity:1;transform:scale(1.05)}}
        *{box-sizing:border-box} button{transition:all .15s ease}
      `}</style>
      {/* Header — hidden on the Token Data (clkn) screen, which uses only the floating Home/Ask Cluck bar */}
      {screen!=="clkn" && (
      <header data-read-skip="1" data-cluck-top-clear="1" style={{borderBottom:"1px solid rgba(255,122,24,0.18)",background:"rgba(0,0,0,0.6)",backdropFilter:"blur(10px)",padding:"calc(50px + env(safe-area-inset-top, 0px)) 18px 12px",position:"sticky",top:0,zIndex:100}}>
        {/* Brand row — compact, matching the homepage nav (no subtitle / contract / progress dots).
            A real link to the school landing now (it was a clickable <div>: no keyboard, no name).
            A plain click stays in the app; a modified click opens the URL as any link would. */}
        <a href={screenUrl("landing")} onClick={(e)=>{ if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey) return; e.preventDefault(); setScreen("landing"); }} style={{display:"inline-flex",alignItems:"center",gap:10,marginBottom:10,minHeight:32,color:"inherit",textDecoration:"none"}}>
          <img src={LOGO_B64} alt="" style={{width:30,height:30,objectFit:"cover",borderRadius:"50%",border:"1.5px solid #FF7A18",flexShrink:0}}/>
          <span style={{fontFamily:"var(--disp)",fontSize:17,fontWeight:700,letterSpacing:0.5,lineHeight:1}}><span style={{color:"#FF7A18"}}>CLUCK</span> <span style={{color:"#F9FAFB"}}>NORRIS</span></span>
          <Sr>School home</Sr>
        </a>
        {/* Nav tabs — school sections only (top-level routing lives on the homepage) */}
        <nav aria-label="School sections">
          <ul style={{display:"flex",gap:5,margin:0,padding:0,listStyle:"none"}}>
            {STORE && tab({id:"start",go:()=>setScreen("start"),icon:"🐔",label:"ASK",rgb:"255,182,39",fg:"#FFB627"})}
            {tab({id:"landing",go:()=>setScreen("landing"),icon:"🏫",label:"SCHOOL",rgb:"255,122,24",fg:"#D1D5DB"})}
            {tab({id:"incubator",go:()=>setScreen("incubator"),icon:"🥚",label:"INCUBATOR",rgb:"91,141,214",fg:"#7FA7E3"})}
            {tab({id:"library",go:()=>setScreen(screen==="library"?"landing":"library"),icon:"📚",label:"LIBRARY",rgb:"255,122,24",fg:"#FF7A18"})}
            {tab({id:"lplab",go:()=>setScreen(screen==="lplab"?"landing":"lplab"),icon:"⚗️",label:"LP LAB",rgb:"16,185,129",fg:"#10B981"})}
          </ul>
        </nav>
      </header>
      )}
      {/* The one main landmark (it was a plain <div>, so the page had none). tabIndex -1 lets the
          shell's skip link land on it. */}
      <main id="main" tabIndex={-1} style={{display:"block",paddingTop:screen==="clkn"?"calc(64px + env(safe-area-inset-top, 0px))":28}}>
        {screen==="landing"&&<Landing onStart={()=>{track("school_start");setScreen("select");}} onIncubator={()=>{track("incubator_start");setScreen("incubator");}} onContinueClass={id=>{trackId("lesson_start",id);setLessonId(id);setScreen("lesson");}} onStartHere={()=>setScreen("start")} onClaim={()=>setScreen("complete")} completed={completed}/>}
        {screen==="start"&&<StartHere onGo={(s)=>setScreen(s)}/>}
        {screen==="incubator"&&<Incubator onComplete={()=>{track("incubator_complete");setScreen("select");}} onBack={()=>setScreen("landing")}/>}
        {screen==="clkn"&&!STORE&&<CLKNWidget/>}
        {screen==="lplab"&&<Suspense fallback={<Loading/>}><LPLab/></Suspense>}
        {screen==="library"&&<Suspense fallback={<Loading/>}><Library initialTopic={hashParam("library")}/></Suspense>}
        {screen==="select"&&<Select onSelect={id=>{trackId("lesson_start",id);setLessonId(id);setScreen("lesson");}} completed={completed}/>}
        {screen==="lesson"&&lesson&&<Lesson lesson={lesson} onComplete={finish} onBack={()=>setScreen("select")} hubFrom={hubFrom}/>}
        {screen==="complete"&&<Complete onRestart={()=>{setCompleted([]);setScreen("landing");}}/>}
      </main>
      {/* Footer — third-party security verification. Badge + score live in shared.jsx (ROOTCRAK),
          so this can't drift. Links to the live verify page. An <aside>, not a <footer>: the
          shell appends the site-wide help/legal footer after the app, and a page has one
          contentinfo. */}
      <aside aria-label="Security verification" data-read-skip="1" style={{borderTop:"1px solid rgba(255,122,24,0.14)",marginTop:40,padding:"22px 18px calc(28px + env(safe-area-inset-bottom, 0px))",display:"flex",flexDirection:"column",alignItems:"center",gap:8}}>
        <RootCrakBadge/>
        <a href={ROOTCRAK.verifyUrl} target="_blank" rel="noopener noreferrer" style={{display:"inline-flex",alignItems:"center",minHeight:24,fontFamily:"var(--disp)",fontSize:12,letterSpacing:1,color:"var(--sub)",textDecoration:"underline",textUnderlineOffset:3}}>SECURITY VERIFIED · {ROOTCRAK.grade} · {ROOTCRAK.score}/100 — VIEW REPORT <Deco>→</Deco><Sr> (opens in a new tab)</Sr></a>
        <a href={ROOTCRAK.referral} target="_blank" rel="noopener noreferrer" style={{display:"inline-flex",alignItems:"center",minHeight:24,fontFamily:"var(--body)",fontSize:12.5,color:"var(--sub)",textDecoration:"underline",textUnderlineOffset:3}}>Security scans by RootCrak<Sr> (opens in a new tab)</Sr></a>
        {STORE && (   /* the store edition's own legal pages; the website's live in the nav pill, which the store strips */
          <div style={{display:"flex",gap:16,marginTop:4}}>
            <a href="https://clucknorris.app/privacy/store" target="_blank" rel="noopener noreferrer" style={{fontFamily:"var(--body)",fontSize:12.5,color:"var(--sub)",textDecoration:"underline"}}>Privacy policy</a>
            <a href="https://clucknorris.app/terms/store" target="_blank" rel="noopener noreferrer" style={{fontFamily:"var(--body)",fontSize:12.5,color:"var(--sub)",textDecoration:"underline"}}>Terms of use</a>
          </div>
        )}
      </aside>
    </div>
  );
}

// The lazy chunks' placeholder — a status, so a screen reader hears that something is coming.
function Loading(){
  return <div role="status" style={{padding:40,textAlign:"center",color:"#B8BEC8"}}>LOADING…</div>;
}

// ── LP LAB ──
