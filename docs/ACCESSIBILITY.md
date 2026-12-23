# Accessibility: the contract for page builders

Target: **WCAG 2.2 Level AA** on clucknorris.app and in the Seeker app, so a blind person using a
screen reader and someone using only a keyboard can use the site, read the school, and run the
tools. Findings this answers: `docs/A11Y_LEGAL_AUDIT_2026-12-22.md`.

This file says three things: what the shared shell now does for every page on its own, how to call
the helpers when your page needs more, and how to check your work. If you add a helper or change the
shell, update this file in the same commit.

---

## 1. What the shell already does (you get this for free)

**Every page that loads `/cluck-nav.js`**, including the pages with their own nav (`/`, `/education`,
`/ask-cluck`):

| What | Where | WCAG |
|---|---|---|
| "Skip to main content" is the first Tab stop. It is hidden until focused, then shown top-left. It focuses your `<main>` (or `[role=main]`, `#main`) without touching `location.hash`, which matters for the React school's `#` routes. | `cluck-nav.js` | 2.4.1 |
| The shared nav bar is placed **right after the skip link**. It used to be appended last, so a keyboard user reached Home / Ask Cluck only after the whole page. It is still `position:fixed`, so nothing moves. | `cluck-nav.js` | 2.4.3 |
| **Fallback main landmark**: if your page has no `<main>`, the top-level `body > .wrap / .ck-wrap / .app / #app` gets `role="main"`, removed once a real `<main>` appears. It is **not** applied when that wrapper also holds the page's own `<header>`/`<footer>` (home, education, curriculum), because those would nest inside main. **Those pages need a real `<main>`.** | `cluck-nav.js` | 1.3.1 |
| **Help + legal line** at the end of every page: "Need help? clucknorrisapp@gmail.com" (shown as text; the link is a convenience) · Privacy Policy · Terms of Use · Accessibility · Pause animations. It is in the same place on every page. It joins your page's own last top-level `<footer>` if you have one, otherwise it is its own `<footer>`. | `cluck-nav.js` | 3.2.6 |
| **Pause animations** sets `html.ck-calm`. It is remembered in `localStorage` (`ck_calm`) and theme.css stops every CSS animation and transition under it. A canvas/JS animation must listen for it (section 3.9). | `cluck-nav.js`, `theme.css` | 2.2.2 |
| **Focus ring**: `:focus-visible` gets a 3px gold outline (7.6:1 or better on every dark surface) with `!important`, so a page's `outline:none` cannot remove it for keyboard users. Mouse clicks still show nothing. | `theme.css` | 2.4.7 |
| **scroll-padding** top (the fixed nav) and bottom (the Listen / language pills, including when they have been lifted), so a focused control is never scrolled under them. | `theme.css`, `clkn-dock-float.js` | 2.4.11 |
| **Reduced motion**: `prefers-reduced-motion: reduce` gets the same treatment as Pause animations. | `theme.css` | 2.3.3 |
| **Field boundaries** at 3:1 or better, **placeholders** at 4.5:1 or better, `[aria-invalid="true"]` gets a red edge. These apply to every text-type `input`, `select` and `textarea` (not checkboxes, radios, ranges, colour pickers) while it isn't focused, so your own `:focus` style still wins. | `theme.css` | 1.4.11, 1.4.3 |
| **Prose links underlined**: an unclassed `<a>` inside `p, li, dd, td, blockquote, figcaption, .lede, .explain, .note, .disc, .disclaimer, .foot, .footer-tag, .intro, .ck-prose` is underlined, so a link is not marked by colour alone. An inline `style="text-decoration:none"` still beats it; remove that on prose links (it is the bug on /about). | `theme.css` | 1.4.1 |
| **Language picker**: a real disclosure button (`aria-expanded`, `aria-controls`) named "Language: EN (English)". The list comes after the button, Escape closes it and returns focus, Up/Down/Home/End move through it, each language name has its own `lang`, the current one is `aria-current`, and focus comes back to the button after the reload. | `i18n.js` | 4.1.2, 2.1.1, 3.1.2 |
| **`<html lang>` is honest**: it changes to the chosen language only once translated text is on the page. Text still waiting for a machine translation, or refused one, carries `lang="en"` on its element, so the screen reader reads it with an English voice. | `i18n.js` | 3.1.1, 3.1.2 |
| **Read aloud**: every button is named, including Stop ("Stop reading", in ten languages). The bar is a labelled region with a status line that says "Reading / paused / stopped", and Stop returns focus to Listen. | `read-aloud.js` | 4.1.2, 4.1.3 |
| **Market header** labels are 11px at 8.8:1 (they were 8.5px at 4.0:1). The logo is `alt=""` and the 24h arrow is spoken as "up"/"down". | `market-header.js` | 1.4.3, 1.1.1 |
| **CTA colour**: `.ck-btn` and the nav's Ask Cluck pill use `--cta-grad`, which gives white text at 5.0:1 to 6.9:1. The old orange gradient was 2.61:1. | `theme.css` | 1.4.3 |
| Shared controls (skip link, footer links, footer button) are 44×44 or larger. | `theme.css` | 2.5.8 |

**Opting out / placing the footer line**

```html
<html data-ck-footer="off">          <!-- no help/legal line on this page (operator consoles) -->
<div data-ck-footer-slot></div>       <!-- put it exactly here instead of at the end -->
```

A **full-screen app page** (one viewport-tall `body > .app` that scrolls inside itself, i.e.
`/ask-cluck` and `/crypto-school`) gets **no** automatic footer line. Appending one under the app
would give the page a document scroll and slide the composer away on a phone. Such a page shows the
line only where it puts a `data-ck-footer-slot` (for example inside its settings/tweaks panel).
**Until it does, that page has no help/legal links.**

**Pages that do NOT load `cluck-nav.js` get none of the above.** At the audit that included the
server-rendered `/learn` pages (`lib/learn-pages.js`) and the operator consoles. Load the script, or
reproduce the skip link + `<main>` + footer line by hand.

---

## 2. Loading the helpers

The helpers live in **`/cluck-util.js`**, added alongside `esc` / `rpc` / `shortAddr` / `fmt` /
`copyText` and changing none of them. Those functions ship in the pinned store bundles. Load it
**synchronously, before your page script**, as most tool pages already do:

```html
<script src="/cluck-util.js"></script>
```

Pages that load the nav but not `cluck-util.js` today (curriculum, education, home, privacy, terms,
tools, whale-panel) must add that line before calling any helper. Everything is on
`window.CluckUtil`. Each call accepts an element, a CSS selector, or a bare id (`"m-title"` or
`"#m-title"`).

---

## 3. The helpers and the patterns they serve

### 3.1 Live results: `CluckUtil.announce(message, opts)` (4.1.3)

A scan finishing, a payment failing, a quiz answer marked: anything that changes on screen without
moving focus must be **said**. One shared polite region (`role=status`) and one assertive region
(`role=alert`) exist on every page that loads cluck-util.js.

```js
CluckUtil.announce("Scan finished: 2 open approvals, 1 high risk");     // polite
CluckUtil.announce("Payment failed: the wallet rejected it", { assertive: true });
CluckUtil.announce(alreadyTranslated, { lang: "es" });                  // you translated it yourself
```

- Say the **result**, short. Do not read the whole report; move focus to its heading instead (3.4).
- `assertive` is for errors and for things the user must act on now. Everything else is polite.
- The same message twice is read twice. Messages clear themselves after 12 s (`clearAfter` ms).
- **Translation**: the message is looked up in the page's dictionaries (`CLKN_I18N.dict` / `.mt`). If
  it has no translation on a non-English page it is read with `lang="en"`. Add the English string to
  `public/i18n/*.json` if you want it translated, keyed on the exact English text (the i18n trap in
  `docs/HANDOFF_2026-08-02.md`).
- Pictographs (emoji) are **stripped** from what is spoken, so text taken from `textContent` of a
  node that holds an `aria-hidden` emoji does not read "crystal ball". Say clean text anyway.
- Do **not** add your own `aria-live` to a results container that you rebuild with `innerHTML`.
  Screen readers either read nothing or read the whole thing. Use `announce()`.

**In-place status line** (a pass card's "checking…/active" line that should be read where it is):

```js
CluckUtil.liveRegion("#passStatus");          // once, while it is still EMPTY
passStatus.textContent = "Pass active until 29 Dec";
```

**A page that writes status text in many places** (`el.className = "msg err"; el.textContent = …`
in dozens of handlers) should not call `announce()` from each one. Watch them once:

```js
CluckUtil.watchStatus("main", ".msg, #tokenInfo");                 // errors (class err/bad/error) are assertive
CluckUtil.watchStatus(cards, null, {                                // a list that gains a card at a time
  subtree: false, pick: function (root) { return root.lastElementChild; },
  text: function (card) { return card.querySelector(".k").textContent; },
  assertive: function (card) { return !!card.querySelector(".bad"); }
});
```

It skips a node that is already `role="alert"`, says the same text once within 1.5 s, and returns the
`MutationObserver`. Options: `assertive` (`true` / `false` / `function(el)`), `text(el)`,
`pick(root, records)` (replaces the selector), `subtree` (default true). `locker-room` and
`token-lock` used to carry private copies of this; do not write a third.

### 3.2 Dialogs: `CluckUtil.dialog.open(el, opts)` / `.close(el)` (4.1.2, 2.4.3, 2.1.2)

Every modal (the wallet picker, a burn confirmation, a pass sheet) must be a dialog: named, focus
moved in, Tab kept inside, Escape closes it, the page behind it unreachable, and focus returned to
the button that opened it. **Keep your own show/hide code**; the helper adds the behaviour.

```js
// open: show it your usual way, then hand it over
sheet.style.display = "flex";
CluckUtil.dialog.open(sheet, {
  initialFocus: "#burnCancel",     // optional; default: [autofocus] → the title → the first control
  describedBy:  "burnWarning",     // optional; the consequence text, read with the title
  onClose: function (reason) {     // "escape" | "button" | "api"
    if (signing && reason !== "api") return false;   // keep it open while the wallet is signing
    sheet.style.display = "none";                    // YOUR hide goes here
  }
});

// close from your own code (a success path, a cancel handler):
CluckUtil.dialog.close(sheet);
```

```html
<!-- any button with data-ck-close closes the top dialog (onClose gets "button") -->
<button type="button" data-ck-close>Cancel</button>
```

- **Name**: the dialog is labelled by `opts.labelledBy`, else its existing `aria-labelledby`, else the
  first `[data-ck-dialog-title], h1–h4` inside it, else `opts.label` (a string).
- **Irreversible actions** (burn, close account, send): pass `initialFocus` = the Cancel button.
- **Background**: siblings of the dialog at every level up to `<body>` get `inert`, or `aria-hidden` on
  browsers without `inert`, where the Tab trap keeps focus inside. The live regions are never made
  inert, so `announce()` still works while a dialog is open. A wallet extension's own overlay is
  left alone.
- **Native `<dialog>`** elements are opened with `showModal()` for you.
- **Return focus**: to `opts.returnFocus`, else the element focused when it opened (or `opts.opener`).
  If that is gone, focus goes to `opts.fallbackFocus`, else the page's `main h1`. It never lands on `<body>`.
- Alert-type confirmations: `{ alert: true }` gives `role="alertdialog"`.
- Nested dialogs stack; Escape closes the top one only.
- Other options: `label`, `closeOnEscape: false`, `preventScroll`.
- `CluckUtil.dialog.isOpen(el)` and `CluckUtil.dialog.top()` exist for guards.

### 3.3 Drawers: `CluckUtil.drawer(el, opts)`

An off-canvas panel (the Ask Cluck drawer, a filters sheet) parked with `transform:translateX(100%)`
is invisible but **still in the Tab order and still read**. The drawer helper makes "closed" mean
gone: `aria-hidden` + `inert` at once, then `visibility:hidden` after the slide-out.

```js
var ask = CluckUtil.drawer("#askDrawer", {
  toggle: "#askBtn",            // gets aria-expanded + aria-controls, kept in sync
  openClass: "open",            // the class your CSS slides in with
  label: "Ask Cluck",           // or labelledBy: "askTitle"
  initialFocus: "#askInput",
  modal: true                   // default: behaves as a dialog. false = page stays usable
});
askBtn.addEventListener("click", ask.toggle);   // passing it straight as a listener is fine
// ask.open() / ask.close() / ask.isOpen() / ask.el
```

Other options: `onOpen`, `onClose(reason)` (return false to veto a non-api close), `returnFocus`,
`fallbackFocus`, `hideDelay` (ms, default 320: match your transition), `startOpen`.

### 3.4 Focus after a render: `CluckUtil.focusAfter(target, opts)` (2.4.3)

After a renderer replaces content (results in, step 2 of a wizard, an error card), focus must land
somewhere meaningful, never on `<body>`. Point it at the new heading:

```js
results.innerHTML = renderReport(data);
CluckUtil.focusAfter("#results h2", { announce: "Scan finished: 2 open approvals" });
```

A non-focusable target gets `tabindex="-1"`, which keeps it out of the Tab order. The selector is
retried for about 10 frames in case the renderer is still replacing nodes. Use this when the user
*asked* for the change (pressed Scan). Do not steal focus for background refreshes; announce those.

### 3.5 Labels: `CluckUtil.labelField` / `CluckUtil.bindLabels` (1.3.1, 4.1.2)

Every input needs a name. A placeholder is not one. Best fix: `<label for="id">` in the markup.
For templates and old markup:

```js
CluckUtil.labelField("#addr", "Wallet address");          // aria-label (no visible label exists)
CluckUtil.labelField("#amt", document.querySelector("#amtLabel"));   // <label> → for=, else aria-labelledby
CluckUtil.bindLabels(".form");     // ties each <label> with no for= to the control right after it
```

### 3.6 Field errors: `CluckUtil.fieldError` / `CluckUtil.clearFieldError` (3.3.1, 3.3.3)

```js
if (!isAddress(v)) {
  CluckUtil.fieldError("#addr", "Paste a full 32–44 character Solana address.", { focus: true });
  return;
}
```

It writes the message into `<div class="ck-field-error" id="<field id>-error">`, created once after
the field (or after its flex/grid row, so your layout survives). It sets `aria-invalid="true"`, adds
the message to `aria-describedby`, announces it assertively, and clears itself on the next input.
Options: `focus` (do this for the **first** invalid field), `errorEl` (write into your own element),
`after` (where to insert it), `announce: false`. Say **what to do**, not only what is wrong.

### 3.7 Template helpers

```js
CluckUtil.srText("High risk: ")       // visually hidden text, escaped, for template strings
CluckUtil.copyButton(fullMint, "Copy mint address " + CluckUtil.shortAddr(fullMint))
// → a real <button> (not an href-less <a>), announces "Copied" when it works. opts: { text, className }
CluckUtil.reducedMotion()             // true when the OS asks for less motion OR Pause animations is on
```

Template-string HTML still goes through `CluckUtil.esc()` for anything from an API, a URL or the
chain (AGENTS.md). The helpers escape what they render.

### 3.8 Theme tokens and classes (change them in `theme.css`, once)

| Token / class | Use |
|---|---|
| `--cta-grad`, `--cta-solid`, `--on-cta` | Any orange CTA with white text. `background: var(--cta-grad); color: var(--on-cta)`. **Never** white on `#FF7A18` / `#E81E0E` / `#d97706`: 2.6–3.2:1. |
| `--red-text` | Red **text** (errors, "HIGH RISK"). `--red` stays for fills and borders: as text it is 3.65:1. |
| `--muted` | Now `#AA8B74` (4.5:1 or better on `--card2`). |
| `--field-border`, `--placeholder`, `--focus` | Already applied globally; use them for custom controls. |
| `.ck-sr-only` | Visually hidden, still read. |
| `.ck-field-error` | Error message under a field. |
| `.ck-linkbtn` | A `<button>` that looks like a gold link (copy, "show more"). |
| `.ck-reset-btn` | Strip a button's chrome (for wrapping a card in a real button). |
| `.ck-btn[aria-disabled="true"]` | Neutral grey disabled CTA (AGENTS.md: not dimmed orange). |
| `[data-ck-clip-focus]` | On a container that clips overflow: draws the focus ring inside the control. |

### 3.9 Motion (2.2.2, 2.3.3)

CSS animations and transitions are handled by theme.css. **JavaScript animation is not**: a canvas
ember loop, a requestAnimationFrame ticker, an auto-advancing carousel. Respect the setting:

```js
if (!CluckUtil.reducedMotion()) startEmbers();
window.addEventListener("ck:motion", function (e) { e.detail.calm ? stopEmbers() : startEmbers(); });
```

Anything that moves for more than 5 seconds needs a way to stop it. The footer's Pause animations
is that way, provided your loop listens to it.

### 3.10 Wallet pickers (`cluck-wallet.js`) and the tools-pass card (`cluck-gate.js`)

**Pickers.** Draw the buttons from the registry; never hand-type `icon + " " + name` (the copies drifted,
and a screen reader read "crystal ball Phantom").

```js
CluckWallet.labelHTML(w)                      // '<span aria-hidden="true">🔮</span> <span translate="no">Phantom</span>'
CluckWallet.optionHTML(w, { className: "wallet-btn", attrs: {} })   // a whole <button type="button" data-wallet-id="phantom">
box.innerHTML = CluckWallet.available().map(function (w) { return CluckWallet.optionHTML(w); }).join("");
CluckWallet.mobileLinksHTML({ what: "Firepit" })   // the open-in-a-wallet links; icons aria-hidden, each link described by the hint
```

- `CluckWallet.watch(cb)` re-renders a picker when a late wallet injects; it now **keeps focus** across that render.
- `CluckWallet.keepFocus(render)` does the same for any other wallet-UI re-render. It only acts when the
  focused control was removed, and matches its replacement by id, then `data-wallet-id`, then tag + `aria-label`,
  then tag + text. (A row list that rebuilds a table needs an `aria-label` on each control to be matched.)
- After a connect, `CluckUtil.focusAfter(<the Disconnect button>)`; after a disconnect,
  `CluckUtil.focusAfter(<the first wallet option>)`. The control the user pressed has just been hidden.
- Route the page's status helper through `announce(msg, { assertive: isError })` (or `watchStatus`).

**The tools-pass card** (`CluckGate.guard(fn, { tool, anchor, returnFocus })`). On a user-initiated RUN it
moves focus to the card's `h2`, announces every status line it writes, offers **TRY AGAIN** on any error
(a declined signature, an expired sign-in, an RPC outage), returns focus to `returnFocus` (default the tool's
control) once the pass is granted and the run is replayed, and **closes a `CluckUtil.dialog` / `drawer`
that does not contain the card** (an Ask drawer left open would sit over it). A page whose guarded action
lives in a drawer reopens it from the replayed function:

```js
const askRaw = sendChat;
sendChat = CluckGate.guard(function () { if (!askDrawer.isOpen()) askDrawer.open(); return askRaw.apply(this, arguments); },
                           { tool: "Wallet X-Ray", anchor: "#gateSlot" });
```

**Run buttons stay enabled.** Do not `disabled` a RUN button until the form is valid: a disabled button says
nothing to a screen reader. Validate on press and put the reason on the field with `CluckUtil.fieldError(...,
{ focus: true })` (validate before the guard, so a bad address never opens the pass card). `disabled` only while
a request is in flight.

---

## 4. Patterns (no helper needed)

**Headings and landmarks.** One `<h1>` per page, which names the page. Headings in order (no `h2` →
`h4` jumps): the screen-reader user's table of contents. Wrap the page's content in `<main>`
(this retires the fallback). Page chrome goes in `<header>`/`<nav>`/`<footer>` **outside** `<main>`.

**Buttons vs links.** It goes somewhere → `<a href>`. It does something → `<button type="button">`. A
clickable `<div>`/`<span>`/`<a>` without `href` is unreachable by keyboard. Icon-only buttons need
`aria-label` ("Close", "Copy mint address 4xyz…"). Put decorative emoji in `<span aria-hidden="true">`.

**Tables.** `<th scope="col">` on header cells and `<caption>` (or `aria-label` on the table). A table
that scrolls sideways sits in a focusable, named wrapper so a keyboard user can scroll it:

```html
<div class="tbl-scroll" tabindex="0" role="region" aria-label="Top holders">
  <table><caption>Top 20 holders</caption> …</table>
</div>
```

**Charts and sparklines.** Give the `<svg>`/`<canvas>` `role="img"` and an `aria-label` that states the
point ("Price, last 24 h: down 12%, from $0.0041 to $0.0036"), or put the numbers in a table next to
it. A chart that only shows colour says nothing.

**Status by colour + text.** Never red/green alone. "HIGH RISK", "✓ verified", "▲ 4.1%" with the
arrow `aria-hidden` and the word in `srText()`. Red text uses `--red-text`.

**Images.** Meaningful → `alt` that says what it shows. Decorative (a logo beside its own name, a
mascot) → `alt=""`. Token logos from the chain beside the symbol → `alt=""`.

**Target size.** Controls 24×24 CSS px or larger (2.5.8). On phones aim for 44×44 (the hub test
enforces 44).

**Timeouts.** A pass quote or a signing window that expires says so in text, and the
result is announced. Do not silently re-render.

**Language.** A block of text that is in another language than the page gets `lang` on its element.

---

## 5. Checking your page

Run these before calling a page done. **Read the harness's own status line before trusting its
numbers** (AGENTS.md, "check every form, not one form"). These tools render, so measure them *after*
a run, not idle.

**Keyboard-only pass (no mouse, 5 minutes):**

1. Load the page, press Tab once: "Skip to main content" appears. Enter, and the next Tab is inside
   your content, not the nav.
2. Tab through everything: every control is reachable, in reading order, and **you can see where
   focus is** at every stop (gold ring). Nothing is hidden behind the nav or the pills.
3. Operate every control with Enter/Space only. Run the tool, open and close every dialog with
   Escape, and check focus returns to the button you started from.
4. After a run, focus is on the result heading (not lost at the top or on `<body>`).
5. Open the language picker with Enter, move with arrows, Escape closes it.
6. Zoom to 400% (or a 320px-wide window): no sideways scrolling for text, nothing cut off.

**Screen-reader smoke test (Playwright, no screen reader needed):**

```js
// node + playwright: what a screen reader is given for a region
const snap = await page.locator("main").ariaSnapshot();
console.log(snap);   // every control has a name, headings in order, no "button" with no name
```

Check: every `button`/`link`/`textbox` line has a quoted name; headings form an outline; the
dialog (while open) is `dialog "Its title"`; your results announce. To watch announcements, read
`#ck-live-polite` / `#ck-live-assertive` after an action.

**CI gate:** `scripts/a11y-gate-test.cjs` (smoke-test job) walks the routes in its `ROUTES` array at 390x844 and
1280x800 and fails on a missing or duplicate `h1`, no `main`, no `html[lang]`, an unnamed control, button or
link, an `img` without `alt`, a viewport that blocks zoom, a skip link with no target, or a first Tab stop that
is not the skip link. Add a page to `ROUTES` when you add one. It uses Playwright's own accessibility
APIs; it does not replace axe, which is run by hand.

**Automated:** axe-core (`wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa`). Axe **cannot** measure text
over a gradient (it reports "incomplete"), so measure those yourself: the nav pill was 2.61:1 for
months while axe stayed green. Repo tests that touch the shell: `scripts/hub-a11y-test.cjs` (44px
targets, landmarks, headings, overflow, icon names), `scripts/i18n-audit.cjs`,
`scripts/lang-lists-test.cjs`.

**A real screen reader** (owner/QA, before a release): VoiceOver on iPhone (Settings → Accessibility)
or NVDA on Windows (free). Swipe/arrow through one tool page and the school's first lesson.
