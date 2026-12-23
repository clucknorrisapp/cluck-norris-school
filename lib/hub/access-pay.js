"use strict";
// Platform access — the payment leg, pure. A project pays its month in SOL or in CLKN "priced
// at the moment they pay": we issue a QUOTE (the CLKN amount computed from the live CLKN/SOL
// price right then, good for QUOTE_TTL_MIN minutes), the project pays, and the payment is
// verified against THAT quote — amount and block time — never against today's price. A SOL
// payment needs no price and is checked against the schedule at its block time.
//
// This module never touches the chain or the kv: `parsePayment` reads a jsonParsed
// getTransaction result, `verifyPayment` compares it to a quote. The route owns the reads and
// the durable writes (registry access block + the signature store).
const access = require("./access");

const QUOTE_TTL_MIN = 30;
// A payment may land a little before the quote's clock (RPC clock skew) or after its TTL ran
// out while the wallet was confirming; both windows are short and one-sided on purpose.
const QUOTE_EARLY_MS = 2 * 60e3;
const QUOTE_LATE_MS = 10 * 60e3;

function newQuoteId() { return "q_" + require("crypto").randomBytes(6).toString("hex"); }

// A quote for one month of `tier` at `atMs`, priced in SOL and, when a price is known, in CLKN.
function makeQuote({ tier, atMs, solPerClkn, clknDecimals, nowId = newQuoteId }) {
  const t = access.assertTier(tier);
  if (t === "comped") throw new Error("a comped project has nothing to pay");
  const lamports = access.priceLamports(t, atMs);
  const q = { id: nowId(), tier: t, atMs: Number(atMs), expiresMs: Number(atMs) + QUOTE_TTL_MIN * 60e3, lamports, clknRaw: null, solPerClkn: null, clknDecimals: Number(clknDecimals) };
  if (Number.isFinite(solPerClkn) && solPerClkn > 0) {
    q.solPerClkn = solPerClkn;
    q.clknRaw = access.clknRawFor(lamports, solPerClkn, Number(clknDecimals)).toString();
  }
  return q;
}

// Read a jsonParsed transaction: what did `payTo.sol` gain in lamports, what did `payTo.clkn`'s
// token account for `clknMint` gain in raw units, who paid (fee payer), when. A transaction that
// moved both is reported as both; the verifier picks the leg that covers the quote.
// A transaction the node does not return yet (getTx reads at `finalized`, ~13 s behind a fresh send)
// is NOT a refusal: it is "not visible yet", retryable, nothing consumed. Only meta.err — the chain's
// own record that the transaction failed — is definitive (review round 3, R3-MONEY-3: the pay page's
// first check right after sendTransaction answered "tx not found or failed", retry:false).
function parsePayment(tx, { payTo, clknMint }) {
  if (!tx) return { ok: false, error: "not_visible_yet", retry: true };
  if (tx.meta && tx.meta.err) return { ok: false, error: "failed_on_chain" };
  const keys = (((tx.transaction || {}).message || {}).accountKeys || []).map((k) => (typeof k === "string" ? k : k && k.pubkey));
  const meta = tx.meta || {};
  const out = { ok: true, payer: keys[0] || null, blockTimeMs: tx.blockTime ? Number(tx.blockTime) * 1000 : 0, lamports: 0, clknRaw: 0n };
  const si = keys.indexOf(payTo.sol);
  if (si >= 0) out.lamports = Math.max(0, Number((meta.postBalances || [])[si] || 0) - Number((meta.preBalances || [])[si] || 0));
  const sum = (rows) => (rows || []).filter((r) => r && r.mint === clknMint && r.owner === payTo.clkn).reduce((t, r) => t + BigInt((r.uiTokenAmount && r.uiTokenAmount.amount) || "0"), 0n);
  const post = sum(meta.postTokenBalances), pre = sum(meta.preTokenBalances);
  out.clknRaw = post > pre ? post - pre : 0n;
  if (out.lamports === 0 && out.clknRaw === 0n) return { ok: false, error: "payment not addressed to the platform wallet", payer: out.payer, blockTimeMs: out.blockTimeMs };
  return out;
}

// Compare a parsed payment to the quote it was made against.
//   - no block time yet            → retry (nothing to consume)
//   - landed outside the quote's window → refused: a stale quote must not price a later payment
//   - SOL leg covers the lamports  → ok kind sol
//   - CLKN leg covers the quoted raw (2% slack) → ok kind clkn
//   - otherwise short
function verifyPayment({ quote, payment, slackPct = 2 }) {
  if (!payment || !payment.ok) return { ok: false, reason: payment && payment.error || "unreadable", ...(payment && payment.retry ? { retry: true } : {}) };
  if (!payment.blockTimeMs) return { ok: false, reason: "not_final_yet", retry: true };
  if (!quote || !quote.id) return { ok: false, reason: "no_quote" };
  if (!inQuoteWindow(quote, payment.blockTimeMs)) {
    return { ok: false, reason: "outside_quote_window", quotedAtMs: quote.atMs, expiresMs: quote.expiresMs, blockTimeMs: payment.blockTimeMs };
  }
  const slack = Math.max(0, Math.min(10, Number(slackPct) || 0));
  if (payment.lamports > 0) {
    const min = Math.ceil(quote.lamports * (100 - slack) / 100);
    if (payment.lamports >= min) return { ok: true, kind: "sol", lamports: payment.lamports, payer: payment.payer, blockTimeMs: payment.blockTimeMs };
  }
  if (payment.clknRaw > 0n && quote.clknRaw) {
    const need = BigInt(quote.clknRaw);
    const min = (need * BigInt(100 - slack) + 99n) / 100n;
    if (payment.clknRaw >= min) return { ok: true, kind: "clkn", clknRaw: payment.clknRaw.toString(), payer: payment.payer, blockTimeMs: payment.blockTimeMs };
  }
  return { ok: false, reason: "short", lamports: payment.lamports, clknRaw: payment.clknRaw.toString(), needLamports: quote.lamports, needClknRaw: quote.clknRaw };
}

// Whether a payment that landed at `blockTimeMs` falls inside a quote's window.
function inQuoteWindow(quote, blockTimeMs) {
  const t = Number(blockTimeMs);
  return !!quote && Number.isFinite(t) && t >= Number(quote.atMs) - QUOTE_EARLY_MS && t <= Number(quote.expiresMs) + QUOTE_LATE_MS;
}

// Which quote of ONE project's book a landed payment is checked against (review round 3,
// R3-MONEY-2). The pay page posts the quote it holds NOW, and every load issues a fresh one: a hand
// payment made against the quote shown before a reload (a phone discarding the tab while the wallet
// app sends) was checked against the newer quote, refused as outside its window, and the operator
// was told to request a new quote — which can never cover an earlier payment. So: the posted quote
// when its window holds the payment's block time; otherwise any quote in the same project's book
// whose window does, the latest first, preferring one the payment covers. This never widens what is
// accepted — every candidate is a quote this project issued, the payment must land inside that
// quote's own window, and anyone may GET a quote — and it never reaches another project's book (the
// caller passes one project's). The SOL price is the schedule at the quote's time either way.
function quoteForPayment(book, posted, payment) {
  if (!payment || !payment.ok || !payment.blockTimeMs || inQuoteWindow(posted, payment.blockTimeMs)) return posted;
  const fits = Object.values(book || {}).filter((q) => q && q.id && inQuoteWindow(q, payment.blockTimeMs))
    .sort((a, b) => Number(b.atMs || 0) - Number(a.atMs || 0));
  if (!fits.length) return posted;
  return fits.find((q) => verifyPayment({ quote: q, payment }).ok) || fits[0];
}

// The JSON-RPC reply of the access/settlement getTransaction read → the transaction, or null when
// the node does not have it (yet). An error body — a 429 or a -32xxx from the last failover
// endpoint — or anything that is not a JSON-RPC reply THROWS, so the caller answers "could not read
// the chain, try again" instead of a definitive "not found" (review round 3, R3-MONEY-3).
function txFromRpcReply(r) {
  if (!r || typeof r !== "object") throw new Error("the chain read returned no JSON-RPC reply");
  if (r.error) {
    const e = r.error;
    throw new Error("the chain read failed: " + (typeof e === "object" ? `${e.code != null ? e.code + " " : ""}${e.message || "error"}` : String(e)).slice(0, 200));
  }
  if (!Object.prototype.hasOwnProperty.call(r, "result")) throw new Error("the chain read returned no result");
  return r.result || null;
}

// Keep the quote book small: drop quotes older than a day.
function pruneQuotes(book, nowMs) {
  const out = {};
  for (const [id, q] of Object.entries(book || {})) if (q && q.expiresMs + 24 * 3600e3 > nowMs) out[id] = q;
  return out;
}

// Inside that one-day ceiling, which quotes the book still holds when a new quote is issued. A
// quote is needed while a payment against it can still verify — its TTL plus the late grace
// (Codex 2026-09-17, finding 4) — AND, after that, once a verification has been attempted against
// it (review 2026-12-22 round 2, R2-MONEY-2): a payment that landed in time but could not be
// verified yet (the chain read failed, or the access route was blocked) is retried by the pay page
// with the SAME quote after a reload, and pruning the quote on that reload stranded the payment and
// told the operator to pay again. Keeping a quote never widens what it accepts: verifyPayment
// checks the payment's BLOCK time against the quote's own window, whenever it runs.
// Review round 3 (R3-MONEY-2 / R3-MONEY-5): dropping every quote outside that set when a new quote
// was issued still stranded a HAND payment — one made against the quote shown before a reload and
// submitted more than 40 minutes after that quote was issued, with no verification attempted in
// between. So the book now keeps every quote inside pruneQuotes' one-day ceiling, and quoteKept only
// orders what the per-project cap evicts first (capQuotes).
function quoteKept(q, nowMs) {
  if (!q) return false;
  if (Number(q.expiresMs || 0) + QUOTE_LATE_MS >= nowMs) return true;
  return Number(q.verifyAttemptMs || 0) > 0;
}

// Bound a project's book to `max` quotes (only reached under abuse — the GET is rate-limited). The
// eviction order protects what a landed payment may still need: first the quotes nobody tried to
// redeem whose window has passed, then the unattempted ones still in their window, and quotes a
// verification was attempted against last — oldest first within each (R3-MONEY-5: the cap used to
// sort by age alone, so a flood of GETs evicted a paid-but-unverified quote).
function capQuotes(book, max, nowMs) {
  const ids = Object.keys(book || {});
  const over = ids.length - Math.max(0, Number(max) || 0);
  if (over <= 0) return book;
  const rank = (q) => (Number(q && q.verifyAttemptMs || 0) > 0 ? 2 : quoteKept(q, nowMs) ? 1 : 0);
  ids.sort((a, b) => (rank(book[a]) - rank(book[b])) || (Number(book[a] && book[a].atMs || 0) - Number(book[b] && book[b].atMs || 0)))
    .slice(0, over).forEach((k) => { delete book[k]; });
  return book;
}

module.exports = { QUOTE_TTL_MIN, QUOTE_EARLY_MS, QUOTE_LATE_MS, makeQuote, parsePayment, verifyPayment, inQuoteWindow, quoteForPayment, txFromRpcReply, pruneQuotes, quoteKept, capQuotes };
