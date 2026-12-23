// ── Cluck Norris shared airdrop engine ───────────────────────────────────────
// ONE implementation of the batch-transfer machinery, shared by /airdrop and the
// Buy Special tool so prize sending lives in the same audited code path as the
// standalone airdropper. Buy Special used to hand its payout list to /airdrop
// through client storage, which kept failing inside Phantom's in-app browser;
// it now sends directly and there is no hand-off to break.
//
// Exposes two globals:
//   splToken      — the minimal SPL/ATA/memo instruction shim (unchanged)
//   CluckAirdrop  — batching + tx building + the send driver
//
// Requires /vendor/solana-web3.iife.min.js to be loaded first.
(function (global) {
"use strict";

// SPL Token program IDs and helpers (minimal implementation)
// Using Helius RPC for ATA derivation instead of full SPL library
const TOKEN_CLASSIC = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const KNOWN_TOKEN_PROGRAMS = new Set([TOKEN_CLASSIC, TOKEN_2022]);

// Defense in depth (adversarial review on PR #443): the token program id decides which real
// on-chain program interprets an instruction's account list. A caller passing anything other than
// the two real token programs would still build a well-formed TransactionInstruction — nothing
// about the shape would look wrong — for whatever program that id actually names. Refuse before a
// wallet is ever asked to sign, on the money-moving builders (burn, close, withdraw-excess),
// rather than trust every call site to always pass one of the two real ones.
function assertKnownTokenProgram(tokenProgram) {
  const p = tokenProgram || TOKEN_CLASSIC;
  if (!KNOWN_TOKEN_PROGRAMS.has(p)) throw new Error('Refusing an unknown token program: ' + p);
  return p;
}

const splToken = {
  // The token program is a SEED of the ATA PDA, so a Token-2022 mint derives a
  // DIFFERENT ATA than a classic mint. tokenProgram defaults to classic, so every
  // existing (classic) call site is byte-for-byte unchanged.
  getAssociatedTokenAddressSync(mint, owner, tokenProgram) {
    const { PublicKey } = solanaWeb3;
    const [address] = PublicKey.findProgramAddressSync(
      [
        owner.toBuffer(),
        new PublicKey(tokenProgram || TOKEN_CLASSIC).toBuffer(),
        mint.toBuffer(),
      ],
      new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
    );
    return address;
  },

  // CreateIdempotent (ATA program ix #1) — identical to Create but a NO-OP if the
  // account already exists, instead of failing the whole batch. Guards the race
  // where a recipient's ATA appears between our pre-flight check and the send.
  createAssociatedTokenAccountIdempotentInstruction(payer, ata, owner, mint, tokenProgram) {
    const { PublicKey, TransactionInstruction } = solanaWeb3;
    const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
    const TOKEN_PROGRAM = new PublicKey(tokenProgram || TOKEN_CLASSIC);
    const SYSVAR_RENT = new PublicKey('SysvarRent111111111111111111111111111111111');
    return new TransactionInstruction({
      keys: [
        { pubkey: payer, isSigner: true, isWritable: true },
        { pubkey: ata, isSigner: false, isWritable: true },
        { pubkey: owner, isSigner: false, isWritable: false },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: new PublicKey('11111111111111111111111111111111'), isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_RENT, isSigner: false, isWritable: false },
      ],
      programId: ATA_PROGRAM,
      data: new Uint8Array([1]),   // 1 = CreateIdempotent
    });
  },

  // TransferChecked (token program ix #12) — carries the mint + decimals so a wallet
  // simulator (Phantom Lighthouse / Blockaid) can verify EXACTLY what's moving ("X CLKN")
  // rather than inferring it, which makes the tx far less likely to be scored suspicious.
  createTransferCheckedInstruction(source, mint, dest, owner, amount, decimals, tokenProgram) {
    const { PublicKey, TransactionInstruction } = solanaWeb3;
    const TOKEN_PROGRAM = new PublicKey(tokenProgram || TOKEN_CLASSIC);
    // byte 0 = TransferChecked opcode (12), bytes 1-8 = amount u64 LE, byte 9 = decimals u8.
    const data = new Uint8Array(10);
    data[0] = 12;
    new DataView(data.buffer).setBigUint64(1, BigInt(amount), true);
    data[9] = decimals & 0xff;
    return new TransactionInstruction({
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: mint,   isSigner: false, isWritable: false },
        { pubkey: dest,   isSigner: false, isWritable: true },
        { pubkey: owner,  isSigner: true,  isWritable: false },
      ],
      programId: TOKEN_PROGRAM,
      data,
    });
  },

  // BurnChecked (token program ix #15) — permanently destroys `amount` base units from an
  // account the signer owns. Checked variant carries mint + decimals so a wallet simulator can
  // show EXACTLY what's being burned ("X CLKN"), and the program rejects a decimals mismatch —
  // a guard against fat-fingering the amount. Powers the token incinerator. Byte layout:
  // byte 0 = opcode 15, bytes 1-8 = amount u64 LE, byte 9 = decimals u8.
  // VERIFIED byte-for-byte against @solana/spl-token createBurnCheckedInstruction (classic +
  // Token-2022) in Node before shipping, per CLAUDE.md's "diff its bytes against the library" rule.
  createBurnCheckedInstruction(account, mint, owner, amount, decimals, tokenProgram) {
    const { PublicKey, TransactionInstruction } = solanaWeb3;
    const TOKEN_PROGRAM = new PublicKey(assertKnownTokenProgram(tokenProgram));
    const data = new Uint8Array(10);
    data[0] = 15;
    new DataView(data.buffer).setBigUint64(1, BigInt(amount), true);
    data[9] = decimals & 0xff;
    return new TransactionInstruction({
      keys: [
        { pubkey: account, isSigner: false, isWritable: true },
        { pubkey: mint,    isSigner: false, isWritable: true },
        { pubkey: owner,   isSigner: true,  isWritable: false },
      ],
      programId: TOKEN_PROGRAM,
      data,
    });
  },

  // CloseAccount (token program ix #9) — closes an EMPTY token account the signer owns and sends
  // its rent lamports (~0.002 SOL) to `destination`. The incinerator burns a balance to zero
  // first, then closes to reclaim the rent — all of it back to the user, no cut. Byte 0 = opcode 9.
  // VERIFIED byte-for-byte against @solana/spl-token createCloseAccountInstruction (classic +
  // Token-2022) in Node before shipping.
  createCloseAccountInstruction(account, destination, owner, tokenProgram) {
    const { PublicKey, TransactionInstruction } = solanaWeb3;
    const TOKEN_PROGRAM = new PublicKey(assertKnownTokenProgram(tokenProgram));
    return new TransactionInstruction({
      keys: [
        { pubkey: account,     isSigner: false, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: owner,       isSigner: true,  isWritable: false },
      ],
      programId: TOKEN_PROGRAM,
      data: new Uint8Array([9]),
    });
  },

  // WithdrawExcessLamports (token program ix #38) — pulls the lamports a token account holds
  // ABOVE today's rent-exempt minimum, WITHOUT closing the account or touching its token
  // balance. Powers Firepit's "reclaim surplus rent — keep the account open" job (a rent-
  // parameter cut, e.g. the p-token/SIMD-0266 rollout, lowers the minimum for NEW accounts
  // without touching what an existing one already deposited). Supported by BOTH the legacy SPL
  // Token program and Token-2022. Data is a single opcode byte, no payload.
  //
  // The installed @solana/spl-token (0.4.14) does not implement this yet — its own
  // TokenInstruction enum has the slot commented out ("// WithdrawalExcessLamports = 38"),
  // confirming the opcode. Verified against the SIMD-0266 spec and
  // solana.com/docs/tokens/advanced/withdraw-excess-lamports (see scripts/verify-burn-close.cjs
  // for the full source list — kept out of this comment because it ships in the pinned store
  // editions, whose build fails closed on any host outside their allow-list), plus a real mainnet
  // simulation (sigVerify:false, replaceRecentBlockhash:true — never a sent transaction): a
  // legacy 165-byte account went from 2,039,280 to 1,488,440 lamports, stayed open, its token
  // balance untouched, at 270 CU; a Token-2022 account used 1,414 CU.
  //
  // `authority` MUST be the account's OWNER (a delegate or close-authority has no standing —
  // Custom(4) OwnerMismatch) and is always the connected wallet here, same as `destination` —
  // neither is ever user-editable (CLAUDE.md guardrail: no user-editable destination on a
  // money path). Wrapped SOL (isNative) accounts return Custom NativeNotSupported — the caller
  // filters those out before this is ever built (see lib/rent-surplus.js's isEligibleForSurplus).
  createWithdrawExcessLamportsInstruction(account, destination, authority, tokenProgram) {
    const { PublicKey, TransactionInstruction } = solanaWeb3;
    const TOKEN_PROGRAM = new PublicKey(assertKnownTokenProgram(tokenProgram));
    return new TransactionInstruction({
      keys: [
        { pubkey: account,     isSigner: false, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: authority,   isSigner: true,  isWritable: false },
      ],
      programId: TOKEN_PROGRAM,
      data: new Uint8Array([38]),
    });
  },

  // Native SOL transfer (System Program ix #2). Hand-built for exactly the same
  // reason as the SPL instructions above: solanaWeb3.SystemProgram.transfer()
  // encodes its u64 lamports through the library's own layout helper, which calls
  // toBufferLE() and dies on "Buffer is not defined" in a browser — there is no
  // Node Buffer global and we deliberately don't ship a polyfill. That broke every
  // SOL path we had (both unlock payments AND SOL-denominated airdrop prizes), so
  // nothing here may call SystemProgram.transfer.
  // Layout: bytes 0-3 = instruction index u32 LE (2 = Transfer), bytes 4-11 = lamports u64 LE.
  createSolTransferInstruction(from, to, lamports) {
    const { TransactionInstruction, PublicKey } = solanaWeb3;
    const SYSTEM_PROGRAM = new PublicKey('11111111111111111111111111111111');
    const data = new Uint8Array(12);
    const dv = new DataView(data.buffer);
    dv.setUint32(0, 2, true);
    dv.setBigUint64(4, BigInt(lamports), true);
    return new TransactionInstruction({
      keys: [
        { pubkey: from, isSigner: true,  isWritable: true },
        { pubkey: to,   isSigner: false, isWritable: true },
      ],
      programId: SYSTEM_PROGRAM,
      data,
    });
  },

  // SPL Memo — labels the batch so the transaction is self-describing to simulators
  // and shows up in the recipient's history as a clucknorris.app airdrop.
  createMemoInstruction(memoText, signers) {
    const { PublicKey, TransactionInstruction } = solanaWeb3;
    const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    const keys = (signers || []).map(s => ({ pubkey: s, isSigner: true, isWritable: false }));
    return new TransactionInstruction({
      keys,
      programId: MEMO_PROGRAM,
      data: new TextEncoder().encode(memoText),
    });
  }
};
global.splToken = splToken;

// Native SOL is sent with a system transfer and has no mint and no token account,
// so every ATA code path is skipped for it.
var NATIVE_DECIMALS = 9;

var CluckAirdrop = {
  // Solana's 1232-byte tx limit fits ~18 weighted slots of plain transfers, but a
  // checked transfer (adds the mint account) plus the per-tx memo pushes the densest
  // ATA-heavy batch close to the limit — hold at 16 for a safe ~110-byte margin.
  TX_WEIGHT_BUDGET: 16,
  LAMPORTS_PER_ATA_RENT: 2039280,   // rent for a 165-byte SPL token account — the pre-Agave-4.2 value, a FALLBACK only (see refreshRent)
  LAMPORTS_PER_TX_FEE: 5000,

  // Agave 4.2 (mainnet epoch 1032, 2026-09-10) starts lowering rent across five feature gates, so a
  // hardcoded per-ATA rent goes stale the moment the first gate lands (the ATA program charges the
  // live Rent sysvar; only our ESTIMATE would drift, and it would drift UP — overstating cost).
  // Ask the chain once per page load and keep the constant as the fallback. Bounded to a sane band so
  // a broken RPC answer can never zero the estimate or blow it up.
  refreshRent: async function (rpcFn) {
    try {
      var v = await rpcFn("getMinimumBalanceForRentExemption", [165]);
      v = Number(v);
      if (Number.isFinite(v) && v >= 200000 && v <= 3000000) { CluckAirdrop.LAMPORTS_PER_ATA_RENT = Math.round(v); }
    } catch (e) { /* keep the fallback */ }
    return CluckAirdrop.LAMPORTS_PER_ATA_RENT;
  },

  // Fixed-point string conversion — never amount * 10**decimals, whose float
  // multiply loses precision above ~9M tokens at 9 decimals.
  toBaseUnits: function (amount, decimals) {
    // STRING surgery, never Number(): a JS number loses precision above ~9e15, and with nine
    // decimals that is ~9 million tokens — inside a normal weekly payout row. The old
    // Number().toFixed() path was short by 2 base units at 29M and 6 at 123M, so what was recorded
    // as paid was not what was sent. A string that is not a plain decimal falls back to the old
    // behaviour so nothing that worked before breaks.
    var str = String(amount == null ? "" : amount).trim().replace(/,/g, "");
    var m = /^(\d+)(?:\.(\d*))?$/.exec(str);
    if (m) {
      var intPart = m[1], fracPart = (m[2] || "").slice(0, decimals).padEnd(decimals, "0");
      var raw = BigInt(intPart) * (10n ** BigInt(decimals)) + BigInt(fracPart || "0");
      return raw > 0n ? raw : 0n;
    }
    var n = Number(amount);
    if (!isFinite(n) || n <= 0) return 0n;
    var parts = n.toFixed(decimals).split(".");
    return BigInt(parts[0]) * (10n ** BigInt(decimals))
         + BigInt((parts[1] || "").padEnd(decimals, "0").slice(0, decimals) || "0");
  },

  // Pack recipients into batches under the tx size limit. A transfer weighs 1;
  // an ATA-create + transfer weighs 2.
  planBatches: function (active, budget) {
    var cap = budget || this.TX_WEIGHT_BUDGET, batches = [], current = [], weight = 0;
    for (var i = 0; i < active.length; i++) {
      var cost = active[i].needsAta ? 2 : 1;
      if (current.length && weight + cost > cap) { batches.push(current); current = []; weight = 0; }
      current.push(active[i]); weight += cost;
    }
    if (current.length) batches.push(current);
    return batches;
  },

  // Derive each recipient's ATA and find out which ones don't exist yet (the sender
  // pays rent for those). Marks r.ataAddress / r.needsAta / r.invalidAddress in place.
  // No-op for native SOL. On RPC failure it assumes the worst case so the cost
  // estimate never reads low.
  checkRecipientAtas: async function (arr, mint, rpc, tokenProgram) {
    if (!arr.length || !mint) return;
    if (typeof solanaWeb3 === "undefined" || typeof splToken === "undefined") return;
    var mintPk;
    try { mintPk = new solanaWeb3.PublicKey(mint); } catch (e) { return; }
    var entries = [];
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      try {
        r.ataAddress = splToken.getAssociatedTokenAddressSync(mintPk, new solanaWeb3.PublicKey(r.addr), tokenProgram).toString();
        r.invalidAddress = false;
        entries.push(r);
      } catch (e) {
        r.invalidAddress = true; r.needsAta = false;
        if (!r.skip) { r.skip = true; r.skipReason = "Invalid address"; }
      }
    }
    var BATCH = 100;
    for (var j = 0; j < entries.length; j += BATCH) {
      var slice = entries.slice(j, j + BATCH);
      try {
        var res = await CluckAirdrop.rpcPatient(rpc, "getMultipleAccounts", [slice.map(function (e) { return e.ataAddress; }), { encoding: "base64" }], 20000);
        var accounts = (res && res.value) || [];
        slice.forEach(function (e, idx) { e.needsAta = !accounts[idx]; });
      } catch (e) {
        slice.forEach(function (e) { if (e.needsAta === undefined) e.needsAta = true; });
      }
    }
  },

  getAssociatedTokenAddress: function (mint, owner, tokenProgram) {
    return splToken.getAssociatedTokenAddressSync(
      new solanaWeb3.PublicKey(mint), new solanaWeb3.PublicKey(owner), tokenProgram).toString();
  },

  // Build one signable transaction. `native` switches the whole batch to
  // SystemProgram transfers (SOL prizes); otherwise it's transferChecked, which
  // carries the mint + decimals so wallet simulators can state exactly what moves.
  buildTransaction: function (opts) {
    var Transaction = solanaWeb3.Transaction, PublicKey = solanaWeb3.PublicKey;
    var tx = new Transaction();
    tx.recentBlockhash = opts.blockhash;
    var feePayerPk = new PublicKey(opts.feePayer);
    tx.feePayer = feePayerPk;
    // Self-describing memo first, so a simulator reads the intent up front instead of
    // scoring an unlabeled multi-recipient transfer as a possible drain.
    tx.add(splToken.createMemoInstruction(opts.memo || "clucknorris.app airdrop", [feePayerPk]));
    var mintPk = opts.native ? null : new PublicKey(opts.mint);
    var tokProg = opts.tokenProgram || TOKEN_CLASSIC;   // classic unless the mint is Token-2022
    for (var i = 0; i < opts.instructions.length; i++) {
      var ix = opts.instructions[i];
      if (ix.type === "createATA") {
        tx.add(splToken.createAssociatedTokenAccountIdempotentInstruction(
          feePayerPk, new PublicKey(ix.ata), new PublicKey(ix.owner), mintPk, tokProg));
      } else if (ix.type === "solTransfer") {
        tx.add(splToken.createSolTransferInstruction(
          feePayerPk, new PublicKey(ix.to), Number(ix.amount)));
      } else if (ix.type === "transfer") {
        tx.add(splToken.createTransferCheckedInstruction(
          new PublicKey(ix.from), mintPk, new PublicKey(ix.to), feePayerPk, ix.amount, opts.decimals, tokProg));
      }
    }
    return tx;
  },

  // How long to wait before asking again after `e`, or null when `e` is neither our RPC proxy's own
  // "busy, NOT forwarded" refusal (CluckUtil.rpc tags it: e.notForwarded, e.retryAfterSec) nor the RPC
  // node's own rate limit relayed by our route (HTTP 429 + e.notAccepted, round 5 — the request was not
  // accepted). Neither reached the chain, so it is not an answer and must not spend a confirm poll or
  // fail a batch's blockhash read (Helius proxy round 3, R2-LEGIT-04).
  notForwardedWaitMs: function (e) {
    if (!e || (e.notForwarded !== true && !(e.notAccepted === true && Number(e.httpStatus) === 429))) return null;
    var s = Number(e.retryAfterSec);
    return Math.min(15000, Math.max(250, (isFinite(s) && s > 0 ? s : 2) * 1000));
  },

  // After the wallet was asked to SIGN AND SEND a batch, did the throw `e` leave the batch possibly
  // sent? Yes, unless it is an explicit decline (nothing was signed) or a refusal the node or our proxy
  // ANSWERED below HTTP 500 (the Wallet Standard shim submits through CluckUtil.rpc). A wallet can
  // broadcast and then fail to hand the signature back — a dropped bridge, a crashed wallet process,
  // a lost connection — and reporting that batch "failed" invites a resend that pays it twice
  // (security review, send-outcome sweep).
  walletMayHaveSent: function (e) {
    var m = String((e && e.message) || e || "").toLowerCase();
    if ((e && (e.code === 4001 || e.code === "4001")) || m.indexOf("user rejected") >= 0 || m.indexOf("declined") >= 0 ||
        /\b(user|wallet)\s+cancel+ed\b|cancel+ed by (the )?user/.test(m)) return false;
    if (e && e.rpcError === true && !(Number(e.httpStatus) >= 500)) return false;
    return true;
  },

  // Re-check a row the engine reported "unconfirmed" ({ sig, blockhash, lastValidBlockHeight }) before
  // anything may send to that wallet again. Returns { kind }:
  //   "sent"            landed and succeeded — record it, never send it again
  //   "failed"          landed and FAILED on chain — nobody was paid, a resend is safe
  //   "dropped"         PROVEN never landed and never can: the chain is past the batch's last valid
  //                     block height, its blockhash is dead (isBlockhashValid false, at a slot), and a
  //                     status read at or after that slot finds no such signature — a resend is safe
  //   "expired-unknown" no signature to look up (the wallet errored after approval) but the batch can
  //                     no longer land; whether it DID is for the sending wallet's history to say
  //   "unprovable"      no status, and the row carries no lifetime to prove an expiry with (a row from
  //                     before the engine recorded one) — only the wallet's history can settle it
  //   "pending"         anything else: it may still land, or the chain did not answer clearly
  // An RPC error is never an answer: it is "pending".
  judgeUnconfirmed: async function (rpc, row) {
    var slotOf = function (r) { var x = r && r.context && r.context.slot; return (typeof x === "number" && isFinite(x) && x >= 0) ? x : null; };
    var lvbh = row && typeof row.lastValidBlockHeight === "number" && isFinite(row.lastValidBlockHeight) ? row.lastValidBlockHeight : null;
    var canExpire = !!(row && row.blockhash && lvbh != null);
    // -> the slot of the answer that proved the blockhash dead, or null when it is not (provably) dead
    var expiryProof = async function () {
      var h = await rpc("getBlockHeight", [{ commitment: "confirmed" }]);
      if (!(typeof h === "number" && isFinite(h) && h > lvbh)) return null;
      var v = await rpc("isBlockhashValid", [row.blockhash, { commitment: "confirmed" }]);
      if (!v || v.value !== false) return null;
      return slotOf(v);
    };
    var read = function (st) {
      var s = st && Array.isArray(st.value) ? st.value[0] : undefined;
      if (s && s.err) return "failed";
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return "sent";
      if (s === null) return null;                 // a well-formed "no such signature (yet)"
      return "pending";                            // processing, or a malformed answer
    };
    try {
      if (!row || !row.sig) {
        if (!canExpire) return { kind: "unprovable" };
        return { kind: (await expiryProof()) == null ? "pending" : "expired-unknown" };
      }
      var first = await rpc("getSignatureStatuses", [[row.sig], { searchTransactionHistory: true }]);
      var k = read(first);
      if (k) return { kind: k };
      if (!canExpire) return { kind: "unprovable" };
      var proof = await expiryProof();
      if (proof == null) return { kind: "pending" };
      var at = slotOf(first);
      if (at == null || at < proof) {
        var again = await rpc("getSignatureStatuses", [[row.sig], { searchTransactionHistory: true }]);
        var k2 = read(again);
        if (k2) return { kind: k2 };
        at = slotOf(again);
        if (at == null || at < proof) return { kind: "pending" };   // the status view still lags the proof
      }
      return { kind: "dropped" };
    } catch (_) { return { kind: "pending" }; }
  },

  // A read the proxy refused as busy is waited out and asked again (same call), up to `budgetMs`.
  rpcPatient: async function (rpc, method, params, budgetMs) {
    var left = budgetMs == null ? 60000 : budgetMs;
    for (;;) {
      try { return await rpc(method, params); }
      catch (e) {
        var w = CluckAirdrop.notForwardedWaitMs(e);
        if (w == null || w > left) throw e;
        left -= w;
        await new Promise(function (r) { setTimeout(r, w); });
      }
    }
  },

  confirmTransaction: async function (signature, rpc) {
    var extra = 60000;   // total Retry-After waiting a busy proxy may add; a refused poll is not one of the 30
    for (var i = 0; i < 30; i++) {
      await new Promise(function (r) { setTimeout(r, 1000); });
      try {
        var result = await rpc("getSignatureStatuses", [[signature]]);
        var st = result && result.value && result.value[0];
        // ⚠️ ORDER IS LOAD-BEARING. getSignatureStatuses returns BOTH fields for a transaction
        // that landed and then failed: {err:{InstructionError:[...]}, confirmationStatus:"confirmed"}.
        // Testing confirmationStatus first returned true for a FAILED airdrop and reported every
        // recipient in that batch as sent. err is only ever set once the tx has landed, and a
        // landed tx always carries a confirmationStatus — so the err check must come first or it
        // is dead code. Found 2026-09-21 by an adversarial review of the Seeker reclaim path,
        // which had copied this function; the bug was live here.
        if (st && st.err) throw new Error("Transaction failed on-chain: " + JSON.stringify(st.err));
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return true;
      } catch (e) {
        if (/failed on-chain/.test(e.message)) throw e;
        var w = CluckAirdrop.notForwardedWaitMs(e);
        if (w != null && w <= extra) { extra -= w; i--; await new Promise(function (r) { setTimeout(r, Math.max(0, w - 1000)); }); }
      }
    }
    return false;
  },

  // Full send driver. opts:
  //   provider, walletPubkey, rpc, recipients[{addr,amount}], mint, native, decimals,
  //   memo, onProgress(msg, pct), onResult({addr,amount,status,sig,error})
  // Returns { sent, failed }. A failed batch is reported per recipient and the run
  // continues — one bad batch never silently drops the rest.
  send: async function (opts) {
    var rpc = opts.rpc, native = !!opts.native;
    var active = opts.recipients.filter(function (r) { return r.addr && Number(r.amount) > 0; });
    if (!active.length) throw new Error("No recipients to send to");
    var progress = opts.onProgress || function () {};
    var report = opts.onResult || function () {};
    var decimals = native ? NATIVE_DECIMALS : opts.decimals;
    var senderTokenAccount = null;
    var tokenProgram = TOKEN_CLASSIC;

    if (!native) {
      progress("Reading your token account…", 1);
      // Which token program owns this mint? The sender's own token account is owned by
      // it, so resolve from there (one fewer RPC than a separate getAccountInfo).
      var accts = await rpc("getTokenAccountsByOwner",
        [opts.walletPubkey, { mint: opts.mint }, { encoding: "jsonParsed" }]);
      var first = accts && accts.value && accts.value[0];
      if (!first) throw new Error("No token account for " + opts.mint + " in your wallet");
      senderTokenAccount = first.pubkey;
      if (first.account && first.account.owner === TOKEN_2022) tokenProgram = TOKEN_2022;
      // Authoritative decimals from chain — transferChecked REQUIRES the exact value,
      // and a custom token can be anything. Never guess for the actual transfer.
      var onchain = first.account && first.account.data && first.account.data.parsed
        && first.account.data.parsed.info.tokenAmount.decimals;
      if (Number.isInteger(onchain)) decimals = onchain;
      progress("Checking recipient token accounts…", 2);
      await this.checkRecipientAtas(active, opts.mint, rpc, tokenProgram);
    } else {
      active.forEach(function (r) { r.needsAta = false; });
    }

    var batches = this.planBatches(active);
    var sent = 0, failed = 0, unconfirmed = 0, done = 0;
    for (var bi = 0; bi < batches.length; bi++) {
      var batch = batches[bi];
      // A caller that has lost the ability to RECORD what was sent must be able to stop the
      // engine before the next wallet prompt — otherwise it keeps sending money it cannot account
      // for. Rows not yet sent are reported failed so the caller's accounting matches the chain.
      if (typeof opts.shouldContinue === "function" && !opts.shouldContinue()) {
        batch.forEach(function (r) { failed++; report({ addr: r.addr, amount: r.amount, status: "failed", error: "stopped by the caller before sending" }); });
        done += batch.length;
        continue;
      }
      progress("Transaction " + (bi + 1) + " of " + batches.length + " — " + batch.length + " wallets…",
        (done / active.length) * 100);
      var walletAsked = false, blockhash = null, lastValid = null;
      try {
        var bh = await this.rpcPatient(rpc, "getLatestBlockhash", [{ commitment: "confirmed" }]);
        blockhash = bh && bh.value && bh.value.blockhash;
        lastValid = bh && bh.value && typeof bh.value.lastValidBlockHeight === "number" ? bh.value.lastValidBlockHeight : null;
        if (!blockhash) throw new Error("Could not fetch a recent blockhash");
        var instructions = [];
        for (var ri = 0; ri < batch.length; ri++) {
          var r = batch[ri];
          var raw = this.toBaseUnits(r.amount, decimals);
          if (native) { instructions.push({ type: "solTransfer", to: r.addr, amount: raw }); continue; }
          var dest = r.ataAddress || this.getAssociatedTokenAddress(opts.mint, r.addr, tokenProgram);
          if (r.needsAta) instructions.push({ type: "createATA", mint: opts.mint, owner: r.addr, ata: dest });
          instructions.push({ type: "transfer", from: senderTokenAccount, to: dest, amount: raw });
        }
        var tx = this.buildTransaction({
          instructions: instructions, feePayer: opts.walletPubkey, blockhash: blockhash,
          mint: opts.mint, decimals: decimals, native: native, memo: opts.memo, tokenProgram: tokenProgram });
        if (typeof opts.provider.signAndSendTransaction !== "function") {
          throw new Error("This wallet can't sign-and-send from the browser — try Phantom, Solflare or Backpack");
        }
        walletAsked = true;   // from here a throw may follow a broadcast
        var res = await opts.provider.signAndSendTransaction(tx);
        // Some providers return {signature}, some return the bare string — accept both, and
        // never confirm(undefined): that burns the 30s poll and reports a batch that WAS
        // submitted as if it never got a signature.
        var sig = (res && res.signature) || (typeof res === "string" ? res : null);
        if (!sig) throw new Error("Wallet returned no signature");
        // Confirmation has THREE outcomes and they must not be collapsed (this bug shipped once:
        // the return value was discarded and every submitted batch reported "sent"):
        //   true  -> landed: sent.
        //   throw -> failed ON-CHAIN: nobody was paid — report failed so the operator retries.
        //   false -> 30s timeout, dropped OR still landing: AMBIGUOUS. Report "unconfirmed" with
        //            the signature so the operator verifies on Solscan before resending — never
        //            "sent" (unpaid people look paid) and never "failed" (a resend double-pays).
        var confirmed = false, confirmFailed = false;
        try { confirmed = await this.confirmTransaction(sig, rpc); }
        catch (_) { confirmFailed = true; }
        batch.forEach(function (r) {
          if (confirmed) { sent++; report({ addr: r.addr, amount: r.amount, status: "sent", sig: sig }); }
          else if (confirmFailed) { failed++; report({ addr: r.addr, amount: r.amount, status: "failed", error: "transaction failed on-chain — retry this batch", sig: sig }); }
          else { unconfirmed++; report({ addr: r.addr, amount: r.amount, status: "unconfirmed", sig: sig, error: "submitted but unconfirmed after 30s — verify on Solscan before resending", blockhash: blockhash, lastValidBlockHeight: lastValid }); }
        });
      } catch (err) {
        var msg = (err && err.message) || String(err);
        if (walletAsked && CluckAirdrop.walletMayHaveSent(err)) {
          // No signature to show, and the batch may be on chain: never "failed" (a resend double-pays).
          batch.forEach(function (r) { unconfirmed++; report({ addr: r.addr, amount: r.amount, status: "unconfirmed", sig: null,
            error: "your wallet reported an error after you approved (" + msg + ") — it may have sent this batch. Check your wallet's recent activity before resending.",
            blockhash: blockhash, lastValidBlockHeight: lastValid }); });
        } else {
          batch.forEach(function (r) { failed++; report({ addr: r.addr, amount: r.amount, status: "failed", error: msg }); });
        }
      }
      done += batch.length;
    }
    progress("Done — " + sent + " sent" + (failed ? ", " + failed + " failed" : "")
      + (unconfirmed ? ", " + unconfirmed + " unconfirmed (verify on Solscan before resending)" : ""), 100);
    return { sent: sent, failed: failed, unconfirmed: unconfirmed, decimals: decimals };
  },
};

global.CluckAirdrop = CluckAirdrop;
})(globalThis);
