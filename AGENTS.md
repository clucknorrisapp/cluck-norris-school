# AGENTS.md — Cluck Norris (CLKN)

Operating notes for any session, **especially cloud/web ones that start from a fresh clone with
no local files.** Read this first.

This file is deliberately short. It carries the **mission**, the **owner's decisions**, and the
**traps that already cost someone a day** — things you can't derive from reading the code. It
does not tell you how to write software; use your judgement for that.

> 🤖 Path-specific traps (Normie Quest, the money engines, the store/Seeker bundles, Telegram/X)
> live in `.claude/rules/*.md` and load automatically for the paths they name — see "Claude Code
> scaffolding" in `docs/OPERATING_MODEL.md`. Subagent seats are `.claude/agents/*.md`; repeatable
> runbooks are `.claude/commands/*.md` slash commands.

> Detailed operational history — engine states, position sizes, past comps, superseded
> strategies — lives in `git log` and `docs/`. It was trimmed out of here on 2026-07-30 because
> a stale instruction stated with authority is worse than no instruction, and several were.

> 📋 **Starting a session? Read `docs/HANDOFF_2026-09-05.md` first** — the lock-to-earn launch
> night: what shipped, what is live, the traps learned, what is held and why. Then
> `docs/HANDOFF_2026-08-02.md` — the permissions answer that
> cost an afternoon (and why it is NOT fixable from this repo), the RPC method name that fails only
> in production, and the i18n keys that silently drop six languages if you edit English copy.
> Nothing in it is blocking: §0 is resolved.
> `docs/HANDOFF_2026-08-01.md` is still current for the security follow-ups and the unplayed boss
> fixes.

> 💼 **Running the Jup-verification service on a client token? Read
> `docs/CLKN_JUP_VERIFICATION_PROTOCOL.md` first** — the **CLKN Productions Jup Verification
> Protocol** ("JVP", owner-named 2026-09-01) is the codified engine playbook proven on
> POKE/CUNA/DNC/ROSE: intake → pools → engine profile → score/holders → ops, plus a traps
> appendix where every entry cost real money once. Don't improvise a go-live; the sequencing
> traps in there (arm-first, two-flags, stale PDAs, orphaned positions) all bit within one week.

> 🪙 **Touching CUNA lock-to-earn or the daily burn? Read `docs/CUNA_STAKING_RUNBOOK.md` first.**
> **Lock-to-earn is LIVE — armed on production since 2026-09-05 20:36 UTC**, accruing hourly, paid
> weekly from `/cuna-payout` (day and time owner-TBA). The burner is still DISARMED. Both ship
> disarmed in a fresh environment and each needs two flags to arm; the burner additionally needs its
> own `CUNA_BURN_SECRET`. The four things that hold the money are listed there — chief among them that
> **Rule B (exclude-by-recipient-and-creator) is the ONLY thing keeping 2.285B of treasury locks out
> of the pool**, since nothing about their terms disqualifies them. Lock terms are measured FORWARD
> from our own `firstSeenAt`, never from `vesting_start_time` (Jupiter sets that equal to the cliff,
> and it is creator-set — live CUNA escrows declare 2069 and 2077).

> Moved to .claude/rules/normie-quest.md (loads for `normie-quest/**`) — the Normie Quest testing
> handoff, the boss/audio/speed handoff, and the Phaser `setScrollFactor` trap.

> ⛔ **COLOSSEUM IS OFF (owner, 2026-09-21): "we are only doing the Solana Mobile hackathon at this
> time, we are not doing the Colosseum — I don't have the time or the ability to meet the commitments
> right now. All in on the Solana Mobile hackathon and our actual project and the others we are
> helping."** The whole Colosseum block below is history, kept so nothing is rebuilt twice: do not
> start or resume Colosseum work — no roadmap extensions, no weekly-update videos, no Arena posts, no
> submission prep, no disclosure lines in `docs/PRE_EVENT_STATE.md`. The Project Hub stays live as
> product; touch it only when a partner project needs it. **The track is the Seeker app for the Solana
> Mobile CLOCK IN hackathon — `docs/SEEKER_APP_PLAN.md` and `docs/CLOCK_IN_HACKATHON_2026.md`;
> submissions close 2026-10-09 06:59 UTC (Oct 8, 23:59 PT)** — plus the product and the partner
> projects. Withdrawing the Colosseum registration itself is the owner's act on colosseum.com.
> 🏛️ **Colosseum Crypto World's Fair (Sep 14 – Oct 12, 2026) — we are ENTERED (owner, 2026-09-10).**
> The submission package is `docs/COLOSSEUM_2026_SUBMISSION.md` (product description, GTM, demo
> script, pitch outline, competitive landscape). The **Colosseum Copilot** research skill is
> installed (`.agents/skills/colosseum-copilot`, `/colosseum-copilot`); it needs the owner's
> personal access token in the env var `COLOSSEUM_COPILOT_PAT` (read-only, regenerate at
> colosseum.com/arena/copilot, expires 2026-12-09) — **never commit it**. Anything the pitch
> claims must be true in the code. **Owner, 2026-09-10: "we can rebuild anything needed for the
> hackathon — make this the best that it can be."** The "Removed" list below is not a wall for
> hackathon-scope work done right (the quiz-free `/curriculum` came back this way); it is a record
> of what failed and why, so the rebuild does not repeat the failure. Second reviewer: **Codex**
> reads `docs/CODEX_REVIEWER_BRIEF.md` and comments on PRs; findings, not rewrites.
> 🗓️ **Hackathon window (CORRECTED 2026-09-14 from the Official Rules PDF): 2026-09-14 06:00 PT =
> 13:00 UTC → 2026-10-12 23:59 PT = 2026-10-13 06:59 UTC.** §5 Timing. Earlier docs said 04:00 PDT /
> 11:00 UTC and were wrong by two hours; the 09:00 UTC snapshot is still safely pre-window and every
> commit we labelled in-window lands after 13:00 UTC. Colosseum's live rules
> (quoted in `docs/COLOSSEUM_THINK_TANK_2026-09-10.md`): *"Teams may begin development before the
> hackathon, but products are judged only on the work completed between the competition's start and
> end dates"* and *"Builders may use pre-existing code, but teams must disclose all relevant past
> development work."* So the owner's 2026-09-10 "publish nothing" freeze was relaxed on 2026-09-12
> (owner asked for the call): **build and ship normally; the disclosure line is the snapshot taken
> at 09:00 UTC on Sep 14** (`snapshot/pre-colosseum-2026-09-14-*` branches, owner pushes the real
> tags — a cloud session cannot push tags) and `docs/PRE_EVENT_STATE.md` is the disclosure. PR #282
> (dashboard, Lock of Fame, syllabus, navigation) merged to `develop` on 2026-09-12 as pre-window
> work; promotion to `main` is still the owner's explicit go. What must read as in-window: the
> Project Hub + verifiable program terms and receipts, started only after 13:00 UTC Sep 14. No public
> post about hackathon work before kickoff (owner's preference, nothing gained by earlier posts).
> ⚠️ **The tools pass is a SIGNED SESSION** (reworked 2026-09-10 after Codex found that a pasted
> holder address and a public payment signature were both bearer passes): the wallet signs a
> one-line nonce message, `POST /api/tool-gate/session` verifies it and issues an HMAC token, and
> `x-clkn-pass: t:<token>` is what the heavy APIs check (`toolPassGate` in `server.js`). A payment
> signature is evidence, bound to its payer, consumed once — never the credential. RPC outage is
> `unavailable`, never a zero balance, never cached as a denial. `scripts/tool-pass-gate-test.cjs`
> drives the whole flow with a real ed25519 keypair.

> Moved to .claude/rules/store-and-seeker.md (loads for `store-edition/**`, `docs/STORE_EDITION.md`,
> etc.) — the Google Play pinned-bundle note (`STORE_API_RE`).

> Moved to .claude/rules/normie-quest.md (loads for `normie-quest/**`) — the boss-ground / speed /
> iOS-audio handoff.

---

## The mission

**School of Crypto Hard Knocks** — a free Solana crypto school wrapped around real tools:
the heavy tools are free to anyone holding ~$10 of CLKN (else a small SOL pass), the safety
basics and the Airdropper stay free for everyone. Live at **clucknorris.app**.

The point is that people lose money in crypto because nobody told them the truth plainly, and
this teaches them before they get hurt. Design calls should serve that:

### The theme: Educate → Build → Earn (owner, 2026-09-14)

The owner's own framing for everything we ship. Use it when deciding what to build and when
writing anything public.

- **Educate.** The basics, the more advanced topics, and tools people can learn with on their own
  time — which is what the school already is. **The school keeps getting better, easier to use and
  more accessible**; that work never stops being a priority just because something newer is in
  flight. Free, no wallet, no signup.
- **Build.** Two halves, and the second is easy to forget: the project and user tools, *and*
  building communities together and strengthening other communities. The Locker Room, Normie Quest
  for the NORMIE community, the partner-token work — we build with other projects, not only for
  ourselves.
- **Earn.** Four honest senses, in this order: people making **better crypto choices** because of
  the education and the tools; **good projects getting more exposure** and building each other up;
  **earn potential for the communities we help**, through the tools and Lock to Earn; and **earn
  potential for individuals** as they learn how liquidity actually works.

⚠️ **How to say "Earn" honestly.** It describes capability and opportunity, never a promise. Never
a yield figure we do not pay, never a guaranteed return, never a suggestion that holding CLKN is an
investment, and nothing about Normie Quest reward terms (still unagreed). "Earn potential" is the
ceiling of the claim. The strongest version of Earn is the one we can prove: a holder who can check
what they were owed and what arrived.

- **Learning and safety stay genuinely free.** The school, the AI tutor, Wallet Checkup,
  Firepit, the Locker Room — no wallet, no signup, no catch. The **heavy tools** (X-Ray,
  Holders, Trace, Buy Special) moved behind the **unified tools pass on 2026-08-18**
  (owner's call, for the app-store transition): hold **$10 worth of CLKN** (live-priced,
  `/api/tool-gate/config`, never hardcode the amount; **lowered from $50 on 2026-09-22**, owner:
  "lower it to 20 dollars of SKR or 10 dollars of CLKN to get access to advanced tools") = all
  free; else **0.05 SOL for a 7-day all-tools pass**. Client: `cluck-gate.js` — pages preview
  free, RUN needs the pass. Kill switch: `TOOLGATE_OFF=1`. Planned: lifetime-pass NFTs hook into
  the comp check. ⛔ **The Airdropper is FREE FOR EVERYONE on every platform since 2026-09-22**
  (owner, same message: "airdropper should be free for everyone on all platforms moving
  forward") — no tools pass on the web page, none in the Seeker app, none on
  `/api/airdrop/record`. ⚠️ **But writing the drop's PUBLIC RECEIPT needs the RECEIPT SIGN-IN**
  (Codex, round 18): the operator wallet signs a one-line nonce (`purpose=receipt` on the
  challenge, its own message, a `receipt` token that `toolPassGate` refuses as a tools pass) — a
  signature, never a holdings check or a payment — and every row is held to that wallet, the
  cap is keyed on it, and only it may append to the drop. Deriving the operator from the chain
  alone (rounds 15–17) let a stranger claim an operator's unrecorded transfer first; don't go
  back to it. A declined signature means the tokens still send and the drop gets no public
  receipt, said on screen. Rows are keyed `(signature, wallet)` — one batch transaction pays
  many recipients; the signature alone is only the ownership key. ⚠️ **Only
  verified rows are ever stored** (Codex, round 16): a drop exists only once a row has verified,
  nothing unverified is written, and a verified signature belongs to one receipt — free access is
  not unauthenticated write access. ⚠️ **The record is a verify phase then a SYNCHRONOUS commit**
  (Codex, round 17): verification awaits the chain and writes nothing; the commit re-reads the
  drop and each signature's own kv key (`airdropReceiptSig:<sig>`, never one index object) and
  persists with no await in between. Don't move a check back in front of the `await getTx()` —
  that is exactly what made two concurrent calls produce two receipts for one signature and lose
  each other's rows. A batch that put nothing on the receipt is a 409, and both clients count the
  route's per-row `verified` answers, never the chunk they sent. Don't put the Airdropper back
  behind the pass in a roundup, a tier badge or a listing.
- **Say what's on-chain, never why.** The chain shows *what*, not *why*. Only call a wallet
  "creator" or "team" when a launchpad API confirms it. That forensic honesty is the brand.
- **Guardrails before power.** First-timers get warned before they can hurt themselves. That's
  rare in crypto — a differentiator, not friction to optimise away.
- **Public docs must match the code.** This repo is the hackathon entry and the canonical source;
  `README.md` and `public/investors.html` are read by people evaluating the project. A claim
  that isn't true in the code is a real problem, not a copy nit.

**Current strategic priority (owner, 2026-07-19):** the **Locker Room** is the flagship story —
helping communities lock tokens on Jupiter Lock and broadcast it. (Token Autopsy, the old lead,
was removed on 2026-12-24 — see "Removed".)

🚩 **THE FLAGSHIPS (owner, 2026-09-21), in his words:** *"flagships are the school, the LP lab,
the airdropper, the locker room, the fire pit, project burn."* Six, and the **school leads**.
This is what any surface that ranks, groups or leads with a subset must lead with — the Seeker
app's home, the website's doors, promo copy, the demo. Everything else is real and stays, but it
is not the front door.

⚠️ **The lesson that produced this list.** The Seeker app shipped with **no school in it at
all** — not hidden, never built. The 2026-09-21 instruction "build all the tools into the seeker
app" produced `docs/SEEKER_TOOLS_BUILD.md`, a list of fifteen TOOLS, and that list silently
became the whole app: `seeker.html` is its own Vite entry (`src/seeker/*`) and never included
`src/App.jsx`, so `/` landed on `/tools` and the Educate half of Educate → Build → Earn simply
was not in the product. The owner found it on the device. **A scope doc that enumerates one
category is not a product spec** — when the next one says "all the X", check what it leaves out
before the list becomes the app.

**Normie Quest** runs under Cluck Norris production for the NORMIE community, and went public
on **2026-08-22** at `/normie-quest-x7` with owner-set holder terms: free worlds 1-3, **$5 of
NORMIE → worlds 4-12, $50 → everything** (live-priced — `docs/NQ_LAUNCH_GATE.md` is the
runbook; never hardcode an amount, all copy renders from `/api/nq/wallet/config`). This
supersedes the old "gating is testing-only, promise nothing" rule for ACCESS TIERS specifically;
**rewards/prize terms with the NORMIE team remain unagreed** — don't promise those. VIP-wing
terms are still owner-to-confirm.

**Wallet Watch is PRIVATE** (owner ask, 2026-07-10) — **no public surface: never link or mention
it on the app or socials.** Its scheduler is hard-killed (`WALLET_WATCH_KILLED`) and the manual
`POST /api/wallet-watch?run=1` lever (key in the `x-premium-key` header; acting flags are POST-only since
2026-12-22, a GET with `run=1` is refused 405) is left working on purpose for one-off owner use. Public
exposure is currently zero, so nothing will stop you adding some: don't put it in a tools roundup,
an investor page, or promo copy assembled from the endpoint list. (Restored 2026-08-01 — this
constraint was dropped by the 07-30 trim; see `docs/CLAUDE_MD_TRIM_2026-07-30.md`.)

CLKN mint: `DW6DF2mjtyx67vcNmMhFm9XdxAwREurorghZcS3CBAGS`

---

## Working agreement

- **Shipping cadence (retro, 2026-08-28): open the PR on the FIRST commit of a batch** — a
  push made before its PR opens never fires CI (GitHub quirk) and stalls the cycle. Batch
  related changes into one PR; ship solo only for live incidents. **Backend/engine changes go
  direct to `main` after CI + the engine simulator; anything visual or product-facing goes
  through staging for the owner's eyeball first** — the visual gate catches regressions, not
  taste. Squash-merges make the long-lived session branch conflict with `main` on the next
  PR: resolve by merging `origin/main` and keeping the branch side (it is the superset).
- **Branching: `develop` → staging, `main` → production (owner, 2026-08-15).** Do day-to-day work
  on **`develop`** (or a feature branch merged into it); Railway's staging service auto-deploys it.
  Railway also auto-deploys **`main`**, so **a push to `main` IS a production release.** As the app
  goes public and beta ends, the owner's rule is explicit — *"once we go fully live … I don't want
  to automatically submit changes to the live product"* — so **promote `develop` → `main` only on an
  explicit owner go in the moment; never automatically, never inferred.** The owner is the sole
  sign-off (he reviews staging + dashboard feedback). Pushing to `develop`/a feature branch is free;
  **`main` is gated.** This supersedes the older "push freely to `main`" grant for the public era,
  which is now. Still **ask first for anything destructive** — force-push, `reset --hard`, branch
  delete. That was never granted. Full flow + the visual gate: `docs/STAGING_WORKFLOW.md`.
- 💸 **Model tiering — match the model to the task (owner, 2026-09-03: "Fable should be about
  hard task ideas and conceptual ideas and lower models using for most things").** The default
  is that a subagent inherits the session model, and that default is the single biggest source
  of waste in this repo. Pass `model:` explicitly on **every** `Agent` call and every `agent()`
  in a Workflow script:
  - **Haiku** — mechanical, verifiable work with a right answer: greps and inventories, "is this
    file referenced anywhere", dead-code confirmation, running a test and reporting output,
    reading an endpoint and reformatting the JSON, docs/link drift, single-file find-and-replace.
    Pair with `effort: 'low'`.
  - **Sonnet** — the workhorse: reading a subsystem and reporting how it works, applying a
    described fix, writing a page or a test, drafting copy, most find-and-fix passes.
  - **Opus / Fable** — reserve for judgement that costs money if wrong: synthesis across many
    agents' findings, adversarial verification on money/auth paths, architecture and product
    decisions, anything touching the engine, payments or the brand bag. A verifier on a
    money-path finding is worth the tier; a verifier on a stale comment is not.
  Same rule for **scheduled routines**: a poller that usually does nothing does not need a
  frontier model. Fresh-session routines (`create_new_session_on_fire`) accept a `model` — set
  it. Self-bound routines inherit this session's model and cannot be tiered, so for those cut
  **frequency** instead, and prefer a fresh-session routine when the job needs no conversation
  context. Applied 2026-09-03: lock-celebration watcher → `claude-sonnet-5`; CUNA meme queue
  hourly → every 3h.
- ⛔ **Multi-agent BUDGET (owner, 2026-09-06, after the Normie Quest deep dive ran 18 hours:
  "this is unacceptable").** Measured cause, `docs/NQ_DEEP_DIVE_POSTMORTEM_2026-09-06.md`: 592
  agents through a box that runs **2–3 workflow agents at a time**, three verifier votes on every
  one of 201 findings (603 verifiers, mostly on P2/P3 polish), a third of the runs re-executed by
  resumes, and no output until the last vote. Rules: (1) a workflow script computes its agent count
  and prints the ETA (`agents × 2.5 min ÷ 2.5 concurrent`) BEFORE running anything — over **60
  agents or 90 minutes**, stop and ask the owner with the number; (2) P0/P1 get ONE verifier, money /
  PII / engine paths two more lenses, **P2/P3 never get a verifier**; (3) a finder returns at most
  10 ranked findings; (4) the findings list is written to `docs/` and shown to the owner the moment
  the Find phase ends — verification refines it, never gates it; (5) report at every phase boundary
  with the ETA, cut the plan when the ETA passes the budget; (6) never resume a workflow twice — one
  resume, or finish, or kill and synthesize from the journal on disk; (7) plan for 2–3 concurrent
  agents on this box, not N.
- ⛔ **PLAN ≠ EXECUTE for money.** For anything that moves funds, opens or closes positions, or
  resumes an engine: state the exact plan and STOP. Execute only on an explicit go. An owner
  message describing intent ("thinking we should Y") opens a discussion, not authorisation —
  parameters like fee tiers are his to pick. Reads are always fine.
- ⛔ **STOP MEANS STAY STOPPED.** When the owner says stop/pull/close, it stays stopped until he
  says restart. Before executing, disarm *every* automation that could undo it; after, re-verify
  a full tick-cycle later that it stayed done. (A session pulled treasury positions but checked
  the wrong project's paused flag — the live vault redeployed everything two minutes later.
  `/api/whirlpool/vault/status` without `project=` returns the CLKN project, NOT treasury.)
- **Telegram posts are SILENT by default.** Never `&loud=1` unless the owner says so in the
  moment.
- 📄 **"Send this to someone" means A PDF. Every time, without being asked** (owner, 2026-09-20,
  after a session delivered an on-chain report as a Docs link and then a `.md` file: *"I like
  everything as copy-paste, a PDF. This is nothing new."*). The moment a deliverable is for anyone
  outside this chat — a partner, a project's CEO, a judge, an investor — the default is:
  1. **a PDF file, delivered as a file**, named so it reads on its own
     (`NORMIE-onchain-report-2026-09-20.pdf`, not `report.pdf`); and
  2. **the text in chat, ready to copy-paste**, when it is short enough to paste.
  ⛔ Not a claude.ai link, not a Docs page, not a `.md` file, not "here are three options" —
  those are extra steps between him and sending it. Build it once, hand over the PDF, stop.
  How: write clean print HTML, then
  `/opt/pw-browsers/chromium-1234/chrome-linux64/chrome --headless --disable-gpu --no-sandbox
  --no-pdf-header-footer --print-to-pdf=<name>.pdf report.html` (the binary path moves between
  Playwright versions — `find /opt/pw-browsers -maxdepth 3 -type f -name chrome`), then
  `SendUserFile`. Writing the deliverable somewhere he then has to convert or export is the
  failure, not a smaller version of success.
- **Never commit secrets**, and don't put a model identifier in committed files.
- **Tell the truth about what you did.** If a check didn't run, say so. Most of the worst bugs
  here survived because something reported green on the wrong thing.
> Moved to .claude/rules/telegram-x.md (loads for `server.js`, `lib/telegram-*.js`,
> `lib/cuna-giveaway.js`) — the `tgSend`/`postToX` swallow-errors trap.

---

## Shipping: test on staging before production

The reason this exists: on 2026-08-13 a 3×-zoom change slid the game HUD off-screen and shipped
straight to live, because `main` auto-deploys with nothing between it and production and no check
could *see* the render. The fix is a real staging step plus a visual gate.

1. Build on **`develop`** → Railway staging auto-deploys it. Test there (desktop **and** a phone).
2. **Run the visual gate before every push:** boot a server, then
   `node normie-quest/test/nq-visual.cjs <baseUrl>`. It renders the title, the top HUD, all three
   characters, and the gravemite, and pixel-diffs each against `normie-quest/test/visual-baselines/`.
   Character/creature crops are *position-aware* (`window.__NQ_RECT` tells it where the sprite is),
   so a baseline can't silently frame empty background. It's a **regression detector, not a judge of
   taste** — "different from approved", not "good". When a change is intentional, re-approve with
   `--update`, **eyeball the new baseline PNGs**, and commit them (that PNG diff is the owner's review
   surface). CI runs it too and uploads diff images on failure. `NQ_RES=3 node …/nq-visual.cjs`
   reproduces the exact HUD break on demand.
3. Owner reviews staging + dashboard feedback → says go → **only then** promote `develop` → `main`.

⚠️ Two tiers. Right now only the **gravemite** (a stationary sprite) is a **hard gate** (threshold
5.0%, measured ~3.1% cross-machine at RES=3 — see the calibration note in `nq-visual.cjs`; ~1.9% was
the 2× figure). **Advisory** (reported + imaged, never blocks CI): the **text** surfaces (title, HUD — arcade
webfont, CI-measured 6.8% / 4.7% per-machine) and, pending a determinism fix, the **character**
surfaces. The characters flaked — the same unchanged game swung a char surface 0 → 4.4% between CI
runs because the player is still physics-settling when the shot is taken. The fix (tracked
TODO in `nq-visual.cjs`) is to settle + freeze the player before capturing, then restore the chars to
hard gates; likewise self-hosting the arcade font promotes title/HUD. A res=3-class break still can't
slip silently — it lights up every advisory at once. Details + the one-time Railway/Cloudflare staging
setup: `docs/STAGING_WORKFLOW.md`.

---

## Money: what you may and may not touch

The owner manages all liquidity positions **manually**. Read freely; touch nothing.

- ⛔ **WATCH-ONLY.** Don't rebalance, recenter, close, redeploy, add/remove liquidity, or
  buy/sell CLKN. Don't "take over." Observe and log.
- ⛔ **NO LIQUIDITY ENGINE RUNS FOR ANY PROJECT (owner, 2026-09-05: "none of the liquidity
  engines should be running for any project").** The live vault flag reads `paused:true` for all
  five projects (poke/cuna/dnc/rose/treasury) and survived three redeploys that day. The scoped
  `poke` engine in server.js — the one carve-out from watch-only granted 2026-08-19 (two Orca
  0.01% POKEAHOE pools at ±1% for VOLUME, signing with `MM_OPERATOR_SECRET_TREASURY`, touching
  POKEAHOE/USDC/SOL only) — is **OFF BY DEFAULT in code since 2026-09-05** (owner: "flip the code
  default to off too"). It registers its scheduler only with `POKE_ENGINE_ON=1` in Railway, set by
  the owner in the moment; `POKE_ENGINE_OFF=1` still wins as a kill; the project's own `paused`
  flag is a second, independent stop. Do not resume, un-pause, arm, or widen any engine without an
  owner ask in that moment — an intent statement is a discussion, not a go. Instant stop if one is
  ever running: `curl -X POST 'https://clucknorris.app/api/whirlpool/vault/pause?project=poke&key=…'`
  — the route is **POST-only**, so a browser hit or a bare `curl` (GET) falls through to the
  `/api/*` catch-all and returns `not_found`, which looks like "endpoint gone" in the middle of a
  stop. The 2026-08-31 recoup-baseline carve-out below is unchanged but moot while nothing runs.
- ⛔ **The brand bag is protected — with ONE owner-defined carve-out (2026-08-31).** The original
  bag is never sold. But the owner revised the blanket rule: a tight-quoting engine that ABSORBS
  someone's sell may sell that absorbed inventory back to recoup its quote funds ("those sells
  would show up on the chart anyway — it's only fair we recoup as our base funds for volume").
  Mechanism: `POST /api/whirlpool/vault/recoup-baseline?project=…&arm=1` snapshots current holdings as
  a protected baseline; `manualSwap` then allows selling ONLY the amount above it. Disarmed +
  baseline-less = the historic never-sell behavior, and that is the default everywhere. Also:
  **never buy CLKN with operator funds** without asking in that moment (owner rule, after
  unwanted inventory buys).
- 🗑️ **BULLEN engine removed 2026-10-03 (owner: "they are done, i am not helping them").** Code
  only: the engine loop, `/api/bullen-engine`, `/api/bullen-bootstrap`, the vault's BULLEN-gated
  branches and the one-armed-engine-per-wallet guard's fourth member are gone (the guard itself
  stays for cuna/dnc/rose). The persisted `bullen` project record, its paused vault state and the
  tokens/SOL the shared operator wallet still holds were deliberately NOT touched — that cleanup
  is the owner's act.
- ⛔ **The autonomous rebalancer is hard-killed in code** (`JUP_AUTO_REBALANCE_KILLED = true`).
  Re-enabling is a deliberate two-step opt-in. Don't, without an explicit ask.
- **Read balances ON-CHAIN, never with the product tools.** `/api/wallet-xray` (and the removed autopsy) are
  *activity scanners* — they undercount and miss holdings, and two wrong balance reports came from
  trusting them. Use `getTokenAccountsByOwner` (jsonParsed) for **both** token programs — legacy
  and Token-2022 — plus `getBalance`, POSTed to `/api/helius-rpc`.

Treasury wallet `2zMCUkE9pBjcC7ihtLqm28EsCoEHVmCdJYr5262EuPy8`. Canonical chart is the community
Meteora pool `64WXkHM4zyWUkYy32TfUeBV5wDAfdcUGDxe5ntM4xaTd`; engine pools are Orca. The venue
split is settled — don't re-debate it.

> Engine-implementation traps (the boot ratchets and `&durable=1`, the fail-open vault `paused`
> flag, kv arm keys, the two-key money journal) live in .claude/rules/money-engines.md and load
> for `lib/whirlpool-*`, `lib/orca-*`, `whirlpool-mm.js`, `lib/engine-decisions.js`,
> `lib/cuna-*`, `scripts/engine-sim-test.cjs`, `docs/CUNA_STAKING_RUNBOOK.md`.

---

## How access works (payment model — UNIFIED 2026-08-18, supersedes the 07-30 per-tool model)

Every gate resolves through the **connected wallet**: hold CLKN (free), pay a small SOL price
in one click, or sign a message where the gate is *ownership* rather than payment.

- **The unified tools pass** (X-Ray, Holders, Trace, Buy Special — the airdropper LEFT it on
  2026-09-22, free for everyone): hold **$10 worth of CLKN** (was $50 until 2026-09-22) → all
  free; else **0.05 SOL = 7-day pass to all of them**. ONE localStorage pass
  (`clkn_tools_unlock`), one client (`cluck-gate.js`), config at `/api/tool-gate/config`
  ($-amount → CLKN computed from the live price; env knobs `TOOLGATE_USD` (CLKN door, default
  10), `TOOLGATE_SKR_USD` (SKR door, default 20) and `TOOLGATE_OFF`;
  **the paid terms — lamports and days — are an append-only schedule in `lib/tool-pass-terms.js`
  resolved at the payment's block time**, so a bought pass never moves when the offer changes;
  `TOOLGATE_LAMPORTS`/`TOOLGATE_DAYS` env are ignored with a boot error since 2026-09-11).
  Pages preview free — the gate fires on RUN/SEND. Fail-open when pricing is down. The old
  per-tool thresholds (50k airdropper / 100k Buy Special) are RETIRED by this.
  **The SKR door (owner 2026-09-19, shipped 2026-09-22): in the Seeker app only, holding $20 worth
  of SKR (`SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3`, live-priced, never hardcoded; its OWN
  figure — `TOOLGATE.skrUsd`, published as `skr.holdUsd` on the config) opens the same free tier.** The app sends `doors:["skr"]` on `POST /api/tool-gate/session`; the website and the
  store editions send nothing and never grow the door. CLKN is always checked first; SKR only when
  asked; and **SKR never graces** — it only ever ADDS a grant on a verified qualifying balance, so
  the fail-open population is the CLKN one and only the CLKN one (Codex, round 13: the first cut
  graced on a missing SKR price, which admitted zero-CLKN wallets during a cold-start refresh).
  Comp is consulted before the holder cache, and the cache is keyed by wallet + doors. The decision
  is `lib/tool-pass-qualify.js` (pure, `scripts/tool-pass-qualify-test.cjs`); one `acceptPrice()`
  rule guards what either mint's price refresh may persist (finite, positive, inside the 10× band of
  a recent last-good). It is a PRODUCT boundary, not a security one — a hand-made request with the
  door gets what a CLKN holder already gets — and **nothing is gated behind SKR**.
  **The SKR-PAID pass (owner 2026-09-24 "a dollar in SKR would be plenty for 7 day pass", built
  2026-10-03; `docs/SEEKER_SKR_PASS_DESIGN.md`, Seeker app only):** the same 7-day all-tools pass,
  paid in SKR at `TOOLGATE.skrPass.usd` (the schedule entry's `skr: { usd }`, env
  `TOOLGATE_SKR_PASS_USD` overrides quoting only) live-priced from the same sanity-banded SKR price
  the holdings door uses. A dollar price in a moving token is pinned by a **server-signed quote**
  (`GET /api/tool-gate/skr-quote`, HMAC `{wallet, amountRaw, iat, exp}`, 10 min); the app pays exactly
  that and posts `{paySig, skrQuote}` (or `payKind:"skr"` to recover) to the session route.
  `lib/tool-pass-skr.js` verifies on chain: the payer is the wallet whose SKR balance FELL (never the
  fee payer), the SKR rose at `SOL_UNLOCK_WALLET`, and a parsed SPL transfer between them is the
  second witness; the payment must sit inside the quote's two-sided window on CHAIN time (the quote is
  authenticated without a clock check); it shares the `"sol:" + sig` consumed-signature namespace with
  the SOL pass. **One payment, one pass, one payer** (reviews of #421): a transaction in which more than
  one owner's SKR fell is refused for everyone, and the FIRST write of any redemption — SOL pass or SKR
  pass (the public `/api/verify-sol-payment` is retired, 410 since 2026-12-23: it had issued nothing
  since 2026-09-10) — is an atomic **leg claim** (`sigStore.claimLeg(sig, kind, wallet)`,
  one durable `"leg:"+sig+"|"+kind+"|"+wallet` entry) that every leg reads before anything else: a
  signature belongs to the first kind + wallet to claim it, recovery is only for that kind + wallet, and
  the shared `"sol:"+sig` key is the commit that follows. So a redemption that dies half-way can only be
  finished by the same kind and wallet — never by a co-signer or the other leg. **The quote has its own price guard**
  (`quotePriceGate`): at least 3 accepted ticks in the last 24 h and the price within 3× of their median —
  `acceptPrice`'s single 6 h anchor lets a cold start or a re-anchoring ratchet through, which is fine for
  the free-tier door and not for an amount to send. No SKR price → no quote (503) — SKR never graces; an RPC outage is `unavailable`, never
  a denial or a grant. The website and the store editions do not offer it (`skr-quote` is in the
  store edition's `forbidden`; the endpoint is in `SEEKER_API_RE`). Tests:
  `scripts/tool-pass-skr-test.cjs` (server end to end), `scripts/seeker-skr-pay-test.cjs` (client).
- transcript Tier-2 — connect & sign with `minHold: 0` (a graduate may hold no CLKN)
- The Hatchery is the one place you can still **pay** in CLKN, ~30% cheaper than the SOL price.
  Probe `/api/hatchery/config` for today's figure — it's computed live, so never hardcode it.

⛔ **Send-to-unlock is retired and its endpoint deleted.** Don't reintroduce a "send a unique
decimal and poll" gate without the owner asking. The public framing is his own: *we tried it, it
wasn't used, we can turn it back on any time, but for now we're simplifying to find out whether
that was the limiting step.*

---

## What's where

- `server.js` — the monolith (~11k lines): every endpoint, payment verification, Telegram/X
  automation, the trade poller, schedulers, static serving.
- `lib/` — `helius-trades` (buy tracking: Helius → GeckoTerminal →
  Solana Tracker, in that order), `solana-addr` (address primitives + DEX/locker/CEX tables),
  `rpc` (failover), `orca-whirlpools` + `whirlpool-vault` (liquidity engine), kv/sig/recap stores.
- `hatchery.js`, `securitycoop.js`, `whirlpool-mm.js` — Express routers mounted by server.js.
- `public/*.html` — vanilla tool pages. `src/` — the React school.
- Shared browser modules: **`cluck-wallet.js`** (the wallet registry + connect/disconnect — legacy
  injection AND **Wallet Standard** discovery since 2026-09-05, after a Jupiter Mobile user could not
  connect inside the wallet's own browser: standard-only wallets get a Phantom-shaped shim so pages
  need no changes; `scripts/wallet-standard-test.cjs` drives it with a fake wallet) and
  **`cluck-util.js`** (`esc` / `rpc` / `shortAddr` / `fmt` / `copyText`). Don't re-type these into
  a page — private copies drifted badly enough to cause real bugs.

⚠️ **The file a route serves is often NOT the file named after it.** Tool merges left old pages
behind: `/holders` + `/snapshot` → `token-holders.html`; `/buyspecial` + `/rose` →
`buyspecial-pro.html`; `/security-coop` + `/wallet-checkup` → `wallet-checkup.html`; `/liquidity`
+ `/liquidity-engine` → `liquidity-locked.html`. **Grep server.js for the route before editing a
page** — a session lost a whole polish pass to this.

⚠️ **`public/` is NOT mounted directly — it is served only through the vite build's copy in
`dist/`** (vite's default `publicDir` copies `public/` into `dist/`, which `express.static` mounts
after the explicit routes, server.js ~14428). So a file with no `app.get` route works in production
after `npm run build` but **404s on a no-build boot** (the CI visual gate, `node server.js` on a fresh
clone) and gets default cache headers — add an explicit route when you need headers or a no-build
boot. It also means every `public/*.html` is reachable raw at `/<name>.html` (the duplicate-URL path
the deleted-pages comment in server.js describes). The catch-all returns real 404s for `/api/*`
(JSON, any method) and for static-asset extensions, so a missing file fails loudly instead of being
served the React shell at 200.

---

## Things that will bite you

> Moved to .claude/rules/store-and-seeker.md (loads for `src/seeker/**`, `seeker.html`, etc.) — the
> Seeker cross-origin (`SEEKER_API_RE`) trap.
- **The whole scheduler block only starts if `TELEGRAM_BOT_TOKEN` AND `TELEGRAM_CHAT_ID` are set
  at boot.** Missing either → no alerts, lessons, radar, recap, graduation watcher. First thing to
  check when "the bot isn't doing X."
> Moved to .claude/rules/telegram-x.md (loads for `server.js`, `lib/telegram-*.js`,
> `lib/cuna-giveaway.js`) — the `X_AUTOPOST_PAUSED` carve-out list.
- ⛔ **The Cluck bot posts NOTHING in the OnlyRose room (owner, 2026-09-17: "make sure it is not
  posting anything in rose").** The only allows: the ROSE bot's own `roseTgSend*` path (it is
  disarmed; arming it is the owner's act), an operator naming the room outright on `/api/tg-test`
  (`chat=` / `project=`), and a buy comp the owner configured for that room. Everything else —
  welcomes, `/price`-style command replies, burn celebrations, vault alerts, spotlights — is
  refused there. This is a session-wide policy, not a path-scoped trap — a session that only runs
  a curl never loads `.claude/rules/telegram-x.md`, so it belongs here. Implementation and
  history: `.claude/rules/telegram-x.md`.
- **The CLKN X account has X Premium (owner, 2026-09-05), so brand posts may run past 280
  characters** — don't trim an owner-initiated announcement to fit the classic limit. The 280
  counter on the lock-and-earn page's announce card is for LOCKERS' own accounts and stays.
> Moved to .claude/rules/telegram-x.md (loads for `server.js`, `lib/telegram-*.js`,
> `lib/cuna-giveaway.js`) — the 1024-character Telegram image-caption trap.
- ⛔ **Never call `SystemProgram.transfer()` — or any web3.js layout encoder — in a browser page.**
  It encodes u64 through `toBufferLE()`, which needs the Node `Buffer` global browsers don't have,
  and we ship no polyfill. This silently killed three money paths at once. Use
  `splToken.createSolTransferInstruction()` in `public/airdrop-engine.js`; if you add a new
  instruction type, build it with `Uint8Array`/`DataView` and **diff its bytes against the library
  in Node before shipping.**
- 🛡️ **Phantom "may be malicious" on multi-signer txs:** the **connected wallet must sign FIRST**,
  then extra signers. Build unsigned server-side → `provider.signTransaction(tx)` →
  `signed.partialSign(base)` → submit raw. Never pre-sign server-side, and never
  `signAndSendTransaction` when a non-wallet signer exists. `/locker-room` is the reference impl.
> Moved to .claude/rules/normie-quest.md (loads for `normie-quest/**`) — the Phaser
> `setScrollFactor(0)` camera trap.
> Moved to .claude/rules/money-engines.md (loads for `lib/engine-decisions.js`,
> `scripts/engine-sim-test.cjs`, etc.) — the engine-boot ratchet trap.
> Moved to .claude/rules/telegram-x.md (loads for `server.js`, `lib/telegram-*.js`,
> `lib/cuna-giveaway.js`) — the full "admin routes that ACT are POST-only" trap (vault, giveaway,
> lock-celebration, tg-test, meme-queue, rose-buybot, and the in-process caller that got missed).
> Moved to .claude/rules/money-engines.md (loads for `lib/whirlpool-*`, etc.) — the "vault `paused`
> flag FAILS OPEN" trap and the two-kv-key money-journal trap.
- **Escape anything from an API, URL or chain metadata before `innerHTML`** — token names and
  symbols are attacker-controlled. Use `CluckUtil.esc`; five hand-rolled copies were missing the
  single-quote escape.

---

## Conventions

- **Typography:** `var(--body)` (Chakra Petch) for body copy, `var(--disp)` (Anton) for headings
  and chips only, `var(--mono)` for data. **The type scale lives in `theme.css`** — prose 15px in
  `--body-text`, small print floored at 12.5px. Change it there, once. Never write literal
  `'Anton', sans-serif` or `system-ui` in a page.
- **Never redefine a theme token inside a page.** A page-local `:root` shadows `theme.css`, and
  aliasing a name to itself (`--disp: var(--disp)`) is discarded by CSS — silently dropping every
  heading to the inherited font.
- ⚠️ **CSS specificity compares class count before element selectors.** `html body .foo` (0-1-2)
  LOSES to a page's `.card .foo` (0-2-0). Match the class depth; piling on `html body` never
  helps. This bit twice in one day.
- **Disabled CTAs go neutral grey**, not dimmed orange — a faded gradient on dark reads as broken
  rather than inactive.
- **Anywhere a user can connect a wallet, they must be able to disconnect** — show which wallet is
  connected, call the provider's own `disconnect()` *and* clear local state.
- Tool pages are vanilla HTML + inline JS; the school is React.

## Security messaging — always credit RootCrak + drop the referral (owner, 2026-08-04)

Whenever we talk about security publicly — X, Telegram, the site, investor/grant copy — **credit
RootCrak** and **include our referral link**. They're the security-scan partner whose findings we
act on (the homepage footer badge is theirs), and the referral is a standing ask.

- RootCrak X handle: **@ro0TCr4k**
- Our referral link: **https://rootcrak.com/?ref=clucknorris** (use this exact URL — the
  `?ref=clucknorris` is what credits us)

Keep the claim honest — only say a finding is *fixed* when it actually is. As of **2026-08-04**
both are LIVE: the Cloudflare WAF/CDN cutover, AND the `CF_ORIGIN_SECRET` origin-lockdown (a
Cloudflare Request-Header Transform Rule injects `X-Cluck-Edge-Auth` on all requests; the origin
403s anything without it, so direct-to-origin-IP access can no longer bypass the WAF; `/healthz`
is exempt). ⚠️ If you ever rotate the secret, change it in BOTH the Cloudflare rule and the Railway
env var, rule first — arming the env var before the rule injects the header 403s the whole site
(it happened twice on 2026-08-04). Full runbook: `docs/CLOUDFLARE_WAF_RUNBOOK.md`.

---

## Verification: check every form, not one form

This cost a full day. Four times in one session a "done" was wrong because one spelling of a
thing was checked and the whole class assumed clear:

1. `function esc(` was migrated everywhere — six copies written `var esc = function` /
   `const esc = s =>` survived, one carrying an XSS gap.
2. Seven `const WALLETS = {` literals were consolidated — three more detectors named
   `adDetect()`, `getProvider()` and an in-IIFE `detectWallets()` survived.
3. Rendered-page measurement said "all clean" while text built in JS template strings was still
   tiny — the pages were measured **idle**, and these tools are renderers.
4. A source scan said "zero remaining" while CSS class rules were still small — there the size is
   in the sheet and the sentence is in the markup.

**Rendered measurement and source scanning have complementary blind spots. Run both.** Read a
harness's own status flag before believing its numbers — an autopsy that never ran
(`REPORT RENDERED: false`) silently re-measured the idle page and got reported as a result.

An audit that finds "109 rules under 12.5px" is a **map of where a trap can recur, not a to-do
list** — only two carried prose; the rest were labels doing their job.

---

## Secrets & environment

The repo ships zero secrets; a fresh clone has none. They live in **Railway** (the app) and the
Claude-web environment config. Names: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `HELIUS_API_KEY`,
`BAGS_API_KEY`, `ANTHROPIC_API_KEY`, `SOLANA_TRACKER_API_KEY`, `SOLSCAN_API_KEY`,
`PREMIUM_ACCESS_KEY`, `BUYCOMP_KEY`, the four `X_*` keys, the three `GOOGLE_*` keys,
`HATCHERY_TURBO_KEY`, `HATCHERY_FEE_LAMPORTS`, `DATA_DIR`, `MM_OPERATOR_SECRET` (unset = the
autonomous vault is fully off, a safe no-op — use a wallet holding only the MM float, never the
treasury or a mint authority).

Optional, all safe unset: `POKE_ENGINE_ON` (=1 is the ONLY thing that starts the scoped POKEAHOE
vault scheduler — off by default since 2026-09-05, see the Money section; `POKE_ENGINE_OFF=1` still
kills it), `FALLBACK_RPC_URL`, `HELIUS_API_KEY_2`,
`RPC_DEBUG`, `JUPITER_API_KEY`,
and the ElevenLabs TTS set (`ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL`,
`TTS_DAILY_CHAR_CAP`) — unset means read-aloud falls back to the free browser voice.

The Helius usage monitor (`lib/helius-monitor.js`, silent operator-chat alerts + a ~13:00 UTC digest; see
`docs/helius-usage-log.md` "Monitoring") is on by default and tuned by `HELIUS_SPIKE_ALERT_OFF=1` (kill),
`HELIUS_SPIKE_MIN_PER_HOUR` (600), `HELIUS_SPIKE_FACTOR` (3), `HELIUS_SPIKE_CALLER_MIN_PER_HOUR` (600),
`HELIUS_PROXY_IP_ALERT_PER_HOUR` (300), `HELIUS_SPIKE_MIN_PER_DAY` (7200), `HELIUS_SPIKE_DAILY_FACTOR` (2) and
`HELIUS_DIGEST_HOUR_UTC` (13). Any new direct call to Helius must go through `heliusUsage.hfetch`/`fetchAs`
(or `rpc.rpcFetch`); `scripts/helius-usage-test.cjs` fails on a bare `fetch()` aimed at Helius.

**The school ships in TEN languages** — en / es / hi / it / pt / vi / zh / ko / tr / id (ko, tr, id
added 2026-09-30, owner: "lets make it 10 languages total offered"). That's the number to quote in
grant material. Translations live in `public/i18n/*.json` (+ `*.school.json`, `*.locker.json`); keep
the count in sync when adding one. ⚠️ A new language is wired into MANY lists, not one — `public/i18n.js`
(picker + detection), `public/read-aloud.js`, `server.js` (`AI_LANGS`, `I18N_MT_LANGNAMES`,
`ttsLangCode`), `classroom.html` / `crypto-school.html`, `src/shared.jsx`, `scripts/build-curriculum.cjs`
and the `LANGS` arrays in the audit/tests, plus the `/learn` asset pages (`LEARN_TR_LANGS`, the
chrome dictionaries in `lib/learn-pages.js` and `data/learn-assets.<lang>.json`, all ten since
2026-10-06). `scripts/lang-lists-test.cjs` (CI) fails when a picker language is missing from any
server-side list — Italian was missing from the tutor's `AI_LANGS` until 2026-10-06. Not yet
extended (owner call, follow-up): the pinned google/ios store bundles, which stay at seven (`excludeLangs` in `store-edition/store-edition.json` makes
`build-store-edition.mjs` drop ko/tr/id from the shipped picker and dictionaries; extend
`store-render-scan.cjs` and remove it to ship ten).

Persistence: a Railway volume at `/data` (consumed signatures, graduation tracker, scheduler
timestamps, analytics, transcripts) survives redeploys.

**The app's own Claude calls:** Sonnet paths use `claude-sonnet-5-5` (migrated from
`claude-sonnet-5` 2026-09-29) and all pass `thinking: {type:"between_tools"}` + `output_config:
{effort:"high"}` deliberately — don't remove them. Sonnet 5.5 400s on `thinking:{type:"disabled"}`
(`between_tools` is its no-thinking setting: effort `high` or below only, no other field in
`thinking`), and omitting `thinking` turns adaptive thinking on, where `max_tokens` caps thinking +
answer together and truncates short-form copy going out to X/Telegram. The responses are read by
block type through `claudeText()`, never `content[0]`. Effort levels were recalibrated on 5.5, so
`high` is the closest to the old behaviour and `low`/`medium` is a measured cost saving to try on
staging, not a default. Haiku paths stay on `claude-haiku-4-5-20251001`. No
`temperature`/`top_p`/prefills/forced `tool_choice`. `scripts/claude-models-test.cjs` (CI) pins the
shape. `scripts/lock-celebration.sh` still passes `--model claude-sonnet-5` to the CLI (not the app).

---

## Build & check

- Run `npm start`. React: `npm run dev` / `npm run build`.
- After editing backend JS: `node --check server.js`, plus any lib you touched.
- CI (`.github/workflows/syntax-check.yml`) is the tripwire for a no-staging auto-deploy: syntax
  check on every backend file, an undefined-JSX-component guard, a curriculum count-drift guard,
  the Normie Quest geometry check, a headless smoke test that renders every screen and lesson, and
  the **Normie Quest visual-regression gate** (`nq-visual.cjs` — pixel-diffs the game's title, HUD,
  characters, and gravemite against committed baselines; catches the render-broke-but-built-clean
  class the smoke test can't see). **Each exists because something got past the previous set — don't
  remove them casually.** But they are DIFF-GATED, on pushes to `main`/`develop` as well as on PRs
  (owner, 2026-09-13: "if we don't touch the Normie game we don't need all the crazy checks"): the
  render and game jobs read the changed paths (and the server.js hunks) and skip when nothing can
  reach a page or the game; syntax + unit checks always run. Don't restore an unconditional full run.
- Cloud session recovery (containers reset mid-session):
  `git fetch origin --prune && git reset --hard origin/<branch> && npm install`. GitHub is truth.

---

## Open decisions — the owner's call, not yours

- **Buy Special / buy comp is OFF the main webpage (owner, 2026-09-21: "we are going to remove
  buy special/buy comp from the main CLKN webpage").** Scope confirmed the same day: public
  surfacing only — the homepage door, the Tools roundup card, the `/for-projects` step, the
  README and `/investors` copy. `/buyspecial`, `/rose`, the draw and dashboard pages, their API
  routes and the Telegram buy-comp engine all stay reachable by direct URL for ROSE and Hub
  operators. Don't put it back in a roundup, a door, promo copy or the tools catalogue.
  Seeker-app scope: moved to `.claude/rules/store-and-seeker.md` (loads for `src/seeker/**`,
  `seeker.html`, `store-edition/**`).
- **Buy Special lost its CLKN price.** Retiring send-to-unlock removed the 5,850-CLKN door priced
  on 2026-07-24 to be ~25% cheaper than SOL. Paying in CLKN is no longer possible there, only
  holding. That reversed a deliberate decision — re-raise it rather than assuming it's settled.
- **Nomadz — CLOSED (owner, 2026-09-17: "cancel the nomadz deal off completely, they never
  answered").** Nothing was ever built or published for it; don't build an education section,
  a feature, or a mention premised on it. Reopen only on a fresh owner ask.
- **ROSE buy-bot — DISARMED (owner, 2026-09-17).** "We only use the rose buy bot when needed …
  it can be disarmed completely for now"; the other buy bots cover it and the ROSE bot is for
  giveaways and announcements. kv `roseBuyArmed` is false on production and nothing at boot
  re-arms it (the kv key is the only switch). The $10 alert floor in `server.js` is moot while
  it is off — whoever re-arms it picks the floor in that moment; don't "revert to $1.75" as
  housekeeping.
- **Hub access when a project lapses — FROZEN (owner, 2026-09-17).** An unpaid or lapsed
  project's operator cannot change terms or arm anything; only the owner can. Operators may
  prepay: each payment adds a month on the END of `paidThroughUnix` (`lib/hub/access.js`
  `applyPayment`, and the pay page says so), so paying twice buys two months. Don't loosen the
  terms gate for lapsed projects.
- **The CUNA lock-to-earn balance accrued before the program stopped — UNDECIDED (owner,
  2026-12-24: "still deciding on the lock to earn cuna rewards").** Don't pay it, announce it, or
  zero it; whether it is owed is the owner's call.
- **CUNA on the Hub — HELD (owner, 2026-09-17: "do not duplicate cuna yet, we will get there").**
  The dedicated CUNA lock-to-earn payout handler in `server.js` stays; retiring it in favour of
  a Hub project is Phase 1b and needs an owner go.
- **Solana Foundation — CLOSED.** Denied again (owner, 2026-07-31), and every mention has been
  stripped: the `@SolanaFndn` tag on the daily lesson tweet and on the 4pm bump, "grant info" in
  the bot's About card, and the two application docs under `docs/`. Don't reapply, don't re-add the
  tag, and don't build work premised on Foundation support. `@solana` stays on the bump — that's
  the ecosystem the school teaches, not a funding claim. README and `/investors` never carried a
  Foundation claim; `/grant` was already retired to a 301.
- **CoinGecko — CLOSED.** Rejected three times; the owner decided against reapplying. Don't
  re-suggest it. The GeckoTerminal listing stays.
- ✅ **Graduation gate shipped 2026-08-19** (was: pure client assertion → treasury-paid cNFT).
  `/api/claim` now checks a server-side lesson ledger (`lib/school-progress`, fed by `/api/track`
  with an anonymous per-browser sid). Ran in **monitor** (log-only) until **2026-09-02** and has
  been **ENFORCING since**. The localStorage-backfill grandfathering (backfilled marks waiving the
  live-spread check) was **closed on 2026-09-17, two days before its published 09-19 sunset** (deep dive
  P0-004: the `bf` flag had no legitimacy check, so a script could skip the only anti-farm control in
  front of a treasury-signed mint). Backfilled marks still count toward the lesson total.
  Owner controls: `/api/school/grad-gate?key=…` (mode/thresholds/inspection), `GRAD_GATE_OFF=1`
  kill. A blocked claim still saves the transcript — it withholds the badge, sheet row, and mint.
  ⚠️ One claim tripped the gate between arming and 2026-09-17 and it could never be diagnosed —
  the only trace was a counter. Since 2026-09-17 (owner: "do whatever is best for people taking
  the course") every block is journalled (`recentBlocks` on the grad-gate route, bounded at 50,
  truncated ids, with what the ledger held for that session), the learner is told the actual
  cause and next step per gate code, the school queues a lesson mark whose beacon failed and
  re-sends it on load / online / before a claim, and a claim withheld for a short ledger re-sends
  the device's own marks so "try again" has something to find. ⚠️ Replayed marks all land in ONE
  five-minute window, so on their own they can never satisfy the live-spread check — which is why
  (Codex on #333) a live RE-PASS of a lesson is recorded (`r` beside the untouched first sighting
  `t`, `lib/school-progress.js` `mark`) and counts toward the spread, and the school reports
  every pass, not only the first. A learner recovers by doing real lessons a few minutes apart; a
  script gains nothing it could not do by sending first sightings later.
  `scripts/school-progress-test.cjs` pins it. Check `recentBlocks` before assuming a block was a
  script. `GRAD_GATE_OFF=1` is still the kill if it blocks real people. The grad-gate route's
  mode/threshold writes are POST-only since the same day (P2-113).
- **Never verified end-to-end:** no real lock, and no connect-and-sign
  with a real wallet has ever been exercised by a session — they need keys a cloud container
  doesn't have. They're also where the worst bugs have hidden.

---

## Removed — don't rebuild without an explicit ask

The Ultimate Challenge and Survival Simulator (zero diplomas issued in their entire life, and the
answer key was publicly readable), Cluck Score (gave good scores to tokens that then rugged), the
Coop Spinner slots (nobody played), `/curriculum` (laid out every lesson and quiz question on one
page), and Token Vitals. Git has them all.

**Token rewards for finishing a course** (owner, 2026-12-24: *"reward is gone for completing the
course, too many cheated"*). The school's CLKN graduate airdrop died on 2026-08-27 (sybil farming
caught on-chain); the Live Classroom's "claim CLKN" form went on 2026-12-24 — its route answers 410
and records nothing, and the admin list keeps the claims made before then. The free graduation NFT
and transcript are credentials, not rewards, and stay. Don't promise, build or announce a payout for
completing lessons without a fresh owner ask.

**Token Autopsy and its premium forensics add-on** (owner, 2026-12-24: *"lets just remove the token
autopsy completely, no on is using it"*). Gone: `/autopsy` and `/premium` (both 301 → `/tools`),
`/api/autopsy`, `/api/autopsy-premium`, `/api/token-card`, `/api/clkn-balance`, the Telegram
`/autopsy` command, `lib/autopsy.js` and `lib/premium-forensics.js`, and every link to it. LP Lab
lessons now point at Holders and Security Coop instead. What it shared and others still use moved
out: `heliusEnhancedBatched` → `lib/helius-enhanced.js`, `bagsFetch` → `lib/bags-context.js`,
`parseStPosition` → `lib/solana-tracker.js`. The wallet-ownership proof (`/api/premium-verify-sig`)
stays — transcript Tier-2 uses it.

**The Bags page and every Bags surface (owner, 2026-12-01: "ditch the bags page completely and drop bags from any of our stuff").** Gone: /bags (+ /launches, /bags-launches, now 301 → /tools), its feeds (/api/bags-proxy, -feed-prices, -near-grad, -graduated, /api/helius-tx), the launch radar, graduation watcher + lib/grad-tracker, the content engine, the Bags-hackathon X blitz, every @BagsApp tag, the /bags bot command, Bags trade/referral links. KEPT on purpose: the Bags API as a forensic CREATOR-CONFIRMATION source (lib/bags-context, autopsy, Holders/Trace "Bags-verified" labels, BAGS_API_KEY), CLKN's own fee facts (/api/fees, /api/reinvestment), factual launch history, and school lessons naming Bags as a launchpad example. Don't re-add a Bags link, feed or tag.
