/* Cluck Norris — shared wallet layer.
 *
 * WHY THIS EXISTS: every page that connects a wallet had grown its own detector,
 * and they had silently diverged. As of 2026-07-30 the airdropper, hatchery,
 * wallet-checkup, premium and transcript each carried an 11-wallet list, while
 * Buy Special's gate detected TWO (Phantom, Solflare) behind a generic
 * `window.solana` fallback and the Locker Room detected three. A Backpack or OKX
 * user was told "no Solana wallet found" on one page and connected fine on the
 * next — with no way to tell which pages were which.
 *
 * So the registry lives here once. Add a wallet to WALLETS and every page that
 * loads this file gains it.
 *
 * ⚠️ public/ is NOT statically mounted — this file needs its explicit app.get
 * route in server.js (next to /market-header.js), or it 404s.
 *
 * RULE, non-negotiable: anywhere a user can CONNECT, they must be able to
 * DISCONNECT. Otherwise switching wallets means clearing site data, which is not
 * a thing to ask of anyone. `disconnect()` below is the shared implementation.
 */
(function (global) {
  "use strict";

  // Detection notes: most wallets inject a dedicated namespace, but several also
  // (or only) take over window.solana with an isX flag — so each entry checks the
  // dedicated object first and falls back to the flagged window.solana.
  var WALLETS = {
    // SafePal is listed FIRST on purpose. Its in-app browser injects one window.solana that also
    // sets other wallets' compat flags (isPhantom, isGlow) so Phantom-only dapps work — which made
    // one SafePal show up as "Phantom" + "Glow". isSafePal / window.safepal is its TRUE identity and
    // no other wallet sets it, so checking it before the flags it mimics (with the dedupe in
    // available()) labels it SafePal instead of an impersonated name. A real Phantom (no isSafePal)
    // skips this entry and matches phantom below, unchanged.
    safepal:  { name: "SafePal",  icon: "🔐", download: "https://safepal.com/download",
                detect: function () { return (global.safepal && global.safepal.solana) || (global.safepalProvider && global.safepalProvider.solana) || (global.solana && global.solana.isSafePal ? global.solana : null); } },
    phantom:  { name: "Phantom",  icon: "🔮", download: "https://phantom.app",
                detect: function () { return (global.phantom && global.phantom.solana) || (global.solana && global.solana.isPhantom ? global.solana : null); } },
    solflare: { name: "Solflare", icon: "☀️", download: "https://solflare.com",
                detect: function () { return global.solflare || (global.solana && global.solana.isSolflare ? global.solana : null); } },
    backpack: { name: "Backpack", icon: "🎒", download: "https://backpack.app",
                detect: function () { return (global.backpack && global.backpack.isBackpack ? global.backpack : null) || (global.solana && global.solana.isBackpack ? global.solana : null); } },
    okx:      { name: "OKX",      icon: "⭕", download: "https://okx.com/web3",
                detect: function () { return (global.okxwallet && global.okxwallet.solana) || global.okxwallet || null; } },
    coinbase: { name: "Coinbase", icon: "🔵", download: "https://coinbase.com/wallet",
                detect: function () { return global.coinbaseSolana || global.coinbaseWalletSolana || null; } },
    trust:    { name: "Trust",    icon: "🛡", download: "https://trustwallet.com",
                detect: function () { return (global.trustwallet && global.trustwallet.solana) || (global.solana && global.solana.isTrust ? global.solana : null); } },
    glow:     { name: "Glow",     icon: "🌟", download: "https://glow.app",
                detect: function () { return global.glowSolana || (global.glow && global.glow.solana) || (global.solana && global.solana.isGlow ? global.solana : null); } },
    exodus:   { name: "Exodus",   icon: "🚀", download: "https://exodus.com",
                detect: function () { return (global.exodus && global.exodus.solana) || null; } },
    bitget:   { name: "Bitget",   icon: "💠", download: "https://web3.bitget.com",
                detect: function () { return (global.bitkeep && global.bitkeep.solana) || (global.bitgetWallet && global.bitgetWallet.solana) || null; } },
    brave:    { name: "Brave",    icon: "🦁", download: "https://brave.com/wallet",
                detect: function () { return global.braveSolana || (global.solana && global.solana.isBraveWallet ? global.solana : null); } },
    jupiter:  { name: "Jupiter",  icon: "🪐", download: "https://jup.ag/mobile",
                detect: function () { return global.jupiterWallet || global.jupiter || (global.solana && global.solana.isJupiter ? global.solana : null); } },
    coin98:   { name: "Coin98",   icon: "🐋", download: "https://coin98.com/wallet",
                detect: function () { return (global.coin98 && global.coin98.sol) || (global.solana && global.solana.isCoin98 ? global.solana : null); } },
    nightly:  { name: "Nightly",  icon: "🌙", download: "https://nightly.app",
                detect: function () { return (global.nightly && global.nightly.solana) || (global.solana && global.solana.isNightly ? global.solana : null); } },
    mathwallet:{ name: "MathWallet", icon: "🧮", download: "https://mathwallet.org",
                detect: function () { return (global.solana && global.solana.isMathWallet ? global.solana : null); } },
    magiceden:{ name: "Magic Eden", icon: "🪄", download: "https://wallet.magiceden.io",
                detect: function () { return (global.magicEden && global.magicEden.solana) || (global.solana && global.solana.isMagicEden ? global.solana : null); } },
    bybit:    { name: "Bybit",    icon: "🟡", download: "https://www.bybit.com/web3",
                detect: function () { return (global.bybitWallet && global.bybitWallet.solana) || null; } },
    tokenpocket:{ name: "TokenPocket", icon: "🅣", download: "https://tokenpocket.pro",
                detect: function () { return (global.tokenpocket && global.tokenpocket.solana) || (global.solana && global.solana.isTokenPocket ? global.solana : null); } },
  };

  var ORDER = Object.keys(WALLETS);

  // ── Wallet Standard ───────────────────────────────────────────────────────────────────────
  // Everything above finds wallets by the LEGACY injection (`window.solana`, `window.phantom`…).
  // Newer wallets — Jupiter Mobile's in-app browser among them — announce themselves through the
  // Wallet Standard instead: the page dispatches "wallet-standard:app-ready" with a register
  // function, and each wallet calls it (or dispatches "wallet-standard:register-wallet" with a
  // callback that we hand the same register function). A wallet that speaks ONLY the standard was
  // invisible to available(), so someone standing inside that wallet's own browser was told to
  // "open this page in your wallet's browser" (2026-09-05, a Jupiter Mobile user). No package: the
  // protocol is two DOM events and a Set.
  //
  // The pages were written against the Phantom-style provider (connect() → {publicKey},
  // signTransaction(web3 Transaction) → signed Transaction, signAndSendTransaction(tx) →
  // {signature: base58}, signMessage(bytes) → {signature: bytes}). stdProvider() wraps a standard
  // wallet in exactly that shape, so no page changes. The wallet still shows its own approval UI.
  var STD_WALLETS = [];
  var STD_LISTENERS = [];
  function stdRegister() {
    for (var i = 0; i < arguments.length; i++) {
      var w = arguments[i];
      if (!w || STD_WALLETS.indexOf(w) !== -1) continue;
      STD_WALLETS.push(w);
    }
    for (var k = 0; k < STD_LISTENERS.length; k++) { try { STD_LISTENERS[k](); } catch (e) {} }
    return function () {};   // the standard's unregister; we never drop a wallet mid-page
  }
  var STD_API = { register: stdRegister };
  (function discover() {
    if (!global.addEventListener || !global.dispatchEvent) return;
    try {
      global.addEventListener("wallet-standard:register-wallet", function (ev) {
        var cb = ev && ev.detail;
        if (typeof cb === "function") { try { cb(STD_API); } catch (e) {} }
      });
    } catch (e) {}
    try { global.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: STD_API })); } catch (e) {}
    // Deprecated fallback some wallets still use: navigator.wallets.push(callback)
    try {
      var nav = global.navigator;
      if (nav) {
        var existing = Array.isArray(nav.wallets) ? nav.wallets.slice() : [];
        var shim = { push: function () { for (var i = 0; i < arguments.length; i++) { var cb = arguments[i]; if (typeof cb === "function") { try { cb(STD_API); } catch (e) {} } } } };
        try { Object.defineProperty(nav, "wallets", { value: shim, configurable: true }); } catch (e) { try { nav.wallets = shim; } catch (e2) {} }
        for (var i = 0; i < existing.length; i++) shim.push(existing[i]);
      }
    } catch (e) {}
  })();

  function stdIsSolana(w) {
    if (!w || !w.features || !w.chains) return false;
    var sol = false;
    for (var i = 0; i < w.chains.length; i++) if (/^solana:/.test(String(w.chains[i]))) sol = true;
    if (!sol) return false;
    if (!w.features["standard:connect"]) return false;
    return !!(w.features["solana:signTransaction"] || w.features["solana:signAndSendTransaction"] || w.features["solana:signMessage"]);
  }

  // The bridge's own refusal, raised before the wallet is asked: tagged, so a page can tell it from a
  // wallet's error after a send (whose text it must never match on).
  function noSign(w) { return Object.assign(new Error(w.name + " cannot sign a transaction here."), { code: "WALLET_NO_SIGN_FEATURE" }); }

  // Minimal base58 for the signature bytes signAndSendTransaction returns — pages pass that
  // string to Solscan and getSignatureStatuses, so it has to be the real encoding.
  var B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  function b58encode(bytes) {
    var digits = [0], i, j, carry;
    for (i = 0; i < bytes.length; i++) {
      carry = bytes[i];
      for (j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
      while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    var out = "";
    for (i = 0; i < bytes.length && bytes[i] === 0; i++) out += B58[0];
    for (i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
    return out;
  }

  // Shared by stdProvider (Wallet Standard) and mwaProvider (Mobile Wallet Adapter) below — both
  // wrap a non-Phantom transport in the same Phantom-shaped shape, so the same wire-format
  // helpers apply. Pulled out to file scope 2026-09-19 so MWA didn't need its own copy.
  function mkPk(address) {
    var W3 = global.solanaWeb3;
    if (W3 && W3.PublicKey) { try { return new W3.PublicKey(address); } catch (e) {} }
    return { toString: function () { return address; }, toBase58: function () { return address; } };
  }
  function txToBytes(tx) {
    if (tx instanceof Uint8Array) return tx;
    // web3.js legacy Transaction: leave room for the wallet's signature; VersionedTransaction
    // serializes with no options.
    if (tx && typeof tx.serialize === "function") {
      return tx.version !== undefined ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    }
    throw new Error("Unsupported transaction object.");
  }
  function txFromBytes(bytes, like) {
    var W3 = global.solanaWeb3;
    if (like instanceof Uint8Array || !W3) return bytes;
    if (like && like.version !== undefined && W3.VersionedTransaction) return W3.VersionedTransaction.deserialize(bytes);
    return W3.Transaction.from(bytes);
  }

  function stdProvider(w) {
    var account = null;
    var pk = null;
    function need() { if (!account) throw new Error("Connect the wallet first."); return account; }
    var toBytes = txToBytes, fromBytes = txFromBytes;
    var p = {
      isWalletStandard: true,
      standardWallet: w,
      name: w.name,
      publicKey: null,
      connect: function (opts) {
        return Promise.resolve(w.features["standard:connect"].connect(opts && opts.onlyIfTrusted ? { silent: true } : undefined)).then(function (r) {
          var accts = (r && r.accounts) || [];
          account = null;
          for (var i = 0; i < accts.length; i++) {
            var a = accts[i], ch = a && a.chains ? a.chains : [];
            for (var k = 0; k < ch.length; k++) if (/^solana:/.test(String(ch[k]))) { account = a; break; }
            if (account) break;
          }
          if (!account) account = accts[0] || null;
          if (!account || !account.address) throw new Error("Wallet returned no account.");
          pk = mkPk(String(account.address));
          p.publicKey = pk;
          return { publicKey: pk };
        });
      },
      disconnect: function () {
        var f = w.features["standard:disconnect"];
        account = null; pk = null; p.publicKey = null;
        return f && f.disconnect ? Promise.resolve(f.disconnect()).catch(function () {}) : Promise.resolve();
      },
      signTransaction: function (tx) {
        var f = w.features["solana:signTransaction"];
        if (!f) return Promise.reject(noSign(w));
        return Promise.resolve(f.signTransaction({ transaction: toBytes(tx), account: need(), chain: "solana:mainnet" })).then(function (out) {
          var o = out && out[0];
          if (!o || !o.signedTransaction) throw new Error("Wallet returned no signed transaction.");
          return fromBytes(o.signedTransaction, tx);
        });
      },
      signAllTransactions: function (txs) {
        var f = w.features["solana:signTransaction"];
        if (!f) return Promise.reject(noSign(w));
        var acct = need();
        var inputs = (txs || []).map(function (tx) { return { transaction: toBytes(tx), account: acct, chain: "solana:mainnet" }; });
        return Promise.resolve(f.signTransaction.apply(f, inputs)).then(function (out) {
          return (out || []).map(function (o, i) { return fromBytes(o.signedTransaction, txs[i]); });
        });
      },
      signAndSendTransaction: function (tx, options) {
        var f = w.features["solana:signAndSendTransaction"];
        if (!f) {
          // Wallet signs only: send it ourselves through the page's RPC, like the pages already do
          // for the sign-first flows. Keeps the "wallet signs FIRST" rule intact.
          return p.signTransaction(tx).then(function (signed) {
            var raw = signed instanceof Uint8Array ? signed : signed.serialize();
            if (!global.CluckUtil || !global.CluckUtil.rpc) throw Object.assign(new Error(w.name + " cannot send from here."), { code: "WALLET_NO_SEND_ROUTE" });
            var b = ""; for (var i = 0; i < raw.length; i++) b += String.fromCharCode(raw[i]);
            return global.CluckUtil.rpc("sendTransaction", [btoa(b), { encoding: "base64", skipPreflight: !!(options && options.skipPreflight), maxRetries: 3 }])
              .then(function (sig) { return { signature: sig, publicKey: pk }; });
          });
        }
        return Promise.resolve(f.signAndSendTransaction({ transaction: toBytes(tx), account: need(), chain: "solana:mainnet", options: options || undefined })).then(function (out) {
          var o = out && out[0];
          if (!o || !o.signature) throw new Error("Wallet returned no signature.");
          return { signature: b58encode(o.signature), publicKey: pk };
        });
      },
      signMessage: function (msg) {
        var f = w.features["solana:signMessage"];
        if (!f) return Promise.reject(new Error(w.name + " cannot sign a message here."));
        var bytes = msg instanceof Uint8Array ? msg : new TextEncoder().encode(String(msg));
        return Promise.resolve(f.signMessage({ message: bytes, account: need() })).then(function (out) {
          var o = out && out[0];
          if (!o || !o.signature) throw new Error("Wallet returned no signature.");
          return { signature: o.signature, publicKey: pk };
        });
      },
    };
    return p;
  }
  var STD_PROVIDERS = [];   // one shim per standard wallet, reused across available() calls
  function stdProviderFor(w) {
    for (var i = 0; i < STD_PROVIDERS.length; i++) if (STD_PROVIDERS[i].standardWallet === w) return STD_PROVIDERS[i];
    var p = stdProvider(w); STD_PROVIDERS.push(p); return p;
  }
  function slug(name) { return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, ""); }
  // Standard wallets as picker entries. A wallet that ALSO injects the legacy object (Phantom,
  // Solflare, Backpack all do) is already in `found` under its registry id — skip it by name so
  // one wallet is one button. A standard-only wallet whose name matches a registry entry (Jupiter)
  // takes that id and icon; anything else gets a generic id and its own icon.
  function stdEntries(found) {
    var out = [];
    var names = {};
    for (var i = 0; i < found.length; i++) names[slug(found[i].name)] = true;
    for (var k = 0; k < STD_WALLETS.length; k++) {
      var w = STD_WALLETS[k];
      if (!stdIsSolana(w)) continue;
      var nm = slug(w.name);
      if (names[nm]) continue;
      names[nm] = true;
      var id = null;
      for (var j = 0; j < ORDER.length; j++) if (slug(WALLETS[ORDER[j]].name) === nm) { id = ORDER[j]; break; }
      out.push({ id: id || ("std:" + nm), name: String(w.name || "Wallet"), icon: id ? WALLETS[id].icon : "👛", provider: stdProviderFor(w), standard: true });
    }
    return out;
  }

  // ── Mobile Wallet Adapter (Solana Seeker / Android, inside the Capacitor app) ──────────────
  // MWA is a native protocol (an Android intent + a local socket) — no page script can speak it
  // directly, in a webview or otherwise, which is why every legacy/standard detector above finds
  // nothing when this app runs bundled inside Capacitor. The native side (a Capacitor plugin,
  // CLKN-SEEKER repo, increment 2 of the Seeker build) is expected to publish a bridge object
  // under `Capacitor.Plugins.CluckMWA` (Capacitor's own convention for a registered plugin) using
  // the SAME method names the official MWA client (`@solana-mobile/mobile-wallet-adapter-protocol-web3js`)
  // exposes inside its `transact(wallet => …)` session — authorize / reauthorize / deauthorize /
  // signTransactions / signAndSendTransactions / signMessages — because that vocabulary is
  // documented and real, not invented (same bar as the DEEPLINKS table above): the native plugin
  // does the actual transact() session and hands this layer plain promise-returning methods.
  // Contract (all promise-returning; addresses/signatures/transactions are BASE64 strings across
  // this bridge, base58 only where signAndSendTransactions matches the Phantom shape below):
  //   authorize({ cluster, identity })                -> { address, authToken }
  //   reauthorize({ authToken })                       -> { address, authToken }
  //   deauthorize({ authToken })                       -> {}
  //   signTransactions({ authToken, transactions })    -> { signedTransactions }        (base64[])
  //   signAndSendTransactions({ authToken, transactions, options }) -> { signatures }   (base58[])
  //   signMessages({ authToken, addresses, messages }) -> { signedMessages }            (base64[])
  // No real device or plugin exists yet, so this is driven in tests by an INJECTED FAKE bridge at
  // exactly this seam (scripts/seeker-build-test.cjs), the same way wallet-standard-test.cjs
  // drives stdProvider with a fake standard wallet above.
  function isCapacitorNative() {
    try { return !!(global.Capacitor && typeof global.Capacitor.isNativePlatform === "function" && global.Capacitor.isNativePlatform() && global.Capacitor.getPlatform && global.Capacitor.getPlatform() === "android"); }
    catch (e) { return false; }
  }
  // global.CluckMWA is a plain override for anything that wants to hand this layer a bridge
  // directly (tests; a future non-Capacitor shell) — Capacitor.Plugins.CluckMWA is the real path.
  function mwaBridge() {
    try { return global.CluckMWA || (global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.CluckMWA) || null; }
    catch (e) { return null; }
  }
  function b64encode(bytes) {
    var s = ""; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return global.btoa(s);
  }
  function b64decode(str) {
    var bin = global.atob(str), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  // The native plugin returns `address` as BASE64 of the 32 key bytes (CluckMWAPlugin.kt's
  // contract: "`address` ... are BASE64"). Pages, the tools-pass challenge (SOL_ADDR_RE) and every
  // explorer want base58 — on 2026-09-23 the owner's Seeker showed "5lrl…qeM=" as the connected
  // wallet and the pass sheet answered "could not reach the pass service" (the server said
  // "need wallet"). Convert here, once. The bridge keeps getting ITS encoding back (signMessages'
  // `addresses`). A bridge that already hands over base58 (a fake, a future shell) is left alone:
  // base64 of 32 bytes is always 44 chars ending in "=", and a base58 key never contains "=", "+"
  // or "/".
  function mwaAddressToBase58(addr) {
    var s = String(addr || "");
    if (!/[=+\/]/.test(s) && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return s;
    try { var bytes = b64decode(s); if (bytes.length === 32) return b58encode(bytes); } catch (e) {}
    return s;
  }
  function mwaIdentity() {
    return { name: "Cluck Norris", uri: (global.location && global.location.origin) || "https://clucknorris.app", icon: "/icon.svg" };
  }
  function mwaProvider(bridge) {
    var authToken = null, address = null, pk = null;
    function need() { if (!pk) throw new Error("Connect the wallet first."); return pk; }
    var p = {
      isMobileWalletAdapter: true,
      name: "Mobile Wallet Adapter",
      publicKey: null,
      connect: function (opts) {
        var call = (authToken && opts && opts.onlyIfTrusted)
          ? bridge.reauthorize({ authToken: authToken })
          : bridge.authorize({ cluster: "mainnet-beta", identity: mwaIdentity() });
        return Promise.resolve(call).then(function (r) {
          if (!r || !r.address) throw new Error("Mobile Wallet Adapter returned no address.");
          authToken = r.authToken || authToken;
          address = r.address;                  // the bridge's own encoding — handed back to signMessages
          pk = mkPk(mwaAddressToBase58(address)); // what pages, the pass server and explorers see
          p.publicKey = pk;
          return { publicKey: pk };
        });
      },
      disconnect: function () {
        var t = authToken; authToken = null; address = null; pk = null; p.publicKey = null;
        if (!t || !bridge.deauthorize) return Promise.resolve();
        return Promise.resolve(bridge.deauthorize({ authToken: t })).catch(function () {});
      },
      signTransaction: function (tx) {
        need();
        return Promise.resolve(bridge.signTransactions({ authToken: authToken, transactions: [b64encode(txToBytes(tx))] })).then(function (r) {
          var out = r && r.signedTransactions && r.signedTransactions[0];
          if (!out) throw new Error("Mobile Wallet Adapter returned no signed transaction.");
          return txFromBytes(b64decode(out), tx);
        });
      },
      signAllTransactions: function (txs) {
        need();
        var inputs = (txs || []).map(function (t) { return b64encode(txToBytes(t)); });
        return Promise.resolve(bridge.signTransactions({ authToken: authToken, transactions: inputs })).then(function (r) {
          var outs = (r && r.signedTransactions) || [];
          return outs.map(function (o, i) { return txFromBytes(b64decode(o), txs[i]); });
        });
      },
      signAndSendTransaction: function (tx, options) {
        need();
        return Promise.resolve(bridge.signAndSendTransactions({ authToken: authToken, transactions: [b64encode(txToBytes(tx))], options: options || undefined })).then(function (r) {
          var sig = r && r.signatures && r.signatures[0];
          if (!sig) throw new Error("Mobile Wallet Adapter returned no signature.");
          return { signature: sig, publicKey: pk };
        });
      },
      signMessage: function (msg) {
        need();
        var bytes = msg instanceof Uint8Array ? msg : new TextEncoder().encode(String(msg));
        return Promise.resolve(bridge.signMessages({ authToken: authToken, addresses: [address], messages: [b64encode(bytes)] })).then(function (r) {
          var out = r && r.signedMessages && r.signedMessages[0];
          if (!out) throw new Error("Mobile Wallet Adapter returned no signed message.");
          return { signature: b64decode(out), publicKey: pk };
        });
      },
    };
    return p;
  }
  var MWA_PROVIDERS = [];   // one shim per bridge object, same reuse pattern as STD_PROVIDERS
  function mwaProviderFor(bridge) {
    for (var i = 0; i < MWA_PROVIDERS.length; i++) if (MWA_PROVIDERS[i].bridge === bridge) return MWA_PROVIDERS[i].provider;
    var p = mwaProvider(bridge); MWA_PROVIDERS.push({ bridge: bridge, provider: p }); return p;
  }
  // Inside the Capacitor Android app with the native plugin present, MWA is the ONLY entry —
  // there is no browser extension surface in a native webview to also detect, and offering a
  // stale/incidental window.solana next to it would just be a dead button. Returns null (never an
  // empty array) so available() can fall through to the legacy/standard/web paths unchanged
  // everywhere else — the required "falls back to existing providers on the web" behaviour.
  function mwaEntry() {
    if (!isCapacitorNative()) return null;
    var bridge = mwaBridge();
    if (!bridge) return null;
    return { id: "mwa", name: "Mobile Wallet Adapter", icon: "📱", provider: mwaProviderFor(bridge), mwa: true };
  }

  var state = { provider: null, pubkey: null, id: null };

  // A wallet's OWN in-app browser is the most reliable identity signal there is: it names itself in
  // the user-agent, no matter how many other wallets' compat flags it sets on window.solana. SafePal
  // was showing as "Phantom" + "Glow" (it impersonates both, as separate provider objects the
  // identity-dedupe below can't merge, and it doesn't set isSafePal) — but its browser UA contains
  // "SafePal". When we're inside a known wallet browser, that wallet IS the only real wallet present,
  // so return JUST it (pointed at the injected provider). Extend UA_WALLETS as other impersonating
  // in-app browsers turn up. A miss here is harmless — it simply falls through to flag detection.
  var UA_WALLETS = [
    { re: /SafePal/i,   id: "safepal" },
    { re: /Coin98/i,    id: "coin98" },
    { re: /TokenPocket/i, id: "tokenpocket" },
    { re: /JupiterMobile|Jupiter Mobile|JupMobile/i, id: "jupiter" }
  ];
  function browserWallet() {
    var ua = (global.navigator && global.navigator.userAgent) || "";
    for (var i = 0; i < UA_WALLETS.length; i++) {
      if (!UA_WALLETS[i].re.test(ua)) continue;
      var w = WALLETS[UA_WALLETS[i].id]; if (!w) continue;
      var pv = null; try { pv = w.detect(); } catch (e) { pv = null; }
      if (!pv) {
        // Not injected the legacy way — but if it registered through the Wallet Standard, that
        // IS the wallet (Jupiter Mobile). Only then fall back to a bare window.solana.
        var se = stdEntries([]);
        for (var q = 0; q < se.length; q++) if (se[q].id === UA_WALLETS[i].id) { pv = se[q].provider; break; }
      }
      if (!pv) pv = global.solana;   // UA says it's here even if its flags are unusual
      if (pv) return { id: UA_WALLETS[i].id, name: w.name, icon: w.icon, provider: pv };
    }
    return null;
  }

  function available() {
    // Inside the Capacitor Android app with the native MWA plugin present, that IS the wallet.
    var mw = mwaEntry(); if (mw) return [mw];
    // Inside a wallet's own in-app browser, trust the UA over injected flags — one correct button.
    var bw = browserWallet(); if (bw) return [bw];
    var out = [], seen = [];
    for (var i = 0; i < ORDER.length; i++) {
      var id = ORDER[i], p = null;
      try { p = WALLETS[id].detect(); } catch (e) { p = null; }
      if (!p) continue;
      // Dedupe by provider IDENTITY. Some wallets inject a SINGLE window.solana that sets
      // compatibility flags for others (SafePal, for one, presents so that Phantom-only dapps
      // work) — so several detectors match the exact same object. Without this, one SafePal shows
      // up as two or three buttons ("Phantom" + "Glow"), all connecting to the same wallet. Keep
      // the first match in ORDER; genuinely-separate providers (distinct objects) still list apart.
      var dup = false;
      for (var k = 0; k < seen.length; k++) { if (seen[k] === p) { dup = true; break; } }
      if (dup) continue;
      seen.push(p);
      out.push({ id: id, name: WALLETS[id].name, icon: WALLETS[id].icon, provider: p });
    }
    // Wallet Standard wallets that were not already found by injection (see stdEntries).
    var std = stdEntries(out);
    for (var m = 0; m < std.length; m++) out.push(std[m]);
    // Last resort: an injected wallet we don't have a signature for still works
    // if it speaks the standard interface. Better a generic entry than a dead end.
    if (!out.length && global.solana) out.push({ id: "unknown", name: "Wallet", icon: "👛", provider: global.solana });
    return out;
  }

  // ── mobile: is this a phone/tablet browser that can't have an extension? ──────────────────
  // iPadOS Safari reports a MACINTOSH user-agent by default (desktop-class browsing), so the
  // usual /iPad/ regex misses every modern iPad and the page tells an iPad user to "install a
  // wallet extension" — advice that cannot be followed on iPadOS. maxTouchPoints separates a
  // real Mac (0) from an iPad pretending to be one. Five pages carried the regex WITHOUT this
  // clause and one (premium) with it; that divergence is why it lives here now.
  function isMobile() {
    var ua = (global.navigator && global.navigator.userAgent) || "";
    if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) return true;
    return !!(global.navigator && global.navigator.maxTouchPoints > 1 && /Macintosh/.test(ua));
  }

  function isAndroid() { return /Android/i.test((global.navigator && global.navigator.userAgent) || ""); }
  function isIOS() {
    var ua = (global.navigator && global.navigator.userAgent) || "";
    if (/iPhone|iPad|iPod/i.test(ua)) return true;
    return !!(global.navigator && global.navigator.maxTouchPoints > 1 && /Macintosh/.test(ua));
  }

  // ── "open this page in a wallet's own browser" links ──────────────────────────────────────
  // On a plain mobile browser NOTHING is injected, so available() is empty and the only way to
  // get a real wallet onto the page is to reopen it inside the wallet's built-in browser. iOS
  // leaves no alternative: Mobile Wallet Adapter is an Android-only protocol (it needs a
  // persistent socket, which iOS kills when an app backgrounds), so these links are it.
  //
  // ⚠️ EVERY ENTRY HERE IS A DOCUMENTED FORMAT, NOT A GUESS. A deeplink invented by
  // pattern-matching another wallet's scheme ships as a dead button on a live money page, so the
  // bar for adding a row is an official doc or the wallet's own apple-app-site-association.
  // Researched 2026-08-22; `src` is where each came from. Wallets deliberately ABSENT because no
  // browse link could be verified — do not add them on a hunch:
  //   Jupiter   — has a dApp browser, but jup.ag's AASA claims only /swap /tokens /portfolio etc.
  //               There is no /ul/ or /browse/ path for the app to catch, and its only registry
  //               entry is a WalletConnect scheme. Anything written here would be invented.
  //   SafePal   — two contradictory community formats circulate and the repos carrying them are
  //               drainer-adjacent. Nothing credible.
  //   Exodus    — AASA claims only /m/*, which is WalletConnect.
  //   Bybit     — its browse scheme exists for Aptos/Sui/Tron only, and says "connect", not browse.
  //   Coin98 / TokenPocket — templates are documented but neither names a Solana chain value.
  // All five DO have in-app browsers, so the copy below tells people they can open the page
  // there by hand. That is honest and it works; a fake button is neither.
  //
  // Prefer https universal links over custom schemes: a custom scheme tapped in Safari with the
  // app absent dead-ends silently, while the https form lands on a download page.
  var DEEPLINKS = [
    { id: "phantom",  name: "Phantom",  icon: "🔮", ios: true,  android: true,
      src: "docs.phantom.app",
      build: function (u, ref) { return "https://phantom.app/ul/browse/" + u + "?ref=" + ref; } },
    { id: "solflare", name: "Solflare", icon: "☀️", ios: true,  android: true,
      src: "docs.solflare.com",
      build: function (u, ref) { return "https://solflare.com/ul/v1/browse/" + u + "?ref=" + ref; } },
    { id: "backpack", name: "Backpack", icon: "🎒", ios: true,  android: true,
      src: "docs.backpack.app/deeplinks/other-methods/browse — both params required",
      build: function (u, ref) { return "https://backpack.app/ul/v1/browse/" + u + "?ref=" + ref; } },
    { id: "coinbase", name: "Coinbase", icon: "🔵", ios: true,  android: true,
      src: "docs.cdp.coinbase.com mobile-dapp-integration",
      build: function (u) { return "https://go.cb-w.com/dapp?cb_url=" + u; } },
    { id: "bitget",   name: "Bitget",   icon: "💠", ios: true,  android: true,
      src: "web3.bitget.com/en/docs/reference/deeplink — https form works on both",
      build: function (u) { return "https://bkcode.vip?action=dapp&url=" + u; } },
    { id: "magiceden", name: "Magic Eden", icon: "🪄", ios: true, android: true,
      src: "magiceden.io AASA claims /browser/* for com.magiceden.wallet (not in prose docs)",
      build: function (u) { return "https://magiceden.io/browser/" + u; } },
    { id: "nightly",  name: "Nightly",  icon: "🌙", ios: true,  android: true,
      src: "docs.nightly.app/docs/deeplinks",
      build: function (u) { return "https://nightly.app/v1?network=solana&cluster=mainnet&url=" + u; } },
    // OKX publishes no https browse link — only the okx:// scheme. Wrapping it in OKX's own
    // download universal link is what makes it safe to show: app installed → it opens; app
    // missing → the OKX download page, instead of Safari's dead-end sheet.
    { id: "okx",      name: "OKX",      icon: "⭕", ios: true,  android: true,
      src: "OKX WaaS app-universal-link (page 404s today; two extractions + wallet registries agree)",
      build: function (u) {
        return "https://web3.okx.com/download?deeplink=" +
               encodeURIComponent("okx://wallet/dapp/url?dappUrl=" + u);
      } },
    // ANDROID ONLY, and this is not a nicety: Trust removed its iOS DApp browser in v6.0 (2021)
    // and never restored it, so an iOS button for Trust is dead by construction.
    { id: "trust",    name: "Trust",    icon: "🛡", ios: false, android: true,
      src: "developer.trustwallet.com deeplinking — coin_id 501 = Solana",
      build: function (u) { return "https://link.trustwallet.com/open_url?coin_id=501&url=" + u; } },
  ];

  // Wallets with a real in-app browser that publish no usable browse link (see above). Named in
  // the copy so a user of one is told what to do rather than left thinking we don't support them.
  var BROWSER_NO_LINK = ["Jupiter", "SafePal", "Exodus", "Bybit"];

  // Links for THIS device: an entry is dropped where the wallet has no in-app browser on this
  // platform. On desktop (no platform match) the full list is returned — a QR/hand-off surface
  // may still want it.
  function deeplinks(target) {
    var raw = target || (global.location && global.location.href) || "";
    var u = encodeURIComponent(raw);
    var ref = encodeURIComponent((global.location && global.location.origin) || "");
    var ios = isIOS(), android = isAndroid();
    var out = [];
    for (var i = 0; i < DEEPLINKS.length; i++) {
      var d = DEEPLINKS[i];
      if (ios && !d.ios) continue;
      if (android && !d.android) continue;
      out.push({ id: d.id, name: d.name, icon: d.icon, href: d.build(u, ref) });
    }
    return out;
  }

  // Shared escaper when /cluck-util.js is loaded (it usually is, just after this file);
  // the inline body is only the fallback for a page that loads this module alone.
  function escHTML(t) {
    if (global.CluckUtil && global.CluckUtil.esc) return global.CluckUtil.esc(t);
    return String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
                    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // ── one wallet's name, the way a picker shows it (WCAG 1.1.1 / 1.3.1, 2026-12-22) ──────────
  // The icon is decoration: aria-hidden, so a screen reader says "Phantom", not "crystal ball
  // Phantom". The name is a brand, marked translate="no" so the page translator never turns
  // "Trust" or "Glow" into a word. Pages that hand-built `icon + " " + name` should call this
  // (or optionHTML below) instead — the copies are where the icons drifted from the registry.
  //   CluckWallet.labelHTML(w)                     → '<span aria-hidden="true">🔮</span> <span translate="no">Phantom</span>'
  //   CluckWallet.optionHTML(w, { className, attrs }) → a whole <button type="button"> around it
  function labelHTML(w) {
    w = w || {};
    var icon = w.icon ? '<span aria-hidden="true">' + escHTML(w.icon) + "</span> " : "";
    return icon + '<span translate="no">' + escHTML(w.name || "Wallet") + "</span>";
  }
  function optionHTML(w, opts) {
    opts = opts || {};
    var attrs = "";
    var a = opts.attrs || {};
    for (var k in a) {
      if (!Object.prototype.hasOwnProperty.call(a, k) || !/^[a-zA-Z][a-zA-Z0-9_:-]*$/.test(k)) continue;
      attrs += " " + k + '="' + escHTML(a[k]) + '"';
    }
    return '<button type="button" class="' + escHTML(opts.className || "btn") + '" data-wallet-id="' + escHTML((w && w.id) || "") + '"' +
           attrs + ">" + labelHTML(w) + "</button>";
  }

  // Renders the whole "no wallet here — open it in one" block. Every page kept its own copy of
  // this markup with a hardcoded Phantom + Solflare pair; six of them had drifted apart and none
  // had been updated since. Pass your page's own classes so it still looks like your page.
  // Accessibility: icons are aria-hidden, and every wallet link is described by the line above it
  // (aria-describedby), so a screen reader that lists links hears "Phantom, link, Open this page
  // inside a wallet's browser to connect" instead of a bare brand name (2.4.4).
  var mlSeq = 0;
  function mobileLinksHTML(opts) {
    opts = opts || {};
    var esc = escHTML;
    var what = opts.what || "this page";
    var bc = opts.btnClass || "btn sm";
    var bs = "text-decoration:none;" + (opts.btnStyle || "");
    var hc = opts.hintClass || "hint";
    var hs = opts.hintStyle || "";
    var h = function (body, extra, id) {
      return '<div class="' + esc(hc) + '"' + (id ? ' id="' + id + '"' : "") + ' style="' + esc(hs) + (extra || "") + '">' + body + "</div>";
    };
    var links = deeplinks(opts.target), html = "";
    var hid = "ckw-open-" + (++mlSeq);
    html += h('<span aria-hidden="true">📱 </span>Open ' + esc(what) + " inside a wallet’s browser to connect:", "", hid);
    for (var i = 0; i < links.length; i++) {
      html += '<a class="' + esc(bc) + '" style="' + esc(bs) + '" href="' + esc(links[i].href) + '" aria-describedby="' + hid + '">' +
              labelHTML(links[i]) + "</a>";
    }
    html += h("Opens this exact page in the wallet’s built-in browser. Nothing is signed or shared by the link.", "width:100%;");
    html += h("Using " + BROWSER_NO_LINK.join(", ") + " or another wallet? They have built-in browsers too — open " +
              "<b>" + esc((global.location && global.location.host) || "") +
              esc((global.location && global.location.pathname) || "") + "</b> in there and Connect will work.",
              "width:100%;");
    if (opts.footer) html += h(esc(opts.footer), "width:100%;");
    return html;
  }

  // ── late provider injection ───────────────────────────────────────────────────────────────
  // A wallet's in-app browser does NOT always have its provider on the page by the time our
  // script runs — several inject on or after `load`, and some fire the de-facto standard
  // `solana#initialized` event when they're ready. A page that calls available() once at parse
  // time therefore shows "no wallet detected" to someone who is standing INSIDE the wallet.
  // watch(cb) calls cb() whenever the set of detected wallets changes, from now until `ms`
  // (default 8s) after load. Pages should render their picker from it instead of hand-rolling
  // another pair of setTimeouts — the old ones were 600ms/1600ms, which is not long enough for
  // a cold in-app browser on a slow phone.
  //
  // Pages re-render their picker with innerHTML from this callback, which destroys the button a
  // keyboard user was standing on and drops focus to <body> (WCAG 2.4.3). keepFocus() notes the
  // focused control first and, if the re-render removed it, focuses its replacement — matched by
  // id, then data-wallet-id (optionHTML), then the same tag + aria-label, then the same tag + text.
  // Exported: a page that re-renders its own wallet UI outside watch() (a connect/disconnect
  // refresh, a row list) can wrap that render in CluckWallet.keepFocus(render) too. It only ever
  // acts when the focused control was REMOVED, so a render that leaves it in place is untouched.
  function keepFocus(fn) {
    var d = global.document, ae = d && d.activeElement, key = null;
    if (ae && ae !== d.body && ae.tagName) {
      key = { id: ae.id || "", wid: (ae.getAttribute && ae.getAttribute("data-wallet-id")) || "",
              label: (ae.getAttribute && ae.getAttribute("aria-label")) || "", tag: ae.tagName, text: (ae.textContent || "").trim() };
    }
    var out, err = null;
    try { out = fn(); } catch (e) { err = e; }
    if (key && ae && !ae.isConnected && d.querySelector) refocus(d, key);
    if (err) throw err;   // a page's own render error stays the page's (watch() below swallows it, as before)
    return out;
  }
  function refocus(d, key) {
    var next = null;
    try {
      var same = d.getElementsByTagName(key.tag), i;
      if (key.id) next = d.getElementById(key.id);
      if (!next && key.wid) next = d.querySelector('[data-wallet-id="' + key.wid.replace(/["\\]/g, "") + '"]');
      if (!next && key.label) for (i = 0; i < same.length; i++) if (same[i].getAttribute("aria-label") === key.label) { next = same[i]; break; }
      if (!next && key.text) for (i = 0; i < same.length; i++) if ((same[i].textContent || "").trim() === key.text) { next = same[i]; break; }
      if (next && typeof next.focus === "function") next.focus({ preventScroll: true });
    } catch (e) {}
  }
  function watch(cb, ms) {
    if (typeof cb !== "function") return function () {};
    var stopped = false, timers = [], last = "";
    var deadline = Date.now() + (ms > 0 ? ms : 8000);
    function sig() {
      try { return available().map(function (w) { return w.id; }).join(","); } catch (e) { return ""; }
    }
    function tick() {
      if (stopped) return;
      var s = sig();
      if (s !== last) { last = s; try { keepFocus(cb); } catch (e) {} }
      if (Date.now() < deadline) timers.push(setTimeout(tick, 400));
    }
    last = sig();
    function poke() { if (!stopped) { last = "\u0000"; tick(); } }   // force a re-render on an explicit signal
    STD_LISTENERS.push(poke);                                            // a standard wallet registering late
    try { global.addEventListener("solana#initialized", poke); } catch (e) {}
    try { global.addEventListener("load", poke); } catch (e) {}
    timers.push(setTimeout(tick, 400));
    return function stop() {
      stopped = true;
      for (var i = 0; i < timers.length; i++) clearTimeout(timers[i]);
      var at = STD_LISTENERS.indexOf(poke); if (at !== -1) STD_LISTENERS.splice(at, 1);
      try { global.removeEventListener("solana#initialized", poke); } catch (e) {}
      try { global.removeEventListener("load", poke); } catch (e) {}
    };
  }

  async function connect(id) {
    var entry = null, list = available();
    if (id) {
      for (var i = 0; i < list.length; i++) if (list[i].id === id) entry = list[i];
      if (!entry) {
        var w = WALLETS[id];
        throw new Error((w ? w.name : "That wallet") + " isn't detected in this browser. Open this page in its own browser, or install the extension.");
      }
    } else {
      if (!list.length) throw new Error("No Solana wallet found. Install one, or open this page inside your wallet's browser.");
      entry = list[0];
    }
    var resp = await entry.provider.connect();
    var pubkey = (resp && resp.publicKey && resp.publicKey.toString()) ||
                 (entry.provider.publicKey && entry.provider.publicKey.toString());
    if (!pubkey) throw new Error("Wallet returned no public key.");
    state = { provider: entry.provider, pubkey: pubkey, id: entry.id };
    return { provider: entry.provider, pubkey: pubkey, name: entry.name, id: entry.id };
  }

  // Best-effort on the wallet's side, unconditional on ours. Not every injected
  // provider implements disconnect(), so clearing our own state is what actually
  // has to happen — never leave the UI showing a wallet we've stopped using.
  function disconnect() {
    try { if (state.provider && state.provider.disconnect) state.provider.disconnect(); } catch (e) {}
    state = { provider: null, pubkey: null, id: null };
  }

  // What a wallet's signTransaction() hands back is NOT always a web3 Transaction. Phantom returns
  // the Transaction; others return the serialized bytes, a Transaction from their own bundled copy
  // of web3 (right shape, wrong prototype, no partialSign), a wrapper {signedTransaction}, or
  // nothing at all because they signed the object in place. A page that then calls
  // signed.partialSign(base) — every multi-signer flow here — died with "signed.partialSign is not
  // a function" for one of those wallets (a lock-and-earn user, 2026-09-05). This turns any of
  // them into a real Transaction from the page's own web3, or throws something a person can act on.
  //
  // v0 (VersionedTransaction) branch (docs/SEEKER_SWAP_DESIGN.md — Jupiter's swap transaction is
  // always v0, for the address lookup tables a multi-hop route needs): `original.version !==
  // undefined` is what tells the two shapes apart, exactly like messageBytes()/signatureOf() in
  // src/seeker/sign.js. A legacy Transaction.from(bytes) on v0 bytes silently corrupts the
  // message rather than throwing, so the branch must be picked on the ORIGINAL we built, never
  // guessed from what came back. The bare {signatures:[...]} graft below only makes sense against
  // a legacy Transaction's per-signer-slot array (see its own comment) — a v0 message has no such
  // array, so that shape is refused for v0 with a readable error instead of silently mis-grafting.
  function asTransaction(signed, original) {
    var W3 = global.solanaWeb3;
    if (!W3 || !W3.Transaction) throw new Error("web3 is not loaded on this page.");
    if (signed == null) signed = original;                         // signed in place
    if (signed && signed.signedTransaction) return asTransaction(signed.signedTransaction, original);
    if (original && original.version !== undefined) {
      if (W3.VersionedTransaction && signed instanceof W3.VersionedTransaction) return signed;
      if (signed instanceof Uint8Array || (signed && signed.buffer instanceof ArrayBuffer && typeof signed.byteLength === "number")) {
        return W3.VersionedTransaction.deserialize(signed);
      }
      if (signed instanceof ArrayBuffer) return W3.VersionedTransaction.deserialize(new Uint8Array(signed));
      if (Array.isArray(signed) && signed.length && typeof signed[0] === "number") return W3.VersionedTransaction.deserialize(Uint8Array.from(signed));
      if (signed && typeof signed.serialize === "function") {
        // a VersionedTransaction from another web3 copy: same wire format, round-trip it through ours
        return W3.VersionedTransaction.deserialize(signed.serialize());
      }
      throw new Error("This wallet returned a versioned transaction in a form the app can't complete.");
    }
    if (signed instanceof W3.Transaction) return signed;
    if (signed instanceof Uint8Array || (signed && signed.buffer instanceof ArrayBuffer && typeof signed.byteLength === "number")) {
      return W3.Transaction.from(signed);
    }
    if (signed instanceof ArrayBuffer) return W3.Transaction.from(new Uint8Array(signed));
    if (Array.isArray(signed) && signed.length && typeof signed[0] === "number") return W3.Transaction.from(Uint8Array.from(signed));
    if (signed && typeof signed.serialize === "function") {
      // a Transaction from another web3 copy: same wire format, so round-trip it through ours
      return W3.Transaction.from(signed.serialize({ requireAllSignatures: false, verifySignatures: false }));
    }
    if (signed && Array.isArray(signed.signatures) && original && Array.isArray(original.signatures)) {
      // bare {signatures:[{publicKey, signature}]}: graft the wallet's signature onto the original.
      // A Transaction built in-page has an EMPTY signatures list until it is compiled; one from
      // Transaction.from() already carries a slot per signer. Compile so the slots exist.
      if (!original.signatures.length) { try { original.serialize({ requireAllSignatures: false, verifySignatures: false }); } catch (e) {} }
      for (var i = 0; i < signed.signatures.length; i++) {
        var sg = signed.signatures[i]; if (!sg || !sg.signature) continue;
        var pk = String(sg.publicKey && sg.publicKey.toString ? sg.publicKey.toString() : sg.publicKey);
        for (var k = 0; k < original.signatures.length; k++) {
          if (String(original.signatures[k].publicKey) === pk) { original.signatures[k].signature = sg.signature; break; }
        }
      }
      return original;
    }
    throw new Error("This wallet returned a transaction in a form the page can't complete. Try Phantom or Solflare, or build the lock on lock.jup.ag.");
  }

  // What THIS browser exposes, for the case where a wallet's in-app browser still connects
  // nothing (Jupiter Mobile, 2026-09-05): the user-agent, the names of window properties that look
  // like a wallet namespace, whether a legacy window.solana exists and which flags it sets, whether
  // navigator.wallets exists, and the Wallet Standard wallets that registered. NAMES ONLY — never a
  // value, never a key, never an address. Pages show it behind ?walletdebug=1.
  function diagnostics() {
    var names = [];
    try {
      var keys = Object.getOwnPropertyNames(global);
      for (var i = 0; i < keys.length; i++) {
        if (/solana|wallet|phantom|jupiter|jup|solflare|backpack|okx|coinbase|bitkeep|bitget|trust|glow|exodus|brave|coin98|nightly|magic|bybit|tokenpocket|safepal/i.test(keys[i])) names.push(keys[i]);
      }
    } catch (e) {}
    var flags = [];
    try { if (global.solana) for (var k in global.solana) { if (/^is[A-Z]/.test(k) && global.solana[k]) flags.push(k); } } catch (e) {}
    var std = [];
    for (var j = 0; j < STD_WALLETS.length; j++) {
      var w = STD_WALLETS[j];
      std.push({ name: String(w && w.name), chains: (w && w.chains) || [], features: Object.keys((w && w.features) || {}), solana: stdIsSolana(w) });
    }
    return {
      ua: (global.navigator && global.navigator.userAgent) || "",
      windowNames: names,
      legacySolana: !!global.solana,
      legacyFlags: flags,
      navigatorWallets: !!(global.navigator && global.navigator.wallets),
      standardWallets: std,
      mobileWalletAdapter: { nativePlatform: isCapacitorNative(), bridgePresent: !!mwaBridge() },
      available: available().map(function (w) { return w.id + (w.standard ? " (standard)" : w.mwa ? " (mwa)" : ""); }),
    };
  }

  // Export only what pages call (WALLETS, available, connect, disconnect, isMobile, mobileLinksHTML,
  // labelHTML, optionHTML, watch, keepFocus). deeplinks stays for a QR/hand-off surface; shortAddr lives in
  // /cluck-util.js.
  // The {name, p} shape two operator pages build from available() — one copy here, not one per
  // page (simplifier pass, 2026-09-17).
  function list() { return available().map(function (w) { return { name: w.name, p: w.provider }; }); }

  global.CluckWallet = {
    list: list,
    diagnostics: diagnostics,
    asTransaction: asTransaction,
    WALLETS: WALLETS,
    available: available,
    connect: connect,
    disconnect: disconnect,
    isMobile: isMobile,
    deeplinks: deeplinks,
    mobileLinksHTML: mobileLinksHTML,
    labelHTML: labelHTML,
    optionHTML: optionHTML,
    watch: watch,
    keepFocus: keepFocus,
    // Exported so the wallet app's signing seam (not named by path — this module ships in the
    // education-only store bundles, which assert no reference to that tree survives in them)
    // can read a SIGNED transaction's own signature before it is
    // submitted — the signature exists the moment the wallet returns, and a submission that
    // fails in transport is not proof the transaction did not land. Exported rather than copied:
    // this is the one base58 implementation, already exercised by wallet-standard-test.cjs.
    b58encode: b58encode,
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
