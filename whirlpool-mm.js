// ── Liquidity Engine router ──────────────────────────────────────────────────
// HTTP surface for the Orca Whirlpools market-maker tool (lib/orca-whirlpools.js)
// and the autonomous vault (lib/whirlpool-vault.js). Mounted by server.js at
// /api/whirlpool. Two very different halves:
//   • Public build endpoints (/pools, /quote, /open, /close, /positions) are
//     non-custodial — they return UNSIGNED transactions for the user's wallet to
//     sign in the browser — and are currently LOCKED (ENGINE_PUBLIC_LOCKED below).
//   • /vault/* is admin-key-gated (PREMIUM_ACCESS_KEY via adminOK) and CUSTODIAL:
//     tick/swap/transfer/sell-clip/add- and remove-liquidity/close-position/
//     create-pool/reprice-pool… sign server-side with the per-project operator
//     keypair loaded from env by the vault. Treat the key as the blast radius.
//
// Honest-by-design: this provides real two-sided depth that fills real traders.
// It is not a self-trading volume bot. See lib/orca-whirlpools.js for the why.
const express = require("express");
const crypto = require("crypto");
const nacl = require("tweetnacl");
const bs58 = require("bs58");
const { PublicKey } = require("@solana/web3.js");
const wp = require("./lib/orca-whirlpools");
const vault = require("./lib/whirlpool-vault");

function isPubkey(s) {
  try { new PublicKey(s); return true; } catch { return false; }
}

// Admin gate for the autonomous-vault endpoints. Same convention as /api/claims:
// a wrong/absent key returns 404 (not 401), so the endpoints are invisible without it.
function adminOK(req) {
  const k = process.env.PREMIUM_ACCESS_KEY;
  // Prefer the header (query strings leak into logs/proxies/history); ?key= kept as fallback.
  const provided = (req.headers && req.headers["x-premium-key"]) || (req.query && req.query.key);
  if (!k || typeof provided !== "string" || !provided) return false;
  // Constant-time compare (sha256 both sides so lengths always match) — a plain === leaks
  // the matching-prefix length through timing, same hardening as server.js secretEqual.
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(k).digest();
  return crypto.timingSafeEqual(a, b);
}

// Which project an admin request targets (default the built-in CLKN project).
function proj(req) { return (req.query.project || (req.body && req.body.project) || "clkn"); }
// The RAW project with no default — for safety-critical actions (pause/resume) where a
// silent default to "clkn" could stop/start the WRONG tenant. Returns "" when absent.
function projExplicit(req) { return String((req.query && req.query.project) || (req.body && req.body.project) || "").trim(); }


// ── Client portal auth (wallet-signature) ────────────────────────────────────
// A project owner proves control of their wallet by signing a fresh message; we then
// issue a short-lived HMAC session token that scopes them to THEIR project only. No
// admin key needed. The HMAC key is the server secret (PREMIUM_ACCESS_KEY).
function clientMsg(wallet, ts) {
  return `Cluck Norris Liquidity Engine\nSign in to manage your project's liquidity.\n\nWallet: ${wallet}\nTime: ${ts}`;
}
function verifyWalletSig(message, signatureB64, walletB58) {
  try {
    const msg = new TextEncoder().encode(message);
    const sig = Uint8Array.from(Buffer.from(String(signatureB64), "base64"));
    const pub = bs58.decode(walletB58);
    return sig.length === 64 && nacl.sign.detached.verify(msg, sig, pub);
  } catch { return false; }
}
// HMAC secret for the operator-portal client tokens. NO fallback constant: if the
// admin key isn't configured we refuse to issue OR verify tokens (fail closed),
// rather than signing with a guessable value that would let anyone forge a session.
const TOKEN_SECRET = () => process.env.PREMIUM_ACCESS_KEY || null;
// DOMAIN-SEPARATED (security scan 2026-12-22, P1-001/P1-022). This MAC used to be
// HMAC(PREMIUM_ACCESS_KEY, payload) cut to 128 bits of hex — the same key over the same kind of
// base64url JSON as the premium proof and the JVP token, so a FREE premium proof (any wallet that
// signs a nonce gets one with minHold:0) re-encoded as hex[0:32] was a valid portal token. It had
// no pid, and a missing pid fell through to the vault's "clkn" default: a stranger could read the
// brand vault's status and flip its paused flag. Now the MAC input carries this token's own
// purpose ("wp-client." — the dot also means no split-on-dot verifier can ever be handed this
// input as a body), the full digest is compared, the payload must say aud:"wp-client" and name a
// pid, and ownership is re-checked against the project registry on EVERY request.
const CLIENT_TOKEN_PURPOSE = "wp-client";
function clientMac(secret, payload) {
  return crypto.createHmac("sha256", secret).update(CLIENT_TOKEN_PURPOSE + "." + payload).digest("base64url");
}
function issueClientToken(pid, wallet, ttlMs = 12 * 3600 * 1000) {
  const secret = TOKEN_SECRET();
  if (!secret) return null;
  if (typeof pid !== "string" || !pid || typeof wallet !== "string" || !wallet) return null;
  const payload = Buffer.from(JSON.stringify({ aud: CLIENT_TOKEN_PURPOSE, pid, w: wallet, exp: Date.now() + ttlMs })).toString("base64url");
  return `${payload}.${clientMac(secret, payload)}`;
}
// Does this wallet appear in the project's ownerWallet list (a comma-separated list)? Own
// properties only, so a pid like "__proto__" or "constructor" can never resolve to something.
function walletOwnsProject(pid, wallet) {
  if (typeof pid !== "string" || !pid || typeof wallet !== "string" || !wallet) return false;
  const projs = vault.listProjects() || {};
  if (!Object.prototype.hasOwnProperty.call(projs, pid)) return false;
  const ow = projs[pid] && projs[pid].ownerWallet;
  return !!ow && String(ow).split(",").map((s) => s.trim()).includes(wallet);
}
function clientAuth(req) {
  try {
    const secret = TOKEN_SECRET();
    if (!secret) return null;
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : (req.query.token || (req.body && req.body.token) || "");
    const parts = String(token).split(".");
    if (parts.length !== 2) return null;
    const [payload, mac] = parts;
    if (!payload || !mac) return null;
    const a = Buffer.from(mac), b = Buffer.from(clientMac(secret, payload));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const p = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!p || typeof p !== "object" || p.aud !== CLIENT_TOKEN_PURPOSE) return null;
    if (typeof p.pid !== "string" || !p.pid || typeof p.w !== "string" || !p.w) return null;
    if (!p.exp || Date.now() > p.exp) return null;
    // Re-checked on every request, not only at login: removing a wallet from ownerWallet (or the
    // project) revokes its open sessions at once.
    if (!walletOwnsProject(p.pid, p.w)) return null;
    return p; // { aud, pid, w, exp }
  } catch { return null; }
}
// Find the project a wallet owns (ownerWallet may be a comma-separated list).
function projectOwnedBy(wallet) {
  const projs = vault.listProjects();
  return Object.keys(projs).find((id) => walletOwnsProject(id, wallet)) || null;
}

const router = express.Router();
router.use(express.json());

// ── Armed-call discipline for every /vault route (audit 2026-09-05 #5 and #7) ──────────────
// Three rules, one place, so the next route added cannot forget them:
//  1. A request that EXECUTES (run=1 / arm=1 / disarm=1 / set=) is POST only. A GET with the same
//     flags is refused with 405 — a pasted URL that a chat client unfurls must never move funds.
//     GET without the flags is the dry run it always was.
//  2. An executing call — and any config/mode write — must name its project. proj() defaults to
//     "clkn" (the brand project, with its own live operator and float), so an armed call meant for
//     treasury with project= forgotten used to hit CLKN silently. Pause/resume already refused
//     that; now every armed route does.
//  3. Every /vault response echoes the project it resolved and that project's operator pubkey, so
//     the dry run shows the mistake before the armed run makes it.
// The client-portal routes (/vault/client/*) are wallet-scoped and untouched.
const ARMED_FLAGS = ["run", "arm", "disarm", "set"];
router.use("/vault", (req, res, next) => {
  if (req.path.startsWith("/client")) return next();
  const q = req.query || {};
  const armed = ARMED_FLAGS.filter((f) => q[f] != null && q[f] !== "" && q[f] !== "0");
  if (armed.length && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: `${armed.join(", ")} executes — send it as a POST (a GET here is the dry run)` });
  }
  const writes = req.method === "POST" && /^\/(config|mode)$/.test(req.path);
  if ((armed.length || writes) && !projExplicit(req)) {
    return res.status(400).json({ error: "Specify project= explicitly for an armed or config call (e.g. project=treasury) — refusing to default to clkn." });
  }
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body && typeof body === "object" && !Array.isArray(body) && body.project === undefined) {
      const pid = projExplicit(req) || "clkn";
      let operator = null;
      try { operator = vault.operatorPubkey(pid); } catch (_) {}
      body = { project: pid, operator, ...body };
    }
    return json(body);
  };
  next();
});

// ── Public engine LOCK (owner's call) ────────────────────────────────────────
// The Liquidity Engine is in private testing — the public, non-custodial build/use
// path is disabled so no one can run it right now. The owner's autonomous vault
// (server-side schedulers + the key-gated /vault/* endpoints) is unaffected; only
// the user-facing build endpoints are blocked. Flip ENGINE_PUBLIC_LOCKED=false to
// reopen. Interested users are routed to Telegram / X for access.
const ENGINE_PUBLIC_LOCKED = true;
function engineLock(req, res) {
  return res.status(403).json({
    locked: true,
    error: "The Cluck Norris Liquidity Engine is in private testing right now. Want details or access? Ask in our Telegram (https://t.me/FireChicken007) or DM @firechicken007 on X.",
  });
}
if (ENGINE_PUBLIC_LOCKED) {
  ["/quote", "/open", "/close"].forEach((p) => router.all(p, engineLock));
}

// GET /api/whirlpool/pools[?token=MINT&symbol=SYM] — every USDC/SOL Whirlpool for the
// token (defaults to CLKN), with fee tier, tick spacing, current price, and whether the
// pool is empty. Also a feasibility check for onboarding: an empty list means the token
// has NO Orca pool yet (it must be created before the engine can manage it).
router.get("/pools", async (req, res) => {
  try {
    const tok = req.query.token && isPubkey(req.query.token)
      ? { mint: String(req.query.token), symbol: String(req.query.symbol || "TOKEN").toUpperCase().slice(0, 10), quoteMints: [wp.USDC_MINT, wp.WSOL_MINT] }
      : undefined;
    const pools = await wp.discoverPools(tok);
    res.json({ token: tok ? tok.mint : wp.CLKN_MINT, hasOrcaPools: pools.length > 0, pools });
  } catch (e) {
    console.error("[whirlpool] pools failed:", e);
    res.status(502).json({ error: e.message || "Could not load pools" });
  }
});

// GET /api/whirlpool/pool/:address — live on-chain state for one pool.
router.get("/pool/:address", async (req, res) => {
  try {
    if (!isPubkey(req.params.address)) return res.status(400).json({ error: "Invalid pool address" });
    res.json({ pool: await wp.getPoolState(req.params.address) });
  } catch (e) {
    console.error("[whirlpool] pool state failed:", e);
    res.status(502).json({ error: e.message || "Could not read pool" });
  }
});

// GET /api/whirlpool/ranges/:address?widthPct=15 — suggested single-sided and
// balanced ranges (tick bounds + human CLKN-price bounds) for the pool.
router.get("/ranges/:address", async (req, res) => {
  try {
    if (!isPubkey(req.params.address)) return res.status(400).json({ error: "Invalid pool address" });
    const st = await wp.getPoolState(req.params.address);
    res.json({ ranges: wp.suggestRanges(st, req.query.widthPct), state: st });
  } catch (e) {
    console.error("[whirlpool] ranges failed:", e);
    res.status(502).json({ error: e.message || "Could not build ranges" });
  }
});

// POST /api/whirlpool/quote — how much of each token a deposit needs for a range.
// Body: { address, inputMint, inputAmount, lowerTick, upperTick, slippageBps? }
router.post("/quote", async (req, res) => {
  try {
    const { address, inputMint, inputAmount, lowerTick, upperTick, slippageBps } = req.body || {};
    if (!isPubkey(address)) return res.status(400).json({ error: "Invalid pool address" });
    if (!isPubkey(inputMint)) return res.status(400).json({ error: "Invalid input token" });
    if (!(Number(inputAmount) > 0)) return res.status(400).json({ error: "Enter a deposit amount" });
    if (!Number.isFinite(Number(lowerTick)) || !Number.isFinite(Number(upperTick)))
      return res.status(400).json({ error: "Missing tick range" });
    res.json({ quote: await wp.quote({ address, inputMint, inputAmount, lowerTick, upperTick, slippageBps }) });
  } catch (e) {
    console.error("[whirlpool] quote failed:", e);
    res.status(502).json({ error: e.message || "Quote failed" });
  }
});

// POST /api/whirlpool/open — build an UNSIGNED open-position transaction.
// Body: { owner, address, lowerTick, upperTick, inputMint, inputAmount, slippageBps? }
router.post("/open", async (req, res) => {
  try {
    const { owner, address, lowerTick, upperTick, inputMint, inputAmount, slippageBps } = req.body || {};
    if (!isPubkey(owner)) return res.status(400).json({ error: "Connect a wallet first" });
    if (!isPubkey(address)) return res.status(400).json({ error: "Invalid pool address" });
    if (!isPubkey(inputMint)) return res.status(400).json({ error: "Invalid input token" });
    if (!(Number(inputAmount) > 0)) return res.status(400).json({ error: "Enter a deposit amount" });
    if (!Number.isFinite(Number(lowerTick)) || !Number.isFinite(Number(upperTick)))
      return res.status(400).json({ error: "Missing tick range" });
    const built = await wp.buildOpenPosition({ owner, address, lowerTick, upperTick, inputMint, inputAmount, slippageBps, forWallet: true });
    res.json(built);
  } catch (e) {
    console.error("[whirlpool] open build failed:", e);
    res.status(502).json({ error: e.message || "Could not build the open-position transaction" });
  }
});

// GET /api/whirlpool/positions?owner=<addr> — the wallet's open CLKN positions.
router.get("/positions", async (req, res) => {
  try {
    if (!isPubkey(req.query.owner || "")) return res.status(400).json({ error: "Invalid wallet address" });
    res.json({ positions: await wp.listPositions(req.query.owner) });
  } catch (e) {
    console.error("[whirlpool] positions failed:", e);
    res.status(502).json({ error: e.message || "Could not load positions" });
  }
});

// POST /api/whirlpool/close — build UNSIGNED close-position transaction(s).
// Body: { owner, positionMint, slippageBps? } → { txs: [base64, ...] }
router.post("/close", async (req, res) => {
  try {
    const { owner, positionMint, slippageBps } = req.body || {};
    if (!isPubkey(owner)) return res.status(400).json({ error: "Connect a wallet first" });
    if (!isPubkey(positionMint)) return res.status(400).json({ error: "Invalid position" });
    res.json(await wp.buildClosePosition({ owner, positionMint, slippageBps, forWallet: true }));
  } catch (e) {
    console.error("[whirlpool] close build failed:", e);
    res.status(502).json({ error: e.message || "Could not build the close transaction" });
  }
});

// ── Autonomous vault admin (gated on PREMIUM_ACCESS_KEY) ─────────────────────
// GET /api/whirlpool/vault/status?key=… — operator wallet, float, config, position.
router.all("/vault/status", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.status(proj(req))); }
  catch (e) { res.status(500).json({ error: e.message || "status failed" }); }
});

// GET /api/whirlpool/vault/costs?key=… — PRIVATE operational-cost readout: tx
// fees the engine has paid moving its own positions (today + lifetime, SOL + USD).
// Gated like the rest of the vault admin (404 without the key); never public.
router.all("/vault/costs", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.costs(proj(req))); }
  catch (e) { res.status(500).json({ error: e.message || "costs failed" }); }
});

// GET /api/whirlpool/vault/dislocation?key=&project=… — how far each engine pool's
// on-chain tick sits from the true market (the deepest "main LP", e.g. Meteora), with
// a convergence verdict. The redeploy gate + a quick post-trade dislocation check.
router.all("/vault/dislocation", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.dislocation(proj(req))); }
  catch (e) { res.status(500).json({ error: e.message || "dislocation failed" }); }
});

// GET /api/whirlpool/vault/earnings?key=… — PRIVATE earnings readout: LP fees the
// engine has EARNED — pending (uncollected, real-time) + realized (collected on
// past rolls), valued in USD. Gated; never public. Pair with /costs for net P&L.
router.all("/vault/earnings", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.earnings(proj(req))); }
  catch (e) { res.status(500).json({ error: e.message || "earnings failed" }); }
});

// GET /api/whirlpool/vault/lp-vs-hodl?key=…[&project=][&reset=1] — READ-ONLY telemetry:
// total basket (positions + pending fees + float) valued now vs the baseline basket
// priced now. The gap = fees − IL − tx costs. First call seeds the baseline; reset=1
// re-baselines (do this right after any manual deposit/withdrawal or the number skews).
router.all("/vault/lp-vs-hodl", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.lpVsHodl({ projectId: proj(req), reset: req.query.reset === "1" })); }
  catch (e) { res.status(500).json({ error: e.message || "lp-vs-hodl failed" }); }
});

// GET /api/whirlpool/vault/tick?key=…[&run=1] — run one cycle. Without run=1 it's
// a DRY RUN (plans, signs nothing). With run=1 it may actually roll the position.
router.all("/vault/tick", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.tick({ dryRun: req.query.run !== "1", projectId: proj(req) })); }
  catch (e) { res.status(500).json({ error: e.message || "tick failed" }); }
});

// GET /api/whirlpool/vault/wall-tick?key=…[&run=1] — run one ask-wall cycle.
// DRY RUN unless run=1.
router.all("/vault/wall-tick", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.tickAskWall({ dryRun: req.query.run !== "1", projectId: proj(req) })); }
  catch (e) { res.status(500).json({ error: e.message || "wall tick failed" }); }
});

// GET /api/whirlpool/vault/sol-tick?key=…[&run=1] — run one CLKN/SOL cycle.
// DRY RUN unless run=1.
router.all("/vault/sol-tick", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.tickSol({ dryRun: req.query.run !== "1", projectId: proj(req) })); }
  catch (e) { res.status(500).json({ error: e.message || "sol tick failed" }); }
});

// GET /api/whirlpool/vault/btc-tick?key=…[&run=1] — run one CLKN/cbBTC cycle.
// DRY RUN unless run=1.
router.all("/vault/btc-tick", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.tickBtc({ dryRun: req.query.run !== "1", projectId: proj(req) })); }
  catch (e) { res.status(500).json({ error: e.message || "btc tick failed" }); }
});

// GET /api/whirlpool/vault/jup-tick?key=…[&run=1] — run one CLKN/JUP cycle.
// DRY RUN unless run=1.
router.all("/vault/jup-tick", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.tickJup({ dryRun: req.query.run !== "1", projectId: proj(req) })); }
  catch (e) { res.status(500).json({ error: e.message || "jup tick failed" }); }
});

// GET /api/whirlpool/vault/treasury-tick?key=…[&run=1] — run one dual-sleeve cycle
// (wide + tight, cbBTC/SOL). DRY RUN unless run=1. Needs dualSleeveEnabled on the project.
router.all("/vault/treasury-tick", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.tickTreasury({ dryRun: req.query.run !== "1", projectId: proj(req) })); }
  catch (e) { res.status(500).json({ error: e.message || "treasury tick failed" }); }
});

// GET /api/whirlpool/vault/rebalance?key=…[&run=1] — run one inventory rebalance
// (swap SOL→USDC toward target). DRY RUN unless run=1.
router.all("/vault/rebalance", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.rebalancePools({ dryRun: req.query.run !== "1", projectId: proj(req) })); }
  catch (e) { res.status(500).json({ error: e.message || "rebalance failed" }); }
});

// GET /api/whirlpool/vault/transfer?key=…&project=<from>&toProject=<to>&sym=SOL|USDC|CLKN&amount=<n|all>[&run=1]
// Moves funds between OUR OWN project operator wallets (allow-listed destinations only).
router.all("/vault/transfer", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.transferToProject({
      projectId: proj(req),
      toProjectId: String(req.query.toProject || ""),
      sym: String(req.query.sym || "SOL"),
      amountUi: req.query.amount === "all" ? "all" : Number(req.query.amount),
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "transfer failed" }); }
});

// GET /api/whirlpool/vault/swap?key=…&from=SOL&to=USDC&amount=315[&slippage=100][&run=1]
// Ad-hoc swap between SOL/USDC/CLKN via Jupiter. DRY RUN unless run=1.
router.all("/vault/swap", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.manualSwap({
      fromSym: String(req.query.from || "").toUpperCase(),
      toSym: String(req.query.to || "").toUpperCase(),
      amountUi: req.query.amount,
      slippageBps: Number(req.query.slippage) || 100,
      dryRun: req.query.run !== "1",
      projectId: proj(req),
    }));
  } catch (e) { res.status(500).json({ error: e.message || "swap failed" }); }
});

// GET /api/whirlpool/vault/sell-clip?key=…&project=cuna&usd=75[&run=1]
// Owner carve-out (2026-08-26): small code-capped project-token→USDC clip to rebuild
// quote-side depth in a downdraft. Allowlisted projects only; per-clip/per-day/cooldown/
// impact ceilings live in lib/whirlpool-vault.js and cannot be raised by request.
router.all("/vault/sell-clip", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.sellClip({
      usd: Number(req.query.usd),
      dryRun: req.query.run !== "1",
      projectId: proj(req),
    }));
  } catch (e) { res.status(500).json({ error: e.message || "sell-clip failed" }); }
});

// GET /api/whirlpool/vault/positions?key=&project=<id> — per-position depth (the same
// sanitized shape the /liquidity command uses: pair, role, $depth, amounts, in-range).
router.all("/vault/positions", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.publicPositions(proj(req))); }
  catch (e) { res.status(500).json({ error: e.message || "positions failed" }); }
});

// GET /api/whirlpool/vault/buyback?key=&project=<id>[&run=1] — flywheel buyback.
// DRY RUN unless run=1. Spends only USDC above floor+reserve; needs buybackEnabled.
router.all("/vault/buyback", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(await vault.buyback({ projectId: proj(req), dryRun: req.query.run !== "1" })); }
  catch (e) { res.status(500).json({ error: e.message || "buyback failed" }); }
});

// ── Client portal (wallet-auth; no admin key) ────────────────────────────────
// POST /vault/client/login  { wallet, signature(base64), ts } → { token, project }
router.post("/vault/client/login", (req, res) => {
  const { wallet, signature, ts } = req.body || {};
  if (!wallet || !signature || !ts) return res.status(400).json({ error: "wallet, signature, ts required" });
  if (!isPubkey(wallet)) return res.status(400).json({ error: "invalid wallet" });
  if (Math.abs(Date.now() - Number(ts)) > 5 * 60 * 1000) return res.status(400).json({ error: "stale timestamp — please retry" });
  if (!verifyWalletSig(clientMsg(wallet, ts), signature, wallet)) return res.status(401).json({ error: "signature did not verify" });
  const pid = projectOwnedBy(wallet);
  if (!pid) return res.status(403).json({ error: "this wallet isn't registered as a project owner" });
  const p = vault.listProjects()[pid];
  const token = issueClientToken(pid, wallet);
  if (!token) return res.status(503).json({ error: "operator portal unavailable — server admin key not configured" });
  res.json({ token, project: { id: pid, symbol: p.symbol, label: p.label }, expiresInSec: 12 * 3600 });
});
// The signing message the client must produce (handy for the frontend / debugging).
router.get("/vault/client/message", (req, res) => {
  const wallet = String(req.query.wallet || ""), ts = Date.now();
  if (!isPubkey(wallet)) return res.status(400).json({ error: "invalid wallet" });
  res.json({ ts, message: clientMsg(wallet, ts) });
});
// Authenticated, project-scoped (read + safe controls). Token in Authorization: Bearer.
// The pid check is repeated here on purpose: an undefined pid must never reach vault.*, whose
// withProject() maps a missing id to the brand "clkn" project (correct for the admin routes,
// fatal here). clientAuth already refuses one; this is the second lock on the same door.
const hasClientPid = (a) => !!(a && typeof a.pid === "string" && a.pid);
function clientRoute(handler) {
  return async (req, res) => {
    const a = clientAuth(req);
    if (!hasClientPid(a)) return res.status(401).json({ error: "not authenticated" });
    try { res.json(await handler(a.pid, req)); } catch (e) { res.status(500).json({ error: e.message || "error" }); }
  };
}
router.get("/vault/client/status", clientRoute((pid) => vault.status(pid)));
router.get("/vault/client/positions", clientRoute((pid) => vault.publicPositions(pid)));
router.get("/vault/client/costs", clientRoute((pid) => vault.costs(pid)));
router.get("/vault/client/earnings", clientRoute((pid) => vault.earnings(pid)));
router.post("/vault/client/pause", clientRoute((pid) => vault.pause(pid)));
router.post("/vault/client/resume", clientRoute((pid) => vault.resume(pid)));
// Strategy controls (owner self-serve). Mode switch is preview-first + reversible; it never
// touches reserves / fee tier / trading pair (same guarantees as the admin mode endpoint).
router.get("/vault/client/modes", clientRoute((pid) => vault.listModes(pid)));
router.post("/vault/client/mode", (req, res) => {
  const a = clientAuth(req);
  if (!hasClientPid(a)) return res.status(401).json({ error: "not authenticated" });
  const name = String((req.body && req.body.name) || req.query.name || "").toLowerCase();
  const tiltRaw = (req.body && req.body.tilt) || req.query.tilt;
  const tilt = tiltRaw ? String(tiltRaw).toLowerCase() : null;
  const run = (req.body && req.body.run) || req.query.run;
  if (!name) return res.status(400).json({ error: "name required (active|steady|foundation|custom)" });
  try {
    if (String(run) === "1") return res.json({ applied: true, ...vault.applyMode(name, tilt, a.pid) });
    return res.json({ applied: false, preview: vault.previewMode(name, tilt, a.pid) });
  } catch (e) { res.status(400).json({ error: e.message || "mode failed" }); }
});

// GET /api/whirlpool/vault/create-pool?key=&project=rose&quote=SOL&feeTier=0.05[&run=1]
// Onboarding: create a NEW Orca pool for the project's token at the live market price.
// DRY RUN unless run=1. Costs ~0.03 SOL (rent) from the project's operator wallet.
router.all("/vault/create-pool", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.createPool({
      projectId: proj(req),
      quoteSym: String(req.query.quote || "SOL").toUpperCase(),
      feeTierPct: Number(req.query.feeTier ?? req.query.fee ?? 0.05),
      // &price=<token USD> overrides the Jupiter price for the initial tick — Jupiter
      // serves a frozen price for tokens it hasn't verified (CUNA sat 31% stale after
      // a pump), and a pool created off-market is free money for arbs once LP'd.
      priceUsd: req.query.price != null ? Number(req.query.price) : undefined,
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "create-pool failed" }); }
});

// GET /api/whirlpool/vault/recoup-baseline?key=&project=…[&arm=1|&disarm=1][&set=<ui amount>]
// Recoup carve-out (owner, 2026-08-31): arm lets the engine sell project-token
// inventory it ABSORBED above the recorded baseline (default: current balance at arm
// time). The bag below the baseline stays unsellable. GET with no flags inspects.
router.all("/vault/recoup-baseline", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.recoupBaseline({
      projectId: proj(req),
      arm: req.query.arm === "1",
      disarm: req.query.disarm === "1",
      set: req.query.set != null ? Number(req.query.set) : undefined,
    }));
  } catch (e) { res.status(500).json({ error: e.message || "recoup-baseline failed" }); }
});

// GET /api/whirlpool/vault/reprice-pool?key=&project=rose&quote=USDC&feeTier=0.01&price=<usd>[&run=1]
// Stale-pool recovery: walk an EMPTY pool's tick to the live market with price-limited
// dust swaps (zero liquidity = nothing fills; each step costs a tx fee). Refuses pools
// holding any active liquidity. &price= is REQUIRED (Jupiter freezes unverified tokens).
// DRY RUN unless run=1.
router.all("/vault/reprice-pool", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.repricePool({
      projectId: proj(req),
      quoteSym: String(req.query.quote || "USDC").toUpperCase(),
      feeTierPct: Number(req.query.feeTier ?? req.query.fee ?? 0.01),
      priceUsd: req.query.price != null ? Number(req.query.price) : undefined,
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "reprice failed" }); }
});

// GET /api/whirlpool/vault/close-position?key=&project=&mint=…[&run=1]
// Close a specific position (orphan cleanup / wind-down). DRY unless run=1.
router.all("/vault/close-position", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  const mint = String(req.query.mint || "");
  if (!mint) return res.status(400).json({ error: "mint required" });
  if (req.query.run !== "1") return res.json({ action: "would-close", mint, note: "add &run=1 to execute" });
  try { res.json(await vault.closePosition({ projectId: proj(req), mint })); }
  catch (e) { res.status(500).json({ error: e.message || "close failed" }); }
});

// /api/whirlpool/vault/pair-pool?project=treasury&pair=CUNA/MCM&feeTier=1&price=<CUNA in MCM>
//   [&down=90&up=900][&maxToken=][&maxQuote=][&add=1][&upOnly=1][&fundSol=1][&run=1]
// &upOnly=1 opens a token-only tranche from just above spot to the main position's top tick.
// Create (if needed) an Orca pool between two ALLOWLISTED tokens (lib/whirlpool-vault.js
// PAIR_POOLS) and open ONE wide position with as much of both as the wallet holds. A GET is
// always a dry run; &run=1 is POST-only (admin routes that act are POST-only).
router.all("/vault/pair-pool", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  if (req.query.run === "1" && req.method !== "POST") return res.status(405).json({ error: "run=1 is POST-only" });
  try {
    res.json(await vault.pairPool({
      projectId: projExplicit(req),
      pair: String(req.query.pair || ""),
      feeTierPct: req.query.feeTier != null ? Number(req.query.feeTier) : undefined,   // pinned per pair; a different value is refused
      priceInQuote: req.query.price != null ? Number(req.query.price) : undefined,
      downPct: req.query.down != null ? Number(req.query.down) : 90,
      upPct: req.query.up != null ? Number(req.query.up) : 900,
      maxToken: req.query.maxToken != null ? Number(req.query.maxToken) : undefined,
      maxQuote: req.query.maxQuote != null ? Number(req.query.maxQuote) : undefined,
      add: req.query.add === "1",
      upOnly: req.query.upOnly === "1",
      fundSol: req.query.fundSol === "1",
      dryRun: !(req.query.run === "1" && req.method === "POST"),
    }));
  } catch (e) { res.status(500).json({ error: e.message || "pair-pool failed" }); }
});

// GET /api/whirlpool/vault/open-anchor?key=&project=&quote=USDC|SOL|JUP|CLKN&usd=10&down=85&up=400[&run=1]
// Open a tiny, ultra-wide, NEVER-auto-closed "anchor" position that keeps the pool
// continuously quotable so pulling the tight positions doesn't leave it empty/stale —
// on redeploy the price is already live + in-range (no settle/recenter front-end work).
// Pinned + excluded from autonomous adoption. DRY RUN unless run=1.
router.all("/vault/open-anchor", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.openAnchor({
      projectId: proj(req),
      quoteSym: String(req.query.quote || "").toUpperCase(),
      usd: req.query.usd != null ? Number(req.query.usd) : 10,
      downPct: req.query.down != null ? Number(req.query.down) : 85,
      upPct: req.query.up != null ? Number(req.query.up) : 400,
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "open-anchor failed" }); }
});

// GET /api/whirlpool/vault/open-wall?key=&project=&quote=USDC&usd=500&lower=<clknPrice>&upper=<clknPrice>[&run=1]
// Open a single-sided CLKN SELL-WALL at a custom band ABOVE spot (laddered take-profit that
// also cushions price impact on big buys). Deposits CLKN only; sells into a run-up. Pinned +
// excluded from autonomous adoption. DRY RUN unless run=1.
router.all("/vault/open-wall", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.openWall({
      projectId: proj(req),
      quoteSym: String(req.query.quote || "USDC").toUpperCase(),
      usd: req.query.usd != null ? Number(req.query.usd) : 500,
      lowerPriceClkn: Number(req.query.lower),
      upperPriceClkn: Number(req.query.upper),
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "open-wall failed" }); }
});

// GET /api/whirlpool/vault/add-liquidity?key=&project=&mint=&from=SOL&amount=…[&run=1]
// Top up an EXISTING position (no close/reopen) — deposit `amount` of `from` into its
// range; the SDK pulls the matching other side. DRY RUN unless run=1.
router.all("/vault/add-liquidity", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.addLiquidity({
      projectId: proj(req),
      mint: String(req.query.mint || ""),
      fromSym: String(req.query.from || "").toUpperCase(),
      amountUi: req.query.amount,
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "add-liquidity failed" }); }
});

// GET /api/whirlpool/vault/remove-liquidity?key=&project=&mint=&pct=0.5[&run=1]
// Withdraw pct (0..1) of a position's liquidity back to the wallet (no close). DRY unless run=1.
router.all("/vault/remove-liquidity", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.removeLiquidity({
      projectId: proj(req),
      mint: String(req.query.mint || ""),
      pct: req.query.pct,
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "remove-liquidity failed" }); }
});

// GET /api/whirlpool/vault/concentration?key=&project=&mode=wide|tight|mega[&run=1]
// Switch the treasury's concentration mode on command. DRY RUN unless run=1 (shows the plan).
router.all("/vault/concentration", async (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(await vault.concentrate({
      projectId: proj(req),
      mode: String(req.query.mode || "").toLowerCase(),
      dryRun: req.query.run !== "1",
    }));
  } catch (e) { res.status(500).json({ error: e.message || "concentration switch failed" }); }
});

// GET /api/whirlpool/vault/alerts-to-main?key=…&hours=24 — temporarily route ALL
// engine alerts to the main community chat (transparency/test window). hours=0 cancels.
router.all("/vault/alerts-to-main", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(vault.routeAlertsToMain(req.query.hours != null ? req.query.hours : 24)); }
  catch (e) { res.status(500).json({ error: e.message || "failed" }); }
});

// POST /api/whirlpool/vault/pause?key=&project=… and /resume — kill switch.
// project= is REQUIRED here (no silent default): the live CLKN engine runs under the
// "treasury" project, so a pause that defaulted to "clkn" would leave the real vault
// running while returning {paused:true} — the exact STOP-hit-the-wrong-tenant incident.
router.post("/vault/pause", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  const p = projExplicit(req);
  if (!p) return res.status(400).json({ error: "Specify ?project= explicitly (e.g. project=treasury or project=clkn) — refusing to pause an unspecified project so STOP can't hit the wrong one." });
  res.json(vault.pause(p));
});
// One-armed-engine-per-wallet — checked on RESUME too (Codex review on #444: cheap to add here,
// and resuming a paused sibling is exactly the move that would silently break the invariant the
// cuna/dnc/rose arm routes enforce). Kept self-contained (reads the same kv arm keys + hard-kill envs the arm
// routes use, and compares operator PUBKEYS via vault.operatorPubkey — not env-var names, so two
// different env vars that happened to hold the same secret would still be caught) rather than
// reaching into server.js, which whirlpool-mm.js is required BY and can't require back.
const WALLET_SHARED_ARM_KEYS = {
  cuna: ["cunaEngineArmed", "CUNA_ENGINE_OFF"], dnc: ["dncEngineArmed", "DNC_ENGINE_OFF"],
  rose: ["roseEngineArmed", "ROSE_ENGINE_OFF"],
};
function walletSharedEngineArmed(id) {
  const cfg = WALLET_SHARED_ARM_KEYS[id];
  if (!cfg) return false;
  if (process.env[cfg[1]] === "1") return false;   // hard kill beats the kv flag
  try { return require("./lib/kvstore").get(cfg[0], null) === true; } catch { return false; }
}
router.post("/vault/resume", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  const p = projExplicit(req);
  if (!p) return res.status(400).json({ error: "Specify ?project= explicitly (e.g. project=treasury or project=clkn) — refusing to resume an unspecified project." });
  if (WALLET_SHARED_ARM_KEYS[p]) {
    const myPubkey = vault.operatorPubkey(p);
    if (myPubkey) {
      for (const otherId of Object.keys(WALLET_SHARED_ARM_KEYS)) {
        if (otherId === p) continue;
        if (vault.operatorPubkey(otherId) === myPubkey && walletSharedEngineArmed(otherId)) {
          return res.status(409).json({ ok: false, error: "wallet_conflict", detail: `${otherId}-engine is armed on the same operator wallet — resuming ${p} would break the one-armed-engine-per-wallet rule; disarm ${otherId} first` });
        }
      }
    }
  }
  res.json(vault.resume(p));
});

// GET /api/whirlpool/vault/mode?key=… — list available modes + tilts + the current
// active mode. Non-destructive read.
router.get("/vault/mode", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json(vault.listModes(proj(req))); }
  catch (e) { res.status(500).json({ error: e.message || "mode list failed" }); }
});

// POST /api/whirlpool/vault/mode?key=&name=steady[&tilt=distribution][&run=1]
// DRY RUN by default — returns the exact config diff WITHOUT applying. With run=1 it
// applies the preset (snapshotting the prior config so name=custom can restore it).
// name=custom restores that snapshot. Reserves / fee tier / pair are never touched.
router.post("/vault/mode", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  const name = String(req.query.name || (req.body && req.body.name) || "").toLowerCase();
  const tiltRaw = req.query.tilt || (req.body && req.body.tilt);
  const tilt = tiltRaw ? String(tiltRaw).toLowerCase() : null;
  if (!name) return res.status(400).json({ error: "name required (active|steady|foundation|custom)" });
  try {
    if (req.query.run === "1") return res.json({ applied: true, ...vault.applyMode(name, tilt, proj(req)) });
    return res.json({ applied: false, preview: vault.previewMode(name, tilt, proj(req)) });
  } catch (e) { res.status(400).json({ error: e.message || "mode failed" }); }
});

// GET /api/whirlpool/vault/projects?key=… — list registered projects (multi-tenant).
// "clkn" is the built-in default (legacy keys + MM_OPERATOR_SECRET); others are added.
router.get("/vault/projects", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    const projects = vault.listProjects();
    // Annotate each with whether its operator key is loaded (never expose the key).
    const out = {};
    for (const [id, p] of Object.entries(projects)) out[id] = { ...p, operatorLoaded: !!vault.operatorPubkey(id), operator: vault.operatorPubkey(id) };
    res.json({ projects: out });
  } catch (e) { res.status(500).json({ error: e.message || "projects failed" }); }
});

// POST /api/whirlpool/vault/projects?key=… — register/update a project (body: {id,
// label, tokenMint, quoteMints?, operatorEnv?, active?}). The operator SECRET lives
// in the named env var (operatorEnv), never in this request or the registry.
router.post("/vault/projects", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json({ project: vault.registerProject(req.body || {}) }); }
  catch (e) { res.status(400).json({ error: e.message || "register failed" }); }
});

// DELETE /api/whirlpool/vault/projects/:id?key=… — remove a project (not "clkn").
router.delete("/vault/projects/:id", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try { res.json({ removed: vault.removeProject(req.params.id) }); }
  catch (e) { res.status(400).json({ error: e.message || "remove failed" }); }
});

// POST /api/whirlpool/vault/config?key=… — patch config (body = partial config).
router.post("/vault/config", (req, res) => {
  if (!adminOK(req)) return res.status(404).json({ error: "Not found" });
  try {
    const projectId = proj(req);
    const body = { ...(req.body || {}) };
    const durable = req.query.durable === "1" || body._durable === true;
    delete body._durable;
    const config = vault.setConfig(body, projectId);
    // DURABLE overrides (owner retro, 2026-08-28): a plain config write is live-until-next-deploy —
    // the boot ratchet re-asserts its table and silently reverts it, which cost us twice (the lean
    // caps, the rebuy thresholds). &durable=1 stores the CLAMPED values the patch actually produced
    // into the ratchet's kv override table; the ratchet merges overrides over its code defaults, so
    // the change survives every deploy until explicitly cleared (write null to drop a key).
    let overrides;
    if (durable) {
      const kvs = require("./lib/kvstore");
      const key = `ratchetOverrides:${projectId}`;
      overrides = kvs.get(key, {}) || {};
      for (const k of Object.keys(body)) {
        if (body[k] === null) delete overrides[k];
        else overrides[k] = config[k];   // store what setConfig actually kept, post-clamp
      }
      kvs.set(key, overrides);
    }
    res.json({ config, ...(durable ? { durable: true, ratchetOverrides: overrides } : {}) });
  }
  catch (e) { res.status(400).json({ error: e.message || "config failed" }); }
});

module.exports = { router, vault };
