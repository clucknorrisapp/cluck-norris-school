/* Proof strip: fills every [data-proof-strip] with one line of on-chain activity made through
   the school (locks and public payout receipts) plus up to three latest items, from the cached
   summary at /api/proof. Zero or a failed load leaves the element empty and hidden from
   assistive tech, so a page never shows "0". Needs /cluck-util.js; loads it if a page has not. */
(function () {
  "use strict";
  var data = null;

  // Curated sentences with {n} values; a translated line is marked so i18n.js leaves it alone.
  function tf(key, vars) {
    var I = window.CLKN_I18N, d = I && I.lang !== "en" && I.dict;
    var out = (d && d[key]) || key;
    for (var k in vars) out = out.split("{" + k + "}").join(String(vars[k]));
    return { text: out, curated: !!(d && d[key]) };
  }
  function span(t) {
    return "<span" + (t.curated ? " data-i18n-skip=\"1\"" : "") + ">" + CluckUtil.esc(t.text) + "</span>";
  }
  function num(n) { n = Math.floor(Number(n)); return n > 0 && isFinite(n) ? n : 0; }

  function ensureCss() {
    if (document.getElementById("proof-strip-css")) return;
    var st = document.createElement("style");
    st.id = "proof-strip-css";
    st.textContent = "[data-proof-strip]:empty{display:none}"
      + "[data-proof-strip]{margin:12px 0 16px;padding:12px 14px;background:var(--card);border:1px solid var(--border);border-radius:12px;text-align:center}"
      + "[data-proof-strip] .proof-line{font-family:var(--body);font-size:15px;font-weight:700;line-height:1.5;color:var(--text);margin:0}"
      + "[data-proof-strip] .proof-items{list-style:none;display:flex;flex-wrap:wrap;justify-content:center;gap:0 16px;margin:2px 0 -8px;padding:0}"
      + "[data-proof-strip] .proof-items a{display:inline-flex;align-items:center;min-height:44px;font-family:var(--mono);font-size:12.5px;color:var(--cyan);text-decoration:underline;overflow-wrap:anywhere}";
    document.head.appendChild(st);
  }

  function html(d) {
    var locks = num(d.locks), wallets = num(d.lockWallets), receipts = num(d.receipts), parts = [];
    if (locks) {
      parts.push(span(!wallets ? tf(locks === 1 ? "Made with the Locker Room: 1 lock" : "Made with the Locker Room: {n} locks", { n: locks })
        : wallets === 1 ? tf(locks === 1 ? "Made with the Locker Room: 1 lock by 1 wallet" : "Made with the Locker Room: {n} locks by 1 wallet", { n: locks })
        : tf("Made with the Locker Room: {n} locks by {w} wallets", { n: locks, w: wallets })));
    }
    if (receipts) parts.push(span(tf(receipts === 1 ? "Project Hub: 1 public payout receipt" : "Project Hub: {n} public payout receipts", { n: receipts })));
    if (!parts.length) return "";
    var items = (Array.isArray(d.latest) ? d.latest : []).slice(0, 3).map(function (x) {
      // same-site paths only
      if (!x || typeof x.url !== "string" || !/^\/(lock|hub)\/[A-Za-z0-9\/_-]+$/.test(x.url)) return "";
      var t = tf(x.kind === "lock" ? "Latest {symbol} lock" : "Latest {symbol} payout receipt", { symbol: String(x.label || "") });
      return "<li><a href=\"" + CluckUtil.esc(x.url) + "\">" + span(t) + "</a></li>";
    }).join("");
    return "<p class=\"proof-line\">" + parts.join(" · ") + "</p>" + (items ? "<ul class=\"proof-items\">" + items + "</ul>" : "");
  }

  function render() {
    var els = document.querySelectorAll("[data-proof-strip]");
    var out = data && window.CluckUtil ? html(data) : "";
    for (var i = 0; i < els.length; i++) {
      els[i].innerHTML = out;
      if (out) els[i].removeAttribute("aria-hidden");
      else els[i].setAttribute("aria-hidden", "true");
    }
  }

  function withUtil(fn) {
    if (window.CluckUtil) return fn();
    var s = document.createElement("script");
    s.src = "/cluck-util.js"; s.onload = fn;
    document.head.appendChild(s);
  }

  function start() {
    if (!document.querySelector("[data-proof-strip]")) return;
    ensureCss();
    render();
    fetch("/api/proof").then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) return;
      data = d;
      withUtil(render);
    }).catch(function () {});
    window.addEventListener("clkn:i18n-ready", function () { if (data) render(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
