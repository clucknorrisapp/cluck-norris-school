"use strict";
// What /api/burn-receipt accepts as a BURN, and how the burnReceipts store is trimmed.
//
// ⚠️ Security scan 2026-12-22, P0-001 (verified P1). The route used to take the wallet's balance
// DROP as the burned amount: any swap, sale or plain transfer passed, and because `wallet` is a
// request field, anyone could name any signer of any public transaction. The result was posted to
// the brand X account and the community Telegram as "burned forever … verified on-chain". So:
//  • a burn is a parsed spl-token `burn` / `burnChecked` (Token program or Token-2022, top-level
//    OR inner), of THIS mint, from a token account the wallet owns, authorised by the wallet
//    (or by a multisig owner the wallet is one of the signers of);
//  • the burned amount is the SUM OF THOSE INSTRUCTIONS, never the balance delta;
//  • and the owner's balance may not fall by MORE than it burned — an outflow the burns do not
//    explain (a sale or a transfer riding beside a dust burn) is refused outright, rather than
//    quietly receipting the dust part.
// Pure: no RPC, no kv. scripts/sec-burn-receipt-test.cjs pins it, including a real daily CUNA
// burn transaction (the loopback announce in cunaBurnTick must keep passing).

const TOKEN_PROGRAMS = new Set([
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",   // SPL Token
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",   // Token-2022
]);

function accountKeysOf(tx) {
  const keys = tx && tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys;
  if (!Array.isArray(keys)) return [];
  return keys.map((k) => (typeof k === "string" ? k : (k && k.pubkey) || null));
}
// jsonParsed marks signers on each account key; a legacy string-only key list carries no flag, so
// it yields no signers and the route refuses — never assumes.
function signersOf(tx) {
  const keys = tx && tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys;
  if (!Array.isArray(keys)) return [];
  return keys.filter((k) => k && typeof k === "object" && k.signer === true).map((k) => k.pubkey);
}
function allParsedInstructions(tx) {
  const out = [];
  const top = tx && tx.transaction && tx.transaction.message && tx.transaction.message.instructions;
  if (Array.isArray(top)) out.push(...top);
  const inner = tx && tx.meta && tx.meta.innerInstructions;
  if (Array.isArray(inner)) for (const g of inner) if (g && Array.isArray(g.instructions)) out.push(...g.instructions);
  return out;
}
function big(v) {
  try { const s = String(v); if (!/^\d+$/.test(s)) return null; return BigInt(s); } catch (_) { return null; }
}

// accountIndex -> { mint, owner, pre, post, decimals } from the transaction's token balances.
function tokenRows(tx) {
  const rows = new Map();
  const meta = (tx && tx.meta) || {};
  const take = (list, field) => {
    for (const b of Array.isArray(list) ? list : []) {
      if (!b || !Number.isInteger(b.accountIndex)) continue;
      const r = rows.get(b.accountIndex) || { mint: b.mint, owner: b.owner, pre: 0n, post: 0n, decimals: null };
      const amt = big(b.uiTokenAmount && b.uiTokenAmount.amount);
      if (amt !== null) r[field] = amt;
      if (!r.mint) r.mint = b.mint;
      if (!r.owner) r.owner = b.owner;
      const d = Number(b.uiTokenAmount && b.uiTokenAmount.decimals);
      if (r.decimals === null && Number.isInteger(d) && d >= 0) r.decimals = d;
      rows.set(b.accountIndex, r);
    }
  };
  take(meta.preTokenBalances, "pre");
  take(meta.postTokenBalances, "post");
  return rows;
}

// verifyBurnTx(tx, { mint, wallet }) -> { ok:true, burnedRaw (BigInt), decimals, burns }
//                                     | { ok:false, why }
//   why: "not_found" | "failed" | "not_signer" | "no_burn" | "unexplained_outflow"
function verifyBurnTx(tx, { mint, wallet } = {}) {
  if (!tx) return { ok: false, why: "not_found" };
  if (tx.meta && tx.meta.err) return { ok: false, why: "failed" };
  mint = String(mint || ""); wallet = String(wallet || "");
  if (!mint || !wallet) return { ok: false, why: "no_burn" };
  if (!signersOf(tx).includes(wallet)) return { ok: false, why: "not_signer" };

  const keys = accountKeysOf(tx);
  const rows = tokenRows(tx);
  let burnedRaw = 0n, decimals = null, burns = 0;
  const burnedByOwner = new Map();
  for (const ix of allParsedInstructions(tx)) {
    const parsed = ix && ix.parsed;
    if (!parsed || typeof parsed !== "object") continue;
    if (parsed.type !== "burn" && parsed.type !== "burnChecked") continue;
    if (!TOKEN_PROGRAMS.has(ix.programId)) continue;
    const info = parsed.info || {};
    if (info.mint !== mint) continue;
    const row = rows.get(keys.indexOf(info.account));
    if (!row || row.mint !== mint || !row.owner) continue;
    // Who may burn for the wallet: the wallet itself as the account's owner, or a multisig that
    // owns the account with the wallet among the signers the chain checked. A delegate burning
    // someone else's tokens is not "this wallet burned".
    const byOwner = info.authority === wallet && row.owner === wallet;
    const byMultisig = !!info.multisigAuthority && info.multisigAuthority === row.owner
      && Array.isArray(info.signers) && info.signers.includes(wallet);
    if (!byOwner && !byMultisig) continue;
    const amt = big(parsed.type === "burnChecked" ? info.tokenAmount && info.tokenAmount.amount : info.amount);
    if (amt === null || amt <= 0n) continue;
    burnedRaw += amt; burns++;
    burnedByOwner.set(row.owner, (burnedByOwner.get(row.owner) || 0n) + amt);
    if (decimals === null) {
      const d = row.decimals !== null ? row.decimals : Number(info.tokenAmount && info.tokenAmount.decimals);
      if (Number.isInteger(d) && d >= 0) decimals = d;
    }
  }
  if (burnedRaw <= 0n) return { ok: false, why: "no_burn" };
  // Every owner that burned: its balance of this mint may fall by no more than it burned. A rise
  // (it also received some) is fine — the receipt states the burn instructions, not the net.
  for (const [owner, burned] of burnedByOwner) {
    let fell = 0n;
    for (const r of rows.values()) if (r.owner === owner && r.mint === mint) fell += r.pre - r.post;
    if (fell > burned) return { ok: false, why: "unexplained_outflow" };
  }
  return { ok: true, burnedRaw, decimals: decimals === null ? 0 : decimals, burns };
}

// Trim the burnReceipts store to `cap` entries WITHOUT letting cheap junk push out real receipts.
// It used to keep the newest `cap` by block time, so 5,000 one-unit burns of a self-minted token
// (a few cents of fees) would evict every real receipt — the house's own burns included.
// tierOf(receipt) -> 0 (protected: the house's own burner wallets — unforgeable, a burn needs
// their key), 1 (valued: priced at or above the keep threshold), 2 (everything else). Eviction
// takes tier 2 oldest first, then tier 1, then tier 0. Mutates `store`; returns the evicted sigs.
function pruneBurnReceipts(store, { cap, tierOf }) {
  const keys = Object.keys(store || {});
  if (!(cap >= 0) || keys.length <= cap) return [];
  const tier = (k) => { try { const t = Number(tierOf(store[k])); return Number.isFinite(t) ? t : 2; } catch (_) { return 2; } };
  const ranked = keys.map((k) => ({ k, t: tier(k), at: Number((store[k] && store[k].at) || 0) }))
    .sort((a, b) => (a.t - b.t) || (b.at - a.at));
  const evicted = ranked.slice(cap).map((x) => x.k);
  for (const k of evicted) delete store[k];
  return evicted;
}

module.exports = { verifyBurnTx, pruneBurnReceipts, TOKEN_PROGRAMS };
