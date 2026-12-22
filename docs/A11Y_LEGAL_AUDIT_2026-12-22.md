# Accessibility (WCAG 2.2 AA) + legal pages audit — 2026-12-22

Scope: clucknorris.app and the Seeker app (owner, 2026-12-22). normiequest.app and the CUNA sites are out of scope for this pass.

Owner facts: operator **CLKN Productions LLC** (owner, 2026-12-22: "it is CLKN Productions LLC"), governing law **Oklahoma**, age rule unchanged (school not directed to children under 13; wallet and crypto features need legal age where the user lives).

This is an engineering audit, not legal advice. The legal drafts need a lawyer's review before they are relied on.

## How it was run

- Automated: axe-core 4.14.1 on 116 routes × 4 (1280×800 and 390×844, dark and light) = 464 scans; no route failed to render. Scan script kept for re-runs.
- Manual: 7 reviewers by surface (shared shell/theme, wallet + gates + dialogs, React school, tools part A, tools part B, content pages, Seeker app) and 1 legal reviewer that compared every statement on /privacy and /terms against the code.
- Not covered: renderer results after a real input (idle pages only), contrast over live data, the two canvas games, the Google Play / iOS education edition build.

### Most widespread automated rules

- region: moderate, 58 pages, 597 unique nodes (2938 instances)
- landmark-one-main: moderate, 56 pages, 56 nodes
- color-contrast: serious, 31 pages, 231 unique nodes (920 instances); worst /school#select 63, /school 27, /school#clkn 22, /school#library 21, /lp-lab 19; white-on-#ff7a18 .cta = 2.6:1 on / and /education
- meta-viewport: moderate, 28 pages, 28 nodes (maximum-scale=1.0 / user-scalable=no; includes every Seeker route, both games)
- link-in-text-block: serious, 12 pages, 20 nodes (e.g. /about firechicken007 link 1.19:1)
- page-has-heading-one: moderate, 12 pages, 12 nodes
- label: critical, 6 pages, 18 nodes (/buyspecial-draw 7, /hatchery 5, /rosehorses, /jupverify, /holders, /locker-room)
- select-name: critical, 3 pages, 3 nodes (/rosehorses #tz, /jupverify #f_quoteAsset, /cuna-staking #dur)
- label-title-only: serious, 1 page, 1 node
- scrollable-region-focusable: serious, 1 page, 1 node
- target-size: serious, 1 page, 1 node

## Accessibility findings — 78 total (P0 5, P1 29, P2 33, P3 11)

P0 = blocks a disabled user from a core task; P1 = serious barrier; P2 moderate; P3 minor.

### tools-a

**[P1] No live regions on any part-A tool page or the shared JS: scanning status, errors, results and copy feedback are silent to screen readers** — 4.1.3 Status Messages (AA)

- Where: public/wallet-checkup.html:112,160-172 (#err, #results, 'SCANNING WALLET'); public/wallet-xray.html (spinner, #chat bubbles, #results); public/trace.html (.loading-spinner, results); public/autopsy.html; public/token-holders.html; public/firepit.html (progress/job status); public/listing-checkup.html:92-100 (#status, #err, #out); public/airdrop.html (record/send progress); public/cluck-gate.js, cluck-wallet.js, cluck-util.js
- Evidence: grep for aria-live|role=status|role=alert returns 0 hits in all 11 pages and all 4 shared modules. Examples: wallet-checkup sets res.innerHTML to 'SCANNING WALLET...' then render(d), and showErr() only writes text into a plain div. listing-checkup toggles #status display:none/block. A blind user presses SCAN and hears nothing: no 'scanning', no error, no 'results ready'. The tools are renderers, so this is their whole output.
- Fix: Shared layer: add two persistent empty elements (role=status aria-live=polite, role=alert) via cluck-util.js, e.g. CluckUtil.announce(msg, assertive) that writes a short message ('Scan finished: 2 open approvals, 1 risky holding'). Call it from each run()/showErr()/render() and from copy feedback. Add role=alert to every .err/.error-box container (they exist in the DOM before text is set), role=status to every .status/.progress block, and move focus to the results heading (tabindex=-1) after render.

**[P1] 'copy' controls in Wallet Checkup are href-less anchors: unfocusable, not keyboard operable, ambiguous name** — 2.1.1 Keyboard (A), 4.1.2 Name Role Value (A), 2.4.4 Link Purpose

- Where: public/wallet-checkup.html:176-181 (delegated click on a.copy), :215, :242-243, :259 (a.copy rendered per delegate/mint/holding); public/trace.html (5 copy sites); public/wallet-xray.html (1)
- Evidence: Rendered as <a class="copy" data-copy=...>copy</a> with no href, no role, no tabindex. An anchor without href is not in the tab order and exposes no role. The only handler is a click listener on #results. Name is the bare word 'copy' repeated for every row. Feedback is a 1.2s text swap to a check mark, not announced. Contrast: token-holders already does this correctly (button.hash-copy with aria-label 'Copy full hash').
- Fix: Shared: add CluckUtil.copyButton(text, label) (or a delegated handler in cluck-util.js) that renders <button type="button" class="copy" data-copy aria-label="Copy delegate address 4xyz..."> and calls CluckUtil.announce('Copied'). Replace the a.copy templates; style .copy as a link-looking button in theme.css.

**[P1] Main address inputs rely on placeholder only; Listing Checkup labels are not associated with their fields** — 1.3.1 Info and Relationships (A), 3.3.2 Labels or Instructions (A), 2.5.3 Label in Name (A)

- Where: public/wallet-checkup.html:104 (#addr); public/wallet-xray.html:209,218,261,471 (#walletInput, #mintInput, #chatInput, #txSearch); public/trace.html:223,225; public/autopsy.html:438 (#mintInput); public/token-holders.html:298,310,386,390 (#mintInput, #minBalance, #compareFrom/#compareTo selects); public/listing-checkup.html:73-83 (9 visible <label> with no for= and not wrapping); public/firepit.html:267-268 (#m-type label has no for=); public/airdrop.html:433,435 (#equalInput, #equalAmount)
- Evidence: These inputs have only placeholder text. axe does not flag them because it accepts a non-empty placeholder as a name, so the baseline is clean. Placeholder vanishes on typing, is low-contrast, and is not a reliable accessible name in all AT. Listing Checkup shows '<div><label>TOKEN NAME</label><input class="in" id="f-name">' with no for/id link, so clicking the label does nothing and screen readers announce an unnamed edit. #excludeBagsTeam in token-holders is the one axe did catch (a click-div row, not a label). Firepit's 'type BURN' confirmation, the most dangerous input in part A, has an unassociated label.
- Fix: Add for= to every <label> (listing-checkup: 9, firepit: 1) and add a visible label or at minimum aria-label to each placeholder-only input; a one-line shared helper .ck-field label pattern in theme.css (visible small label above field) lets pages reuse it. Wrap the holders exclude-team checkbox in a real <label>.

**[P1] Interactive div/span controls with onclick (toggles, filter chips, view chips, upload zone) are not keyboard reachable** — 2.1.1 Keyboard (A), 4.1.2 Name Role Value (A)

- Where: public/trace.html:232,284-286,304,318,326 (edu-head, WALLETS/CONTRACTS/DEX filter chips, three collapsible section headers); public/token-holders.html:251,303,810 (edu-head, toggle-row, view-chips rendered at :810); public/airdrop.html:422-426 (CSV upload area; the real <input type=file> is display:none at :137); public/wallet-xray.html:254 (scrim, decorative, ok)
- Evidence: 11 clickable <div>s with onclick, no role, tabindex, key handler or aria-expanded/aria-pressed. Trace's filter chips are the only way to isolate wallet-to-wallet transfers in the graph and are mouse/touch only. Collapsed sections cannot be expanded by keyboard, so counterparties, timeline and hop lists are unreachable. Airdropper CSV upload cannot be started by keyboard (paste mode is an alternative, which is why this is not P0). Chip on/off state is conveyed by styling alone (1.4.1).
- Fix: Convert to <button type="button"> (add aria-expanded on section toggles, aria-pressed on filter/view chips), keeping the class names so CSS is unchanged; make the upload zone a <label for=csvFile> or give it role=button tabindex=0 + Enter/Space handler and use a visually-hidden (not display:none) file input. Add a shared .ck-toggle reset style in theme.css so button elements look identical.

**[P1] Confirm-burn modal (Firepit) and Ask Cluck drawer (X-Ray) are not dialogs: no role, no focus move, no trap, no Escape; closed drawer stays focusable** — 2.4.3 Focus Order (A), 2.4.11 Focus Not Obscured (AA), 4.1.2 (A)

- Where: public/firepit.html:256-272, 741, 790-792, 1149 (#modal burn confirmation); public/wallet-xray.html:253-262, 154-155, 618-627 (#drawer, #askFab, openChat/closeChat); public/cluck-gate.js (pass modal, same pattern, not opened here)
- Evidence: Firepit modal opens with classList.add('show') only; grep finds no role=dialog, aria-modal, focus() or Escape handler. A keyboard or screen-reader user triggering 'Burn' (irreversible token destruction) is not told a dialog opened, focus stays on the page behind it, and the real Burn now/Cancel buttons are far from focus. The X-Ray drawer is hidden only with transform:translateX(100%), so its close button and #chatInput remain in the tab order (and read out) while visually off-screen; drawer-x is a bare 'X' glyph with no aria-label. Chat bubbles are not a live region either.
- Fix: Shared: a tiny CluckUtil.dialog(el, {opener}) helper (role=dialog aria-modal aria-labelledby, focus first control, trap Tab, Escape closes, restore focus) used by firepit, cluck-gate and any drawer; set inert/visibility:hidden on the drawer when closed; aria-label='Close' on .drawer-x; role=log aria-live=polite on #chat.

**[P2] Risk severity on Wallet Checkup rows and Trace graph/flow direction conveyed by colour alone** — 1.4.1 Use of Color (A), 1.3.1

- Where: public/wallet-checkup.html:41-43,257-258 (.row.sev1/sev2/sev3 border and tint); public/wallet-checkup.html:192-193 (stat values coloured red/amber/green only); public/trace.html:757-760, 281 (green inflow / red outflow edges and legend); public/autopsy.html:1298 (pnl-badge profit/loss colour)
- Evidence: A risky holding's severity (1 to 3) differs only by border colour and background tint; the text lists issues but never says 'high/medium/low'. Summary counts turn red or green with no word. Trace graph edges are stroke #10B981 vs #EF4444 only; the SVG has no role, title or desc (the counterparty list is a usable text alternative, but is not referenced from the graph). Badges elsewhere (Listing Checkup, Autopsy holder badges) do carry text/emoji and are fine.
- Fix: Add a text prefix from severity in the shared row template ('High risk: ...', 'Medium', 'Low') and a data-sev attribute styled in theme.css. For the graph add role=img with aria-labelledby pointing at a <title>/<desc> summarising 'N sources, M destinations; full details in the Counterparties list below', and mark child elements aria-hidden; add a dash vs solid stroke or arrowhead label for direction.

**[P2] Text inputs remove the outline and replace it with a border-colour change only; there is no global :focus-visible rule** — 2.4.7 Focus Visible (AA), 1.4.11 Non-text Contrast (AA)

- Where: public/theme.css:277-278 (.ck-input); public/wallet-checkup.html:26; public/wallet-xray.html:31; public/token-holders.html:63,216; public/trace.html:44; public/autopsy.html:60; public/firepit.html:81; public/airdrop.html:105,123,128,133; public/airdrop-signup.html:24; public/listing-checkup.html:29
- Evidence: Ten pages declare outline:none and swap border from var(--border) to orange/red/accent on :focus. A dark brown border to orange change on a dark card is a subtle shift, not a 3:1-contrast focus indicator, and for #addr in wallet-checkup (outline:none on the base rule, line 26) there is no focus rule at all. theme.css has no :focus-visible rule for buttons, links, chips or tabs; those fall back to browser defaults, which are hard to see on dark backgrounds.
- Fix: One rule in theme.css: :where(a,button,input,select,textarea,[tabindex]):focus-visible{outline:3px solid var(--focus,#FFD166);outline-offset:2px} and delete the per-page outline:none (keep the border colour as an extra cue). Do not redefine tokens in pages.

**[P2] Tables lack scope/caption; Firepit row checkboxes and sort/select controls have no accessible name; empty header cells** — 1.3.1 Info and Relationships (A), 4.1.2

- Where: public/firepit.html:140-141,176-182,214-219 (header cell width:34px empty), :544,:588 (per-token <input type=checkbox> with no label); public/token-holders.html:359,372,595,674,893 (th without scope, no caption/aria-label on #holdersTable/#historyTable); public/airdrop.html and airdrop-receipt.html (receipt tables)
- Evidence: Each burnable token row renders a bare checkbox; a screen-reader user hears 'checkbox, not checked' 20+ times with no token name, and the empty <th> gives no hint. th elements are present (good), but no scope="col" or <caption>, and hide-sm columns drop out at mobile so the table changes shape. Holders and Firepit are the pages where row-level selection drives irreversible actions.
- Fix: Render checkboxes with aria-label="Select <symbol> (<short mint>)" in the shared row templates; give the empty th a visually-hidden 'Select'; add scope=col to header templates and aria-label on each <table>; a .sr-only utility belongs in theme.css (grep shows none is shared).

**[P2] Information carried only in title= tooltips** — 1.4.13 Content on Hover or Focus (AA), 1.3.1

- Where: public/autopsy.html:1384 (behaviour override reason in title); public/firepit.html:541 (unpriced value title='Not priced...'); public/wallet-xray.html, trace.html (title attrs on badges and logos)
- Evidence: The reason a holder behaviour label was overridden, and the explanation that '?' means 'unpriced, not zero', exist only in title attributes: not shown on keyboard focus or touch, not dismissible/persistent, inconsistently read by screen readers. The firepit '?' is a span, so it is not focusable.
- Fix: Move the text into visible secondary text or an aria-describedby target; for '?' add a visually-hidden 'unpriced, value unknown'. A shared <span class="hint" tabindex=0> tooltip component in theme.css/cluck-util.js if tooltips are wanted.

**[P2] Tool pages lack a main landmark and skip link; heading structure inside rendered results is not guaranteed** — 1.3.1, 2.4.1 Bypass Blocks (A), 2.4.6

- Where: public/wallet-checkup.html, wallet-xray.html, trace.html, autopsy.html, firepit.html, airdrop.html, tools.html, listing-checkup.html (0 <main>; only token-holders has one); public/cluck-nav.js (injects <nav> but no skip link)
- Evidence: landmark-one-main and region are in the axe baseline across 56 pages; the addition here is that result sections are built as <div class="sec-title"> (wallet-checkup:237,255, e.g.) rather than headings, so a screen-reader user cannot jump between 'Open approvals', 'Risky holdings', 'Checks in this scan'. Result card headings are visual only.
- Fix: cluck-nav.js can wrap/mark the page container (document.querySelector('.wrap')) with role=main and inject a 'Skip to content' link once for all pages; change .sec-title templates to <h2 class="sec-title"> (class carries styling, no visual change).

**[P3] Decorative loading animations ignore prefers-reduced-motion; reflow of long addresses is handled inconsistently** — 2.3.3 / 2.2.2 (motion), 1.4.10 Reflow (AA)

- Where: public/wallet-xray.html:40, trace.html:56 (bobbing spinner emoji); public/token-holders.html:156,141 (td:last-child nowrap); public/wallet-xray.html:127, trace.html:145 (.tx-time nowrap)
- Evidence: Only one prefers-reduced-motion rule exists across theme.css and the pages. Long mints/hashes mostly use word-break:break-all (wallet-checkup:38, xray:90,128, trace:77,106,146), which is good; the holders table sets white-space:nowrap on the last column and relies on horizontal table scroll at 320px (not verified to scroll inside a focusable container, see axe scrollable-region-focusable).
- Fix: Add @media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}} to theme.css; wrap the holders/firepit tables in a div with tabindex=0 role=region aria-label for scroll.

### tools-b

**[P0] No result, error or progress message is announced to screen readers on the tool pages** — 4.1.3 Status Messages (AA); 3.3.1 Error Identification (A)

- Where: public/locker-room.html:324 (#cMsg; only role=alert in the whole set is #cAmbig :325); public/lp-rescue.html (#m-status, #m-sim, .status); public/project-burn.html:122 (#status), :186 (#m-status); public/hatchery.html:187 (#errorBox), :423 (#progress); public/swap.html:134 (#msg); token-lock.html, lp-scanner.html, order-book.html, pool-monitor.html, hub-desk.html, hub-pay.html
- Evidence: grep for aria-live|role=status|role=alert returns 0 hits in every page except locker-room (1). Messages are written by JS, e.g. locker-room.html:708 sets #cMsg.className='msg err' and textContent=prob. A blind user clicking Burn, Hatch, Withdraw or Create lock hears nothing: no 'confirming', no signature, no failure reason. The burn, hatch and recovery flows move money, so a silent failure is the worst case.
- Fix: Add one shared helper in cluck-util.js (CluckUtil.announce(el, text, 'polite'|'assertive')) and set role=status aria-live=polite on every .status/.msg/.progress/.result container, role=alert on .error-box and .msg.err. The containers must exist empty in the initial HTML so the live region is registered before the text is written. Use theme.css classes (.status, .msg, .error-box) so the attribute is added once by a small cluck-util init that tags them at DOMContentLoaded.

**[P0] Confirmation modals are not dialogs: no role, no focus move, no focus trap, no Escape, no focus return** — 2.1.2 No Keyboard Trap / 2.4.3 Focus Order (A); 4.1.2 Name, Role, Value (A); 1.3.2 Meaningful Sequence (A)

- Where: public/lp-rescue.html:117 (#modal-bg), :571 opens, :749 closes; public/project-burn.html:170 (#modal confirm burn), :197 (#rmodal receipt), :354 opens, :356/:531 close; public/hatchery.html:427 (#reviewModal final check before signing)
- Evidence: The modals are plain divs toggled by classList.add('show'); no role=dialog, aria-modal, aria-labelledby; project-burn and lp-rescue have no keydown/Escape handling at all (the only keydown is the Enter-on-mint input at project-burn.html:558). Focus stays on the button behind the overlay, so a keyboard or screen-reader user keeps tabbing the page underneath and may never learn that a permanent burn confirmation, a withdrawal preview or the pre-signing review is open. Background content is still reachable by virtual cursor.
- Fix: One shared module (cluck-util.js: CluckUtil.dialog(el,{labelledby,onClose})) that sets role=dialog aria-modal=true + aria-labelledby (existing h2/h3), moves focus to the first control (the Cancel button for the irreversible burn), traps Tab, closes on Escape, sets inert on siblings, and restores focus to the opener. Replace the three hand-rolled show/hide sites with it. Also give the receipt modal a close button reachable first.

**[P1] Visible <label> text is not programmatically tied to its field on nearly every form** — 1.3.1 Info and Relationships (A); 3.3.2 Labels or Instructions (A); 4.1.2 (A)

- Where: public/locker-room.html:257-321 (cName, cMint, cAmount, cRecipient, cCliff, cCliffPct, cDur, cInt select: 11 labels, 0 for=); public/lp-rescue.html (4 labels, 0 for=); public/hatchery.html (11 labels, 1 for=; #tokenDecimals flagged by axe); public/token-lock.html (5 labels, 0 for=); public/lp-scanner.html (8 labels, 0 for=); public/hub-desk.html (9 labels, 0 for=); public/order-book.html, pool-monitor.html, hub.html, hub-pay.html, hub-wallet.html (inputs with only placeholder or none); src/sections/LPLab.jsx:2292-3086 (labels use style={lab} with no htmlFor; zero aria-* attributes in the 3515-line file)
- Evidence: Pattern <label>Token mint</label><input id=cMint placeholder=...>: the label is a sibling with no for= and not wrapping the input. axe only reports a handful because placeholder text is accepted as a fallback name, which disappears once the user types and is not a label under WCAG 3.3.2; ~25 further inputs depend on it. Switch-control and voice users ('click Amount to lock') also fail to target the field.
- Fix: Mechanical fix: in cluck-util.js add CluckUtil.bindLabels() that, for any <label> without for= whose next element sibling (or descendant) is an input/select/textarea, assigns the field an id if missing and sets label.htmlFor; call it on DOMContentLoaded and after template renders. Longer term add for= in the markup. In LPLab.jsx add htmlFor/id (React useId) to the lab labels, and give each range slider aria-valuetext so the number in the label is announced.

**[P1] No global keyboard focus style; many pages remove the outline and rely on a faint border colour change** — 2.4.7 Focus Visible (AA); 2.4.11 Focus Not Obscured (AA); 1.4.11 Non-text Contrast (AA)

- Where: public/theme.css:277 (.ck-input outline:none; no :focus-visible rule exists in theme.css); public/lp-rescue.html:26; public/project-burn.html:48,78; public/hatchery.html:57,119; public/swap.html:43,59; public/lp-scanner.html:43; public/hub.html:26
- Evidence: theme.css contains zero :focus-visible rules and no prefers-reduced-motion block. Rendered probe at 320px focusing the first 60 controls: /hatchery 18 of 44 controls had no outline and no box-shadow; /lp-rescue 4 of 6; /hub/verify 1; /hub/wallet 1. The inputs that do keep an indicator swap border-color to orange or yellow on a dark field, a change of far less than 3:1 against the unfocused border. Sighted keyboard users cannot see where they are inside the money forms.
- Fix: Add once to theme.css: :where(a,button,input,select,textarea,[tabindex]):focus-visible{outline:3px solid var(--orange);outline-offset:2px} (pick a token with 3:1 on both light and dark backgrounds), and remove the per-page 'outline:none' declarations or leave them only where they set a replacement. Match class depth per AGENTS.md specificity note (:where gives 0 specificity, so page-local rules can still override deliberately).

**[P1] Quiz right/wrong and mode/option selection in the LP Lab is shown by colour only** — 1.4.1 Use of Color (A); 1.3.1 (A)

- Where: src/sections/LPLab.jsx:3212-3218 (answer buttons turn green or red); LPLab.jsx:2468, 2891-2894, 3000 (mode, trade-direction, fee-tier toggle buttons, selected = green border); LPLab.jsx:3042 (toggle cards); LPLab.jsx:3496 (lesson list, done = green tint)
- Evidence: After answering, the chosen and correct buttons change only bg/border/colour; the text 'CORRECT / NOT QUITE' at 3225 does not say which option is the correct one. The toggle buttons have no aria-pressed (0 aria attributes in LPLab.jsx), so the selected mode is unannounced; lesson 'done' is a tint only. A blind or colour-blind learner cannot tell the right answer or the active mode.
- Fix: Add aria-pressed={selected} to every toggle button; append visually present text to answer buttons ('✓ Correct answer' / '✗ Your answer') and set aria-describedby to the explanation; mark completed lessons with an icon plus sr-only 'completed'. Put a shared <Toggle> in src/shared.jsx so the 5+ copies share one fix. The one-liner for these controls is a shared pattern in src/shared.jsx used by both School and LP Lab.

**[P1] Landmarks and heading structure: no <main> or skip link on 13 of 17 tool pages; /lock/:mint and /lp-lab have no h1** — 1.3.1 (A); 2.4.1 Bypass Blocks (A); 2.4.6 Headings and Labels (AA)

- Where: locker-room, lock-of-fame, lp-rescue, project-burn, hatchery, token-lock, swap, lp-scanner, order-book, pool-monitor: no <main>, h1 present; /lock/:mint (server.js:11973): h1 count 0; /lp-lab (React section): h1 count 0, title only; THE LP LAB is an h2 at LPLab.jsx:3482; Hub pages hub.html/hub-demo/verify/wallet/compare do have <main> and h1 (clean); no page has a skip link
- Evidence: Rendered probe: main=false on 10 pages, skip=false on all. The shared cluck-nav.js header is followed by content with no bypass, so keyboard users tab through every nav link on each page load. The Lock Report served by /lock/:mint (a public record people share) has no heading at all.
- Fix: In cluck-nav.js (the shared header injected on each page) inject a first-focusable 'Skip to content' link and wrap or tag the first content container with id=main-content tabindex=-1 role=main when no <main> exists. Change the React LP Lab title to an h1, and add an h1 to the lock report template in server.js.

**[P2] Charts and canvases have no text alternative or are not hidden from AT** — 1.1.1 Non-text Content (A); 1.4.1 (A)

- Where: public/order-book.html:250 (<canvas id=depthCanvas> depth chart); public/locker-room.html:543 (#pvChart unlock-curve svg built in drawPreview); public/hub-sparkline.js (sparklines used by hub.html); public/lp-scanner.html top-strip
- Evidence: The depth canvas has no role=img/aria-label and no fallback content; the unlock-curve SVG has no title/role. The data is duplicated by adjacent tables (order-book) and by the baseTxt sentence (locker-room) so the information is not lost, but AT users encounter unlabeled graphics or an empty canvas. Bid/ask colour (green/red) is also paired with text headings, which is correct.
- Fix: order-book: role=img aria-label with a one-line summary generated from the same data (spread, top bid, top ask) and the existing tables left as the accessible data. locker-room and hub-sparkline.js: add role=img plus aria-label (or aria-hidden=true when the sentence below already says it). Do it inside hub-sparkline.js and the two render functions, once each.

**[P2] Wide data tables scroll horizontally in unfocusable wrappers; order-book tables have no wrapper** — 1.4.10 Reflow (AA); 2.1.1 Keyboard (A)

- Where: public/hub.html:53,241 (.tscroll), hub-compare.html:33,156, hub-desk.html:144-210 (inline overflow-x:auto), lp-scanner.html:218; public/order-book.html:263-334 (nine tables, no overflow wrapper or table-layout rule); public/locker-room.html:46 (.recent-row horizontal scroller), lp-scanner.html:111 (.top-strip)
- Evidence: Idle pages have no page-level overflow at 320px (scrollWidth equals clientWidth on all 17 routes probed), but results are only drawn after input; 4 to 6 column tables inside overflow-x:auto wrappers are scrollable by mouse/touch only because the wrappers lack tabindex=0, role=region and an accessible name (axe already flags one such region). Keyboard users cannot scroll them. The order-book tables were not exercised with live data.
- Fix: Shared scroller: in theme.css/cluck-util.js turn every overflow-x:auto wrapper holding a table into tabindex=0 role=region aria-label=<table title>. Wrap the nine order-book tables in the same .tscroll class. For the table headers add scope=col via the same helper.

**[P2] Multi-step money flows (Hatchery, Locker Room, Burn) expose no step structure or progress to AT, and validation errors are not tied to fields** — 3.3.4 Error Prevention (Legal, Financial) (AA); 3.3.3 Error Suggestion (AA)

- Where: public/hatchery.html (long single-page form + review modal + #progress), locker-room.html:257-325 (create-lock form + review preview), project-burn.html (token load, burn, confirm, receipt); errors set via textContent into one shared box (hatchery #errorBox, locker-room #cMsg)
- Evidence: The flows are single long forms with no fieldset/legend grouping (0 fieldset on 17 pages), no aria-invalid, no aria-describedby, no focus move to the first error. The confirmation step before permanent action exists (good: type BURN, confirm checkbox, review modal) but is only reachable via the unannounced modal above. The 'Type BURN' input lacks for=/aria-label bound to its label (project-burn has 2 for= of 3 labels, borderline).
- Fix: Group related fields with fieldset/legend (shared markup helper), put aria-invalid=true and aria-describedby on the offending field plus focus() on it when validation fails, and write the step result into the live region from finding 1. Implement in CluckUtil (one setFieldError(el,msg)) and call from the existing validators.

**[P2] Contrast and link-colour failures concentrated in hatchery, order-book, lock report and hub pages (axe, root cause)** — 1.4.3 Contrast (Minimum) (AA); 1.4.1 (A)

- Where: /hatchery (13 nodes); /order-book; /lock/<mint>; /hub/verify, /hub/wallet; /hub/demo/p/x (link-in-text-block 6 nodes); /lp-lab (19 nodes), /school LP section
- Evidence: Already counted by axe: sub text #9c7e68 on #202125 = 4.28:1, white on #ff7a18 = 2.6:1, orange/amber inline links 1.18:1 against surrounding text. Root cause is token values in theme.css (muted text, --orange used as text/button fill) and inline links with no underline, not individual pages.
- Fix: Fix in theme.css only: lift the muted-text token to at least 4.5:1 on the card surface, give orange buttons dark (#1a0f08) text instead of white, and add a global text-decoration:underline for links inside paragraphs. Do not patch per page (AGENTS.md: never redefine tokens locally).

**[P3] No prefers-reduced-motion handling in the shared CSS or tool pages** — 2.3.3 Animation from Interactions (AAA, best practice) / 2.2.2 Pause, Stop, Hide (A)

- Where: public/theme.css (0 matches); public/cluck-nav.js (0); only public/for-projects.html honours it
- Evidence: grep for prefers-reduced-motion finds one page in the whole public/ tree. Transitions and any pulsing/loading animation in the tool pages continue regardless of user setting. Low harm because nothing auto-plays more than 5 s that I found in these pages, but unconfirmed under load states.
- Fix: Add a single @media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}} to theme.css.

### content-pages

**[P1] No skip link anywhere, and the shared nav bar is last in DOM order so keyboard users reach it only after the whole page** — 2.4.1 Bypass Blocks (A); 2.4.3 Focus Order (A)

- Where: public/cluck-nav.js:121 (document.body.appendChild(bar)); 76 public/*.html pages load cluck-nav.js; /privacy; /clkn; /about; /tools; /alpha; /learn/*
- Evidence: Rendered check found no skip link on any of 29 routes. Tab-order test: on /privacy the first Tab stop is the mailto link and HOME/ASK CLUCK come 2nd-3rd even though the bar sits visually at y=12. On /about the first stop is the in-page anchor 'the portfolio' (y=362). On /clkn the first stop is BUY CLKN. The NAV#cluck-nav-bar is the last body child, after the content and the scripts.
- Fix: In cluck-nav.js insert the nav as body's first child (document.body.insertBefore(bar, document.body.firstChild)), or give it tabindex order via DOM position. In the same file inject a visually-hidden-until-focus 'Skip to main content' link as the first element. Also set role=main and id=main on the first .wrap/main-like container when the page has no <main>. One change covers all 76 pages.

**[P1] No help or contact route on almost any page; the only contact is a mailto buried in four legal pages** — 3.2.6 Consistent Help (A, WCAG 2.2)

- Where: /; /about; /for-projects; /clkn; /solana/*; /learn/*; /tools; /alpha; /stats; /rosehorses; /certificate/:id; /transcript/:slug
- Evidence: The scan found a mailto, contact, help or support link only on /privacy, /terms, /privacy/store and /terms/store (clucknorrisapp@gmail.com in each). None of the 25 other content routes has one. The footer and badge row on / has X, Telegram, Coinbase, About and RootCrak but no contact or support link.
- Fix: Add one 'Help / Contact' link in the same spot on every page, in the shared layer. Best option is a footer pill injected by cluck-nav.js next to the existing Listen and EN pills, plus a real <footer> on the server-rendered layers (lib/learn-pages.js, the certificate page). Link to a single /contact or /help page, or to the mailto if you keep it minimal. This is also needed for the legal work, since the terms and privacy policy now name CLKN LLC.

**[P1] Certificate pages (valid and not-found) are served without an html lang attribute** — 3.1.1 Language of Page (A)

- Where: server.js:14083; server.js:14084
- Evidence: /certificate/abc rendered lang="". Both inline templates start `<!doctype html><meta charset...>` with no <html lang>, no <main> and no landmarks. These are the pages a graduate shares publicly as proof of completion. These two are the only server.js templates with this shape.
- Fix: Change both templates to `<!doctype html><html lang="en"><head>...</head><body>` and wrap the body in <main>. Also switch the 404 variant to status text that is announced (h1 is fine). Better, move both into one small shared server-side page helper that emits lang, viewport, title, <main>, and the help link from finding 2.

**[P1] Infinitely looping decorative animation with no pause control and no prefers-reduced-motion support anywhere in the shared layer** — 2.2.2 Pause, Stop, Hide (A); 2.3.3 Animation from Interactions (AAA, best practice)

- Where: public/theme.css (no prefers-reduced-motion rule; line 275 .ck-pill .dot infinite pulse); public/education.html:93-96 (ember particles, infinite); public/index/home hero (8 infinite animations measured); /ask-cluck (10 infinite); /alpha (1); /clkn (1); 14 public/*.html files contain `infinite`
- Evidence: Rendered count of elements with infinite animation: home 8, /ask-cluck 10, /education 4, /alpha 1, /clkn 1. Only public/for-projects.html contains a prefers-reduced-motion query (1 of ~100 pages). The ember and glow loops run longer than 5 seconds, start automatically and sit beside content, which is the 2.2.2 case. No pause mechanism exists.
- Fix: Add one global block to theme.css: `@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}`. It must be unconditionally loaded, so also inject the same rule from cluck-nav.js for pages without theme.css. For strict 2.2.2 conformance also add a 'Reduce motion' toggle (localStorage) that sets a class on <html> which applies the same rule, and mention the toggle near the Help link.

**[P2] /learn and /learn/* asset pages (10 languages) have no landmarks at all: no <main>, no <header>, no <nav>, no <footer>** — 1.3.1 Info and Relationships (A); 2.4.1 Bypass Blocks (A)

- Where: lib/learn-pages.js:412-427 (HEAD template, `<body><div class="wrap">`); /learn; /learn/:asset; /learn/:lang/:asset
- Evidence: main=0, nav=0 on /learn, /learn/sol, /learn/es, /learn/es/sol, /learn/ko/btc, /learn/hi/sol, /learn/zh/sol. These are the pages indexed for search, so they are first contact for many users. The chain list on /learn is 18 links in a plain div, and the in-page 'Start the free school' / 'Free token tools' links are not in a nav.
- Fix: Fix once in lib/learn-pages.js: change the opening wrapper to <main id="main" class="wrap"> (and close accordingly), wrap the language names and the chain grid in <nav aria-label>, and wrap the footer links in <footer>. Combine with the skip link from finding 1. This single template change covers 26 assets x 10 languages.

**[P2] Learn language switcher: toggle button has no expanded state and language names carry no lang attribute** — 4.1.2 Name, Role, Value (A); 3.1.2 Language of Parts (AA)

- Where: lib/learn-pages.js:309-315 (langSwitcher); public/i18n.js (client-side picker, same pattern)
- Evidence: The menu is shown with `m.style.display='flex'` toggled by a button that has no aria-expanded or aria-controls, only a `title`. The visible label is '🌐 EN' (a two-letter code) and the title text is the only extended description. The menu items 'Español', 'हिन्दी', '中文', '한국어' are plain text with no lang attribute, so screen readers read them with the English voice and mangle them. The current item is a <span> with a ✓ and no aria-current. Escape does not close the menu.
- Fix: In langSwitcher add aria-expanded/aria-controls and update them in the click handler, close on Escape and on focus-out, and add lang="${lg}" hreflang="${lg}" to each <a> and aria-current="true" to the current item. Replace the ✓ glyph with a visually-hidden 'current'. Give the button an aria-label 'Language'. Apply the same lang attributes in public/i18n.js's picker.

**[P2] Transcript page renders its h1, content and every error state client-side with no live region and no heading in the error states** — 4.1.3 Status Messages (AA); 1.3.1 Info and Relationships (A); 2.4.6 Headings and Labels (AA)

- Where: public/transcript.html:80 (`<div class="loading">Loading transcript…`); public/transcript.html:~96-111 (h1 built in JS); /transcript/:slug
- Evidence: The initial HTML has no heading and no landmark; the h1 'OFFICIAL TRANSCRIPT' appears only after fetch. The 'No transcript found for this link.' and 'No transcript specified.' states are plain divs. There is no aria-live/role=status/role=alert in transcript.html, so a screen-reader user hears nothing after the 'Loading…' text. The ownership-verified line uses the emoji ✅ as its only status mark. axe reports the missing h1 here; the root cause is that the page is JS-only.
- Fix: Put a static <main id="card" aria-live="polite" aria-busy="true"><h1>Official transcript</h1> in the HTML and set aria-busy=false after render. Render error states as role="alert". Replace the bare ✅ with `<span aria-hidden>✅</span><span class="sr-only">Verified</span>` style text.

**[P2] Redundant and decorative-emoji naming noise in shared nav and card links** — 1.1.1 Non-text Content (A); 2.4.6 Headings and Labels (AA)

- Where: public/cluck-nav.js:118-120 (🏠 Home, 🛠️ All Tools, 🔥 Ask Cluck, emoji in a span without aria-hidden); /learn (18 chain links: `alt="BTC logo"` followed by the same text 'Bitcoin BTC'); / (𝕏 and ✈️ and 🔵 glyphs in social links); /tools (🔎 🔒 🔥 🧾 prefixed to card names)
- Evidence: Link names resolve to 'house building Home', 'fire Ask Cluck', 'mathematical double-struck capital X X', etc. On /learn each chain link announces 'BTC logo Bitcoin BTC' because the logo alt duplicates the adjacent text. The home page lists X and Telegram twice (𝕏 X / 𝕏 Twitter) to the same URLs.
- Fix: Fix in the shared helpers: add aria-hidden="true" to the emoji spans in cluck-nav.js pill(); in lib/learn-pages.js set the logo `alt=""` when the link already carries the name. Wrap emoji and the 𝕏 glyph in aria-hidden spans in the home/tools markup and drop the duplicate social row.

**[P2] Search-style input on every /learn page removes the outline and relies on a border colour change** — 2.4.7 Focus Visible (AA); 1.4.11 Non-text Contrast (AA)

- Where: lib/learn-pages.js:404 (`.ask-form input:focus{outline:none;border-color:var(--accent)}`); /learn/* (26 assets x 10 languages)
- Evidence: Focus test on /learn/sol: INPUT shows outline-style none, box-shadow none. The only indicator is a 1px border recolour from rgba(255,255,255,.09) to #FFB627, a thin change that is easy to miss and has a different design intent than other pages. The same input has no label or aria-label, only a placeholder (lib/learn-pages.js:519).
- Fix: Replace with `:focus-visible{outline:2px solid var(--accent);outline-offset:2px}` and add a global `:focus-visible` rule to theme.css (the AGENTS.md says tokens live there), and add aria-label="${esc(t.askPlaceholder(a.name))}" to the input.

**[P3] Navigation differs across content pages: three different top-level patterns for the same destinations** — 3.2.3 Consistent Navigation (AA)

- Where: / (top bar: Education, Tools, Ask Cluck, Enter School); /about (← CLUCK NORRIS HOME + anchor nav); /tools, /clkn, /alpha (← back link plus floating HOME / ALL TOOLS / ASK CLUCK); /learn, /solana (own header); /privacy, /terms (floating bar only)
- Evidence: The same destinations (home, tools, Ask Cluck) appear in different order, labels ('HOME', 'The Schoolyard', 'Start here', '← CLUCK NORRIS') and positions, and `All Tools` is hidden on /tools by design. cluck-nav.js hides items conditionally, so the set of links changes page to page. /learn pages have no site nav at all.
- Fix: Keep the floating bar but render the same three items in the same order on every page (disable instead of hide on the current page, using aria-current="page"). Add the bar's nav landmark to /learn through learn-pages.js and use one label for the home link.

**[P3] Links that open a new tab give no indication, and several cards give long concatenated names** — 2.4.4 Link Purpose (In Context) (A)

- Where: / (X, Telegram, Coinbase, RootCrak badge: target=_blank); /about (12 target=_blank links); /clkn (Chart, Jupiter, Locks); /tools (card link names include badges, e.g. 'Airdrop FREE Batch-send tokens to hundre…')
- Evidence: Home has 5 and /about has 12 links with target=_blank and no visible or accessible 'opens in new tab' text. The RootCrak badge link has no text and is named only by the SVG data-URI img alt 'Security verified by ROOTCRAK — Score: A+'. No generic 'click here' links were found (checked every <a> on 29 routes).
- Fix: Add a shared pattern in theme.css/cluck-util.js: `a[target=_blank]::after{content:" (opens in new tab)"}` visually hidden via an sr-only span, or add aria-label suffixes. For the tools cards split name from badge with aria-describedby so the link name is only the tool name.

### school-react

**[P0] The school is a single-URL SPA with no route announcement: static title, no focus move, no history, no main landmark, no skip link** — 2.4.3 Focus Order (A); 4.1.3 Status Messages (AA); 2.4.2 Page Titled (A); 2.4.1 Bypass Blocks (A)

- Where: src/App.jsx:2172-2247 (screen state machine, setScreen at 2224-2247); src/App.jsx:1455 (only h1, landing only); index.html:30 (static <title>)
- Evidence: Driven live with Playwright. Landing, Select, Lesson, Quiz, Library, LP Lab and Incubator all keep URL /school and document.title 'Cluck Norris: School of Crypto Hard Knocks'. Clicking LIBRARY, LP LAB, INCUBATOR or 'Start the 21-Class Course' leaves document.activeElement on the nav button, or on BODY when the clicked control unmounts (lesson open, quiz Next). A screen-reader user hears nothing when the content below changes and must re-navigate. The page has 0 <main> elements, no skip link, and the sticky nav is the only <nav>. Library, LP Lab and Incubator have 0 h1 and 1 h2 in total; Landing has 1 h1 and 0 h2/h3. The axe pass confirms landmark-one-main, region (4-15 nodes per screen) and page-has-heading-one on every non-landing screen.
- Fix: Fix once in App.jsx (the screen switch at ~2238). (1) Wrap the screen body in <main id="main" tabIndex={-1}> and add a skip link as the first child. (2) useEffect on [screen, lessonId, phase]: set document.title to '<Screen or lesson title> – Cluck Norris School', move focus to the screen's heading (give each screen one h1 via a shared <ScreenTitle ref> component, and demote 'Schoolyard' and lesson titles to h1), and write a polite live-region string such as 'Library loaded'. (3) Optionally pushState a hash per screen so Back works (2.4.3 and user expectation).

**[P0] Quiz options are plain buttons: no group or radio semantics, correct and wrong shown by colour only, result not announced, focus lost after Next** — 4.1.2 Name, Role, Value (A); 1.4.1 Use of Color (A); 4.1.3 Status Messages (AA); 3.3.1 Error Identification (A)

- Where: src/App.jsx:1700-1732 (quiz options, explanation, Next button); src/App.jsx:1573-1575, 1693-1697 (progress bars)
- Evidence: Live check: each [data-quiz-option] has role, aria-pressed, disabled and aria-disabled all empty. After answering, 0 aria-live or role=alert regions exist on the page, and the focused option stays active, so the screen reader says nothing. The selected-wrong option and the correct option are distinguished only by green/red border, background and text colour (App.jsx:1708-1711); the options carry no text or icon saying 'your answer' or 'correct answer'. The ✓/✗ heading says CORRECT/WRONG but does not say which option is the right one. Answered options remain enabled, clickable and focusable (pick() silently returns). After 'NEXT QUESTION' activeElement is BODY. The question counter 'QUESTION 1 OF 5' is plain text, and the two progress bars (lesson list and quiz) have no role=progressbar or aria-valuenow.
- Fix: In the Lesson quiz block: wrap options in <div role="radiogroup" aria-labelledby="qtext"> with role="radio" aria-checked per option (or real <input type=radio> in a <fieldset><legend>). After an answer set aria-disabled on the group and add a visible-text suffix to the picked and correct options ('Your answer, wrong' and 'Correct answer'), not colour only. Wrap the explanation in <div role="status" aria-live="polite"> (render the container always, fill it on answer), and move focus to the explanation or to the next question's text on Next (tabIndex=-1 ref). Give the progress bars role=progressbar with aria-valuenow, aria-valuemin, aria-valuemax and aria-label.

**[P1] Systemic contrast failures from two inline colours that repeat across every school screen** — 1.4.3 Contrast (Minimum) (AA)

- Where: src/App.jsx (all screens; #6B7280 and white-on-lesson-colour buttons); src/sections/Library.jsx, src/sections/LPLab.jsx, src/shared.jsx; src/shared/WebLessonStepper.jsx:112-135 (step counter and CTA)
- Evidence: axe on the live states: #6B7280 text on #130902/#0a0503/#160b04 measures 4.0-4.19:1 (needs 4.5) and fails on Landing (27 nodes), Select (63), Library (19), LP Lab (18), Incubator (7), lesson intro/steps, quiz and the step counter. White text on lesson-colour CTA fills measures 2.6:1 (landing 'Start the 21-Class Course') and 3.67:1 (quiz 'NEXT QUESTION'); #85400e on dark is 2.53:1 (belt chips on Select). Many of these are hard-coded inline hex values in JSX, so theme.css cannot reach them.
- Fix: One module-level palette in src/shared.jsx (MUTED='#9CA3AF', already used elsewhere and 6.9:1; dark text #1a0f08 on the light lesson fills, or darken per-lesson colours until white reaches 4.5:1). Then sed '#6B7280' to the constant across App/Library/LPLab/shared/stepper. Add contrast-checked lesson colours in the LESSONS table (l.color is both a text colour and a fill). Run axe to confirm.

**[P1] Text inputs suppress the outline with no replacement; some focus rings are 1px; fixed overlays can cover focused controls** — 2.4.7 Focus Visible (AA); 2.4.11 Focus Not Obscured (AA); 1.4.11 Non-text Contrast (AA)

- Where: src/App.jsx:1410, 1555, 1931 (outline:'none' inline); src/shared.jsx:213-215 (Ask Cluck input); public/classroom.html:66, 145-157; public/crypto-school.html:69 (textarea/input outline:none; :focus only changes border colour); public/theme.css:277-278 (.ck-input)
- Evidence: Tab order test: the transcript-lookup input reports outlineStyle 'none'; the other inputs set outline:none inline and rely on at most a border-colour change on a 1px border, which is not a 3:1 change against the field. Buttons get the browser default ('auto', 1px-3px) which passes but is not a designed indicator, and there is no :focus-visible rule anywhere in theme.css or the React app (only the Seeker css has one). At 320x600 the sticky nav is 157px tall (26% of the viewport) and the fixed Listen and language pills sit at y=413-451 over the content, so focused controls can scroll under them.
- Fix: Add one rule to theme.css: ':where(a,button,input,select,textarea,summary,[tabindex]):focus-visible{outline:3px solid var(--orange);outline-offset:2px}' plus 'scroll-padding-top' equal to the nav height and 'scroll-padding-bottom:64px' on html. Delete the inline outline:'none' on the inputs (inline style beats the sheet, so the inline value must go). In classroom.html and crypto-school.html replace the outline:none rule with the same ring. Make the nav non-sticky below 480px height or when zoomed.

**[P1] Accordions, nav tabs, locked lessons and click-divs lack state and semantics** — 4.1.2 Name, Role, Value (A); 2.1.1 Keyboard (A)

- Where: src/sections/Library.jsx:1211, 1272-1282 (topic and item accordions, ▲/▼ glyph); src/App.jsx:2230-2234 (screen nav buttons, no aria-current); src/App.jsx:1584-1594 (locked lessons); src/App.jsx:2224 (logo div onClick); src/shared.jsx:56, 63 (copy divs with onClick)
- Evidence: No aria-expanded or aria-controls exists anywhere in src/ (grep shows aria- only on the stepper). Library topic and item toggles announce only 'button' and read '▲' or '▼'. The nav buttons give no indication of the current screen except background colour. Locked lessons are enabled buttons whose onClick is a silent no-op, with opacity .5 and a 🔒 emoji as the only cue. Three non-semantic elements have onClick and cursor:pointer: the header logo (App.jsx:2224) and both copy-to-clipboard divs (shared.jsx:56,63) have no role, tabIndex or key handler, so a keyboard user cannot copy or return to landing via the logo.
- Fix: Create a small shared <Disclosure> button wrapper (aria-expanded, aria-controls, glyph aria-hidden) used by Library. Add aria-current="page" to the active nav button. Locked lessons: aria-disabled="true" plus visually-hidden text 'Locked. Finish the previous class first.' and hide the 🔒/✅ emoji from AT with a text equivalent ('Passed'). Convert the three click-divs to <button type="button">.

**[P1] Ask Cluck tutor: replies, errors and the daily-limit state are not announced; input has only a placeholder** — 4.1.3 Status Messages (AA); 3.3.2 Labels or Instructions (A); 4.1.2 (A)

- Where: src/shared.jsx:182-262 (AskCluck); public/crypto-school.html:145-340 (feed); public/classroom.html:283-404 (chat), 145-157 (answer textarea, wallet and social inputs)
- Evidence: No aria-live, role=log or role=status in shared.jsx, classroom.html or crypto-school.html (grep shows 0). A tutor reply or error is appended or set into state and a blind user hears nothing unless they re-navigate. The loading state is the text '...' on the Ask button. All the inputs (Ask Cluck, classroom answer textarea, gradWallet, gradSocial, lookup, claim wallet) rely on placeholder as their only name, which vanishes on input and is weak for 3.3.2. Tiny 9px 'ASK ANOTHER' and 'REPORT THIS ANSWER' buttons (shared.jsx lines ~246, 262) are also below the 12.5px floor in AGENTS.md.
- Fix: Render the answer container always as <div role="log" aria-live="polite"> (React) and on classroom.html / crypto-school.html add role="log" aria-live="polite" aria-relevant="additions" to #chat and #feed. Add aria-busy and a visually-hidden 'Cluck is thinking' status during load. Give every input an aria-label (or visible label) with the same text as the placeholder. Raise the 9px buttons to the theme small-print token.

**[P1] Headings are styled divs, so the outline is nearly empty** — 1.3.1 Info and Relationships (A); 2.4.6 Headings and Labels (AA); 2.4.10 Section Headings (AAA, advisory)

- Where: src/App.jsx (landing 1450-1560, Select 1564-1600, Lesson 1602-1730, Complete 1895-1990); src/sections/Library.jsx, src/sections/LPLab.jsx (3,500 lines, 1 heading per screen); src/shared/WebLessonStepper.jsx:128-135 (h3 only from step 2)
- Evidence: Measured per screen: Landing 1 h1 / 0 h2 / 0 h3; Library, LP Lab and Incubator 0 h1 / 1 h2 / 0 h3; Select 1 h2 only (no h1); quiz screen has zero headings: the question 'QUESTION 1' and question text are divs and a p. Lesson intro has the title as h2 with no h1. Section labels such as 'PICK YOUR POISON', 'PROFESSOR NORRIS NOTES', 'YOUR PROGRESS', lesson-list rows and Library item titles are all <div> or <span> in Anton font, so heading-navigation (H key) finds nothing and the lesson list cannot be traversed by heading.
- Fix: Introduce small shared components in src/shared.jsx (H1/H2/H3 taking the existing style props) and swap the label divs: one h1 per screen (screen title or lesson title), h2 for the section blocks (progress, terms, exam, report card, library topics), h3 for list items (lesson rows, library items). Make question text the heading of its quiz step and focus target (ties into the quiz fix).

**[P2] Read-aloud and language picker (public/read-aloud.js, public/i18n.js): unnamed stop button, no state exposed, menu lacks expanded and Escape, native names not tagged** — 2.4.7 Focus/4.1.2 Name, Role, Value (A); 4.1.3 Status Messages (AA); 3.1.2 Language of Parts (AA)

- Where: public/read-aloud.js:239-258 (Listen, Pause, Resume, stop ⏹); public/i18n.js:51-124 (language pill and menu)
- Evidence: Stop button's only content is the emoji ⏹ and it has no aria-label (read-aloud.js:255). The Listen button swaps textContent between Listen/Pause/Resume with no aria-pressed or live region; the 🌐 pill has a title but no aria-haspopup/aria-expanded, and the menu has no role, no Escape-to-close, and closes only on a document click (focus stays in a menu that vanishes). Menu items such as '中文', 'हिन्दी' are inside a data-i18n-skip wrapper without lang attributes, so a screen reader mispronounces them. Picking a language does location.reload(), dropping focus and any quiz or lesson position. The bar is a body-level div that is also not in any landmark, so the 'region' rule flags it. Positive: the read-aloud feature is a real aid, documents are skipped correctly with data-read-skip, and html lang is set to the chosen language.
- Fix: In read-aloud.js set stopBtn aria-label=L.stop (add to LABELS in all ten languages) and wrap bar in role="region" aria-label (translated); expose btn aria-pressed or a visually-hidden role="status" text. In i18n.js: btn aria-haspopup="true" aria-expanded toggled, menu role="menu" or a labelled list, Escape closes and returns focus to btn, each item gets lang="<code>" and aria-current on the active one. Replace reload with an in-place retranslate or restore focus to the pill after reload via sessionStorage.

**[P2] No prefers-reduced-motion handling for the pulsing and ember animations** — 2.3.3 Animation from Interactions (AAA) / 2.2.2 Pause, Stop, Hide (A)

- Where: src/App.jsx:1236, 1897, 2217 (pulse keyframes); public/theme.css:275 (ckPulse); public/classroom.html:85 (embers); public/crypto-school.html (embers JS)
- Evidence: grep for prefers-reduced-motion finds only scrollReveal.js and seeker css; theme.css and App.jsx have none. The infinite 'pulse 2s' on the landing logo and live dot, ckPulse on every .ck-pill dot, and the ember particles run forever for everyone. The auto-scroll helpers revealQuizResult and revealUnderClear (App.jsx:1621-1648) also scroll the window on every answer.
- Fix: Add one block to theme.css: '@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;scroll-behavior:auto!important}}', and gate the ember generator in classroom.html and crypto-school.html on matchMedia('(prefers-reduced-motion: reduce)').matches. Pass behavior:'auto' to the scroll helpers when reduced motion is set.

**[P2] Emoji and decorative images carry the meaning or add noise** — 1.1.1 Non-text Content (A); 1.3.3 Sensory Characteristics (A)

- Where: src/App.jsx:1452, 1468, 1568, 1898, 2225 (logo alt='Cluck Norris' repeated); src/shared.jsx:186, 198 (alt='CN'); src/sections/LPLab.jsx:3284, src/sections/Library.jsx:1233 (alt='CN'); src/App.jsx:1585 (✅ 🔒 as status), 1708-1720 (✓ ✗)
- Evidence: The same logo is announced as 'Cluck Norris' up to three times per screen and the chat avatar as 'CN'; both are decorative next to the visible name. Lesson status is conveyed by ✅ and 🔒 emoji only (read as 'white heavy check mark' or 'lock'), and every nav tab starts with an emoji that is read aloud before the label. The curriculum contains no audio/video lesson media (no <video>, <audio>, <iframe> in src/), so 1.2.x does not apply to the React school; classroom.html chat avatars already use alt=''.
- Fix: Use alt="" for the repeated logos and chat avatars, keep one meaningful alt in the header. Wrap emoji in <span aria-hidden="true"> and add visible or sr-only words ('Passed', 'Locked') beside them, using a shared <Emoji label> helper in src/shared.jsx.

**[P2] Graduation/claim and gate errors are visible-only: no alert role, no aria-invalid, not tied to input** — 3.3.1 Error Identification (A); 3.3.3 Error Suggestion (AA); 4.1.3 (AA)

- Where: src/App.jsx:1925-1960 (claim wallet input, claimError box); public/classroom.html:150-158 (grad claim, exam); src/App.jsx:1555 (transcript lookup that silently does nothing under 32 chars)
- Evidence: claimError renders in a coloured div with a ⚠️ prefix but no role="alert", the input has no aria-invalid or aria-describedby, and the disabled CLAIM button gives no reason to AT (wallet.length<32 keeps it disabled with no hint). The transcript lookup ignores Enter for short addresses with no message. A blind user cannot tell why the diploma claim or the lookup did nothing, and the graduation gate's per-code cause text (AGENTS.md notes the learner is told the cause) is never announced.
- Fix: Create a shared <FieldError id role="alert"> in src/shared.jsx; on error set aria-invalid on the input and aria-describedby to the error id and move focus to it; add a visible 'Paste your full 32-44 character address' hint linked by aria-describedby instead of silently disabling the button.

### seeker-app

**[P1] Viewport meta blocks pinch-zoom (user-scalable=no, maximum-scale=1.0)** — 1.4.4 Resize Text (AA) / 1.4.10 Reflow (AA)

- Where: seeker.html:13; store-edition builds of the same shell (edu edition)
- Evidence: Probed at 360x780 and 390x844: the live meta content is 'width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1.0, user-scalable=no'. axe lists it only as a per-route moderate hit on every seeker route. The root cause is a single line in the shell. Low-vision users cannot zoom any lesson, pool table or signing sheet, and these include 10 to 12.5px labels and monospace addresses that people must verify before signing. In the Capacitor WebView it also disables the OS accessibility zoom.
- Fix: Change the one line in seeker.html to 'width=device-width, initial-scale=1, viewport-fit=cover' (drop maximum-scale and user-scalable). The 16px input rule already prevents the iOS focus-zoom, so nothing else depends on the lock. Check the edu/store build output after the change so the pinned bundles inherit it.

**[P1] No focus move, announcement or title change when the bottom tab bar or in-app links switch screens** — 2.4.3 Focus Order (A) / 4.1.3 Status Messages (AA) / 2.4.2 Page Titled (A)

- Where: src/seeker/App.jsx:93-117 (ScrollToTopOnRoute, BottomNav); every seeker route
- Evidence: Tapping the Toolkit tab at 390x844: the URL hash changes and the h1 changes from 'School of Crypto Hard Knocks' to 'Toolkit'. document.activeElement stays on the nav link (A.seeker-navbtn). document.title is 'Cluck Norris' on all 21 routes I loaded. There are 0 live regions in the shell. ScrollToTopOnRoute only calls window.scrollTo. A TalkBack user swaps the whole page and hears only the tab's aria-current change. Keyboard focus also stays in the nav at the bottom, so reaching the new content means tabbing through the header and language picker first. The lesson stepper (School.jsx:417) already does this correctly with a tabIndex=-1 heading focus, so the pattern exists but only inside lessons.
- Fix: Extend ScrollToTopOnRoute in App.jsx, keyed on pathname and skipping the first mount. After the scroll, focus the first h1 in main (give it tabIndex=-1 if missing, preventScroll true) and set document.title to '<h1> - Cluck Norris'. One change covers every pane because each already renders exactly one h1. Skip the focus move for the lesson stepper's own step changes, which already manage it.

**[P1] Modal sheets (Confirm, PassGate) declare role=dialog aria-modal but never manage focus, Escape or the background** — 2.4.3 Focus Order (A) / 2.1.2 No Keyboard Trap (A) / 4.1.2 Name, Role, Value (A) / 2.1.1 Keyboard (A)

- Where: src/seeker/pane.jsx:143 (Confirm); src/seeker/passgate.jsx:291 (PassGate); used by Firepit, Burn, Locker, Hatchery, Airdropper, Swap, Holders, X-Ray, Trace, RentReclaim, CheckupRevoke
- Evidence: Neither component has a useEffect that focuses into the dialog, no focus trap, no keydown/Escape handler and no focus return. grep for focus, keydown and Escape in pane.jsx and passgate.jsx finds nothing relevant. The sheet opens at the end of the DOM while focus stays on the button that opened it. The main content and the tab bar stay reachable and are not inert. These are the irreversible-action confirmations (burn, reclaim, pay), the exact place where a screen-reader or switch user must read the consequence before they act. I could not open a sheet in the headless run because it needs a connected wallet, so this is verified from source only.
- Fix: Fix once in a shared modal wrapper used by both components: on open save document.activeElement, focus the dialog heading (tabIndex=-1) or the first control, set inert (or aria-hidden) on #root siblings or .seeker-shell, trap Tab, close on Escape through onCancel, and restore focus on close. Add aria-labelledby pointing at the h2 instead of a duplicate aria-label. Make the typed-confirm input aria-describedby the consequence paragraph.

**[P2] Typed-confirm input removes its focus outline and relies on a 1px border colour change** — 2.4.7 Focus Visible (AA) / 1.4.11 Non-text Contrast (AA)

- Where: src/seeker/seeker.css:855 (.seeker-confirm-type input:focus); public/theme.css:277 (.ck-input outline:none); src/seeker/school/school.css:571 (.seeker-step-body :focus outline:none, partly mitigated by :focus-visible on 572)
- Evidence: The type BURN/word gate before an irreversible burn sets outline:none and only changes border-color from var(--border) to var(--orange), a 1px change with low contrast against the dark sheet. The step-body rule is fine (it restores :focus-visible), but the other two are not. No other seeker control suppresses the focus ring. The default Chrome/WebView ring is two-tone and works elsewhere.
- Fix: Add a shared rule in theme.css: ':focus-visible { outline: 2px solid var(--orange); outline-offset: 2px }'. Remove 'outline:none' from .seeker-confirm-type input and .ck-input, or replace it with a 2px outline or box-shadow. Do not redefine tokens in the page.

**[P2] Language picker button has no expanded state, the menu does not close on Escape, and focus is not managed** — 4.1.2 Name, Role, Value (A) / 2.1.1 Keyboard (A) / 2.4.3 Focus Order (A)

- Where: public/i18n.js:79 (toggle created with title only); docked into src/seeker/App.jsx LangHost in the header
- Evidence: The toggle is a bare button whose only name is title='Language · 语言 · Idioma'. It has no aria-expanded, aria-haspopup or aria-controls. After opening the menu, pressing Escape left the language list visible, and focus stayed on the toggle rather than moving into the list. The menu items are unstyled buttons built with inline styles and no aria-current on the selected language. The toggle is 67x38px, which passes 24px but misses the 44px platform guideline. It is the first control after the brand on every screen, so a screen-reader user meets it first.
- Fix: In i18n.js: give the toggle an aria-label (the localised word 'Language'), aria-expanded and aria-haspopup='true'. Close on Escape and return focus to the toggle. Mark the active item with aria-current='true'. Give the toggle min-height:44px. Fixes the website and the app together, since the module is shared.

**[P2] Tab-bar labels at 10px and several 10.5 to 11px labels are below the rendered-type floor, and the shell does not follow the theme scale** — 1.4.4 Resize Text (AA) / 1.4.12 Text Spacing (AA) / 1.4.3 Contrast (AA)

- Where: src/seeker/seeker.css:163 (.seeker-navlabel 10px); seeker.css:104, 205, 363, 379, 726, 11px; seeker.css:686, 917, 10.5px
- Evidence: AGENTS.md floors small print at 12.5px in theme.css, but the primary navigation label is 10px Anton uppercase with .4px tracking. Under injected text-spacing (line-height 1.5, letter-spacing .12em, word-spacing .16em) 1 to 2 clipped or overflowing boxes per route appeared on /school, /tools, /tools/swap and /checkup, and no horizontal scroll appeared. With pinch-zoom locked (finding 1), these tiny labels cannot be enlarged at all.
- Fix: Set .seeker-navlabel to at least 12px, or fit labels using the 78px slot width, and raise the 10 to 11px rules to var(--small-text, 12.5px) in seeker.css. Add min-height instead of fixed height on clipped boxes, so text-spacing overrides do not cut text.

**[P2] Tap targets below the 44px guideline on common controls; the checkbox input itself is 20px** — 2.5.8 Target Size (Minimum) (AA)

- Where: Language toggle 67x38 (every screen); Library links 134-189 x 36 (src/seeker/school/Library.jsx); Step segments 162-177 x 28 (School.jsx progress strip); 'Add website and socials' toggle 40px (/tools/listing); checkbox inputs 20x20 (/tools/xray, /tools/airdrop, src/seeker/tools/*.css)
- Evidence: Measured at 360 and 390 wide across 21 routes: nothing is under 24x24 except two native checkboxes at 20x20. Both sit inside a label of 32px and 79px, so the wrapping label is a valid larger target. Everything else passes the 24px AA minimum but misses the 44px target the shell comments promise. The tab bar (72 to 78 x 56) and the primary action buttons (44 to 48px) are sound.
- Fix: One rule in seeker.css: '.seeker-library-link, .seeker-step-seg, .seeker-listing-more-toggle, [data-clkn-lang-host] button { min-height: 44px }'. Add 'input[type=checkbox]{ width:24px; height:24px }' to the shared tool stylesheet.

**[P2] Web manifest locks portrait; the Capacitor orientation setting could not be checked** — 1.3.4 Orientation (AA) / 1.4.10 Reflow (AA)

- Where: public/manifest.webmanifest:8 ('orientation': 'portrait'); Android/Capacitor project (not in this repo)
- Evidence: The manifest used by the site's installable PWA declares portrait. The Seeker app itself is a Capacitor bundle whose native manifest (screenOrientation) is not in this worktree, so I could not verify it. docs/SEEKER_DEMO_STORYBOARD.md:129 says portrait throughout for the demo, not as a lock. The shell's CSS handles landscape (safe-area left/right insets and a 700px tablet rule), and I saw no horizontal scroll at 360 or 390 wide. Locking portrait fails 1.3.4 for users whose device is mounted in a fixed landscape position.
- Fix: Remove 'orientation' from public/manifest.webmanifest (or set 'any'). In the native wrapper, confirm no android:screenOrientation=portrait or capacitor orientation lock is set. This is a wrapper check, not a repo change.

**[P3] Ask Cluck composer relies on a placeholder for its name; progress and chat semantics are thin** — 3.3.2 Labels or Instructions (A) / 4.1.2 Name, Role, Value (A)

- Where: src/seeker/AskCluck.jsx (textarea .seeker-ask-input); src/seeker/school/School.jsx:55 (role=img aria-label '0 / 64')
- Evidence: The textarea markup is class, maxlength=2000, rows=1 and a placeholder 'Ask a question…', with no label or aria-label (axe accepts a placeholder, but the name vanishes once typing starts and is not a visible label). The school progress bar is a role=img with aria-label '0 / 64', which does not say what is being counted. Several progress strips on /school are announced as unlabelled counts.
- Fix: Add aria-label={t('Ask a question')} to the textarea. Change the bar label to tf('{done} of {total} lessons complete') or give it role=progressbar with aria-valuenow, aria-valuemin, aria-valuemax and aria-valuetext.

**[P3] Looping blink animations ignore prefers-reduced-motion** — 2.3.3 Animation from Interactions (AAA) / 2.2.2 Pause, Stop, Hide (A)

- Where: src/seeker/seeker.css:549 (seeker-ask-blink); src/seeker/tools/tools.css:49 (seeker-tool-blink)
- Evidence: Both are infinite 1.1s opacity loops shown only while a request is pending. In the whole seeker tree the only prefers-reduced-motion rule is one for toolcard :active (toolshome.css:130). With reducedMotion:'reduce' set, a count of animated elements on an idle /ask was 0 because the loops only run while thinking or loading. The smooth scroll in lessons already honours reduce through scrollBehavior().
- Fix: Add one shared '@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration:.01ms !important; animation-iteration-count:1 !important; transition-duration:.01ms !important } }' to theme.css, or at minimum disable the two blink animations in their own sheets.

**[P3] Lesson swipe gesture: sound, listed so it stays that way** — 2.5.1 Pointer Gestures (A)

- Where: src/seeker/school/School.jsx:430-452
- Evidence: Swipe between lesson steps is single-pointer and horizontal only, and it is not the only path. Back and Next buttons and tappable progress segments do the same job. Swipes starting within 24px of the screen edge, on inputs or when text is selected are ignored. No path-based or multi-touch gestures exist anywhere in src/seeker.
- Fix: No change. Keep the Back/Next buttons if the swipe is ever extended to other screens.

### wallet-gates-dialogs

**[P0] No wallet, signing, payment or error message on the website reaches a screen reader** — 4.1.3 Status Messages (AA)

- Where: public/cluck-gate.js:115 say() and :135 <div class="ckg-status"> (tools-pass card on /wallet-xray, /holders, /snapshot, /trace, /listing-checkup, /buyspecial, /rose); public/cluck-gate.js:435-442 finish() removes the card, and its success line, after 1.2 s; public/firepit.html:122 #status, :274 #m-status, :309 setStatus(); public/airdrop.html #errorBox (showError), public/swap.html:170 say() into #msg, public/cuna-staking.html:798-801 and :831-834 (innerHTML / <p class=bad>); About 74 status or error containers across 29 public pages; the only live region on the whole website is one role=alert at public/locker-room.html:325
- Evidence: Keyboard-only Playwright run on /wallet-xray (fake injected wallet, stubbed /api/tool-gate/session). Pressing RUN put the pass card in the page with no announcement, and the page has 0 [aria-live]/[role=status]/[role=alert] nodes. The card then wrote 4 messages with a MutationObserver watching, and none were in a live region: "Connecting Phantom…", "Phantom · 7xKX…gAsU — checking your CLKN…", "Approve the signature in your wallet — it is not a transaction.", "This wallet holds 12 CLKN (≈$0) — the free tier needs ≈158,094 … PAY unlocks all tools for 7 days." On the PAY path, "Loading payment libraries…", "Approve the 0.05 SOL payment in your wallet…" and "Payment failed: User rejected the request." were also silent. For a holder, "✓ Phantom — 999,999 CLKN. All tools free while you hold." disappeared with the card 1.2 s later. A sweep connecting a wallet on 15 pages found liveRegions=0 on 
- Fix: Shared layer, once: (1) In public/theme.css add one `.sr-only` visually-hidden utility (none exists today). (2) In public/cluck-util.js add `CluckUtil.announce(text, {assertive})`. On first use it creates one polite region (role=status) and one assertive region (role=alert), both `.sr-only`, appended to body. It clears the region, then sets the text on the next frame so repeated messages are re-read. (3) In cluck-gate.js buildCard, give `.ckg-status` role="status" aria-live="polite" aria-atomic="true". Route say(msg, ok) failures through CluckUtil.announce(msg, {assertive:true}). In finish(), announce the success line before removing the card, or keep the card until the replayed tool renders. That one file covers every gated tool. (4) Each page already has a single status helper (setStatus/say/showError/showErr). Add one CluckUtil.announce call inside each helper, or add role=status / ro

**[P1] Every wallet step sends keyboard focus back to <body>: connect, disconnect, the pass card, busy buttons, and re-rendered rows** — 2.4.3 Focus Order (A)

- Where: public/cluck-gate.js:177 (picker row hidden), :188 (CONNECT hidden), :327 (PAY disabled while focused), :438 (card removed), :459-465 (card inserted, scrollIntoView only, no focus); public/airdrop.html:655-670 syncWalletUi and :693 disconnectWallet; public/firepit.html:348 and :362-369; public/cuna-staking.html:798-813 and :857-863 (innerHTML replaces the focused button); public/hatchery.html, /token-lock, /buyspecial (buyspecial-pro.html), /jupverify, /hub/apply (same pattern); public/firepit.html:625 render() rebuilds the tbody via innerHTML on every checkbox change; public/wallet-xray.html:324 runBtn.disabled=true on the focused RUN button; src/seeker/passgate.jsx:339 "Check my wallet" disables itself; :409 "Not now" closes without returning focus; src/seeker/Disconnect.jsx onDisconnect removes the focused button
- Evidence: Keyboard sweep results (document.activeElement after the action). After connecting: BODY on /airdrop, /firepit, /hatchery, /token-lock, /buyspecial and /jupverify. After opening the picker on /cuna-staking and /hub/apply: BODY. After disconnecting: BODY on 7 pages. On the X-Ray pass card, after choosing "🔮 Phantom" focus went to BODY, and the next Tab landed on "← all Cluck tools" at the top of the page. To reach the new PAY button you have to Tab through the whole page again (12 Tabs ended on #walletInput). Pressing PAY: focus sampled every 100 ms for 6 s was BODY the whole time. Firepit: pressing Space on a token checkbox gave focus BODY, because render() destroys the row. Seeker: "Check my wallet" gave BODY, and "Not now" gave BODY with the next Tab on the bottom nav "🎓 School". A screen reader user loses their place at every step of the core connect → check → pay flow.
- Fix: Shared layer: (1) Add `CluckUtil.focusAfter(el)` in cluck-util.js. It adds tabindex=-1 when the element is not natively focusable, then focuses it. Every page swap that hides or replaces the focused control calls it with the control that now carries the flow: the Disconnect button or the connected-wallet line after connect, the first wallet option after disconnect. (2) cluck-gate.js: make `.ckg-h` an <h2 tabindex="-1"> and focus it when guard() inserts the card or finds it already open. Focus the first wallet option when the picker row opens. After connectWith, focus PAY (insufficient) or the status line. While paying, keep the button focusable: replace `disabled` with aria-disabled="true" plus the existing state.paying guard, styled once in theme.css as `[aria-disabled=true]` in the neutral grey disabled-CTA style. In finish(), focus the anchor (#runBtn) before removing the card. (3) Fi

**[P1] Website confirm and receipt sheets are not dialogs: no role or name, focus not moved in, background still tabbable, no Escape, no focus return** — 4.1.2 Name, Role, Value (A); 2.4.3 Focus Order (A); 2.4.11 Focus Not Obscured (Minimum) (AA)

- Where: public/firepit.html:256-276 #modal (burn / reclaim value-guard), opened at :741/:790, closed at :792; public/hatchery.html:427 #reviewModal ("Final check before you sign"), :770-772; public/project-burn.html:170 #modal (confirm burn), :197 #rmodal (burn receipt), :354-356, :530; public/lp-rescue.html:117 #modal-bg (recovery preview), :571, :749; Only public/home.html:255 has an Escape handler anywhere in public/; no modal anywhere in public/ or src/ calls .focus() on open
- Evidence: Firepit with a stubbed /api/burn-scan, keyboard only: selected a $4.20 token and pressed "🔥 Burn tokens & reclaim SOL". The "You may be destroying value" sheet opened with role=null, aria-modal=null, aria-labelledby=null, and focus stayed on #burn-btn behind the overlay. Eight Tabs from there went: "Open Project Burn" (page, behind the 82% overlay), #m-type, #m-cancel, then HOME, ALL TOOLS, ASK CLUCK, 🌐 EN, 🔊 Listen, all behind the overlay. Escape left the sheet open. Cancel closed it and focus went to BODY. A screen reader user is never told that the irreversible-burn warning appeared, and focus sits on controls hidden under the backdrop. Hatchery, Project Burn (both the confirm and the success receipt) and LP Rescue use the same show-class toggle with no focus code (read in source).
- Fix: One shared implementation. Either (a) convert the overlays to native <dialog> and open them with showModal() and close(). That gives focus-in, an inert background, Escape via the `cancel` event, and focus return to the opener. Style it once in theme.css (`dialog.ck-modal`, `dialog.ck-modal::backdrop`) so pages drop their private .modal/.modal-bg CSS. Or (b) add `CluckUtil.dialog(el, {opener, onClose, labelledBy})` to cluck-util.js. It sets role=dialog, aria-modal=true and aria-labelledby (from the sheet's h2/h3), saves document.activeElement, sets `inert` on the body's other children, focuses the heading (tabindex=-1), closes on Escape, and restores inert and focus on close. Each page's openX()/closeX() becomes one call. The signing-in-progress lock (jobRunning / m-cancel.disabled) maps to preventDefault on `cancel`. Do Project Burn's receipt sheet first: it is the only success confirmat

**[P1] Seeker app sheets declare aria-modal but leave focus behind them: Tab walks the page underneath, Escape does nothing, closing drops focus** — 2.4.3 Focus Order (A); 2.1.2 No Keyboard Trap (A) (expected Escape to dismiss); 4.1.2 Name, Role, Value (A)

- Where: src/seeker/pane.jsx:143 Confirm (used by Firepit, ProjectBurn, LockerRoom, Hatchery, Airdropper, Swap, CheckupRevoke, PassGate's SKR pay); src/seeker/passgate.jsx:291 PassGate (X-Ray, Holders, Trace), :409 Not now; src/seeker/RentReclaim.jsx:162 ConfirmSheet: role=alertdialog with no aria-label or aria-labelledby
- Evidence: Seeker bundle (scratch seeker-dist, API proxied to local 4503), 390×844, keyboard only. Connected through the header (focus correctly stayed on the button, now "DISCONNECT"), typed an address in #xray-addr and pressed Enter. The PassGate dialog (aria-label "Unlock the tools pass", aria-modal=true) opened while focus stayed on the address input outside the dialog. Of the next 15 Tab stops only 3 were inside the dialog. The rest were the input, the RUN X-RAY button, the five bottom-nav links, 🌐 EN, DISCONNECT and "Use my connected wallet", all outside. Nothing was inert. Escape left the dialog open. "Not now" closed it and focus went to BODY, with the next Tab on the bottom nav. aria-modal=true with focus outside the dialog is the worst combination for TalkBack: Chrome prunes the content outside the dialog while focus is still on it. RentReclaim's alertdialog has no accessible name (read i
- Fix: Add one `useDialog(ref, {open, onClose})` hook to src/seeker/pane.jsx. On open it records document.activeElement, focuses the sheet's <h2> (tabindex=-1), sets `inert` on the app shell outside the sheet's portal, cycles Tab within the sheet, and calls onClose on Escape. On close or unmount it restores focus to the opener. Use it in Confirm, PassGate and RentReclaim's ConfirmSheet. Give ConfirmSheet aria-labelledby pointing at its h2. Use aria-disabled instead of disabled on busy buttons inside sheets so focus is not dropped.

**[P1] Tools-pass card dead-ends after an expired 10-minute challenge, a declined signature or any check error; the only way back is an unstated Disconnect then Connect** — 3.3.3 Error Suggestion (AA); 2.2.1 Timing Adjustable (A)

- Where: public/cluck-gate.js:188 hides CONNECT, :301-302 says the error and offers no retry, :459 guard() only scrolls when the card exists; server.js:9188 TOOL_PASS_CHALLENGE_TTL = 10 min, :9434 "challenge missing, expired or already used — request a new one"; Same card on /wallet-xray, /holders, /trace, /listing-checkup, /buyspecial
- Evidence: With /api/tool-gate/session returning the server's expired-challenge 400, the card said "challenge missing, expired or already used — request a new one" and its only controls were "🐔 GET CLKN" and "DISCONNECT". With a wallet that declines signMessage (code 4001) it said "Wallet check failed: User rejected the request." with the same two controls. In both cases pressing the page's RUN again made no wallet call (the call log stayed [connect, signMessage]) and the status did not change. The message tells the user to "request a new one", and nothing on screen does that. The 10-minute signing window is not mentioned and cannot be extended. A screen reader user who takes longer to review the wallet's approval popup, or who declines once by mistake, has to work out Disconnect → Connect on their own. Recovery itself is solid elsewhere: payIntent expiry falls back to a fresh signature, and the pa
- Fix: In cluck-gate.js: on any non-granted, non-insufficient result in checkHolder, show the connect button again relabelled "TRY AGAIN". It calls checkHolder with the connected provider, which fetches a fresh challenge. Map known server errors to a plain sentence plus the next step (expired → "The sign-in timed out (10 minutes). Press Try again to get a new one."; declined → "Nothing was signed. Press Try again when you are ready."). In guard(), when the card already exists and a wallet is connected without a pass, re-run checkHolder and focus the card instead of only scrolling. Optionally, return a stable code (`challenge_expired`) from server.js:9434 so the client can fetch a new challenge and re-prompt once on its own.

**[P1] X-Ray's Ask Cluck drawer: closed drawer stays in the Tab order off-screen, and asking without a pass shows the pass card hidden behind the drawer** — 2.4.11 Focus Not Obscured (Minimum) (AA); 2.4.7 Focus Visible (AA); 4.1.2 Name, Role, Value (A)

- Where: public/wallet-xray.html:154 .drawer closed with transform:translateX(100%) only; public/wallet-xray.html:255-262 drawer markup (close buttons named "✕"), :619 openChat, :629 closeChat; public/wallet-xray.html:656 sendChat = CluckGate.guard(sendChat, {anchor:'#runBtn'})
- Evidence: With the drawer closed, Tab order at 1280 wide: …askFab, then BUTTON "✕" at x=1686, INPUT#chatInput at x=1295, and BUTTON "ASK" at x=1648, all off-screen, on every pass through the page. The close buttons' accessible names are "✕" and "✕". Opening the drawer from the keyboard correctly focuses #chatInput. Typing a question and pressing Enter without a pass inserted the gate card under the main RUN button: elementFromPoint over the card returned #scrim, the drawer stayed open, and focus stayed in the chat input. Nobody, sighted or not, can see or reach the pass card that just appeared. Escape does not close the drawer.
- Fix: In wallet-xray.html, set `inert` (or visibility:hidden after the transition) on #drawer in closeChat() and remove it in openChat(). Better, open and close the drawer with the shared dialog helper from the website-dialog finding, which also handles Escape and focus return. Name the buttons aria-label="Close Ask Cluck" and aria-label="Clear context". For the gate, either close the drawer before guard() shows the card, or give sendChat its own anchor inside the drawer ('#chat'). The focus-the-card change in cluck-gate.js then makes it reachable.

**[P1] Firepit's token checkboxes and the 'type BURN' boxes have no accessible name, so a blind user cannot tell which token they are about to burn** — 4.1.2 Name, Role, Value (A); 1.3.1 Info and Relationships (A)

- Where: public/firepit.html:544 rowHtml checkbox, :588 surplus checkbox; public/firepit.html:267-268 <label> for #m-type without for= and not wrapping the input; public/project-burn.html:180-181 same unassociated label on #m-type
- Evidence: After a stubbed scan of 4 accounts, every row checkbox's accessible name was "(none)". axe on that post-connect state reports `label` x4 (`.sel:nth-child(1) > td:nth-child(1) > input[type=checkbox]`). The idle-page baseline could never reach this because the table renders only after a wallet connects. #m-type has labels=0 and aria-label=null, with only placeholder "BURN". Selecting rows in a burn tool by position only, with no token name, is the riskiest place on the site to be unnamed.
- Fix: In rowHtml (and the surplus row at :588), emit `aria-label="Select ' + esc(sym || shortAddr(a.mint)) + '"` on the checkbox, or put the symbol cell's text in a <label for>. Add for="m-type" to both type-BURN labels. Any CI axe run should also scan the post-connect states with stubbed scan APIs, as this audit did. Otherwise these states never get measured.

**[P2] Language picker popover on every page and in the Seeker app: options are behind the button in Tab order, no expanded state, no Escape, no lang on the options** — 2.4.3 Focus Order (A); 4.1.2 Name, Role, Value (A); 3.1.2 Language of Parts (AA)

- Where: public/i18n.js:49-105 injectToggle (the menu is appended BEFORE the button at :105; outside-click close only at :104); Every website page and the Seeker app header (docked via data-clkn-lang-host)
- Evidence: On /wallet-checkup and /, keyboard only: the button's name is "🌐 EN" with aria-expanded=null and aria-haspopup=null. Enter opens the menu, but the next Tab lands on "🔊 Listen" or BODY, outside the menu. The options are reached only with Shift+Tab (two presses landed on "Bahasa Indonesia"). Escape leaves the menu open. Options "中文", "हिन्दी", "한국어" and the rest have lang=null, so a screen reader reads them in the page's voice. The current language is marked only by "  ✓" text, with aria-current=null. This is how a blind user gets the school in their own language.
- Fix: In i18n.js injectToggle: append the button before the menu (wrap.appendChild(btn); wrap.appendChild(menu)). Give btn aria-expanded, aria-controls and aria-label="Language: " + current label. Add a keydown Escape handler that closes the menu and returns focus to btn (the home.html:252-255 menu already has aria-expanded and Escape to copy from). Set `it.lang = L.html` on each option and aria-current="true" on the current one instead of the ✓ text.

**[P2] Gated tool inputs fail silently: RUN stays disabled with no reason, and errors are never tied to the field** — 3.3.1 Error Identification (A); 3.3.3 Error Suggestion (AA)

- Where: public/wallet-xray.html:291 runBtn.disabled = value.length < 32; public/trace.html:434 the same rule for two fields; public/token-holders.html (same pattern); aria-invalid / aria-describedby / aria-errormessage: 0 occurrences in public/ and src/; public/cluck-gate.js:301 prints raw server strings (e.g. "need wallet", "pass issuer not configured")
- Evidence: On X-Ray a 31-character or mistyped address leaves "🩻 RUN DEEP DIVE" disabled. No message says why, and a disabled button is skipped by Tab, so a keyboard or screen reader user just finds the button missing. On the website, errors render as visual text in non-live containers with no programmatic link to the input. The Seeker X-Ray already does this better: WalletXray.jsx:175 validates on submit with "Enter a valid Solana wallet address." in role=alert.
- Fix: Keep RUN enabled and validate on submit, as the Seeker pane does. Add `CluckUtil.fieldError(input, msg)` to cluck-util.js. It writes msg into a sibling element with an id, sets aria-invalid="true" and aria-describedby on the input, and calls CluckUtil.announce(msg, {assertive:true}). Clear it on input. In cluck-gate.js, prefer `message(j)` (detail) and map the internal codes to sentences that say what to do next.

**[P3] Swap: 60-second signing window and a 30-second requote loop with no up-front notice** — 2.2.1 Timing Adjustable (A) (advisory: the real-time exception likely applies)

- Where: lib/swap-desk.js:451 BUILD_TTL_MS = 60 s, :552 "that swap expired before it was signed — start again"; public/swap.html:340-351 startCountdown (requotes every 30 s, SWAP_QUOTE_TTL_SEC), :353-363 gate() rewrites the Swap button label on each requote
- Evidence: Once Swap is pressed, the wallet must sign within 60 s or submit fails. Nothing tells the user before the wallet opens, and someone reviewing the approval with a screen reader or switch access can easily take longer. The quote auto-refreshes, which is good, but the focused Swap button's label ("Swap X → Y") changes every 30 s, and the #qExp countdown text changes every 250 ms. The entered amount is kept on failure (good). A live price and the blockhash lifetime make this a real-time limit, so this is a usability fix rather than a hard fail.
- Fix: Before handing off to the wallet, state "You'll have about a minute to approve in your wallet". On expiry, offer a one-click "Get a fresh quote" that keeps the amount. Keep the countdown out of any live region and update #qExp at most once a second. Apply the same up-front line to the tools-pass sign-in (10 minutes) in cluck-gate.js.

**[P3] Shared wallet and pass controls read emoji first, and the pass card has no heading** — 1.3.1 Info and Relationships (A); 2.5.3 Label in Name (A) (passes; noise only)

- Where: public/cluck-gate.js:125 .ckg-h is a <div>, :128-132 "🔗 CONNECT — CHECK MY CLKN", "⚡ PAY …", "🐔 GET CLKN", :173 picker "🔮 Phantom"; public/cluck-wallet.js:604 mobileLinksHTML link text (icon + name); public/firepit.html:338 and public/cuna-staking.html:863 (icon + name in button text); public/airdrop.html:365-375 hardcoded picker whose icons contradict the registry (GLOW 🌐 vs 🌟, EXODUS 🪐 = Jupiter's icon)
- Evidence: The ariaSnapshot of the open pass card shows `- text: 🔓 Wallet X-Ray — CLUCK TOOLS PASS` (not a heading), then `button "🔗 CONNECT — CHECK MY CLKN"`. The wallet options are named "🔮 Phantom" and "☀️ Solflare", which a screen reader reads as "crystal ball Phantom" and "sun Solflare". The visible name is still contained, so 2.5.3 passes. It is noise on every connect, and heading navigation cannot find the card.
- Fix: In cluck-gate.js and CluckWallet.mobileLinksHTML, wrap every icon in <span aria-hidden="true">. Make .ckg-h an <h2>, which the focus-order finding also needs. Export one `CluckWallet.optionHTML(w)` so page pickers stop hand-building icon + name, and replace airdrop.html's hardcoded 11-button picker with CluckWallet.available().

### shell-theme

**[P1] White text on the fire orange and gradient fails contrast. The shared 'Ask Cluck' nav pill on about 49 pages is never flagged because axe cannot measure gradients** — 1.4.3 Contrast (Minimum) (AA)

- Where: public/cluck-nav.js:66 (primary pill: color:#fff on linear-gradient(135deg,#FF7A18,#E81E0E)); public/theme.css:258 .ck-btn (same pattern, not used yet); Every page that loads cluck-nav.js except /, /education, /ask-cluck. Measured on 32 of 42 routes, e.g. /tools, /about, /privacy, /terms, /school, /lp-lab, /wallet-checkup, /holders, /trace, /hub, /solana; Page CTAs in the same pattern: /autopsy #runBtn, /owners-snapshot #runBtn, /hatchery #hatchBtn, /lock-of-fame .cta-btn, /firepit a.btn (2.12-2.61), /wallet-xray #askFab, /cuna-staking #connect (3.08-3.91); Solid version that axe does report: / and /education .cta, / #buyClkn (2.6:1)
- Evidence: White on #FF7A18 is 2.61:1 and white on #E81E0E is 4.54:1. Along the gradient: t=.2 gives 2.98, t=.5 gives 3.57, t=.8 gives 4.17. The pill text is Anton 400 at 13-14px, so it needs 4.5:1 and fails across almost the whole pill. In axe-report.json, '<span>Ask Cluck</span>' is listed as color-contrast INCOMPLETE ('background color could not be determined due to a background gradient') on 49 routes, so it never appears as a violation. My gradient scan (scratch grad.cjs) computed text against every gradient stop. The nav pill fails on every page it renders on, with a worst case of 2.61 and a best case of 4.54.
- Fix: Add one CTA token pair to theme.css :root, for example --cta-grad: linear-gradient(135deg,#C2410C,#A8180B) and --on-cta: #fff (white is 5.18-7.50:1 across it). Point cluck-nav.js's primary pill at var(--cta-grad) and do the same for .ck-btn and the page buttons listed. Each of those is a single-token change, and cluck-nav.js alone fixes about 49 pages. Alternative that keeps the bright orange: dark text #1a0f08, which is 7.21:1 on #FF7A18. That only holds if the gradient end moves off #E81E0E, where dark text is 4.14:1. Leave --red itself unchanged, because other rules use it as the gradient end stop.

**[P1] The Seeker app blocks pinch zoom, Android honours that block, and all app text is sized in px** — 1.4.4 Resize Text (AA)

- Where: seeker.html:13 <meta name=viewport ... maximum-scale=1.0, user-scalable=no>; The built bundle carries the same meta (a11y-audit/seeker-dist/seeker.html), and store-edition.json "entry": "seeker" means the Google Play and iOS editions ship it too; All 26 seeker:#/ routes
- Evidence: axe reports meta-viewport (moderate) on 26 Seeker routes. The root cause is this single line. iOS Safari has ignored user-scalable=no since iOS 10, but Android Chrome and WebView honour it, and the Seeker is an Android phone. src/seeker/*.css sets text in px: 20 rules at 9-11px, plus .seeker-navlabel at 10px. So a low-vision user has no way in the app to reach 200% text. The only possible exception is a wrapper app that maps the system font scale to WebView textZoom, and that wrapper is not in this repo.
- Fix: Change the line in seeker.html to content="width=device-width, initial-scale=1.0, viewport-fit=cover" (drop maximum-scale and user-scalable). This one edit fixes the Seeker, Google Play and iOS editions. If double-tap zoom on buttons is the worry, add `touch-action: manipulation` to buttons and links in seeker.css instead. In the wrapper, make sure WebView textZoom follows the Android font scale.

**[P2] Text fields are almost invisible (1.1-1.7:1 boundary) and placeholder text is 3.2-4.2:1 on every tool page** — 1.4.11 Non-text Contrast (AA); 1.4.3 Contrast (Minimum) (AA) for placeholder text

- Where: public/theme.css:180 --border rgba(255,255,255,.09), the border every field rule uses; public/theme.css:277 .ck-input (fill #180d07 vs card #14151a = 1.05:1); Fields with boundary < 3:1 on 26 of 26 routes that have fields: /wallet-checkup, /wallet-xray, /trace, /holders, /owners-snapshot, /autopsy, /airdrop, /airdrop-signup, /hatchery (10 of 14), /locker-room, /lp-scanner, /lp-rescue, /listing-checkup, /order-book, /hub/verify, /hub/wallet, /hub/apply (16 of 19), /hub/glossary, /for-projects, /ask-cluck, /school, /cuna-staking, /jupverify (22 of 23), /token-lock; theme.css has no ::placeholder rule
- Evidence: Scratch inputs.cjs composited each field's border and fill over its real surroundings. The best boundary per field ranged from 1.11 to 1.68:1 (e.g. /wallet-checkup #addr: border 1.18, fill 1.05). Placeholder colour is Chrome's UA #757575 on every page without its own rule, whatever color-scheme is set (verified). Measured placeholder contrast: 4.17 (/wallet-checkup, /listing-checkup, /hub/*), 4.15 (/autopsy, /airdrop), 3.91 (/lp-rescue), 3.6-3.72 (/hatchery), 3.2 (/ask-cluck, rgb(125,95,76)). axe checks neither field boundaries nor ::placeholder.
- Fix: In theme.css add a field token such as --field-border: rgba(255,255,255,.42) (4.07-4.09:1 on --bg/--card, 4.01 on --card2). Then add one rule that outranks page rules like .token-input (0-1-0) and .field input (0-1-1): `html body input:not([type=checkbox]):not([type=radio]):not([type=range]), html body select, html body textarea { border-color: var(--field-border); }`, which is 0-2-3. Pages keep their orange :focus border because their focus rules come later. Also add `::placeholder { color: var(--sub); opacity: 1; }` (8.67:1 on the field fill). One file, every page.

**[P2] Keyboard focus lands fully hidden under fixed or sticky chrome: the Seeker bottom nav, and the top bar plus sticky bars on the website. No page sets scroll-padding** — 2.4.11 Focus Not Obscured (Minimum) (AA)

- Where: src/seeker/seeker.css:133 .seeker-nav (fixed, 57px) with no scroll-padding-bottom; seeker:#/solana, seeker:#/library (11 links), and any long Seeker pane; public/investors.html (/about) sticky .quicklinks together with #cluck-nav-bar; public/theme.css: no scroll-padding anywhere in the repo
- Evidence: Scratch kbd.cjs tabbed through each page and tested 9 points of each focused element with elementFromPoint. On seeker:#/solana (390x844), 'Read it →' at y=800 was FULLY-OBSCURED by .seeker-nav, with a pixel diff of 0 between focused and blurred. On /about (1280x800), Shift+Tab hid 6 links completely ('premium forensics', 'batch airdropper', 'Hatchery', etc. at y=0) under .quicklinks and the nav bar. Adding html{scroll-padding-top:150px;scroll-padding-bottom:70px} to /about and html{scroll-padding-bottom:80px} to the Seeker cut fully-obscured focus from 6 and 1 to 0. Chrome's focus scrolling honours scroll-padding.
- Fix: theme.css: `html { scroll-padding-top: calc(64px + env(safe-area-inset-top,0px)); scroll-padding-bottom: calc(64px + env(safe-area-inset-bottom,0px)); }`. That clears #cluck-nav-bar (12+38px) and the bottom Listen and 🌐 pills on every page. seeker.css: `html { scroll-padding-bottom: calc(57px + 14px + env(safe-area-inset-bottom,0px)); scroll-padding-top: 72px; }` for the sticky .seeker-header and fixed .seeker-nav. A page with a taller sticky bar (/about .quicklinks, the React school header) raises scroll-padding-top in its own sheet.

**[P2] At 400% zoom (320x256 CSS px), pinned chrome covers 44-75% of the screen. The school is the worst case** — 1.4.10 Reflow (AA)

- Where: src/App.jsx:2222 school header (inline position:sticky, 157px tall at 320 wide) plus #cluck-nav-bar plus both pills: /school, /lp-lab and every school screen; public/home.html:27 and public/education.html:22 .nav{position:sticky} (94px) plus pills; public/cluck-nav.js, public/i18n.js, public/read-aloud.js (fixed pills on every page); public/clkn-dock-float.js:68 (lift loop)
- Evidence: Scratch reflow.cjs summed the visible area of fixed and sticky elements at 320x256. /school: 75% (screenshot school-320-scrolled.png shows about 45px of lesson text left between the header and the pills). / and /education: 44%. Tool pages: 14-17%. No route scrolls horizontally at 320 px. Separately, at 390x844 the dock-float lift puts both pills at y=407, mid-screen over the /tools intro paragraph ('...the Locker Room stay free for everyone' is covered). I tested an unpin rule (below) on /school, / and /education at 320x256: pinned area fell to 0%.
- Fix: One block in theme.css: `@media (max-height: 500px) { [data-cluck-top-clear], .nav { position: static !important; } #cluck-nav-bar, #clkn-read-bar, #clkn-lang-toggle { position: absolute !important; } }`. The !important is needed to beat App.jsx's inline sticky style. In clkn-dock-float.js, cap the lift at the lower third of the viewport and fall back to the resting spot rather than parking the pills over mid-screen prose.

**[P2] The homepage, /education and /classroom run endless ember and glow animations with no pause control, and nothing honours prefers-reduced-motion** — 2.2.2 Pause, Stop, Hide (A)

- Where: public/theme.css:232-239 @keyframes ckGlow/ckEmber/ckPulse (no reduced-motion block in the file); public/home.html:43,58,133-138; public/education.html:93-96; public/classroom.html:25,29,86-92; public/clkn.html (pulse); public/locker-room.html (ckGlow); /ask-cluck has a Fire/Calm toggle (crypto-school.html:223), which satisfies 2.2.2, but it ignores the OS setting
- Evidence: In a Playwright context with reducedMotion:'reduce', document.getAnimations() still showed infinite running animations: / 8 (ckEmber×6, ckGlow×2), /education 4, /classroom 9, /ask-cluck 10, /clkn 1, /locker-room 1. In the whole repo only for-projects.html, src/shared/scrollReveal.js and src/seeker/toolshome.css check prefers-reduced-motion. The embers rise for 5.6-8.1 s per loop, forever, beside the hero text, and / and /education have no control to stop them.
- Fix: theme.css: `@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; scroll-behavior: auto !important; } .embers, .ck-embers { display: none; } }`. For 2.2.2 itself, which applies whatever the OS setting is, move /ask-cluck's Fire/Calm control into the shared shell. For example, read-aloud.js or cluck-nav.js adds a 'Calm' toggle that sets html.calm (stored in localStorage), and theme.css gets `html.calm .embers, html.calm .ck-embers { display: none } html.calm * { animation-play-state: paused !important }`. The simpler alternative: limit the glow and ember loops so they stop within 5 s.

**[P2] Language picker: native language names have no lang attribute, the toggle has no expanded state, the menu sits before its button in tab order, and Escape does not close it** — 3.1.2 Language of Parts (AA); 4.1.2 Name, Role, Value (A); 2.4.3 Focus Order (A)

- Where: public/i18n.js:64 (menu items, no lang), :78 (button name '🌐 EN'), :105 wrap.appendChild(menu); wrap.appendChild(btn); lib/learn-pages.js:306-319 langSwitcher (same pattern on every /learn/* page in 10 languages; links have no lang or hreflang); public/read-aloud.js:255 stop button named only '⏹'; Every page and the Seeker header
- Evidence: Scratch langpicker.cjs on /tools. The accessible name is '🌐 EN', so the title 'Language · 语言 · Idioma' is never announced. aria-expanded, aria-haspopup and aria-controls are all null. After Enter opens the menu, Tab goes to BODY (out of the page). Shift+Tab reaches 'Bahasa Indonesia', so the list is walked backwards. Escape leaves the menu at display:flex. All 10 items have lang=null, so 'हिन्दी', '中文' and '한국어' are spoken with the page's voice. (First-visit detection from navigator.languages softens the impact for users whose browser locale is already right.)
- Fix: In i18n.js: set `it.lang = L.html` on each item. Append the button before the menu. Set btn aria-haspopup="true", aria-expanded (toggled), aria-controls pointing at the menu id, and aria-label "Language: " + L.label (it contains the visible 'EN', so label-in-name holds). On open, move focus to the current item. Close on Escape and return focus to the button. Mark the current item aria-current="true". Make the same changes in lib/learn-pages.js langSwitcher, plus lang and hreflang on each <a>. read-aloud.js: give the stop button aria-label="Stop reading".

**[P2] The site nav is visually first but appended last in the DOM. There is no skip link anywhere, and no <main> on 56 routes** — 2.4.3 Focus Order (A); 2.4.1 Bypass Blocks (A)

- Where: public/cluck-nav.js:121 document.body.appendChild(bar); All 66 pages that load cluck-nav.js; src/App.jsx (React school: tab header before content, no <main>, no h1 on screens)
- Evidence: Scratch kbd.cjs gives the index of the first nav link among focusables: /tools 16 of 20, /about 69 of 73, /hatchery 40 of 45, /school 12 of 16. So the Home and Ask Cluck pills pinned at top-centre are the last thing a keyboard or screen-reader user reaches, and the nav landmark is the last landmark. A grep of public/ and src/ finds no skip link on any page (the Seeker's 'Skip to the quiz' button is unrelated). axe landmark-one-main fails on 56 routes, and axe reports bypass as incomplete on /ask-cluck and /clkn.
- Fix: In cluck-nav.js: insert the bar with `document.body.insertBefore(bar, document.body.firstChild)` (it is position:fixed, so nothing moves visually). Put a skip link in front of it, e.g. `<a class="ck-skip" href="#ck-main">Skip to content</a>`, styled in theme.css as visually hidden until :focus. Make it target the first of main, [role=main], .wrap, .ck-wrap, #root, giving that element id="ck-main", tabindex="-1" and, when no <main> exists, role="main". One script then covers every tool page. The React school should render its own <main> around the screen body.

**[P2] Shared colour tokens that fail as text: --red in result renderers, --muted on the redefined --card2, and prose links styled only by colour** — 1.4.3 Contrast (Minimum) (AA); 1.4.1 Use of Color (A)

- Where: public/theme.css:183 --red #E81E0E used as text 49 times: public/autopsy.html (.fact-value.bad, .pnl-amount.loss, .badge-sniper, .hidden-exit-source), public/trace.html (.sum-cell.red .val, .tx-amt.neg, .act-sell), public/order-book.html (.ask-c, .vbadge.thin, sell-wall copy), public/wallet-xray.html (.r, .chip.high .t), public/alpha.html, src/seeker/seeker.css, src/seeker/tools/tools.css, src/seeker/school/school.css; public/theme.css:189 --muted #9C7E68 together with :311, which silently redefines --card2 from #101116 to #1d1e26; public/theme.css:226 a { color: var(--orange) } with no underline rule
- Evidence: Computed token pairs (scratch contrast.cjs). --red text: 4.31 on --bg, 4.01 on --card, 3.65 on --card2, 3.66 on --redbg tint, 3.45 on --greenbg. These rules render only after a scan or wallet input, so the axe baseline never saw them. --muted: 4.42 on --card2, 4.17 on --greenbg tint, 3.56 on the chip-hover tint (axe caught one: /tools .tag 4.28). Links: --orange vs --body-text is 1.88:1 and --gold vs --body-text is 1.27:1. That is the theme-level cause of axe's link-in-text-block hits on 12 routes, and it repeats in every JS-rendered paragraph.
- Fix: Use --red-soft (#F87171, already in theme.css: 6.0-6.6:1 on every surface) for text. Replace `color: var(--red)` with `color: var(--red-soft)`, or add `--red-text: var(--red-soft)` and use that. Keep --red for fills and gradient stops. Nudge --muted to #AA8B74 (5.26 on --card2, 4.23 on the hover tint). In theme.css add `:is(p, li, dd, td, blockquote, .lede, .explain, .note, .disc) a:not([class]) { text-decoration: underline; text-underline-offset: 2px; }` (0-2-1, which beats page `.foot a {text-decoration:none}` at 0-1-1).

**[P2] No shared :focus-visible style, so focus vanishes wherever a page sets outline:none inline or clips the ring** — 2.4.7 Focus Visible (AA)

- Where: src/App.jsx:1555 /school transcript-lookup input (inline outline:"none", no replacement); public/hatchery.html:214 #askInput (inline outline:none); public/crypto-school.html:64 .seg{overflow:hidden} clips the voice and fire segment buttons on /ask-cluck; public/theme.css: no :focus or :focus-visible rule other than .ck-input:focus
- Evidence: Scratch focusscan.cjs pixel-diffed every focusable, focused against blurred, on 46 website routes and 10 Seeker routes. Results with 0 changed pixels: /school transcript input, /hatchery #askInput, /ask-cluck 'Off'. Everything else relies on Chrome's default 'auto' ring (computed outline colour rgb(16,16,16): a dark ring with a thin light halo on a near-black page), so how visible focus is depends on the browser. Adding `:focus-visible{outline:2px solid #FFB627 !important;outline-offset:2px}` with `.seg :focus-visible{outline-offset:-2px}` cut the three failing routes to 0.
- Fix: Add to theme.css: `:focus-visible { outline: 2px solid var(--gold) !important; outline-offset: 2px; }` (gold on --bg is about 10:1, and a stylesheet !important beats the inline outline:none in the React school) and `:is(.seg, [data-clip-focus]) :focus-visible { outline-offset: -2px; }` for containers that clip. Also put `color-scheme: dark` on :root in theme.css so native controls match. Ten pages currently each declare it themselves.

**[P3] The shared market header renders 8.5px grey labels at 3.9-4.0:1 and a token logo with no alt text. axe never saw it** — 1.4.3 Contrast (Minimum) (AA); 1.1.1 Non-text Content (A)

- Where: public/market-header.js:16 (pill labels #6B7280 8.5px on #0d0d0d), :34 (<img> without alt), :36 ('● live on-chain data' #6B7280 8.5px on #111), plus the name line and the 'loading market data…' line; /holders (/snapshot), /owners-snapshot (/owners), /trace
- Evidence: The header renders only after /api/token-overview succeeds, and that call was offline during the baseline. With the API mocked (scratch mh.cjs), axe returned 7 color-contrast violations: 'insufficient color contrast of 4.02 (#6b7280 on #0d0d0d, 6.4pt)' ×5 and 3.9 on #111 ×2. The token image <img src=… onerror=…> has no alt, so screen readers fall back to the URL or filename.
- Fix: In market-header.js, use var(--muted,#9C7E68) or var(--sub,#C9A892) for the label colour (5.2:1 and 10:1 on #0d0d0d). Raise label size to the theme's 12.5px floor (or 11px for uppercase tracked labels). Add alt="" to the logo, since the symbol is printed next to it. Better still, read the theme tokens rather than hard-coding the old grey palette.

**[P3] i18n.js sets <html lang> to the chosen language before any text is translated. If machine translation is unavailable, English stays on the page labelled as zh, es or hi** — 3.1.1 Language of Page (A); 3.1.2 Language of Parts (AA)

- Where: public/i18n.js:46 (sets lang at script start); Any page in a non-English mode whose strings are not in the curated dictionary, e.g. /privacy, /terms, /tools and /wallet-checkup copy
- Evidence: Scratch langcheck.cjs, with machine translation unavailable as in this local run: with clkn_lang=zh, /privacy has html lang=zh-CN but still reads 'PRIVACY POLICY … The short version: The school is free and anonymous', and 36 of 52 text blocks are still English under lang=es. Screen readers switch to a Chinese or Spanish voice for English text. With a working translation service (mocked), /tools, /privacy, /wallet-checkup and /school had 0 English blocks left. So the exposure is the wait before the translation returns, a translation failure, or the server's 20,000-per-day cap on new translations (server.js:3994).
- Fix: In i18n.js, mark only what is actually translated. Leave the page's source lang on <html> until the dictionary or translation pass has run. Set `lang=<target>` on the parent of each node that setNode or applyEl writes. After each flush, set `lang="en"` on the parent of any translatable node that still has no translation. When the translate call fails or returns an empty map, put <html lang> back to "en".

## Legal gaps — 29 total (P0 5, P1 14, P2 7, P3 3)

P0 = a public legal statement that is false against the code; P1 = a missing disclosure commonly required.

**[P0] Pricing model described is the retired send-to-unlock, not the tools pass** — /terms, /privacy

- Evidence: terms.html:102 "Premium tools unlock by sending a specific small amount of CLKN to a known address"; terms.html:70 tools "unlock with small payments of the CLKN token"; privacy.html:94 "unlocked by sending a small on-chain transfer of the CLKN token". Code: send-to-unlock endpoint deleted. The tools pass is hold about $10 CLKN live-priced (server.js:9065 TOOLGATE.usd) or 0.05 SOL for 7 days (lib/tool-pass-terms.js:6-7). Seeker adds hold about $20 SKR (server.js:9067) or about $1 SKR for 7 days with a 10-minute quote (lib/tool-pass-terms.js:7, lib/tool-pass-skr.js:33). The Airdropper needs no pass (server.js:7261).
- Fix: Replace with terms draft section 9 and privacy draft section 2.7: hold about $10 CLKN or pay 0.05 SOL for 7 days, the Seeker SKR doors, the Airdropper free, a bought pass keeping its terms, payments final.

**[P0] Google Analytics cookies and data sent to Google are undisclosed; pages claim no cookies or third parties** — /privacy, /stats

- Evidence: privacy.html:78 "We count page visits in a privacy-respecting way ... do not ... track you across other sites"; stats.html:53 "no cookies, no third parties"; lib/analytics.js:3 "No cookies, no third-party scripts". Code: index.html:31 loads gtag G-994PEREKFY on every React-school page, and the CSP allows it (server.js:3433). Rendered probe (local, 2026-12-22): /school and /lp-lab set cookies _ga and _ga_994PEREKFY and call www.googletagmanager.com and www.google-analytics.com, with no consent prompt.
- Fix: Recommended: remove the GA block (index.html:30-37) and drop googletagmanager from the CSP. Otherwise keep GA, gate it behind EU/UK consent, and publish privacy draft sections 2.4, 4, 6, 10 and 11, which describe it.

**[P0] "The only personal identifier we store is a Solana wallet address" is false** — /privacy

- Evidence: privacy.html:58. The code also stores: the anonymous lesson sid (lib/school-progress.js, 120-day TTL); raw IPs for 14 days (server.js:11505, lib/helius-usage.js:46), per day (server.js:18672) and on Jup Verification intakes (lib/jupverify-intake.js:172); email and Telegram handle (lib/jupverify-intake.js, lib/hub/apply.js:31); X/Telegram handles (server.js:5182 classroom reward, server.js:17758 /drop list); Normie Quest winners' name and postal address (normie-quest/nq-claims.js:68, encrypted, wiped once shipped).
- Fix: Use the privacy draft inventory, sections 2.1-2.15.

**[P0] Wallet X-Ray and Transaction Trace listed as free tools** — /terms

- Evidence: terms.html:68 "free on-chain research tools (e.g. the Token Autopsy, Wallet X-Ray, Wallet Safety Checkup, Transaction Trace)". Code: requireToolPass on /api/wallet-xray (server.js:16466), /api/wallet-xray/ask (server.js:16869), /api/trace (server.js:15989) and /api/snapshot (Holders, server.js:15786).
- Fix: Terms draft section 3 lists the free tools and the pass tools (X-Ray, Holders, Trace) separately.

**[P0] "No wallet-connect required ... not to pay" is false** — /privacy

- Evidence: privacy.html:87 "there is no wallet-connect required — not to learn, and not to pay". Code: qualifying for or paying for the pass needs a connected wallet that signs a nonce (POST /api/tool-gate/session, server.js ~9400-9483; client public/cluck-gate.js). Receipt sign-in, transcript ownership and Hub operator sign-in also connect and sign.
- Fix: Privacy draft section 2.7: learning needs no wallet; the listed features connect and sign a one-line message, never a transaction.

**[P1] Policy silently covers Normie Quest and CUNA Lock to Earn but describes neither** — /privacy

- Evidence: These pages link to clucknorris.app/privacy and /terms: normie-quest/public/normie-quest-platformer.html:9471, normie-quest/public/lounge.html:819, public/cuna-staking.html:1123. The policy never mentions NQ shipping addresses (nq-claims.js), the wallet-keyed cloud save and rewards (nq-save.js, nq-rewards.js), the public leaderboard of name and wallet (nq-leaderboard.js:68), or the Lock to Earn receipts.
- Fix: Privacy draft section 1 (scope) and section 2.14 (Normie Quest); terms draft section 11 (Lock to Earn).

**[P1] Third-party recipients list is incomplete** — /privacy

- Evidence: privacy.html:107-116 lists RPC/data providers, Anthropic (tutor only), Google Sheets and Jupiter/DexScreener. Missing: Anthropic for Classroom, lectures, X-Ray questions, Telegram replies and translation (server.js:2946, 4035, 5059, 5144, 16919); ElevenLabs TTS (server.js:4095); Google Analytics; Telegram, where graduate wallets go to the operator chat (server.js:20896); X; Cloudflare; Railway; ArDrive/Arweave (hatchery.js); Webacy, RugCheck, CoinGecko, CoinMarketCap, Birdeye, GeckoTerminal. Jupiter's plugin loads on / and /clkn at page load (rendered probe: plugin.jup.ag).
- Fix: Privacy draft section 4.

**[P1] Transcript disclosure omits the public wallet, lookup by wallet, stored balance and permanent NFT; removal promise overstates** — /privacy

- Evidence: privacy.html:100-103 mentions status and holder flag only; privacy.html:120 "request removal ... at any time". Code: public/transcript.html:114 prints the full wallet; /api/credential/:id resolves by raw wallet (server.js:14296); the CLKN balance is written to the Google Sheet (server.js:14168) and to credentials.json; the diploma is an on-chain cNFT (lib/diploma-nft.js); lib/credentials.js has no delete function.
- Fix: Privacy draft sections 2.8, 5 and 9: the wallet is shown and searchable, the NFT can't be deleted by us, the holder can burn it.

**[P1] No named operator, governing law or dispute clause** — /privacy, /terms

- Evidence: privacy.html:62 and terms.html:62 name only "Cluck Norris"; terms.html:140 "Cluck Norris and its operators"; no governing-law or dispute section. Owner decision 2026-12-22: CLKN LLC, a US state ({{STATE}}).
- Fix: Terms draft sections 1, 21 and 23 (CLKN LLC, {{STATE}} law and courts, 30-day talk-first, small claims, non-US consumer carve-out); privacy draft sections 1 and 14.

**[P1] Store pages and JVP page name "CLKN Productions LLC"; owner says the company is CLKN LLC** — /privacy/store, /terms/store, /jupverify

- Evidence: privacy-store.html:63,144; terms-store.html:63,120,130; jupverify.html:85 "CLKN PRODUCTIONS LLC"; docs/STORE_LISTING_IOS.md:79 "2026 CLKN Productions LLC". Owner: "CLKN LLC is our LLC".
- Fix: Confirm whether CLKN Productions is a trade name of CLKN LLC, then use one legal name everywhere, matching the Play, App Store and dApp Store developer accounts (for example "CLKN LLC (d/b/a CLKN Productions)").

**[P1] Privacy policy and terms are not linked from the site's pages** — site-wide

- Evidence: Only cuna-staking.html, investors.html and the NQ game link /privacy. The rendered probe found no privacy, terms or accessibility links on /, /school, /lp-lab, /tools, /wallet-checkup, /airdrop, /locker-room, /swap, /hub, /classroom, /hatchery or /drop. The school footer shows legal links only when STORE (src/App.jsx:2256); public/cluck-nav.js has none.
- Fix: Add Privacy · Terms · Accessibility to the shared nav/footer (public/cluck-nav.js) and to the web school footer. CalOPPA expects a conspicuous homepage link.

**[P1] Seeker (full) app has no in-app link to privacy or terms** — Seeker app

- Evidence: src/seeker/edition/full.jsx has no legal links; only src/seeker/edition/edu.jsx:132-134 links /privacy/store and /terms/store. docs/CLOCK_IN_HACKATHON_2026.md:122 notes the dapp-store config's privacy_policy_url was a TODO.
- Fix: Add Privacy, Terms and Accessibility links (to /privacy, /terms, /accessibility) in the full edition's settings or home, and confirm the dApp Store listing URLs.

**[P1] No EU/UK basics, US-state notice, Do Not Track statement or rights process** — /privacy

- Evidence: privacy.html has no lawful basis, international-transfer, rights-request, appeal, DNT/GPC or category disclosures. EU/UK visitors receive GA cookies with no consent (rendered probe), and the site ships in ten languages (public/i18n.js).
- Fix: Privacy draft sections 6 (DNT/GPC), 9 (rights for everyone, wallet-signature verification), 10 (EU/UK/Swiss bases and transfers) and 11 (US-state categories, no sale or share, appeal, agent).

**[P1] No retention specifics although the code has concrete periods** — /privacy

- Evidence: privacy.html:118-120 says only "retained so we can deliver". Code: analytics 90 days (lib/analytics.js:12); counters 400 days (lib/traction.js:127); lesson sid 120 days idle (lib/school-progress.js:29); IP usage log 14 days (lib/helius-usage.js:46); closed JVP intakes 180 days (lib/jupverify-intake.js:30); answer reports latest 500 (server.js:14089-14097); Telegram threads latest 60 (server.js:2758); payment signatures permanent (lib/sigstore.js); NQ address wiped once shipped (nq-claims.js:216).
- Fix: Privacy draft section 7.

**[P1] AI, read-aloud and translation data flows understated** — /privacy

- Evidence: privacy.html:76 covers only Ask Cluck. Code also: logs the first 50 characters of each Ask Cluck and lecture question (server.js:15536, and the lecture route at ~5251); sends Classroom history, X-Ray scans and Telegram group replies to Anthropic; sends page text (including tool results) to ElevenLabs and caches the audio on disk (server.js:4095-4146); sends page text to Anthropic for machine translation (server.js:4055).
- Fix: Privacy draft sections 2.10 and 2.11.

**[P1] No AI-output disclaimer on the web terms** — /terms

- Evidence: terms.html has no AI section; terms-store.html has one ("The AI tutor"). The web site runs AI in Ask Cluck, /api/classroom, /api/lecture, /api/wallet-xray/ask and the Telegram bot.
- Fix: Terms draft section 5 (AI can be wrong, not advice, report a bad answer, no personal info in questions).

**[P1] No risk disclosure for transactions the tools build and the user signs** — /terms

- Evidence: terms.html:108 mentions only wrong-amount payments. Tools that build user-signed transactions: LP Rescue (lib/lp-rescue/*, /api/lp-rescue/build-withdraw), Locker Room (/api/lock/create-tx), Firepit and Project Burn, Hatchery (hatchery.js:502 /build), Seeker swaps (server.js:14680 /api/seeker/swap/tx), rent reclaim, revoke.
- Fix: Terms draft section 8 (review and sign, irreversible, previews are estimates, third-party protocol risk, network fees, you answer for what you create).

**[P1] No rules or no-promise clause for rewards, giveaways, competitions and Earn programs** — /terms

- Evidence: terms.html has no such section. Live code: classroom graduate CLKN reward (server.js:5212 "then send your CLKN reward"), /drop list (server.js:17758), CUNA draw (server.js:12428), NQ weekly physical prize (nq-claims.js), Hub/Lock to Earn payouts (lib/hub/*). AGENTS.md: Earn must never promise returns.
- Fix: Terms draft sections 11 (Earn, Lock to Earn: project-funded, versioned terms, payouts not guaranteed) and 12 (discretionary, own rules, anti-sybil, void where prohibited).

**[P1] Sanctions covered only in passing** — /terms

- Evidence: terms.html:110 lists sanctions among laws to obey. The code has no screening or geo-block (no OFAC, cf-ipcountry or sanctions logic in server.js or lib/).
- Fix: Terms draft section 2: representation that the user is not in a comprehensively sanctioned region or on a sanctions list, and that we don't screen.

**[P2] No accessibility statement page** — /accessibility

- Evidence: No /accessibility route in server.js and no page in public/. Owner asked for ADA compliance.
- Fix: Publish legal-drafts/accessibility.html (WCAG 2.2 AA target, partially conformant until audited, known limitations, report path with a 5-business-day reply). Add app.get("/accessibility") next to /privacy (server.js:18436), because public/ is only served through dist/, and add it to the sitemap.

**[P2] Mobile app description is outdated** — /privacy

- Evidence: privacy.html:63 "The mobile app loads the same live site". The Seeker app is now a bundled shell (src/seeker/edition/full.jsx) calling the backend cross-origin (server.js:3838-3866 SEEKER_API_RE), and there are separate store-edition apps with their own policy.
- Fix: Privacy draft section 1 and terms draft section 18 (Seeker app uses the same servers; store edition has its own pages; dApp Store clause).

**[P2] No copyright/DMCA contact; Hatchery uploads are permanent** — /terms

- Evidence: terms.html has no takedown process. hatchery.js:6 uploads user-supplied token metadata and logos to Arweave (upload.ardrive.io), which is permanent.
- Fix: Terms draft sections 15 and 16 (user content licence, permanence, notice contents, repeat infringers); register a DMCA agent.

**[P2] Unqualified no-custody claim while the managed engine service holds per-client hot keys** — /privacy, /terms

- Evidence: privacy.html:87 and terms.html:88 "never takes custody of your funds". lib/whirlpool-vault.js:234 loads per-project operator keys (MM_OPERATOR_SECRET_<ID>); docs/MULTI_TENANT_KEY_HANDLING.md describes Model B (we hold a scoped hot key for client float).
- Fix: Drafts keep the no-custody promise for site and app users, and put paid project services under a separate written agreement (terms section 3). Put the client agreement in place.

**[P2] IP clause conflicts with the repository licence** — /terms

- Evidence: terms.html:128-131 says the brand belongs to us and content is non-commercial. The LICENSE says "MIT License, Copyright (c) 2026 FCKN007" (a personal handle) and covers every file in the repo, including lesson text and artwork.
- Fix: Assign IP to CLKN LLC and carve content and artwork out of MIT in the repo; terms draft section 16 carries lawyer TODOs.

**[P2] Seeker app disables pinch-zoom (WCAG 1.4.4)** — /accessibility (Seeker app)

- Evidence: seeker.html:13 meta viewport "maximum-scale=1.0, user-scalable=no".
- Fix: Remove maximum-scale and user-scalable=no. Until then, the accessibility draft lists it as a known limitation.

**[P2] Removal promise has no tooling behind it** — /privacy

- Evidence: privacy.html:120 promises removal on request. lib/credentials.js exports no delete; the kv lists (airdrop campaigns, classroomGraduates, storeCertificates) have no admin delete; the Google Sheet needs a manual edit.
- Fix: Document the manual removal steps or add an admin-only delete. The privacy draft section 9 lists what cannot be deleted.

**[P3] IPv6 addresses logged in full by the AI daily-cap log** — server (logs)

- Evidence: server.js:3920 String(ip).split(".").slice(0, 2).join(".") + ".x.x". The comment says "never the full address", but an IPv6 address has no dots and is logged whole.
- Fix: Truncate by address family (for example the first 3 hextets for IPv6) before logging.

**[P3] Legal page chrome below the type floor and decorative emoji exposed** — /privacy, /terms (chrome)

- Evidence: privacy.html and terms.html styles: .back 11px, .updated 11px, .brand-mini 10px (theme.css floor 12.5px); the .icon and .foot emoji are not aria-hidden; p, li {color:#D1D5DB} is a page-local literal instead of the theme token.
- Fix: Raise to the theme small-print size, add aria-hidden="true" to decorative emoji, and use var(--body-text).

**[P3] Last-updated date predates the current access model** — /privacy, /terms

- Evidence: Both pages show "LAST UPDATED: MAY 29, 2026". The unified tools pass shipped 2026-08-18, the Airdropper went free 2026-09-22, and the SKR pass shipped 2026-10-03.
- Fix: Use {{PUBLISH_DATE}} in the drafts and update it on every change.

## Questions only the owner can answer

- Legal name: you said CLKN LLC, but the store pages, /jupverify and the iOS listing say "CLKN Productions LLC". Is CLKN Productions a trade name of CLKN LLC or a separate company, and which name is on the Google Play, App Store and Solana dApp Store developer accounts?
- Governing law: which state goes in {{STATE}}? The coordinator context shows "oklahoma" after this pass started; confirm it. Is CLKN LLC organised there, and should the pages show the state of organisation and a postal address?
- Google Analytics (G-994PEREKFY on the school pages sets _ga cookies): remove it (recommended, first-party analytics already covers traffic), or keep it behind an EU/UK consent banner? If kept, are Google Signals and Ads linking off, and what is the retention setting?
- Cloudflare: are Bot Fight Mode, challenges or Cloudflare Web Analytics on? They can set __cf_bm or cf_clearance cookies or inject a beacon.
- Railway: which region do the service and the /data volume run in, and how long does your plan keep logs? Logs contain wallet addresses and the first 50 characters of tutor questions.
- Contact: keep only clucknorrisapp@gmail.com, or add domain aliases (privacy@, legal@, accessibility@, security@clucknorris.app) that forward to it?
- Can you commit to answering privacy requests within 30 days and accessibility reports within 5 business days?
- Refunds: is "no refunds except where the law requires" right for the tools pass, the Hatchery fee and Hub fees?
- Liability cap: is "the greater of 12 months' fees or US$100" acceptable?
- Which reward and competition programs are live now? Candidates: the classroom graduate CLKN reward (server.js:5212 promises it), the /drop list, CUNA draws and giveaways, the Normie Quest weekly physical prize, buy competitions and draws, the CUNA→CLKN migration. Each live one needs posted rules.
- IP: LICENSE says "Copyright (c) 2026 FCKN007". Will you assign code, brand and artwork to CLKN LLC, and carve lesson text and artwork out of the MIT licence?
- Who handles data-removal requests, and how? Today it is a hand edit of /data files and the Google Sheet.
- Do you want to register a DMCA designated agent with the US Copyright Office?
- Which Seeker build is live on the dApp Store: the old wrapper loading the live site, or the bundled shell? It affects the app wording, and investors.html:451 still describes the wrapper.
- Is the managed engine / Jup Verification client service, which holds per-client operator hot keys, covered by a written client agreement? The public no-custody line is now scoped to site and app users.

## For a lawyer to review before publishing

- This work is not legal advice; changes.md says so. A lawyer licensed where CLKN LLC operates should review all three drafts before publishing.
- Entity and disputes: exact legal name and state of organisation; venue county once {{STATE}} is named; whether to add binding arbitration with a class-action waiver and an opt-out; the one-year claim limit; the US$100 or 12-month-fees liability cap; mandatory EU/UK consumer carve-outs.
- US state privacy laws: whether any comprehensive law applies (most have thresholds around 100,000 consumers), including California's and, if Oklahoma is the home state, its new consumer data privacy statute. Decide whether to keep the section-11 notice regardless.
- GDPR / UK GDPR: whether an Art. 27 representative is needed; the lawful-basis choices; DPAs and transfer mechanisms with Railway, Cloudflare, Anthropic, ElevenLabs, Google and Helius; ePrivacy/PECR consent for GA cookies. Public transcripts and receipts tie wallet addresses to people, so those addresses are likely personal data.
- CLKN token clause (terms section 10): review against how CLKN was launched and marketed. Hub fees are payable in CLKN, with an internal note that "as price goes up it actually saves them money" (lib/hub/access.js:5). A disclaimer does not settle securities status.
- Lock to Earn, Hub programs and the CUNA→CLKN migration: CLKN LLC computes reward entitlements for third-party token programs, and for CUNA pays from wallets it controls (the migration pays CLKN from the treasury for CUNA received). Review securities, money-transmission/MSB and consumer-protection exposure, including the name "Lock to Earn".
- Competitions: random draws whose entry depends on buying a token risk being an illegal lottery (prize + chance + consideration). Also review official rules for the Normie Quest skill prize, state registration or bonding for large prizes, and prize tax reporting.
- Sanctions: the code does no screening. Consider geo-blocking comprehensively sanctioned regions at Cloudflare and screening wallets on paid flows. Review the user representation in terms section 2.
- Custody: the managed engine service holds client hot keys (lib/whirlpool-vault.js:234). It needs its own client agreement; confirm the scoped no-custody wording.
- IP and right of publicity: the copyright holder in LICENSE is a personal handle; the MIT licence covers artwork and lesson text in the repo; "Cluck Norris" plays on a living celebrity's name, so check trademark and right of publicity.
- DMCA: register the designated agent for safe harbour. Hatchery uploads to Arweave are permanent, so a takedown can only stop display.
- Accessibility statement: make sure it creates no conformance warranty (it says partially conformant). Review ADA Title III exposure, and whether the European Accessibility Act applies or the microenterprise exemption covers it.
- COPPA and age: "not directed to children under 13" for a beginner-friendly school, and the legal-age rule for wallet and crypto features.
- AI: disclosure obligations under the AI provider's terms and app-store generative-AI policies, and that the tutor is not advice.
- Machine translation: the legal pages are machine-translated live through cluck-nav.js and i18n.js. Decide whether to exclude or label them; the drafts say English controls.
- Retention: payment signatures and paying wallets are kept permanently for replay protection; transcripts and opt-in lists are kept indefinitely. Consider fixed periods.
- App stores: keep the Google Play data-safety form, Apple privacy labels and Solana dApp Store publisher requirements consistent with these pages and the /store pages.

## Owner answers (2026-12-22)

- Legal name: **CLKN Productions LLC** (corrects the earlier "CLKN LLC"). Governing law: **Oklahoma**.
- Google Analytics: **remove it** — the site's own first-party analytics stay; no cookies, no banner.
- Response times: privacy and data-removal requests within **30 days**; accessibility barrier reports acknowledged within **5 business days**. Contact clucknorrisapp@gmail.com.
- Age rule unchanged. Fix scope: everything (P0–P3), plus a CI check.
- Defaults used pending a lawyer: no refunds except where the law requires; liability capped at the greater of 12 months' fees or US$100.
