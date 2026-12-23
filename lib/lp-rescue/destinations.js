// LP Rescue — the owner's destination token accounts, read before anything is paid into them.
//
// Every in-app recovery (Meteora DAMM v2, Orca, Raydium CLMM) pays tokens into the owner's own associated token
// accounts. An account that already exists can carry state that makes paying into it unsafe or impossible:
//   a live SPL delegate        an Approve to another address (the commonest drainer setup) lets it move what lands,
//                              up to its allowance — the moment the recovery pays in;
//   a foreign close authority  another address can close the account (for wrapped SOL, that takes the balance too);
//   a changed owner            the account is no longer the wallet's (the ATA program refuses to reuse it);
//   frozen                     nothing can be paid into it (the whole recovery would revert).
// Each is REFUSED with a plain message naming the token, before a transaction is returned. An account that does not
// exist yet is fine (the recovery creates it): it is reported with its rent — the size the ATA program gives it and
// the cluster's LIVE Rent sysvar (never a hardcoded rate: mainnet's rate changed) — so a preview can say what opening
// it costs. A failed read is a failed read (RPC_SCAN_FAILED), never "no account".
const { PublicKey, SystemProgram } = require("@solana/web3.js");
const { unpackMint, getExtensionTypes } = require("@solana/spl-token");
const { RescueError } = require("./meteora-dlmm");
const { rethrowTimeout } = require("./guard"); // a timed-out scan or build stops: never read SCAN_TIMEOUT as a failed read

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const ACCOUNT_BASE_LEN = 165;
const U64_MAX = (1n << 64n) - 1n;
const RENT_SYSVAR = new PublicKey("SysvarRent111111111111111111111111111111111");
const MULTISIG_LEN = 355;

// The Rent sysvar: lamports_per_byte_year u64, exemption_threshold f64, burn_percent u8. Null when unreadable.
function decodeRent(acc) {
  if (!acc || !acc.data || acc.data.length < 17 || !acc.owner || !new PublicKey(acc.owner).equals(new PublicKey("Sysvar1111111111111111111111111111111111111"))) return null;
  const d = Buffer.from(acc.data);
  const lamportsPerByteYear = d.readBigUInt64LE(0), exemptionThreshold = d.readDoubleLE(8);
  if (lamportsPerByteYear <= 0n || !(exemptionThreshold > 0) || !Number.isFinite(exemptionThreshold)) return null;
  return { lamportsPerByteYear, exemptionThreshold };
}
// Rent-exempt minimum the runtime charges (Rent::minimum_balance): ((128 + size) * lamports_per_byte_year) as f64
// * exemption_threshold, truncated. Null when the rent is not known — a preview then says so, it never guesses.
function rentExemptLamports(size, rent) {
  if (!rent) return null;
  return Math.floor(Number(BigInt(128 + size) * rent.lamportsPerByteYear) * rent.exemptionThreshold);
}

// SPL Token and Token-2022 share the first 165 bytes: mint, owner, amount, delegate (COption<Pubkey> @72), state @108,
// is_native (COption<u64> @109), delegated_amount @121, close_authority (COption<Pubkey> @129).
function decodeTokenAccountState(acc) {
  if (!acc || !acc.data || acc.data.length < ACCOUNT_BASE_LEN) return null;
  const d = Buffer.from(acc.data);
  const optKey = (o) => (d.readUInt32LE(o) === 1 ? new PublicKey(d.subarray(o + 4, o + 36)) : null);
  return {
    mint: new PublicKey(d.subarray(0, 32)), owner: new PublicKey(d.subarray(32, 64)), amount: d.readBigUInt64LE(64),
    delegate: optKey(72), state: d[108], isNative: d.readUInt32LE(109) === 1,
    delegatedAmount: d.readBigUInt64LE(121), closeAuthority: optKey(129),
  };
}

// Size of the associated token account the ATA program creates for this mint. SPL Token: 165 bytes. Token-2022: the
// program's own rule (GetAccountDataSize with ImmutableOwner -> ExtensionType::get_required_init_account_extensions),
// i.e. ImmutableOwner plus one account extension for each of these mint extensions, and nothing for any other:
//   TransferFeeConfig(1) -> TransferFeeAmount(2, 8 bytes)        NonTransferable(9) -> NonTransferableAccount(13, 0)
//   TransferHook(14) -> TransferHookAccount(15, 1 byte)          ConfidentialTransferFeeConfig(16) -> ...FeeAmount(17, 64)
//   Pausable(26) -> PausableAccount(27, 0)
// The library's getAccountTypeOfMintType is NOT that rule (it adds the 295-byte ConfidentialTransferAccount for a
// confidential-transfer mint, which the program does not, and does not know type 16). Checked against a simulated ATA
// create on mainnet: an xStock mint (hook + pausable + confidential transfer) gives 179 bytes.
const REQUIRED_ACCOUNT_EXT = new Map([[1, [2, 8]], [9, [13, 0]], [14, [15, 1]], [16, [17, 64]], [26, [27, 0]]]);
const IMMUTABLE_OWNER = [7, 0];
function ataSize(mintPk, mintAcc, program) {
  if (!program || !program.equals(TOKEN_2022_PROGRAM)) return ACCOUNT_BASE_LEN;
  const exts = new Map([IMMUTABLE_OWNER]);
  try {
    const m = unpackMint(mintPk, mintAcc, TOKEN_2022_PROGRAM);
    for (const t of getExtensionTypes(m.tlvData)) { const a = REQUIRED_ACCOUNT_EXT.get(t); if (a) exts.set(a[0], a[1]); }
  } catch (_t) { rethrowTimeout(_t); /* unreadable mint: the ImmutableOwner-only size (a build refuses an unreadable mint before this matters) */ }
  let len = ACCOUNT_BASE_LEN + 1;                       // base account + the account-type byte
  for (const v of exts.values()) len += 4 + v;          // TLV: type u16 + length u16 + value
  return len === MULTISIG_LEN ? len + 2 : len;          // the program pads an account that would read as a multisig
}

// entries: [{ address, mint, program, acc, mintAcc? }] — acc is the account read at `address` (null when none exists).
// Returns { problems: [text], opens: [{ mint, address, program, rentLamports }] } without throwing.
function inspectDestinations(entries, ownerPk, rent = null) {
  const owner = new PublicKey(ownerPk);
  const problems = [], opens = [], seen = new Set();
  for (const e of entries) {
    const address = new PublicKey(e.address), mint = new PublicKey(e.mint);
    if (seen.has(address.toBase58())) continue;
    seen.add(address.toBase58());
    const where = "your " + (mint.toBase58() === WSOL_MINT ? "wrapped-SOL (wSOL) account" : "account for token " + mint.toBase58()) + " (" + address.toBase58() + ")";
    const acc = e.acc || null;
    // Not there yet, or only lamports sent to the address (a plain system account): the recovery creates it.
    if (!acc || (acc.owner.equals(SystemProgram.programId) && (!acc.data || acc.data.length === 0))) {
      const size = ataSize(mint, e.mintAcc, e.program ? new PublicKey(e.program) : null);
      const need = rentExemptLamports(size, rent);
      opens.push({ mint: mint.toBase58(), address: address.toBase58(), program: e.program ? new PublicKey(e.program).toBase58() : null, size,
        rentLamports: need === null ? null : Math.max(0, need - ((acc && acc.lamports) || 0)) });
      continue;
    }
    if (!(acc.owner.equals(TOKEN_PROGRAM) || acc.owner.equals(TOKEN_2022_PROGRAM))) { problems.push(where + " is not a token account (it belongs to program " + acc.owner.toBase58() + ")"); continue; }
    const ta = decodeTokenAccountState(acc);
    if (!ta || ta.state === 0) { problems.push(where + " could not be read as a token account"); continue; }
    if (!ta.mint.equals(mint)) { problems.push(where + " holds a different token (" + ta.mint.toBase58() + ")"); continue; }
    if (!ta.owner.equals(owner)) { problems.push(where + " is no longer owned by your wallet — its owner was changed to " + ta.owner.toBase58()); continue; }
    if (ta.state === 2) problems.push(where + " is frozen, so nothing can be paid into it");
    if (ta.delegate && ta.delegatedAmount > 0n) {
      problems.push(where + " has an approval (SPL delegate) letting " + ta.delegate.toBase58() + " move " +
        (ta.delegatedAmount === U64_MAX ? "any amount" : ta.delegatedAmount.toString() + " raw units") + " of it — it could take what this recovery pays in");
    }
    if (ta.closeAuthority && !ta.closeAuthority.equals(owner)) problems.push(where + " can be closed by another address (" + ta.closeAuthority.toBase58() + ")");
  }
  return { problems, opens };
}

// Throws DESTINATION_UNSAFE when any destination is unsafe; otherwise returns the accounts the recovery will open.
function assertDestinationsSafe(entries, ownerPk, rent = null) {
  const { problems, opens } = inspectDestinations(entries, ownerPk, rent);
  if (problems.length) {
    throw new RescueError("DESTINATION_UNSAFE", "LP Rescue will not pay into " + problems.join("; and ") +
      ". Fix that first — revoke the approval (Wallet Checkup at clucknorris.app/wallet-checkup shows and revokes approvals), " +
      "or move your tokens out of that account — then try again. Nothing was built or sent");
  }
  return opens;
}

// Read the destination accounts (and, for the rent figure, their mints when not given) and check them.
// entries: [{ address, mint, program, mintAcc? }].
async function readAndAssertDestinations(connection, entries, ownerPk) {
  if (!entries.length) return [];
  const keys = entries.map((e) => new PublicKey(e.address));
  let accs = [];
  try {
    for (let i = 0; i < keys.length; i += 100) accs.push(...(await connection.getMultipleAccountsInfo(keys.slice(i, i + 100), "confirmed")));
  } catch (e) { rethrowTimeout(e); throw new RescueError("RPC_SCAN_FAILED", "could not read your token accounts: " + (e.message || e)); }
  if (accs.length !== keys.length) throw new RescueError("RPC_SCAN_FAILED", "could not read your token accounts");
  return assertDestinationsSafe(entries.map((e, i) => ({ ...e, acc: accs[i] })), ownerPk);
}

module.exports = { decodeTokenAccountState, inspectDestinations, assertDestinationsSafe, readAndAssertDestinations, ataSize, rentExemptLamports, decodeRent, RENT_SYSVAR };
