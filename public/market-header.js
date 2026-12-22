// Shared live market header for the token tools (Snapshot / Holders / Trace). Fetches
// /api/token-overview (GeckoTerminal on-chain data; the CoinGecko aggregated side was
// removed in the 2026-07-03 CG-API divorce) and renders a compact, theme-matched strip. Self-contained: inline styles,
// no dependency on the host page's CSS. Usage: renderMarketHeader(mint, "containerId").
(function () {
  // DELIBERATE EXCEPTION to the "esc lives in cluck-util.js" rule: this widget is a
  // self-contained drop-in that some pages load WITHOUT cluck-util.js, so depending on
  // it would couple two shared modules and make load order matter. This copy is the
  // strict one (escapes the single quote) — keep it in sync if cluck-util.js changes.
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function fmtUsd(n) { n = Number(n) || 0; return n >= 1e9 ? "$" + (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? "$" + (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? "$" + (n / 1e3).toFixed(1) + "K" : "$" + Math.round(n); }
  function fmtPrice(n) { n = Number(n); if (!n) return "—"; return n < 0.0001 ? "$" + n.toExponential(2) : n < 1 ? "$" + n.toPrecision(4) : "$" + n.toLocaleString(undefined, { maximumFractionDigits: 2 }); }

  // Accessibility (2026-12-22): the labels were 8.5px #6B7280 on #0d0d0d — 4.0:1, under the 4.5:1
  // floor — and the token logo had no alt. Labels now read the theme's --sub (8.8:1 here) at 11px
  // (uppercase tracked labels; prose stays at the theme's 12.5px floor), the logo is alt=""
  // (the symbol is printed right beside it), and the 24h arrow is spoken as "up" / "down".
  var SR = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);clip-path:inset(50%);white-space:nowrap;border:0';
  var LABEL = 'font-family:var(--mono,\'Courier New\',monospace);font-size:11px;color:var(--sub,#C9A892);letter-spacing:0.5px;';
  function pill(label, value, color) {
    return '<div style="background:#0d0d0d;border:1px solid rgba(255,255,255,0.08);border-radius:9px;padding:7px 11px;">'
      + '<div style="' + LABEL + '">' + esc(label) + '</div>'
      + '<div style="font-family:var(--disp,\'Oswald\',sans-serif);font-weight:700;font-size:14px;color:' + (color || '#F9FAFB') + ';margin-top:2px;">' + value + '</div></div>';
  }

  window.renderMarketHeader = async function (mint, container) {
    var el = typeof container === "string" ? document.getElementById(container) : container;
    if (!el || !mint) return;
    el.style.margin = el.style.margin || "0 0 14px";
    el.innerHTML = '<div style="font-family:var(--mono,\'Courier New\',monospace);font-size:12px;color:var(--sub,#C9A892);padding:8px;">loading market data…</div>';
    try {
      var r = await fetch('/api/token-overview?mint=' + encodeURIComponent(mint));
      var d = await r.json();
      if (!d || !d.success) { el.innerHTML = ''; return; }
      // Expose the live price so any tool can value balances (per-holder / concentration USD).
      try { window.__tokenOverview = d; window.__tokenPriceUsd = Number(d.priceUsd) || 0; document.dispatchEvent(new CustomEvent('tokenprice', { detail: d })); } catch (_) {}

      var up = d.change24hPct != null && d.change24hPct >= 0;
      var chg = d.change24hPct != null ? '<span style="color:' + (up ? '#6EE7B7' : '#FCA5A5') + ';font-size:12px;font-weight:700;"> <span aria-hidden="true">' + (up ? '▲' : '▼') + '</span><span style="' + SR + '">' + (up ? 'up' : 'down') + '</span> ' + Math.abs(d.change24hPct).toFixed(1) + '%</span>' : '';
      var img = d.image ? '<img src="' + esc(d.image) + '" alt="" onerror="this.style.display=\'none\'" style="width:30px;height:30px;border-radius:50%;object-fit:cover;flex-shrink:0;"/>' : '';
      var rankBadge = d.marketCapRank ? '<span style="background:rgba(217,119,6,0.15);border:1px solid rgba(217,119,6,0.4);color:#FCD34D;font-family:var(--disp,\'Oswald\',sans-serif);font-size:10px;font-weight:700;padding:2px 7px;border-radius:12px;letter-spacing:0.5px;">RANK #' + d.marketCapRank + '</span>' : '';
      var listedTag = '<span style="' + LABEL + '"><span aria-hidden="true">● </span>live on-chain data</span>';

      var pills = '';
      pills += pill('PRICE', fmtPrice(d.priceUsd) + chg);
      if (d.liquidityUsd != null) pills += pill('LIQUIDITY', fmtUsd(d.liquidityUsd));
      if (d.volume24hUsd != null) pills += pill('24H VOLUME', fmtUsd(d.volume24hUsd));
      if (d.marketCapUsd != null) pills += pill('MARKET CAP', fmtUsd(d.marketCapUsd));
      else if (d.fdvUsd != null) pills += pill('FDV', fmtUsd(d.fdvUsd));
      if (d.athChangePct != null) pills += pill('FROM ATH', d.athChangePct.toFixed(0) + '%', '#FCA5A5');
      if (d.marketCount != null) pills += pill('LIVE MARKETS', d.marketCount + (d.dexes && d.dexes.length ? ' · ' + esc(d.dexes.slice(0, 3).join('/')) : ''));   // dex names are API strings — the one non-numeric pill value

      el.innerHTML =
        '<div style="background:#111;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:14px 16px;">'
          + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;">'
            + img
            + '<div style="font-family:var(--disp,\'Oswald\',sans-serif);font-weight:900;font-size:18px;color:#F9FAFB;letter-spacing:0.5px;">' + esc(d.symbol || '?') + '</div>'
            + (d.name ? '<div style="font-family:var(--disp,\'Oswald\',sans-serif);font-size:12px;color:var(--sub,#C9A892);letter-spacing:1px;">' + esc(d.name) + '</div>' : '')
            + rankBadge
            + '<div style="margin-left:auto;">' + listedTag + '</div>'
          + '</div>'
          + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px;">' + pills + '</div>'
        + '</div>';
    } catch (e) { el.innerHTML = ''; }
  };
})();
