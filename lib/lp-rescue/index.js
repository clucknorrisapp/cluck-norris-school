// LP Rescue — protocol dispatcher.
//
// Pool / position / token-scoped scans are Meteora DLMM (the broken-frontend
// case the tool exists for). A WALLET-ONLY scan is the "I forgot where my LP
// even is" case, so it fans out across every supported protocol in parallel,
// and each protocol fails independently: one adapter's RPC error must never
// hide another's findings, and is reported per-protocol as a scan failure —
// never as "no positions".
const meteora = require("./meteora-dlmm");
const orca = require("./orca-whirlpool");
const raydium = require("./raydium-clmm");
const damm = require("./meteora-damm-v2");
const { PublicKey } = require("@solana/web3.js");
const rpc = require("../rpc");
const { createGate, gateConfig, rethrowTimeout } = require("./guard");

// One process-wide gate in front of every scan and build (SECURITY_SCAN_2026-12-22 G17): at most a couple
// run at once, a few more wait, the rest are refused BUSY; each has a deadline. lib/lp-rescue/guard.js.
const _gc = gateConfig();
const _mkErr = (code, msg) => new meteora.RescueError(code, msg);
const gate = createGate({ ..._gc, makeError: _mkErr, label: "scan" });
// Withdrawal builds have their OWN lane: a queue of scans must never keep someone from building the
// recovery transaction. One request per client PER LANE (`client` = clientIp() from the route), held by
// the lane's own gate until the work settles (review F2/F4): a scan from a shared address — or the same
// user's refresh re-scan — never makes a build CLIENT_BUSY. The build lane is keyed on the address alone,
// not address + owner wallet: a wallet is whatever the request names, so keying on it would let one
// address fill the whole build lane by varying it.
const buildGate = createGate({ ..._gc, maxActive: _gc.buildActive, maxQueued: _gc.buildQueued, makeError: _mkErr, label: "withdrawal build" });
function limited(g, client, work) {
  return g.run(work, { key: client == null ? null : String(client) });
}

const ORCA_PROGRAM = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const RAYDIUM_CLMM_PROGRAM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
const DAMM_V2_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
// Friendly names for programs we recognize but don't (yet) scan — so a pasted
// address gets "this is a Raydium V4 pool" instead of a bare program id.
const KNOWN_PROGRAMS = {
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM v4 (classic LP-token pool)",
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C": "Raydium CPMM (LP-token pool)",
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB": "Meteora DAMM v1 pool",
};

// A typed ticker ("USDC") or a .sol name is a bad ADDRESS, never a failed network scan: checked up front so the
// protocol sweep cannot turn it into "scan failed, try again" or into a false "0 positions" from a filter
// that compared mints against the ticker string.
function assertAddress(v, what, hint) {
  try { return new PublicKey(String(v).trim()); }
  catch (_t) { rethrowTimeout(_t); throw new meteora.RescueError("BAD_ADDRESS", what + " is not a valid Solana address (" + hint + ")"); }
}

async function scanRescueUngated({ pool, owner, mint, position }) {
  if (owner) assertAddress(owner, "wallet address", "paste the wallet address, not a .sol name");
  if (mint) assertAddress(mint, "token mint", "paste the token's mint address, not its ticker");
  // A pasted POSITION address routes by the position account's OWNING PROGRAM, the same way the
  // withdrawal does — an Orca position must not be sent to the Meteora scanner (it would report
  // "not a Meteora DLMM position" for something LP Rescue can in fact recover).
  if (position) {
    let positionPk = null, pacc = null;
    try { positionPk = new PublicKey(String(position).trim()); } catch (_t) { rethrowTimeout(_t); /* bad address: the Meteora path reports it cleanly */ }
    if (positionPk) {
      // A failed READ is not "not an Orca position": reporting it as one would route a real Orca position
      // to the Meteora scanner and tell its owner it is not a position at all.
      try { pacc = await rpc.connection().getAccountInfo(positionPk); }
      catch (e) { rethrowTimeout(e); throw new meteora.RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e)); }
    }
    if (pacc && pacc.owner.toBase58() === ORCA_PROGRAM) return orca.scanPositionOrca({ position, owner, pool });
    if (pacc && pacc.owner.toBase58() === RAYDIUM_CLMM_PROGRAM) return raydium.scanPositionRaydiumClmm({ position, owner, pool });
    if (pacc && pacc.owner.toBase58() === DAMM_V2_PROGRAM) return damm.scanPositionDammV2({ position, owner, pool });
  }
  // Pool mode routes by the pool account's OWNING PROGRAM — a pasted pool
  // address should work whether it's Meteora DLMM, Meteora DAMM v2, Orca, or Raydium CLMM.
  if (pool && !position) {
    let acc = null;
    try { acc = await rpc.connection().getAccountInfo(new PublicKey(String(pool).trim())); }
    catch (e) { rethrowTimeout(e);
      if (/Invalid public key|Non-base58/i.test(String(e.message))) throw new meteora.RescueError("BAD_ADDRESS", "pool address is not a valid Solana address");
      throw new meteora.RescueError("RPC_SCAN_FAILED", "could not read the pool account: " + (e.message || e));
    }
    if (acc) {
      const prog = acc.owner.toBase58();
      if (prog === ORCA_PROGRAM) return { mode: owner ? "pool+wallet" : "pool", ...(await orca.scanPoolOrca(pool, owner)) };
      if (prog === RAYDIUM_CLMM_PROGRAM) return { mode: owner ? "pool+wallet" : "pool", ...(await raydium.scanPoolRaydiumClmm(pool, owner)) };
      if (prog === DAMM_V2_PROGRAM) return { mode: owner ? "pool+wallet" : "pool", ...(await damm.scanPoolDammV2(pool, owner)) };
      if (prog !== meteora.DLMM_PROGRAM_ID) {
        const name = KNOWN_PROGRAMS[prog];
        return {
          success: true, mode: "pool", poolFound: true, positions: [],
          note: name
            ? "This is a " + name + " — LP Rescue can't scan this pool type yet. Try the wallet-only scan, or manage it in that DEX's own app."
            : "This account is a pool or program we don't recognize yet (program " + prog + "). Try the wallet-only scan.",
        };
      }
    }
    // Meteora DLMM pool (or no account — meteora path reports that cleanly).
    return meteora.scanRescue({ pool, owner, mint, position });
  }
  // A position hint → the Meteora engine. Wallet + token (no pool, no position) sweeps all four protocols,
  // keeping the DAMM v2 / Orca / Raydium positions that hold the mint; wallet ALONE sweeps all four unfiltered.
  if (position || (mint && !owner)) return meteora.scanRescue({ pool, owner, mint, position });
  if (!owner) return meteora.scanRescue({}); // throws BAD_REQUEST with the right message

  const mintStr = mint ? String(mint).trim() : "";
  const [met, orc, ray, dmv] = await Promise.allSettled([
    mintStr ? meteora.scanRescue({ owner, mint: mintStr }) : meteora.scanRescue({ owner }),
    orca.scanWalletOrca(owner),
    raydium.scanWalletRaydiumClmm(owner),
    damm.scanWalletDammV2(owner),
  ]);
  // The deadline is not one protocol's failed read: once it fires the whole scan stops (review F3).
  for (const r of [met, orc, ray, dmv]) rethrowTimeout(r.status === "rejected" ? r.reason : null);
  // A position whose pool could not be decoded carries mint "unknown": it cannot be ruled out, so it stays
  // (its card already says the pool could not be read) rather than silently vanishing from the results.
  const mintIs = (t) => t && (t.mint === mintStr || t.mint === "unknown");
  const holdsMint = (p) => !mintStr || mintIs(p.tokenX) || mintIs(p.tokenY);
  const orcaPos = orc.status === "fulfilled" ? orc.value.filter(holdsMint) : [];
  const rayPos = ray.status === "fulfilled" ? ray.value.filter(holdsMint) : [];
  const dammPos = dmv.status === "fulfilled" ? dmv.value.filter(holdsMint) : [];
  const metPos = met.status === "fulfilled" ? met.value.positions || [] : [];
  const byProtocol = {
    "meteora-dlmm": met.status === "fulfilled"
      ? { success: true, count: metPos.length }
      : { success: false, code: met.reason?.code || "RPC_SCAN_FAILED", error: met.reason?.message },
    "meteora-damm-v2": dmv.status === "fulfilled"
      ? { success: true, count: dammPos.length }
      : { success: false, code: "RPC_SCAN_FAILED", error: dmv.reason?.message },
    "orca-whirlpool": orc.status === "fulfilled"
      ? { success: true, count: orcaPos.length }
      : { success: false, code: "RPC_SCAN_FAILED", error: orc.reason?.message },
    "raydium-clmm": ray.status === "fulfilled"
      ? { success: true, count: rayPos.length }
      : { success: false, code: "RPC_SCAN_FAILED", error: ray.reason?.message },
  };
  const positions = [...metPos, ...dammPos, ...orcaPos, ...rayPos];
  const allFailed = Object.values(byProtocol).every((p) => !p.success);
  if (allFailed) {
    const err = new meteora.RescueError("RPC_SCAN_FAILED", "every protocol scan failed — the network reads did not complete");
    throw err;
  }
  return { success: true, mode: mintStr ? "wallet+token-multi" : "wallet-multi", byProtocol, positions };
}

// Withdrawal dispatcher: routes by the POSITION account's owning program.
// Orca Whirlpool → orca builder, Raydium CLMM → raydium builder, Meteora DAMM v2 → damm builder (pool optional
// for all three, derived from the position and checked against it if given); anything else → the Meteora DLMM
// builder exactly as before.
async function buildFullWithdrawalUngated({ pool, position, owner, slippageBps }) {
  let acc = null;
  try { acc = await rpc.connection().getAccountInfo(new PublicKey(String(position).trim())); }
  catch (e) { rethrowTimeout(e);
    if (/Invalid public key|Non-base58|Invalid/i.test(String(e.message))) throw new meteora.RescueError("BAD_ADDRESS", "position address is not a valid Solana address");
    throw new meteora.RescueError("RPC_SCAN_FAILED", "could not read the position account: " + (e.message || e));
  }
  if (acc && acc.owner.toBase58() === ORCA_PROGRAM) return orca.buildFullWithdrawalOrca({ pool, position, owner, slippageBps });
  if (acc && acc.owner.toBase58() === RAYDIUM_CLMM_PROGRAM) return raydium.buildFullWithdrawalRaydiumClmm({ pool, position, owner, slippageBps });
  if (acc && acc.owner.toBase58() === DAMM_V2_PROGRAM) return damm.buildFullWithdrawalDammV2({ pool, position, owner, slippageBps });
  if (!pool) throw new meteora.RescueError("BAD_ADDRESS", "pool address is required for this position type");
  return meteora.buildFullWithdrawal({ pool, position, owner });
}

const scanRescue = (args, opts = {}) => limited(gate, opts.client, () => scanRescueUngated(args));
const buildFullWithdrawal = (args, opts = {}) => limited(buildGate, opts.client, () => buildFullWithdrawalUngated(args));

module.exports = {
  scanRescue,
  buildFullWithdrawal,
  gate,
  buildGate,
  ORCA_PROGRAM_ID: ORCA_PROGRAM,
  RAYDIUM_CLMM_PROGRAM_ID: RAYDIUM_CLMM_PROGRAM,
  DAMM_V2_PROGRAM_ID: DAMM_V2_PROGRAM,
  assertOnlyOwnerSigns: orca.assertOnlyOwnerSigns,
  RescueError: meteora.RescueError,
  DLMM_PROGRAM_ID: meteora.DLMM_PROGRAM_ID,
};
