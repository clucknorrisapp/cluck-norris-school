/* Cluck Norris — unified tools pass (owner's call, 2026-08-18, for the app-store era).
   ONE rule across every heavy tool: hold CLKN worth the live dollar figure (owner, 2026-09-22:
   $10 — served by /api/tool-gate/config, never typed into a page) and everything unlocks free,
   or pay 0.05 SOL once for a 7-day ALL-TOOLS pass. Quick safety tools (Wallet Checkup,
   Firepit, Locker Room), the Airdropper (free for everyone since 2026-09-22) and the school
   stay free — guardrails before power.

   Usage on a gated page (after cluck-util.js + cluck-wallet.js):
     run = CluckGate.guard(run, { tool: 'Wallet X-Ray', anchor: '#runBtn' });
   The tool renders normally — the gate appears at the moment of RUN ("preview everything,
   unlock to run"). Buy Special mounts the same card up front (its whole tool is the gated run).

   Server truth: /api/tool-gate/config publishes the live numbers (the CLKN amount is derived
   from the live price — NEVER hardcode it); POST /api/tool-gate/session verifies the signed nonce + the payment
   (replay-guarded + receiver-checked server-side); /api/tool-comp/check honors comped wallets.
   The pass lives in localStorage under ONE key shared by all tools. FAIL-OPEN: if our config
   or price feed is down, the tool runs free on a short grace pass — an outage on our side
   must never lock users out. */
(function (global) {
  var KEY = 'clkn_tools_unlock';
  var LEGACY_KEYS = ['clkn_buyspecial_unlock'];   // pre-unification passes keep working until they expire
  var cfg = null, cfgAt = 0;

  function pass() {
    try {
      var d = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (d && d.expiresAt > Date.now()) return d;
      for (var i = 0; i < LEGACY_KEYS.length; i++) {
        var l = JSON.parse(localStorage.getItem(LEGACY_KEYS[i]) || 'null');
        if (l && l.expiresAt > Date.now()) return { expiresAt: l.expiresAt, why: 'legacy' };
      }
    } catch (e) {}
    return null;
  }
  // proof is what the SERVER re-checks on every gated run (x-clkn-pass): 't:<token>', a session
  // token /api/tool-gate/session issues only after this wallet SIGNED a one-line message (no
  // transaction, no approval) and qualified — comped, holding enough CLKN, or the payer of a SOL
  // payment. A pasted address or a public payment signature is never a credential. A grant
  // without proof (older localStorage) still opens the page, but the API answers 402/403 and
  // the pass is re-done once.
  function grant(days, why, proof) {
    var d = { unlockedAt: Date.now(), expiresAt: Date.now() + days * 24 * 60 * 60 * 1000, why: why || 'paid', proof: proof || null };
    try { localStorage.setItem(KEY, JSON.stringify(d)); } catch (e) {}
    return d;
  }
  function proof() { var d = pass(); return (d && d.proof) || null; }
  function clear() { try { localStorage.removeItem(KEY); } catch (e) {} }
  // fetch() for a gated API: sends the proof, and when the server refuses the pass (expired,
  // never redeemed, balance fell under the threshold) drops the local grant so a RUN guarded by
  // guard() re-opens the gate card. That only happens if the caller actually re-invokes its
  // guarded run function on a denial (denied() below says when) — printing data.error and
  // stopping, without calling denied()/message(), leaves the raw code on screen and the card
  // closed until the user clicks RUN again by hand (P2-118).
  var PASS_ERRORS = { pass_required: 1, pass_expired: 1, bad_pass: 1, insufficient_holdings: 1 };
  // True when a {success:false,...} response from CluckGate.fetch() is a pass denial (as opposed
  // to an unrelated tool error) — the local pass has already been cleared by gatedFetch by the
  // time this is checked, so calling the page's own guard()-wrapped run function again re-shows
  // the gate card instead of the tool silently re-running with no credential.
  function denied(data) { return !!(data && PASS_ERRORS[data.error]); }
  // The server's deny payload carries a human-readable `detail` ("This wallet holds X CLKN
  // (~$Y) — the free tier needs ≈Z…") alongside the internal `error` code — prefer it so a page
  // never shows a bare string like "insufficient_holdings" to a person. With no `detail`, a known
  // pass code still becomes a sentence that says what to do next (WCAG 3.3.3), never the code.
  // English is returned on purpose: the page's language runtime translates the line where it is
  // shown, by exact dictionary key.
  var CODE_TEXT = {
    pass_required: 'This tool needs the tools pass. Run it again to unlock it.',
    pass_expired: 'Your tools pass has expired. Run the tool again to renew it.',
    bad_pass: 'Your tools pass could not be read. Run the tool again to unlock it.',
    insufficient_holdings: 'This wallet no longer holds enough CLKN for the free tier. Run the tool again to check it or pay for a pass.'
  };
  function message(data) {
    if (data && data.detail) return data.detail;
    if (data && data.error && CODE_TEXT[data.error]) return CODE_TEXT[data.error];
    return (data && data.error) || 'Something went wrong — try again.';
  }
  async function gatedFetch(url, opts) {
    opts = opts || {};
    var h = new Headers(opts.headers || {});
    var p = proof();
    if (p) h.set('x-clkn-pass', p);
    var r = await fetch(url, Object.assign({}, opts, { headers: h }));
    if (r.status === 402 || r.status === 403) {
      try {
        var j = await r.clone().json();
        if (j && PASS_ERRORS[j.error]) clear();
      } catch (e) {}
    }
    return r;
  }
  async function config(force) {
    if (!force && cfg && Date.now() - cfgAt < 60000) return cfg;
    try {
      var r = await fetch('/api/tool-gate/config');
      var d = await r.json();
      if (d && d.success) { cfg = d; cfgAt = Date.now(); return d; }
    } catch (e) {}
    return null;   // caller treats null as "fail open"
  }

  // ---- gate card UI ---------------------------------------------------------
  // ACCESSIBILITY (WCAG 2.2 AA, 2026-12-22 — docs/ACCESSIBILITY.md, the audit's
  // "wallet-gates-dialogs" findings). What a screen-reader or keyboard-only person gets here:
  //   • the card is a named region with a real <h2>; when RUN brings it up, focus moves to that
  //     heading (only when a person pressed something — Buy Special mounts it at page load and
  //     must not steal focus there);
  //   • every status line is SPOKEN through CluckUtil.announce (errors and must-act lines
  //     assertively), because the card is removed after an unlock and a live region inside it
  //     would die with it;
  //   • focus never falls to <body>: whatever hides the focused control moves focus to the
  //     control that now carries the flow (wallet list → status line → PAY / TRY AGAIN →
  //     back to the tool's own button after the unlock);
  //   • a busy button stays focusable (aria-disabled + the theme's ck-busy grey) instead of
  //     `disabled`, which would drop focus to <body>;
  //   • no dead ends: an expired sign-in, a declined signature or a service error says what
  //     happened in plain words and offers TRY AGAIN (a fresh challenge), without disconnecting;
  //   • emoji are aria-hidden, so "🔮 Phantom" is read as "Phantom".
  // Sentences with a value in them use the {name} dictionary convention (src/seeker/i18n.js
  // tf()); a curated translation is written as-is and marked data-i18n-skip so the page
  // translator does not machine-translate it a second time.
  var esc = function (s) { return (global.CluckUtil ? CluckUtil.esc(s) : String(s)); };
  var fmtI = function (n) { return Number(n || 0).toLocaleString('en-US'); };
  var css = ''
    + '.ckg-card{background:var(--card);border:1px solid var(--gold);border-radius:14px;padding:18px;margin:14px 0;box-shadow:0 14px 40px -18px rgba(255,182,39,.35)}'
    // .ckg-card .ckg-h (0-2-0) so a page's `.wrap h2` (0-1-1) cannot restyle the card's heading;
    // the same for the card's paragraphs against a page's `.card p`.
    + '.ckg-card .ckg-h{font-family:var(--disp);font-size:17px;font-weight:400;line-height:1.35;letter-spacing:1.5px;color:var(--gold);margin:0 0 6px;padding:0;border:0;text-align:left;text-transform:none}'
    + '.ckg-card .ckg-p{font-family:var(--body);font-size:13.5px;line-height:1.6;color:var(--body-text);margin:0 0 10px}'
    + '.ckg-card .ckg-p b{color:var(--gold)}'
    + '.ckg-row{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 0}'
    + '.ckg-btn{border:none;border-radius:10px;padding:12px 16px;font-family:var(--disp);letter-spacing:1.5px;font-size:13px;cursor:pointer;min-height:44px}'
    + '.ckg-main{background:linear-gradient(135deg,var(--gold),var(--orange));color:#1a1208}'
    // --field-border, not --border: the ghost buttons' only edge must reach 3:1 (1.4.11); --border is 1.2:1.
    + '.ckg-ghost{background:rgba(255,255,255,.04);border:1px solid var(--field-border);color:var(--text)}'
    + '.ckg-btn:disabled{background:rgba(255,255,255,.05);color:var(--muted);cursor:wait}'
    + '.ckg-card .ckg-note{font-family:var(--mono);font-size:12.5px;color:var(--sub);margin:10px 0 0;line-height:1.55}'
    + '.ckg-status{font-family:var(--mono);font-size:12.5px;margin-top:10px;color:var(--sub);line-height:1.55}'
    + '.ckg-status.ok{color:var(--green)}'
    + '.ckg-status.err{color:var(--red-text)}'
    + '.ckg-card .ckg-who{font-family:var(--mono);font-size:12.5px;color:var(--body-text);margin:10px 0 0;line-height:1.55;overflow-wrap:break-word}'
    + '.ckg-card .ckg-who b{color:var(--gold);font-weight:400}'
    + '.ckg-card .ckg-free{font-family:var(--mono);font-size:12.5px;color:var(--muted);margin:8px 0 0}'
    + '.ckg-wallets{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}';
  function injectCss() {
    if (document.getElementById('ckg-css')) return;
    var st = document.createElement('style'); st.id = 'ckg-css'; st.textContent = css;
    document.head.appendChild(st);
  }

  var state = { provider: null, pubkey: null, walletName: null, card: null, onUnlock: null, paying: false, payIntent: null,
                checking: false, phase: 'idle', lastStatus: null, anchorEl: null, returnFocus: null, ttlMin: 0 };

  // ---- words: one sentence per state, translated whole ------------------------------------
  function tr(key, vars) {
    var I = global.CLKN_I18N, d = I && I.lang && I.lang !== 'en' && I.dict;
    var hit = d && d[key] && d[key] !== key ? d[key] : null;
    var out = hit || key;
    if (vars) for (var k in vars) if (Object.prototype.hasOwnProperty.call(vars, k)) out = out.split('{' + k + '}').join(String(vars[k]));
    return { text: out, curated: !!hit, lang: hit ? I.lang : null };
  }
  function speak(t, assertive) {
    if (!t || !global.CluckUtil || typeof CluckUtil.announce !== 'function') return;
    CluckUtil.announce(t.text, t.lang ? { assertive: !!assertive, lang: t.lang } : { assertive: !!assertive });
  }

  function statusEl() { return state.card && state.card.querySelector('.ckg-status'); }
  function btnEl(k) { return state.card && state.card.querySelector('[data-ckg="' + k + '"]'); }
  // say(key, vars, {ok, alert, quiet}) — writes the card's status line AND speaks it. `ok` = a
  // success line (✓, green), `alert` = an error or something the person must act on (⚠, red
  // text, read assertively). Neither = progress, read politely. The icon is aria-hidden: the
  // words carry the meaning, the colour and the glyph only repeat it.
  function say(key, vars, opts) {
    opts = opts || {};
    var t = tr(key || '', vars);
    var s = statusEl();
    if (s) {
      s.className = 'ckg-status' + (opts.ok ? ' ok' : opts.alert ? ' err' : '');
      if (t.curated) s.setAttribute('data-i18n-skip', '1'); else s.removeAttribute('data-i18n-skip');
      s.textContent = '';
      if (t.text && (opts.ok || opts.alert)) {
        var ic = document.createElement('span');
        ic.setAttribute('aria-hidden', 'true');
        ic.textContent = opts.ok ? '✓ ' : '⚠ ';
        s.appendChild(ic);
      }
      if (t.text) s.appendChild(document.createTextNode(t.text));
    }
    state.lastStatus = t.text ? { t: t, alert: !!opts.alert } : null;
    if (t.text && !opts.quiet) speak(t, opts.alert);
  }

  // ---- focus ------------------------------------------------------------------------------
  // A person pressed something in the last few seconds → the card may take focus. A guard fired
  // by page load (Buy Special) or by a URL parameter must not.
  var lastInputAt = 0;
  try {
    var markInput = function () { lastInputAt = Date.now(); };
    document.addEventListener('keydown', markInput, true);
    document.addEventListener('pointerdown', markInput, true);
  } catch (e) {}
  function userInitiated() { return Date.now() - lastInputAt < 8000; }
  function visible(el) { return !!(el && el.isConnected && (el.offsetWidth || el.offsetHeight || el.getClientRects().length)); }
  function focusTo(el, opts) {
    if (!el) return;
    if (global.CluckUtil && typeof CluckUtil.focusAfter === 'function') { CluckUtil.focusAfter(el, opts || { preventScroll: true }); return; }
    try {
      if (!/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
      el.focus({ preventScroll: true });
    } catch (e) {}
  }
  // Focus is "ours to move" when it sits in the card, on <body>, or nowhere — never when the
  // person has already gone somewhere else on the page while the wallet was busy.
  function focusIsOurs() {
    var ae = document.activeElement;
    return !ae || ae === document.body || ae === document.documentElement || !!(state.card && state.card.contains(ae)) || !visible(ae);
  }
  function show(k, on) { var b = btnEl(k); if (b) b.style.display = on ? '' : 'none'; return b; }
  // Hide a control; if it held focus, hand focus to `next` first (2.4.3: never to <body>).
  function hideKeepingFocus(el, next) {
    if (!el) return;
    var had = el.contains(document.activeElement);
    el.style.display = 'none';
    if (had && next) focusTo(next);
  }
  // A busy button stays in the Tab order and keeps focus: aria-disabled + the theme's neutral grey
  // (theme.css `button.ck-busy[aria-disabled="true"]`), with the click ignored while it is set.
  function busy(btn, on) {
    if (!btn) return;
    btn.disabled = false;
    if (on) { btn.setAttribute('aria-disabled', 'true'); btn.classList.add('ck-busy'); }
    else { btn.removeAttribute('aria-disabled'); btn.classList.remove('ck-busy'); }
  }
  function isBusy(btn) { return !!(btn && btn.getAttribute('aria-disabled') === 'true'); }

  // "Connected wallet: Phantom · 7xKX…gAsU" — the label is a sentence (translated whole), the value
  // is a brand + an address (translate="no").
  function setWho(name, pubkey) {
    var el = state.card && state.card.querySelector('.ckg-who');
    if (!el) return;
    if (!name) { el.style.display = 'none'; el.textContent = ''; return; }
    var t = tr('Connected wallet:');
    el.textContent = '';
    var lab = document.createElement('span');
    lab.textContent = t.text + ' ';
    if (t.curated) lab.setAttribute('data-i18n-skip', '1');
    var val = document.createElement('b');
    val.setAttribute('translate', 'no');
    val.textContent = name + ' · ' + (global.CluckUtil && CluckUtil.shortAddr ? CluckUtil.shortAddr(pubkey) : String(pubkey));
    el.appendChild(lab); el.appendChild(val);
    el.style.display = '';
  }

  var cardSeq = 0;
  function buildCard(c, toolName) {
    injectCss();
    var n = ++cardSeq, id = 'ckg-h-' + n, whoId = 'ckg-who-' + n;
    var card = document.createElement('div');
    card.className = 'ckg-card';
    card.setAttribute('role', 'region');
    card.setAttribute('aria-labelledby', id);
    var clkLine = c.clknNeeded
      ? 'Hold about <b>' + fmtI(c.clknNeeded) + ' CLKN</b> (≈$' + fmtI(c.holdUsd) + ' worth at the live price) and <b>every</b> heavy tool is free while you hold.'
      : 'Hold <b>$' + fmtI(c.holdUsd) + ' worth of CLKN</b> and <b>every</b> heavy tool is free while you hold.';
    var ic = function (g) { return '<span aria-hidden="true">' + g + ' </span>'; };
    card.innerHTML =
      '<h2 class="ckg-h" id="' + id + '">' + ic('🔓') + esc(toolName) + ' — CLUCK TOOLS PASS</h2>'
      + '<p class="ckg-p">' + clkLine + ' Not holding? <b>' + (c.lamports / 1e9) + ' SOL</b> unlocks all of them for <b>' + c.days + ' days</b> — one click, one payment, nothing else to sign.</p>'
      // Which wallet is connected, for as long as it is (AGENTS.md: show it wherever you can
      // disconnect). The status line below it is overwritten at every step, so it cannot be that.
      + '<p class="ckg-who" id="' + whoId + '" style="display:none"></p>'
      + '<div class="ckg-row">'
      + '<button type="button" class="ckg-btn ckg-main" data-ckg="connect">' + ic('🔗') + 'CONNECT — CHECK MY CLKN</button>'
      + '<button type="button" class="ckg-btn ckg-main" data-ckg="retry" style="display:none">TRY AGAIN</button>'
      + '<button type="button" class="ckg-btn ckg-ghost" data-ckg="pay" style="display:none">' + ic('⚡') + 'PAY ' + (c.lamports / 1e9) + ' SOL · ' + c.days + ' DAYS</button>'
      + '<a class="ckg-btn ckg-ghost" href="/clkn" style="text-decoration:none">' + ic('🐔') + 'GET CLKN</a>'
      + '<button type="button" class="ckg-btn ckg-ghost" data-ckg="disconnect" aria-describedby="' + whoId + '" style="display:none">DISCONNECT</button>'
      + '<button type="button" class="ckg-btn ckg-ghost" data-ckg="newpay" style="display:none" title="Only if you are sure the earlier payment never went through — this sends a NEW transfer">START A NEW PAYMENT (charges again)</button>'
      + '</div>'
      + '<div class="ckg-wallets" role="group" aria-label="Choose a wallet" style="display:none"></div>'
      + '<div class="ckg-status"></div>'
      + '<p class="ckg-note">Connecting is a <b>read-only balance check</b> — no approvals, no delegates. The only transaction is the optional SOL payment, which you read and sign in your own wallet.</p>'
      + '<p class="ckg-free">Always free, no pass needed: the Airdropper · Wallet Checkup · Firepit · Locker Room · the whole school.</p>';
    card.addEventListener('click', function (e) {
      var b = e.target.closest('[data-ckg]');
      if (!b || isBusy(b)) return;
      if (b.dataset.ckg === 'connect') connect(c);
      else if (b.dataset.ckg === 'retry') retry(c);
      else if (b.dataset.ckg === 'pay') payWith(c, b);
      else if (b.dataset.ckg === 'disconnect') disconnect();
      else if (b.dataset.ckg === 'newpay') {
        // The explicit, separate decision to abandon an unresolved payment and send a new one.
        // Nothing else in this file can start a second transfer while one is pending.
        if (!global.confirm('Start a NEW payment? This sends another ' + (c.lamports / 1e9) + ' SOL. Only do this if you are sure the earlier payment never went through.')) return;
        state.abandonPay = true; forgetPay();
        var payBtn = btnEl('pay');
        hideKeepingFocus(b, payBtn);
        payWith(c, payBtn);
      }
    });
    return card;
  }

  function disconnect() {
    try { state.provider && state.provider.disconnect && state.provider.disconnect(); } catch (e) {}
    state.provider = null; state.pubkey = null; state.walletName = null; state.payIntent = null; state.phase = 'idle';
    if (!state.card) return;
    setWho(null);
    var conn = show('connect', true);
    ['pay', 'retry', 'newpay', 'disconnect'].forEach(function (k) { show(k, false); });
    var row = state.card.querySelector('.ckg-wallets'); if (row) row.style.display = 'none';
    if (focusIsOurs()) focusTo(conn);   // the DISCONNECT button that had focus is gone → CONNECT
    say('');
    speak(tr('Wallet disconnected. Press CONNECT to check a wallet again.'));
  }

  async function connect(c) {
    var list = (global.CluckWallet && CluckWallet.available()) || [];
    if (!list.length) { say('No Solana wallet found — install one, or open this page inside your wallet’s browser, then refresh.', null, { alert: true }); return; }
    if (list.length === 1) return connectWith(list[0], c);
    // several wallets installed → let the user pick (never silently grab the first)
    var row = state.card.querySelector('.ckg-wallets');
    row.style.display = '';
    row.innerHTML = list.map(function (w, i) {
      var label = (global.CluckWallet && CluckWallet.labelHTML) ? CluckWallet.labelHTML(w)
        : '<span aria-hidden="true">' + esc(w.icon || '👛') + '</span> ' + esc(w.name);
      return '<button type="button" class="ckg-btn ckg-ghost" data-ckgw="' + i + '">' + label + '</button>';
    }).join('');
    row.onclick = function (e) {
      var b = e.target.closest('[data-ckgw]'); if (!b) return;
      hideKeepingFocus(row, statusEl());
      connectWith(list[Number(b.dataset.ckgw)], c);
    };
    focusTo(row.querySelector('[data-ckgw]'));   // read as "Choose a wallet, group, Phantom, button"
  }

  // "the person said no in their wallet" — Phantom/Solflare/standard wallets all answer 4001 or a
  // user-rejected message. Never shown as a failure of ours.
  function isDecline(e) {
    var m = String((e && (e.message || e.error)) || e || '');
    return !!(e && (e.code === 4001 || e.code === 'ACTION_REJECTED')) || /user rejected|rejected the request|request rejected|user denied|approval denied|denied by (the )?user|declined|cancel+ed by (the )?user|user cancel+ed|user abort/i.test(m);
  }

  async function connectWith(w, c) {
    try {
      state.phase = 'connecting';
      say('Connecting {wallet}…', { wallet: w.name });
      var resp = await w.provider.connect();
      state.pubkey = ((resp && resp.publicKey) || w.provider.publicKey).toString();
      state.provider = w.provider;
      state.walletName = w.name;
      setWho(w.name, state.pubkey);
      show('disconnect', true);
      hideKeepingFocus(btnEl('connect'), statusEl());
      say('Connected {wallet} ({address}). Checking your CLKN…', { wallet: w.name, address: CluckUtil.shortAddr(state.pubkey) });
      await checkHolder(c, w.name);
    } catch (e) {
      state.phase = 'idle';
      var conn = show('connect', true);
      if (isDecline(e)) say('The connection was declined in your wallet. Press CONNECT to try again.', null, { alert: true });
      else say('Could not connect {wallet}: {reason}. Press CONNECT to try again.', { wallet: w.name, reason: (e && e.message) || e }, { alert: true });
      if (focusIsOurs()) focusTo(conn);
    }
  }

  // Proof of wallet ownership: the wallet signs a SERVER-ISSUED, single-use challenge (no
  // transaction, no approval). One signature = one session request, so nothing is cached here;
  // the PAY leg carries a short-lived payIntent the server hands back instead of a second prompt.
  async function signChallenge() {
    if (!state.provider || typeof state.provider.signMessage !== 'function') throw new Error('this wallet cannot sign messages — try Phantom, Solflare, Backpack or Jupiter');
    var ch = await fetch('/api/tool-gate/challenge?wallet=' + encodeURIComponent(state.pubkey)).then(function (r) { return r.json(); });
    if (!ch || !ch.success || !ch.message) {
      var ce = new Error((ch && ch.error) || 'could not get a challenge');
      if (ch && ch.retryAfterSec) ce.retryAfterSec = ch.retryAfterSec;
      throw ce;
    }
    // 2.2.1: say how long the sign-in request lasts, from the server's own expiry.
    var mins = ch.expiresAt ? Math.round((Number(ch.expiresAt) - Date.now()) / 60000) : 0;
    state.ttlMin = mins >= 1 && mins <= 120 ? mins : 0;
    if (state.ttlMin) say('Approve the sign-in message in your wallet. It is not a transaction and costs nothing. The request is good for {minutes} minutes.', { minutes: state.ttlMin });
    else say('Approve the sign-in message in your wallet. It is not a transaction and costs nothing.');
    var enc = new TextEncoder().encode(ch.message);
    var res = await state.provider.signMessage(enc, 'utf8');
    var bytes = (res && res.signature) ? res.signature : res;
    if (bytes && bytes.data && !bytes.length) bytes = bytes.data;
    var b64 = btoa(String.fromCharCode.apply(null, new Uint8Array(bytes)));
    return { wallet: state.pubkey, message: ch.message, signature: b64 };
  }
  // The only issuer of passes: verifies the signature (or the payIntent) server-side, qualifies
  // the wallet (comped / live CLKN balance / the payer of paySig) and answers with the token.
  async function openSession(paySig) {
    var body = { wallet: state.pubkey };
    if (paySig && state.payIntent && state.payIntent.wallet === state.pubkey && Date.now() - state.payIntent.at < 14 * 60 * 1000) {
      body.payIntent = state.payIntent.token; body.paySig = paySig;
    } else {
      var sg = await signChallenge();
      body.message = sg.message; body.signature = sg.signature;
      if (paySig) body.paySig = paySig;
    }
    var r = await fetch('/api/tool-gate/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    var j = null; try { j = await r.json(); } catch (e) {}
    if (!j) throw new Error('pass service unavailable (' + r.status + ')');
    if (j.payIntent) state.payIntent = { token: j.payIntent, wallet: state.pubkey, at: Date.now() };
    return j;
  }
  // A payment we sent but never got a pass for (closed tab, lost response) is remembered so the
  // same wallet can recover it instead of paying twice.
  var PAYKEY = 'clkn_tools_paysig';
  // The record is {sig, wallet, at, bh}. `sig` is null while an attempt is UNRESOLVED: it is written
  // BEFORE the wallet can broadcast (second reviewer, round 4 — a wallet that broadcast but whose
  // callback rejected, or a tab that died mid-call, used to leave nothing behind, so the next tap
  // built a second transfer with no confirmation). `at` is kept across the null→sig transition so
  // the on-chain search below knows how far back the attempt could have landed.
  function rememberPay(sig, bh) {
    try {
      var cur = pendingPay();
      var keepAt = cur && !cur.sig && cur.wallet === state.pubkey;
      localStorage.setItem(PAYKEY, JSON.stringify({ sig: sig || null, wallet: state.pubkey, at: keepAt ? cur.at : Date.now(), bh: bh || (cur && cur.bh) || null }));
    } catch (e) {}
  }
  function forgetPay() { try { localStorage.removeItem(PAYKEY); } catch (e) {} }
  function pendingPay() { try { var d = JSON.parse(localStorage.getItem(PAYKEY) || 'null'); return d && d.wallet === state.pubkey && Date.now() - d.at < 8 * 24 * 3600 * 1000 ? d : null; } catch (e) { return null; } }
  function showNewPay() { show('newpay', true); }
  var B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58enc(bytes) { var n = 0n; for (var i = 0; i < bytes.length; i++) n = n * 256n + BigInt(bytes[i]); var s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (var j = 0; j < bytes.length && bytes[j] === 0; j++) s = '1' + s; return s; }
  function bytesToB64(u8) { var b = ''; for (var i = 0; i < u8.length; i++) b += String.fromCharCode(u8[i]); return btoa(b); }
  // Does this parsed transaction pay OUR receiver from THIS wallet? (top-level + inner instructions)
  function isPaymentTx(tx, c) {
    try {
      var ins = (tx.transaction.message.instructions || []).slice();
      ((tx.meta && tx.meta.innerInstructions) || []).forEach(function (g) { ins = ins.concat(g.instructions || []); });
      for (var i = 0; i < ins.length; i++) {
        var p = ins[i].parsed;
        if (p && p.type === 'transfer' && p.info && p.info.source === state.pubkey && p.info.destination === c.receiver) return true;
      }
    } catch (e) {}
    return false;
  }
  // An attempt whose signature we never learned: ask the chain. Returns {sig} when the wallet's
  // recent history shows a payment to us since the attempt, {dead:true} ONLY when the read covered
  // the whole window and the attempt's blockhash has long expired (nothing signed then can land
  // now), and {unknown:true} for everything else — an RPC error, a full page of newer history, or
  // an attempt still young enough to be in flight. Unknown never charges again.
  async function findAttemptOnChain(prev, c) {
    try {
      var sigs = await CluckUtil.rpc('getSignaturesForAddress', [state.pubkey, { limit: 25, commitment: 'confirmed' }]);
      if (!Array.isArray(sigs)) return { unknown: true };
      var since = Math.floor((prev.at - 120000) / 1000);
      var recent = sigs.filter(function (s) { return !s.blockTime || s.blockTime >= since; });
      for (var i = 0; i < Math.min(recent.length, 10); i++) {
        if (recent[i].err) continue;
        var tx = await CluckUtil.rpc('getTransaction', [recent[i].signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
        if (tx && isPaymentTx(tx, c)) return { sig: recent[i].signature };
      }
      var covered = sigs.length < 25 || recent.length < sigs.length;
      if (covered && Date.now() - prev.at > 180000) return { dead: true };
      return { unknown: true };
    } catch (e) { return { unknown: true }; }
  }

  // A check that ended without a pass and without a balance verdict: say what happened in plain
  // words and what to press next (3.3.3). `retry:false` only where trying the same wallet again
  // cannot help (it cannot sign messages at all).
  function explainCheck(e, j) {
    var raw = String((j && j.error) || (e && (e.message || e.error)) || e || '');
    var wait = Number((j && j.retryAfterSec) || (e && e.retryAfterSec) || 0);
    if (e && isDecline(e)) return { key: 'Nothing was signed — the sign-in was declined in your wallet. Press TRY AGAIN when you are ready.' };
    if (/cannot sign (messages|a message)/i.test(raw)) return { key: 'This wallet can’t sign the one-line sign-in message the pass needs. Press DISCONNECT and try Phantom, Solflare, Backpack or Jupiter.', retry: false };
    if ((j && j.code === 'challenge_expired') || /challenge missing, expired or already used/i.test(raw)) {
      return state.ttlMin
        ? { key: 'The sign-in request timed out or was already used (each one lasts {minutes} minutes). Press TRY AGAIN for a new one.', vars: { minutes: state.ttlMin } }
        : { key: 'The sign-in request timed out or was already used. Press TRY AGAIN for a new one.' };
    }
    if (/did not verify|does not match/i.test(raw)) return { key: 'Your wallet’s signature did not match the sign-in request. Press TRY AGAIN; if it keeps failing, try another wallet.' };
    if (/rate limit/i.test(raw) || wait) {
      return wait ? { key: 'Too many checks in a short time. Wait {seconds} seconds, then press TRY AGAIN.', vars: { seconds: wait } }
                  : { key: 'Too many checks in a short time. Wait a minute, then press TRY AGAIN.' };
    }
    if (/pass issuer not configured/i.test(raw)) return { key: 'The tools pass can’t be issued right now. Please try again later.' };
    if (/need wallet/i.test(raw)) return { key: 'The wallet address did not come through. Press TRY AGAIN, or disconnect and connect again.' };
    if (/pass service unavailable|could not get a challenge|failed to fetch|networkerror|load failed|network request failed/i.test(raw) || !raw) return { key: 'The pass service did not answer. Wait a moment, then press TRY AGAIN.' };
    return { key: 'Could not check this wallet: {reason}. Press TRY AGAIN.', vars: { reason: (j && j.detail) || raw } };
  }
  function checkFailed(e, j) {
    var x = explainCheck(e, j);
    state.phase = 'error';
    say(x.key, x.vars, { alert: true });
    show('pay', false);
    var rb = btnEl('retry'), dc = btnEl('disconnect');
    if (x.retry === false) { if (rb) rb.style.display = 'none'; if (focusIsOurs()) focusTo(dc); return; }
    if (rb) { rb.style.display = ''; busy(rb, false); }
    if (focusIsOurs()) focusTo(rb);
  }

  async function checkHolder(c, walletName) {
    // Comped wallets, holders and the price-outage grace are all decided SERVER-SIDE now — the
    // page only proves the wallet and shows the answer. FUTURE (owner, 2026-08-18): lifetime-pass
    // NFTs slot into the server's comp check; no client change needed beyond the label.
    if (state.checking) return;
    state.checking = true; state.phase = 'checking';
    var rb = btnEl('retry'); if (rb && rb.style.display !== 'none') busy(rb, true);
    try {
      var j = await openSession(null);
      if (j.success && j.pass) {
        grant(j.days || c.days, j.via || 'holder', j.pass);
        state.phase = 'granted';
        if (j.via === 'comp') say('Comped wallet — unlocked.', null, { ok: true });
        else if (j.via === 'holder') say('{wallet} holds {amount} CLKN — every heavy tool is free while you hold.', { wallet: walletName || 'This wallet', amount: fmtI(Math.floor(j.balance || 0)) }, { ok: true });
        else say('Unlocked (balance check unavailable right now — a short grace pass was issued).', null, { ok: true });
        return finish();
      }
      if (j.error === 'insufficient_holdings') {
        state.phase = 'insufficient';
        var worth = c.priceUsd ? (j.balance || 0) * c.priceUsd : null;
        say('This wallet holds {balance} CLKN (≈${worth}) — the free tier needs ≈{needed} CLKN (${usd} worth). Not holding? PAY unlocks all tools for {days} days.',
          { balance: fmtI(Math.floor(j.balance || 0)), worth: fmtI(Math.floor(worth || 0)), needed: fmtI(j.needed || c.clknNeeded), usd: fmtI(c.holdUsd), days: c.days });
        var pay = show('pay', true);
        hideKeepingFocus(btnEl('retry'), pay);
        if (focusIsOurs()) focusTo(pay);
        return;
      }
      checkFailed(null, j);
    } catch (e) { checkFailed(e, null); }
    finally {
      state.checking = false;
      var rb2 = btnEl('retry'); if (rb2) busy(rb2, false);
    }
  }
  // TRY AGAIN: the same connected wallet, a FRESH challenge (signChallenge always fetches one).
  function retry(c) {
    if (state.checking) return;
    if (!state.provider || !state.pubkey) { show('retry', false); return connect(c); }
    checkHolder(c, state.walletName);
  }

  // Payment libs load only if someone actually pays — free pages stay light.
  function loadScript(src, integrity) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = src; if (integrity) { s.integrity = integrity; s.crossOrigin = 'anonymous'; }
      s.onload = res; s.onerror = function () { rej(new Error('failed to load ' + src)); };
      document.head.appendChild(s);
    });
  }
  async function ensurePayLibs() {
    if (typeof global.solanaWeb3 === 'undefined') {
      await loadScript('/vendor/solana-web3-1.95.8.iife.min.js',
        'sha384-ujeTtvHxhu2g5lnu14Roii2ajvVKJ74KQ6eo6GGfAi0IrKZ1YkF8N68Iw5VmIJO0');
    }
    if (!(global.splToken && global.splToken.createSolTransferInstruction)) {
      await loadScript('/airdrop-engine.js');
    }
  }

  async function payWith(c, btn) {
    if (state.paying) return;
    if (!state.provider || !state.pubkey) return connect(c);
    // aria-disabled, not disabled: the PAY button keeps focus for the whole payment (2.4.3).
    state.paying = true; busy(btn, true);
    try {
      // A previous payment from this wallet that never turned into a pass? Recover it first —
      // the server re-issues the pass to the same payer with its original expiry.
      var prev = pendingPay();
      if (prev && !state.abandonPay && !prev.sig) {
        // The attempt was recorded before the wallet could broadcast, and its signature never came
        // back. Ask the chain; only a read that PROVES it could not have landed releases it.
        say('Checking whether your wallet sent the earlier payment…');
        var found = await findAttemptOnChain(prev, c);
        if (found.sig) { prev.sig = found.sig; rememberPay(found.sig); }
        else if (found.dead) { forgetPay(); prev = null; }
        else {
          say('Could not confirm yet whether the earlier payment went through — nothing new was charged. Press PAY again in a minute; it re-checks the chain. Only start a new payment if you are sure the first one never went through.', null, { alert: true });
          showNewPay(); busy(btn, false); state.paying = false; return;
        }
      }
      if (prev && !state.abandonPay) {
        say('Checking a previous payment from this wallet…');
        var settled = false;
        for (var k = 0; k < 6; k++) {
          try {
            var pv = await openSession(prev.sig);
            if (pv.success && pv.pass) { forgetPay(); grant(pv.days || c.days, 'paid', pv.pass); say('Your earlier payment was found — every heavy tool is unlocked for {days} days.', { days: pv.days || c.days }, { ok: true }); return finish(); }
            // Only a VERDICT about the payment itself releases it: the wrong wallet, the wrong
            // destination, too little, or a pass that has already run its course. Everything else
            // ("not found yet", a 5xx, a network error) is "still unresolved", never "start over".
            if (/different wallet|not addressed|amount too low|already expired/.test(pv.error || '')) { forgetPay(); settled = true; say('Your earlier payment could not be applied: {reason}', { reason: pv.error }, { alert: true }); break; }
          } catch (e) {}
          await new Promise(function (r2) { setTimeout(r2, 2000); });
        }
        if (!settled) {
          // UNRESOLVED ≠ ABANDONED (second reviewer, 2026-09-11): an outage here used to fall
          // through to a brand-new transfer, so a service hiccup could charge twice. Stay in
          // "payment pending — retry verification"; a NEW payment needs its own explicit decision.
          say('Your earlier payment is still being verified — nothing new was charged. Press PAY again to retry; it picks up that same payment. Only start a new payment if you are sure the first one never went through.', null, { alert: true });
          showNewPay();
          busy(btn, false); state.paying = false; return;
        }
      }
      state.abandonPay = false;
      say('Preparing the payment…');
      await ensurePayLibs();
      // The offer is resolved from the terms schedule PER REQUEST server-side (second reviewer,
      // round 4), so re-read it right before building the transfer: a schedule boundary that
      // passed while this card sat open must not send the old amount and get "amount too low".
      var fresh = await config(true);
      if (fresh && fresh.enabled !== false && fresh.lamports && fresh.receiver) c = fresh;
      var bh = await CluckUtil.rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
      var Transaction = solanaWeb3.Transaction, PublicKey = solanaWeb3.PublicKey;
      // Hand-built System transfer via the shared engine — SystemProgram.transfer()
      // throws "Buffer is not defined" in the browser (see airdrop-engine.js).
      var tx = new Transaction();
      tx.add(splToken.createSolTransferInstruction(new PublicKey(state.pubkey), new PublicKey(c.receiver), c.lamports));
      tx.feePayer = new PublicKey(state.pubkey); tx.recentBlockhash = bh.value.blockhash;
      // 2.2.1: the transaction carries a recent blockhash, so it has to be approved within about a
      // minute. Said up front, before the wallet opens.
      say('Approve the {sol} SOL payment in your wallet, within about a minute.', { sol: c.lamports / 1e9 });
      // SIGN FIRST, SEND OURSELVES (second reviewer, round 4): the signature exists the moment the
      // wallet signs, so it is persisted BEFORE anything can broadcast. signAndSendTransaction only
      // ever told us the signature after the fact, and a wallet that broadcast but whose callback
      // rejected left nothing behind — the next tap then built a second transfer.
      var sig = null, signed = null;
      if (typeof state.provider.signTransaction === 'function') {
        try { signed = await state.provider.signTransaction(tx); }
        catch (e) { if (!(e && e.code === 'WALLET_NO_SIGN_FEATURE') && !/cannot sign a transaction/i.test((e && e.message) || '')) throw e; signed = null; }   // the shim's answer for a send-only wallet (signTransaction never sends)
      }
      if (signed) {
        if (global.CluckWallet && CluckWallet.asTransaction) signed = CluckWallet.asTransaction(signed, tx);
        var sb = signed.signatures && signed.signatures[0] && signed.signatures[0].signature;
        if (!sb || !sb.length) throw new Error('wallet returned no signature');
        sig = b58enc(sb);
        rememberPay(sig, bh.value.blockhash);   // durable BEFORE the send
        say('Sending payment…');
        // verifySignatures:false — the chain verifies; web3's local check rejects a Transaction that
        // another web3 copy signed (the shim's foreign-prototype case), which is not a failed payment.
        await CluckUtil.rpc('sendTransaction', [bytesToB64(signed.serialize({ requireAllSignatures: true, verifySignatures: false })), { encoding: 'base64', skipPreflight: true, preflightCommitment: 'confirmed', maxRetries: 5 }]);
      } else {
        // A wallet that can only sign-and-send: record the attempt (signature unknown) BEFORE the
        // call. A lost callback then leaves an unresolved attempt the next tap must resolve on
        // the chain (findAttemptOnChain) instead of charging again.
        rememberPay(null, bh.value.blockhash);
        var res = await state.provider.signAndSendTransaction(tx);
        sig = (res && res.signature) || (typeof res === 'string' ? res : null);
        if (!sig) throw new Error('wallet returned no signature');
        rememberPay(sig);
      }
      say('Confirming the payment on-chain — this can take up to a minute…');
      // The pass is issued to the PAYER only: the payIntent from the connect step (or a fresh
      // signed challenge) proves this wallet, and the server checks the transaction's fee payer
      // is the same wallet before consuming the payment.
      var ok = null, lastErr = '';
      for (var i = 0; i < 24; i++) {
        try { var v = await openSession(sig); if (v.success && v.pass) { ok = v; break; } lastErr = v.error || ''; if (/different wallet|already redeemed/.test(lastErr)) break; } catch (e) { lastErr = e.message || ''; }
        await new Promise(function (r3) { setTimeout(r3, 2500); });
      }
      if (ok) { forgetPay(); grant(ok.days || c.days, 'paid', ok.pass); say('Paid — every heavy tool is unlocked for {days} days.', { days: ok.days || c.days }, { ok: true }); return finish(); }
      if (/different wallet|already redeemed/.test(lastErr)) say('Payment could not be applied: {reason}', { reason: lastErr }, { alert: true });
      else say('Payment sent but not confirmed yet — press PAY again in a moment; it will pick up this same payment, not charge you twice.', null, { alert: true });
      busy(btn, false); state.paying = false;
    } catch (e) {
      // Whatever failed, the attempt record (if one was written) stays: the next tap resolves it,
      // and only the explicit START A NEW PAYMENT control can send again.
      var att = pendingPay(), why = (e && e.message) || e;
      if (att && !att.sig) { say('Payment failed: {reason} — but your wallet may still have sent it. Press PAY to check the chain; nothing new is charged unless you choose START A NEW PAYMENT.', { reason: why }, { alert: true }); showNewPay(); }
      else if (att && att.sig) { say('Payment failed: {reason} — press PAY to retry verification of that same payment; nothing new is charged.', { reason: why }, { alert: true }); showNewPay(); }
      else if (isDecline(e)) say('Payment cancelled — it was declined in your wallet, so nothing was sent. Press PAY when you are ready.', null, { alert: true });
      else say('Payment failed: {reason}. Press PAY to try again.', { reason: why }, { alert: true });
      busy(btn, false); state.paying = false;
    }
  }

  // Where focus goes once the card is gone: the tool's own button (the guard's anchor) when it can
  // take focus, else the heading of the block it sits in, else the page's h1 — never <body>.
  function returnTarget() {
    var r = state.returnFocus ? document.querySelector(state.returnFocus) : null;
    if (r && visible(r)) return r;
    var a = state.anchorEl;
    if (a && visible(a) && !a.disabled && /^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) return a;
    var host = a && a.closest && a.closest('.card, .scan-card, section, main, [role=main]');
    var h = host && host.querySelector('h1, h2, h3');
    if (h && visible(h)) return h;
    return document.querySelector('main h1, [role=main] h1, h1');
  }
  function finish() {
    var cb = state.onUnlock;
    setTimeout(function () {
      if (state.card) {
        if (focusIsOurs()) focusTo(returnTarget());
        state.card.remove(); state.card = null;
      }
      state.paying = false; state.phase = 'idle'; state.lastStatus = null;
      if (cb) cb();
      // The replayed tool may disable the button that just got focus (a busy RUN). If focus fell
      // to <body>, put it on the heading of the block that holds the tool's button (returnTarget
      // skips a disabled anchor), else the page heading; a tool that moves focus itself wins.
      setTimeout(function () {
        var ae = document.activeElement;
        if (!ae || ae === document.body) focusTo(returnTarget());
      }, 120);
    }, 1200);
  }

  // A modal dialog (a drawer opened as one) leaves everything outside it inert, so a pass card
  // inserted behind it could be neither seen nor reached (the audit's X-Ray drawer finding).
  // Close modal dialogs that do not contain the card, top first.
  function reachable(card) {
    var D = global.CluckUtil && CluckUtil.dialog;
    if (!D || typeof D.top !== 'function') return;
    for (var i = 0; i < 5; i++) {
      var top = D.top();
      if (!top || top.contains(card)) return;
      if (!D.close(top)) return;
    }
  }
  function scrollToCard() {
    var calm = global.CluckUtil && CluckUtil.reducedMotion && CluckUtil.reducedMotion();
    try { state.card.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' }); } catch (e) {}
  }
  // RUN pressed again while the card is already open: bring the person back to it and say where
  // things stand. After an error, RUN is a retry — it fetches a fresh challenge.
  function revisit(c, asked, toolName) {
    reachable(state.card);
    scrollToCard();
    if (asked) focusTo(state.card.querySelector('.ckg-h'));
    if (state.provider && state.phase === 'error' && !state.checking) { checkHolder(c, state.walletName); return; }
    if (state.lastStatus) speak(state.lastStatus.t, state.lastStatus.alert);
    else if (asked) speak(tr('To run {tool}, unlock the tools pass first.', { tool: toolName }));
  }

  // guard(fn, {tool, anchor, returnFocus}) — returns a wrapped fn that runs free with a valid pass
  // and otherwise shows the gate card (once) after the anchor's card; the original call is
  // replayed automatically the moment the pass is granted. `returnFocus` (optional selector) is
  // where focus goes after the unlock; default: the anchor itself.
  function guard(fn, opts) {
    opts = opts || {};
    return async function () {
      var args = arguments, self = this;
      var asked = userInitiated();   // read before the await: a slow config read is still "asked"
      // A pass counts only with its server-issued token: the heavy APIs check the token, so a
      // token-less local grant (a pre-2026-09-10 pass, or Buy Special's retired private flow —
      // deep dive 2026-09-17 P1-066) would only 402; re-open the card and issue a real one.
      if (proof()) return fn.apply(self, args);
      var c = await config();
      if (!c || c.enabled === false) return fn.apply(self, args);   // gate off / config down → fail open
      if (proof()) return fn.apply(self, args);                      // re-check after the await
      state.onUnlock = function () { fn.apply(self, args); };
      var anchor = opts.anchor ? document.querySelector(opts.anchor) : null;
      state.anchorEl = anchor; state.returnFocus = opts.returnFocus || null;
      var toolName = opts.tool || 'This tool';
      if (state.card && !state.card.isConnected) state.card = null;   // the page re-rendered its host
      if (state.card) { revisit(c, asked, toolName); return; }
      state.card = buildCard(c, toolName);
      var host = anchor ? (anchor.closest('.card') || anchor.closest('.scan-card') || anchor.parentElement) : null;
      if (host && host.parentElement) host.insertAdjacentElement('afterend', state.card);
      else {
        // No anchor: the start of the page's main content, so the card is inside a landmark.
        var main = document.querySelector('main, [role=main]');
        if (main) main.insertBefore(state.card, main.firstChild);
        else document.body.insertBefore(state.card, document.body.firstChild);
      }
      reachable(state.card);
      scrollToCard();
      if (asked) {
        focusTo(state.card.querySelector('.ckg-h'));
        speak(tr('To run {tool}, unlock the tools pass first.', { tool: toolName }));
      }
    };
  }

  global.CluckGate = { guard: guard, config: config, pass: pass, grant: grant, proof: proof, fetch: gatedFetch, clear: clear, denied: denied, message: message };
})(window);
