/* Cluck Norris — read-aloud (Text-to-Speech).
   Two engines, transparent to the user:
   1. REAL voice — POST /api/tts (ElevenLabs, the branded Cluck voice), cached
      server-side so each chunk is paid once then free forever. Used when the
      server has a key + budget.
   2. FREE fallback — the browser's Web Speech API (robotic but $0, works offline
      on Seeker/Android WebView + iOS). Used automatically when /api/tts answers
      503 (no key / over daily budget) or errors.
   A floating "Listen" button (bottom-left) reads the page's main content in the
   current language (en/zh/es/it/pt/vi/hi/ko/tr/id), with pause/resume/stop. Loaded globally via
   the nav script. Skips nav/buttons/code and our own injected UI. */
/* Phone behaviour for the two floating pills (this Listen bar and the 🌐 language button, which
   i18n.js draws). On a narrow screen they used to sit on top of what people were reading, and
   clkn-dock-float.js lifted them up into the homepage hero. Here, on phones only:
     - they rest in the bottom corners and are never lifted over page content (only over other
       pinned controls, such as a chat bar or a floating button);
     - scrolling down hides them, scrolling up, the top and the very end of the page bring them back;
     - if their bottom corners would cover text on the first screen, then at the top of the page they
       sit in their own reserved row up there instead (they rest in the corners again once scrolled);
     - they stay reachable: they are only made invisible (never removed), focusing one shows it,
       and they stay while the page is being read aloud or the language list is open.
   A page or shell that gives a pill its own slot (data-clkn-read-host / data-clkn-lang-host) is
   left alone. Kept here, outside the speech check below, so the language button gets it too. */
(function () {
  if (!window.matchMedia) return;
  var mq = window.matchMedia("(max-width: 640px) and (min-height: 501px)");
  var IDS = ["clkn-read-bar", "clkn-lang-toggle"];
  var REST = "calc(14px + env(safe-area-inset-bottom,0px))";
  var ROW = 50, topRow = false, atTop = true;
  var away = false, lastY = typeof WeakMap === "function" ? new WeakMap() : null;
  if (!lastY) return;
  function pills() {
    if (document.querySelector(".seeker-nav")) return [];   // the phone app places its own
    return IDS.map(function (id) { return document.getElementById(id); }).filter(function (el) {
      return el && (el.__clknPhone || !el.__clknHeaderDocked);
    });
  }
  function busy(el) {
    if (el.contains(document.activeElement)) return true;
    if (el.querySelector('[aria-expanded="true"]')) return true;
    return el.id === "clkn-read-bar" && !!window.CLKN_READ && window.CLKN_READ.state !== "idle";
  }
  // Climb only over controls that are themselves pinned to the screen.
  function pinnedLift(el) {
    var b = el.getBoundingClientRect(), lift = 0;
    var list = document.querySelectorAll("button,a[href],input,textarea,select");
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.closest("#clkn-read-bar,#clkn-lang-toggle,#cluck-nav-bar")) continue;
      var r = c.getBoundingClientRect();
      if (!r.width || !r.height || Math.min(b.right, r.right) <= Math.max(b.left, r.left) || Math.min(b.bottom, r.bottom) <= Math.max(b.top, r.top)) continue;
      for (var p = c; p && p !== document.body; p = p.parentElement) {
        var pos = getComputedStyle(p).position;
        if (pos === "fixed" || pos === "sticky") { lift = Math.max(lift, window.innerHeight - r.top + 10); break; }
      }
    }
    return lift;
  }
  // Is there page text under this pill where it rests? (Pinned chrome is pinnedLift's job.)
  function coversText(el) {
    var b = el.getBoundingClientRect();
    if (!b.width) return false;
    var tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null), n, range = document.createRange();
    while ((n = tw.nextNode())) {
      var p = n.parentElement;
      if (!p || !n.nodeValue.trim() || p.closest("#clkn-read-bar,#clkn-lang-toggle,#cluck-nav-bar,script,style,noscript,[aria-hidden='true']")) continue;
      var box = p.getBoundingClientRect();
      if (box.bottom <= b.top || box.top >= b.bottom) continue;
      var cs = getComputedStyle(p);
      if (cs.visibility === "hidden" || cs.opacity === "0") continue;
      range.selectNodeContents(n);
      var rects = range.getClientRects();
      for (var i = 0; i < rects.length; i++) {
        var r = rects[i];
        if (r.width > 1 && Math.min(b.right, r.right) - Math.max(b.left, r.left) > 1 && Math.min(b.bottom, r.bottom) - Math.max(b.top, r.top) > 1) return true;
      }
    }
    return false;
  }
  function pageY() { return (document.scrollingElement || document.documentElement).scrollTop; }
  // Put one pill in the reserved row at the top of the document (it scrolls away with the page).
  function toRow(el) {
    var nav = document.getElementById("cluck-nav-bar"), under = 0;
    if (nav && getComputedStyle(nav).position === "fixed") under = nav.getBoundingClientRect().bottom;
    el.style.setProperty("position", "absolute", "important");
    el.style.setProperty("top", under ? (under + 6) + "px" : "calc(env(safe-area-inset-top,0px) + 6px)", "important");
    el.style.setProperty("bottom", "auto", "important");
  }
  function unRow(el) {
    el.style.setProperty("position", "fixed", "important");
    el.style.removeProperty("top");
  }
  function show() {
    pills().forEach(function (el) {
      var on = !away || busy(el);
      el.style.opacity = on ? "" : "0";
      el.style.pointerEvents = on ? "" : "none";
    });
  }
  function place() {
    atTop = pageY() < 80;
    var list = pills();
    // Decided once per page (never flips back while you read): would the resting corners cover text?
    if (!topRow && mq.matches && atTop && document.documentElement.scrollHeight > window.innerHeight * 1.2) {
      topRow = list.some(function (el) {
        unRow(el);
        el.style.setProperty("bottom", REST, "important");
        return !pinnedLift(el) && coversText(el);
      });
      if (topRow) document.documentElement.style.paddingTop = "calc(" + ROW + "px + env(safe-area-inset-top,0px))";
    }
    if (!mq.matches && topRow) { topRow = false; document.documentElement.style.paddingTop = ""; }
    list.forEach(function (el) {
      if (mq.matches) {
        el.__clknPhone = 1;
        el.__clknHeaderDocked = 1;            // tells clkn-dock-float.js to leave this one alone
        if (topRow && atTop) { toRow(el); return; }
        unRow(el);
        el.style.setProperty("bottom", REST, "important");
        var lift = pinnedLift(el);
        if (lift) el.style.setProperty("bottom", lift + "px", "important");
      } else if (el.__clknPhone) {             // widened (rotated): hand back to the shared docking
        unRow(el);
        el.__clknPhone = 0; el.__clknHeaderDocked = 0; el.__clknDocked = 0; away = false;
        if (window.__clknDockFloat) window.__clknDockFloat(el);
      }
    });
    if (window.__clknDockClearance) window.__clknDockClearance();
    show();
  }
  window.addEventListener("scroll", function (e) {
    if (!mq.matches) return;
    var root = document.scrollingElement || document.documentElement;
    var t = e.target === document ? root : e.target;
    if (!t || t.scrollTop === undefined) return;
    if (t !== root && t.clientHeight < window.innerHeight * 0.6) return;   // small inner boxes don't count
    var y = t.scrollTop, prev = lastY.get(t) || 0, was = away;
    if (y < 80 || y + t.clientHeight >= t.scrollHeight - 48) away = false;
    else if (y - prev > 4) away = true;
    else if (prev - y > 4) away = false;
    else if (!(topRow && atTop !== (pageY() < 80))) return;
    lastY.set(t, y);
    if (topRow && atTop !== (pageY() < 80)) { show(); place(); }   // crossing between the row and the corners
    else if (away !== was) { if (away) show(); else place(); }
  }, { capture: true, passive: true });
  function later() { setTimeout(show, 0); }
  document.addEventListener("focusin", later);
  document.addEventListener("focusout", later);
  document.addEventListener("click", later);
  window.addEventListener("resize", place);
  window.addEventListener("hashchange", function () { away = false; place(); });
  function watch() {
    place();
    if (window.MutationObserver) new MutationObserver(place).observe(document.body, { childList: true });
    setTimeout(place, 900); setTimeout(place, 1400); setTimeout(place, 2700);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watch); else watch();
})();

(function () {
  if (!("speechSynthesis" in window) || typeof window.SpeechSynthesisUtterance === "undefined") return;
  var synth = window.speechSynthesis;

  // listen/pause/resume are the visible labels (leading icon + word); the icon is drawn
  // aria-hidden so a screen reader says "Pause", not "pause button Pause". stop names the
  // icon-only stop button; region names the bar; reading/paused/stopped are what the bar's own
  // status line announces when the state changes (WCAG 4.1.2 / 4.1.3, audit 2026-12-22).
  var LABELS = {
    en: { listen: "🔊 Listen", pause: "⏸ Pause", resume: "▶ Resume", stop: "Stop reading", region: "Read aloud", reading: "Reading the page aloud", paused: "Reading paused", stopped: "Reading stopped" },
    zh: { listen: "🔊 朗读",   pause: "⏸ 暂停",  resume: "▶ 继续", stop: "停止朗读", region: "朗读", reading: "正在朗读本页", paused: "朗读已暂停", stopped: "朗读已停止" },
    es: { listen: "🔊 Escuchar", pause: "⏸ Pausa", resume: "▶ Seguir", stop: "Detener la lectura", region: "Lectura en voz alta", reading: "Leyendo la página en voz alta", paused: "Lectura en pausa", stopped: "Lectura detenida" },
    it: { listen: "🔊 Ascolta", pause: "⏸ Pausa", resume: "▶ Riprendi", stop: "Interrompi la lettura", region: "Lettura ad alta voce", reading: "Lettura della pagina ad alta voce", paused: "Lettura in pausa", stopped: "Lettura interrotta" },
    pt: { listen: "🔊 Ouvir", pause: "⏸ Pausar", resume: "▶ Retomar", stop: "Parar a leitura", region: "Leitura em voz alta", reading: "Lendo a página em voz alta", paused: "Leitura pausada", stopped: "Leitura interrompida" },
    vi: { listen: "🔊 Nghe", pause: "⏸ Tạm dừng", resume: "▶ Tiếp tục", stop: "Dừng đọc", region: "Đọc to", reading: "Đang đọc to trang này", paused: "Đã tạm dừng đọc", stopped: "Đã dừng đọc" },
    hi: { listen: "🔊 सुनें", pause: "⏸ रोकें", resume: "▶ जारी रखें", stop: "पढ़ना बंद करें", region: "पढ़कर सुनाएँ", reading: "पेज पढ़कर सुनाया जा रहा है", paused: "पढ़ना रुका हुआ है", stopped: "पढ़ना बंद हो गया" },
    ko: { listen: "🔊 듣기", pause: "⏸ 일시정지", resume: "▶ 계속", stop: "읽기 중지", region: "소리 내어 읽기", reading: "페이지를 소리 내어 읽는 중", paused: "읽기 일시정지됨", stopped: "읽기 중지됨" },
    tr: { listen: "🔊 Dinle", pause: "⏸ Duraklat", resume: "▶ Devam", stop: "Okumayı durdur", region: "Sesli okuma", reading: "Sayfa sesli okunuyor", paused: "Okuma duraklatıldı", stopped: "Okuma durduruldu" },
    id: { listen: "🔊 Dengarkan", pause: "⏸ Jeda", resume: "▶ Lanjut", stop: "Hentikan pembacaan", region: "Baca keras", reading: "Membacakan halaman ini", paused: "Pembacaan dijeda", stopped: "Pembacaan dihentikan" }
  };
  // "🔊 Listen" → <span aria-hidden="true">🔊</span> Listen   (textContent only — never innerHTML)
  function setLabel(b, s) {
    var i = s.indexOf(" "), icon = i > 0 ? s.slice(0, i) : "", word = i > 0 ? s.slice(i + 1) : s;
    b.textContent = "";
    if (icon) { var sp = document.createElement("span"); sp.setAttribute("aria-hidden", "true"); sp.textContent = icon + " "; b.appendChild(sp); }
    b.appendChild(document.createTextNode(word));
  }
  function lang() {
    try { var s = localStorage.getItem("clkn_lang"); if (s && LABELS[s]) return s; } catch (_) {}
    var h = (document.documentElement.getAttribute("lang") || "en").toLowerCase();
    return h.indexOf("zh") === 0 ? "zh" : h.indexOf("es") === 0 ? "es" : h.indexOf("it") === 0 ? "it" : h.indexOf("pt") === 0 ? "pt" : h.indexOf("vi") === 0 ? "vi" : h.indexOf("hi") === 0 ? "hi" : h.indexOf("ko") === 0 ? "ko" : h.indexOf("tr") === 0 ? "tr" : h.indexOf("id") === 0 ? "id" : "en";
  }
  function bcp47(l) { return l === "zh" ? "zh-CN" : l === "es" ? "es-ES" : l === "it" ? "it-IT" : l === "pt" ? "pt-BR" : l === "vi" ? "vi-VN" : l === "hi" ? "hi-IN" : l === "ko" ? "ko-KR" : l === "tr" ? "tr-TR" : l === "id" ? "id-ID" : "en-US"; }

  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, BUTTON: 1, SELECT: 1, TEXTAREA: 1, SVG: 1, NAV: 1, HEADER: 1, FOOTER: 1, INPUT: 1, KBD: 1, SAMP: 1 };
  function isHidden(el) { try { return !(el.offsetParent !== null || (el.getClientRects && el.getClientRects().length)); } catch (_) { return false; } }
  function skipped(node) {
    var p = node.parentNode;
    while (p && p.nodeType === 1) {
      if (SKIP[p.tagName]) return true;
      if (p.id === "clkn-lang-toggle" || p.id === "clkn-read-bar" || p.id === "cluck-nav-bar") return true;
      if (p.hasAttribute && (p.getAttribute("aria-hidden") === "true" || p.hasAttribute("data-read-skip") || p.hasAttribute("data-i18n-skip"))) return true;
      p = p.parentNode;
    }
    return false;
  }
  // ⚠️ SCRIPT COVERAGE (2026-09-30): a text node is only read if it contains a letter from a script
  // listed below. Devanagari was missing, so Hindi read-aloud skipped every line with no English word
  // in it — most of every Hindi lesson. Hangul is here ahead of Korean. A NEW LANGUAGE IN A NEW SCRIPT
  // MUST BE ADDED HERE, and to the sentence enders in chunk() (Hindi ends sentences with । / ॥), or its
  // lessons read silently. The server cache is keyed on the exact chunk text, so changing any of this
  // re-keys that language's clips: re-run scripts/tts-prewarm.js for it afterwards.
  function collect() {
    var tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var out = [], n;
    while ((n = tw.nextNode())) {
      var t = (n.nodeValue || "").replace(/\s+/g, " ").trim();
      if (t.length < 2) continue;
      if (!/[A-Za-z0-9一-鿿À-ɏऀ-ॿ가-힣]/.test(t)) continue;  // has a letter/digit/CJK/accented/Devanagari/Hangul
      if (skipped(n)) continue;
      var pe = n.parentElement;
      if (pe && isHidden(pe)) continue;
      // A lone list marker ("1." "2)" "•") — don't read it as a spoken number.
      if (/^(?:\d{1,3}[.)]|[•·▪◦‣*–—-])$/.test(t)) continue;
      // Leading list/bullet marker on a real line — drop just the marker.
      t = t.replace(/^(?:\d{1,3}[.)]|[•·▪◦‣*–—-])\s+/, "");
      // Give the voice a sentence boundary so it pauses instead of rushing into
      // the next line (fixes "…weak hands. Two. Never sell…" run-together cadence).
      if (t && !/[.!?。！？।॥:;,]$/.test(t)) t += ".";
      if (t.length < 2) continue;
      out.push(t);
    }
    return out;
  }
  // Each collected part is a distinct line/paragraph. Chunk WITHIN a part (so long
  // paragraphs split into ≤180-char pieces for the synth), and tag each chunk with
  // the pause that should follow it: a short breath between sentences, a longer one
  // at a paragraph/line boundary — so lessons don't run together.
  var SENT_PAUSE = 140, PARA_PAUSE = 480; // ms
  function chunk(parts) {
    var chunks = [];
    for (var p = 0; p < parts.length; p++) {
      var sentences = parts[p].match(/[^.!?。！？।॥\n]+[.!?。！？।॥]?/g) || [parts[p]];
      var cur = "";
      for (var i = 0; i < sentences.length; i++) {
        var s = sentences[i].trim(); if (!s) continue;
        if ((cur + " " + s).length > 180) { if (cur) chunks.push({ text: cur, pauseMs: SENT_PAUSE }); cur = s; }
        else cur = cur ? cur + " " + s : s;
      }
      // Last chunk of this part ends a paragraph/line → longer pause.
      if (cur) chunks.push({ text: cur, pauseMs: PARA_PAUSE });
    }
    return chunks;
  }

  var queue = [], idx = 0, state = "idle"; // idle | playing | paused
  var btn, stopBtn, statusEl, lastSaid = "idle", kaTimer = null, gapTimer = null;
  var prefetched = {};   // idx -> Promise<Blob|null>: next line(s) fetched while the current plays
  // Advance to the next chunk after the CURRENT chunk's trailing pause (the breath
  // between sentences/paragraphs). Guarded so a pause()/stop() during the gap halts.
  function advance() {
    if (state !== "playing") return;
    var d = (queue[idx] && queue[idx].pauseMs) || 0;
    delete prefetched[idx];   // free the chunk we just finished
    clearTimeout(gapTimer);
    if (d > 0) gapTimer = setTimeout(function () { if (state !== "playing") return; idx++; speakChunk(); }, d);
    else { idx++; speakChunk(); }
  }
  // Real-voice (ElevenLabs via /api/tts) playback. If the server has no key/budget
  // it answers 503 → we set ttsOff for the session and use the free browser voice.
  // Native <audio> pause/resume is reliable (unlike mobile speechSynthesis), so the
  // real-voice path resumes exactly; the browser path keeps the chunk-index resume.
  var audioEl = null, ttsOff = false, curMode = null; // curMode: "audio" | "browser"
  function getAudio() {
    if (audioEl) return audioEl;
    audioEl = new Audio(); audioEl.preload = "auto";
    return audioEl;
  }
  function pickVoice(l) {
    var vs = synth.getVoices() || [];
    for (var i = 0; i < vs.length; i++) if ((vs[i].lang || "").toLowerCase().indexOf(l) === 0) return vs[i];
    return null;
  }
  function speakBrowser(text) {
    curMode = "browser";
    var u = new SpeechSynthesisUtterance(text);
    var l = lang(); u.lang = bcp47(l); var v = pickVoice(l); if (v) u.voice = v;
    u.rate = 1; u.pitch = 1;
    // Only advance/continue while actually playing — so a pause()/stop() cancel
    // (which fires onend) never skips ahead or auto-continues.
    u.onend = function () { if (state !== "playing") return; advance(); };
    u.onerror = function () { if (state !== "playing") return; advance(); };
    synth.speak(u);
  }
  // Normalize numbers / prices / symbols so the voice reads them naturally instead
  // of "dot zero zero one" or spelling a bare "$50,000" oddly. Applies to BOTH the
  // ElevenLabs voice and the browser fallback (runs before either speaks).
  function speechNorm(s) {
    s = String(s || "");
    // .001 -> 0.001  (add the missing leading zero; leaves 3.14 and "U.S." alone)
    s = s.replace(/(^|[^\w.])\.(\d)/g, "$10.$2");
    // $50K / $1.5M / $2B / $3T -> "50 thousand dollars", etc.
    s = s.replace(/\$\s?([\d,]+(?:\.\d+)?)\s?([KkMmBbTt])\b/g, function (_, n, suf) {
      return n + " " + ({ k: "thousand", m: "million", b: "billion", t: "trillion" }[suf.toLowerCase()]) + " dollars";
    });
    // $50,000 / $0.001 -> "50,000 dollars" / "0.001 dollars"
    s = s.replace(/\$\s?([\d,]+(?:\.\d+)?)/g, "$1 dollars");
    // bare 50K / 2.5M / 1B / 1.4T (no $) -> "50 thousand", "2.5 million", etc.
    s = s.replace(/\b([\d,]+(?:\.\d+)?)\s?([KkMmBbTt])\b/g, function (_, n, suf) {
      return n + " " + ({ k: "thousand", m: "million", b: "billion", t: "trillion" }[suf.toLowerCase()]);
    });
    // 10x / 1.5x -> "10 times"  (hex like 0x1F is left untouched)
    s = s.replace(/\b(\d+(?:\.\d+)?)x\b/g, "$1 times");
    // ± -> "plus or minus"
    s = s.replace(/±\s?/g, "plus or minus ");
    return s;
  }
  // Fetch one chunk's audio. Resolves to a Blob, or null on any miss (503 = no
  // key/over budget → flip ttsOff so the rest of the session uses the browser voice).
  function fetchTts(text) {
    return fetch("/api/tts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text, lang: lang() })
    }).then(function (r) {
      if (!r.ok) { if (r.status === 503) ttsOff = true; return null; }
      return r.blob();
    }).catch(function () { ttsOff = true; return null; });
  }
  // Download the NEXT line while the current one plays → gap-free first listen.
  function prefetchNext() {
    if (ttsOff) return;
    var ni = idx + 1;
    if (ni >= queue.length || prefetched[ni] !== undefined) return;
    prefetched[ni] = fetchTts(speechNorm(queue[ni].text));
  }
  function speakChunk() {
    if (idx >= queue.length) { stop(); return; }
    var text = speechNorm(queue[idx].text);
    if (ttsOff) { speakBrowser(text); return; }
    var myIdx = idx;
    // Reuse a prefetched blob if we have one; otherwise fetch this line now.
    if (prefetched[idx] === undefined) prefetched[idx] = fetchTts(text);
    Promise.resolve(prefetched[idx]).then(function (b) {
      if (state !== "playing" || idx !== myIdx) return; // paused/stopped/advanced meanwhile
      if (!b) { speakBrowser(text); return; }
      curMode = "audio";
      var a = getAudio();
      try { if (a.src && a.src.indexOf("blob:") === 0) URL.revokeObjectURL(a.src); } catch (_) {}
      a.src = URL.createObjectURL(b);
      a.onended = function () { if (state !== "playing") return; advance(); };
      a.onerror = function () { if (state !== "playing") return; speakBrowser(text); };
      a.play().catch(function () { if (state === "playing") speakBrowser(text); });
      prefetchNext(); // start the next line downloading while this one plays
    });
  }
  function keepAlive() { // some mobile browsers cut long TTS — nudge resume periodically
    clearInterval(kaTimer);
    kaTimer = setInterval(function () {
      if (state !== "playing") { clearInterval(kaTimer); return; }
      if (curMode === "browser" && synth.speaking && !synth.paused) { try { synth.resume(); } catch (_) {} }
    }, 8000);
  }
  function start() {
    var parts = collect();
    if (!parts.length) return;
    queue = chunk(parts); idx = 0; prefetched = {};
    try { synth.cancel(); } catch (_) {}
    state = "playing"; render(); speakChunk(); keepAlive();
  }
  // Pause/resume: the real-voice <audio> path pauses/resumes natively (reliable).
  // The browser-voice path uses our OWN chunk index — mobile native pause()/resume()
  // is flaky, so we cancel and re-speak the CURRENT chunk on resume (continues where
  // it left off, never restarts at the top).
  function pause() {
    state = "paused";
    clearTimeout(gapTimer);
    if (curMode === "audio" && audioEl) { try { audioEl.pause(); } catch (_) {} }
    else { try { synth.cancel(); } catch (_) {} }
    render();
  }
  function resume() {
    state = "playing"; render();
    if (curMode === "audio" && audioEl && audioEl.src && !audioEl.ended) {
      audioEl.play().catch(function () { speakChunk(); }); keepAlive(); return;
    }
    speakChunk(); keepAlive();
  }
  function stop() {
    state = "idle";
    clearTimeout(gapTimer);
    try { synth.cancel(); } catch (_) {}
    if (audioEl) { try { audioEl.pause(); audioEl.currentTime = 0; } catch (_) {} }
    queue = []; idx = 0; prefetched = {}; curMode = null; render();
  }

  function render() {
    if (!btn) return;
    var L = LABELS[lang()] || LABELS.en;
    if (state === "idle") { setLabel(btn, L.listen); stopBtn.style.display = "none"; }
    else if (state === "playing") { setLabel(btn, L.pause); stopBtn.style.display = "inline-flex"; }
    else { setLabel(btn, L.resume); stopBtn.style.display = "inline-flex"; }
    stopBtn.setAttribute("aria-label", L.stop); stopBtn.title = L.stop;
    // Say the state change once, in the bar's own polite status line (the button's new label alone
    // is not reliably re-announced). Not on the very first render.
    if (statusEl && state !== lastSaid) {
      statusEl.textContent = state === "playing" ? L.reading : state === "paused" ? L.paused : L.stopped;
      lastSaid = state;
    }
  }
  function inject() {
    if (document.getElementById("clkn-read-bar") || !document.body) return;
    var bar = document.createElement("div");
    bar.id = "clkn-read-bar";
    bar.setAttribute("data-read-skip", "1"); bar.setAttribute("data-i18n-skip", "1"); bar.setAttribute("translate", "no");
    var L0 = LABELS[lang()] || LABELS.en;
    bar.setAttribute("role", "region"); bar.setAttribute("aria-label", L0.region);
    bar.style.cssText = ["position:fixed", "bottom:calc(14px + env(safe-area-inset-bottom,0px))", "left:12px",
      "z-index:2147483600", "display:flex", "gap:6px", "align-items:center", "font-family:'Chakra Petch',system-ui,sans-serif"].join(";");
    btn = document.createElement("button"); btn.type = "button";
    btn.style.cssText = ["font:inherit", "font-size:13px", "font-weight:700", "color:#FFD9A0", "background:rgba(26,15,8,.96)",
      "border:1px solid rgba(255,122,24,.55)", "border-radius:999px", "padding:8px 13px", "cursor:pointer",
      "box-shadow:0 4px 16px rgba(0,0,0,.5)", "-webkit-tap-highlight-color:transparent", "white-space:nowrap"].join(";");
    btn.addEventListener("click", function () { if (state === "idle") start(); else if (state === "playing") pause(); else resume(); });
    stopBtn = document.createElement("button"); stopBtn.type = "button"; stopBtn.style.display = "none";
    var stopIcon = document.createElement("span"); stopIcon.setAttribute("aria-hidden", "true"); stopIcon.textContent = "⏹";
    stopBtn.appendChild(stopIcon);
    stopBtn.style.cssText = ["font:inherit", "font-size:13px", "font-weight:700", "color:#FCA5A5", "background:rgba(26,15,8,.96)",
      "border:1px solid rgba(239,68,68,.5)", "border-radius:999px", "padding:8px 11px", "cursor:pointer",
      "box-shadow:0 4px 16px rgba(0,0,0,.5)", "-webkit-tap-highlight-color:transparent"].join(";");
    // Stopping removes the stop button from view, so put focus back on the Listen button rather
    // than letting it drop to <body>.
    stopBtn.addEventListener("click", function () { stop(); try { btn.focus(); } catch (_) {} });
    statusEl = document.createElement("span");
    statusEl.setAttribute("role", "status");
    statusEl.style.cssText = "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);clip-path:inset(50%);white-space:nowrap;border:0";
    bar.appendChild(btn); bar.appendChild(stopBtn); bar.appendChild(statusEl);
    // A page with a slot for it (the Ask page's header) holds the bar there instead of floating it.
    var host = document.querySelector("[data-clkn-read-host]");
    if (host) {
      bar.__clknHeaderDocked = 1;
      bar.style.position = "static";
      host.appendChild(bar);
      render();
      return;
    }
    document.body.appendChild(bar);
    render();
    // lift above any bottom-anchored composer (helper lives in the nav script, which loaded us)
    if (window.__clknDockFloat) window.__clknDockFloat(bar);
  }
  // voices load async on some browsers — harmless to register
  try { synth.onvoiceschanged = function () {}; } catch (_) {}
  // stop reading when leaving / switching screens
  window.addEventListener("beforeunload", function () { try { synth.cancel(); } catch (_) {} });

  // Public API so chat-style pages (e.g. Ask Cluck) can read a specific answer the
  // moment it arrives, instead of the whole page top-to-bottom.
  function speakText(text) {
    text = String(text || "").trim();
    if (!text) return;
    queue = chunk([text]); idx = 0; prefetched = {};
    try { synth.cancel(); } catch (_) {}
    if (audioEl) { try { audioEl.pause(); audioEl.currentTime = 0; } catch (_) {} }
    state = "playing"; render(); speakChunk(); keepAlive();
  }
  window.CLKN_READ = { speak: speakText, stop: stop, get state() { return state; } };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", inject); else inject();
})();
