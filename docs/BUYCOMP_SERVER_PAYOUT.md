# Buy-comp server payout — `/api/buycomp/send`

**Owner, 2026-09-15:** *"part of the buy specials in future will be automated options for me and
projects."* This is the first piece: the server pays a buy competition's sealed winner list itself,
signing with the payer project's operator key on Railway — the same key and the same vault call
(`payoutSpl`) the CUNA giveaway payout has used since 2026-09-04. Until now the only way a verified
list reached wallets was pasting it into `/airdrop` and signing in the owner's browser.

Pure half + tests: `lib/buycomp-payout.js`, `scripts/buycomp-payout-test.cjs` (CI). Route:
`app.all("/api/buycomp/send", …)` in `server.js`, next to `/api/buycomp/payout`.

## What holds the money

1. **Recipients come only from the sealed list on the comp** (`c.verified`). The send call cannot
   name an address. The list is sealed by `POST /api/buycomp/verify` (the on-chain hold check) or
   replaced by hand with `POST …&set=` (audited — the replaced list is kept on the comp in
   `verifiedHistory`; a re-verify that replaces a sealed list archives it there too). `set` exists for the case verify cannot see: a wallet whose bag sits in a
   Jupiter lock scans as balance 0 and lands in "manual" (the ROSE horse race, 2026-09-14).
2. **Every transfer is journaled on the comp BEFORE it is broadcast** (`c.payouts[wallet] = {sig,
   amountUi, at, pending}`). The vault signs first, learns the signature from the signed bytes,
   the row is written and **verified on disk** (`kv.setVerified` re-reads the file — a plain
   read-back answers from memory), and only then is the transaction sent. A write that does not
   reach the volume throws and the batch stops with nothing broadcast for that recipient. A
   broadcast that errors AFTER the row (an RPC that accepted the transaction but timed out the
   response) leaves a pending row, never a retryable blank. A pending row blocks a retry exactly
   like a confirmed one: it may already have landed. (All three rules: second reviewer, 2026-09-15.)
3. **Caps are the sealed list's own max and sum** — the vault can never send more than verify (or
   the operator) sealed — tightened by `BUYCOMP_MAX_PRIZE` / `BUYCOMP_MAX_PAYOUT` env if set. A list
   over an env cap is refused outright, not trimmed.
4. **The vault's own refusals still apply:** it will not sign with a wallet that is the token's mint
   authority, it refuses an unfunded payer, and `totalMaxUi` is mandatory.
5. **Anything that changes state is POST-only** (`run` / `sweep` / `unpay` / `set`) — a GET with one
   of those flags is 405, decided before the comp lookup. `scripts/mutating-get-guard-test.cjs` pins it.
6. **One run at a time, across processes:** a kv lock (Railway runs more than one instance; a
   Cloudflare 524 then a retry can land on another one). A run **heartbeats the lock on every
   journal write**, so a run that takes longer than 10 minutes (slow confirms, or a response that
   Cloudflare cut at 100 s while Node kept sending) never looks stale; the 10-minute TTL counts from
   the last heartbeat and only frees the lock after a run crashed. A run that finds its lock gone
   stops before its next broadcast. (Security review 2026-12-22: the lock used to expire 10 minutes
   after it was taken, so a retry admitted after that and the still-running first run both sent the
   remaining rows.)
7. **A wallet is paid once, whatever the runs do.** Each journal write re-reads the comp from the
   store. The record written before a broadcast must find no record at all for that wallet, and a
   later record must carry the same signature; anything else throws and the run stops before the
   next broadcast. `recordPayout` itself refuses a record under a different signature. The board
   paths (start, edit, exclude, stop, refresh, verify) never write the journal, so a stale copy of
   the comp saved by one of them cannot erase a row a run wrote meanwhile. A sweep re-reads the comp
   after its chain read and settles only the rows still pending under the signature it looked up.
8. **Paying is the owner's act** (security scan 2026-12-22, P1-002/P1-016/P1-021). `run=1`, `set=`
   and `unpay=` need the **master key** (`PREMIUM_ACCESS_KEY`) in the `x-premium-key` header. The
   buy-comp portal password (`BUYCOMP_KEY`) gets a 403 for all three, and so does a key sent as
   `?key=` or in the body. Before this, the portal password alone could seal any list and have the
   treasury sign it in one POST. `BUYCOMP_KEY` still does the read, the dry run, `sweep=1` and all
   board work (start, stop, edit, exclude, list, refresh, the first verify).
9. **`set=` and `run=1` are never one request** (400 `set_and_run_together`). Seal the list, read
   the dry run that call returns, then send with a second POST.
10. **`run=1` pays exactly the dry run you read** (security review 2026-12-22). Every response from
    this route that carries the sealed rows (the read, the dry run, `set=`) also carries `sealHash`:
    sha256 over the sealed list (wallet, amount, unit, in order), the prize mint and the payer
    (`sealCanonical` in `lib/buycomp-payout.js`). `run=1` must send it back as `expect=<sealHash>`.
    If it is missing, or the list, the mint or the payer has changed since, the answer is **409
    `seal_changed`** and nothing is sent. **The 409 carries no hash** (review round 2): it used to
    return the current one without the rows it covers, so a script or a session could resend with
    it and pay a list nobody had read. Do not work around it: GET the dry run (step 1), which
    returns the new `sealHash` together with the rows, check every row, then send. The hash covers
    the payer, so read the dry run with the same `from=` you will send with.
11. **A sealed comp's payout inputs are the owner's.** A comp is sealed once it has a non-empty
    winner list (a verify that found winners, or `set=`). From then on these need the master key in
    the header: `/api/buycomp/edit` with `places`, `pct`, `prizeToken`, `prizeMint`, `pools`,
    `minVolSol`, `metric`, `end` or `hold`; any change on `/api/buycomp/exclude`; and
    `/api/buycomp/verify` again, with or without `force=1`, because that re-seals the list. Before
    this, the portal password could re-seal a list after you had read a clean dry run, and your
    next `run=1` paid the new list. `metric` and `end` decide who ranks in your next re-verify and
    `hold` decides when it may run, so they joined the list in review round 2. The portal password
    still does the first verify and every other edit (label, ticker, emoji, cadence, prize text,
    entry rules). `/api/buycomp/stop` on a sealed comp needs the master key too (review round 3):
    stopping does not unseal, the list stays payable and stays on the Hub's public page, so a
    portal "cancelled, no winners" message would contradict what the treasury sends.
12. **A verify seals only what it saw, and only if nothing moved under it** (review round 2,
    2026-12-22). The scan takes seconds to minutes. It runs on a frozen copy of the comp and writes
    nothing; afterwards the route re-reads the comp and, with no await before the save:
    - **409 `sealed_during_verify`** if the list was sealed or replaced while it scanned (your
      `set=`, or another verify) and the caller is the portal password: nothing is written, your
      list stands. Before this, a portal verify that started before your `set=` finished after it
      and replaced your list, with nothing archived. A master-key verify still replaces the list,
      and the list it replaces goes into `verifiedHistory`.
    - **409 `comp_changed_during_verify`** if the prize table, window, metric, pools or exclusions
      changed while it scanned: nothing is written; run verify again.
    - **No qualified wallet = no seal.** A scan that found nobody (`no_qualified_winners`, 200) or
      could not reach any buy source (`buy_sources_unavailable`, 503) answers `ok: false,
      sealed: false` with the reason and the candidates it checked, and the comp's list is
      unchanged. Before this, an empty result sealed the comp (an empty list, status `verified`),
      so after a Helius / GeckoTerminal outage the portal could never verify it again. A comp an
      old empty verify left `verified` with no rows is not treated as sealed.
    - **Only a complete Helius scan seals** (review round 3). Helius reports when a page or a
      transaction batch failed (`reachedWindowStart: false`), and the fallbacks cannot show they saw
      the whole window (GeckoTerminal keeps about 300 trades per pool). Either answers **503
      `partial_scan`** and writes nothing, for both keys; verify again once Helius answers in full, or
      seal by hand with `set=`. Before this, a partial list was sealed and the portal's retry got 403.
    - **A wallet that needs a hand check inside the prize places blocks the seal** (`hand_check_needed`,
      with the wallets in `handCheck`). Its lookup failed or it holds 0 with a lock, so the wallet
      below it would otherwise be promoted into its money. One below the prize places does not block.
    - **Before the hold ends, the portal password only previews.** `force=1` returns the list as
      `preview` (`preview_only_hold_not_over`) and writes nothing. The master key may seal early; the
      verify answer and the dry run then say `sealedBeforeHoldEnd: true`.
    - **The dry run says what the seal came from.** Every read of this route with a sealed list carries
      `seal`: `verifiedBy`, `verifiedAt`, `holdEndsAt`, `sealedBeforeHoldEnd`, the buy `source` and
      its `coverage` (`complete`; `set by hand` for a `set=` list; `unrecorded` for a list sealed
      before this was stored, so check that one by hand). It is not part of the `sealHash`.
13. **The payer is pinned, not picked at send time.** A comp pays from the treasury, or from the
   vault project pinned on it with `payer=<project id>` at `/api/buycomp/start`. Pinning needs the
   master key in the header. `&from=` may name only one of those two (403 `payer_not_allowed`
   otherwise). A comp with a pin defaults to its pinned payer.

## The flow

All calls carry the key in the `x-premium-key` header. Steps 1 and 4 accept either key. Steps 2,
3 and 5 need the master key (`PREMIUM_ACCESS_KEY`) and refuse `BUYCOMP_KEY`. Never put the key in
a URL you paste anywhere: a key sent as `?key=` or in the body is refused for steps 2, 3 and 5, and
for every buy-comp POST.

```bash
K='x-premium-key: <master admin key — PREMIUM_ACCESS_KEY>'
B='https://clucknorris.app/api/buycomp/send?id=<comp id>'

# 1. Read. What is sealed, what is journaled, and the vault's dry run: payer balance, decimals,
#    caps, the mint-authority check, `action: "would-pay"` with the exact rows, and `sealHash`.
#    `seal` says who sealed the list, when, whether before the hold ended, and from which scan.
#    Check every row. The sealHash is what step 3 sends back.
curl -sS -H "$K" "$B&from=treasury"

# 2. (Only if verify missed someone.) Replace the sealed list by hand. Airdropper format,
#    "wallet, amount" per line, header optional. Returns the new count/total, the dry run and the
#    NEW sealHash (the old one no longer works).
curl -sS -X POST -H "$K" -H 'content-type: application/json' "$B" \
  --data-binary @- <<'EOF'
{"set": "4Gccq9pESbfNeKiW7M7qi587pYYiaQ4T4zLv3LcriGPs, 13722.42\n5WKKoF7LcDRsSfTYxccSEj7hejh9U5ZqcX74C7E5X7HG, 5301.74\n5EjuMxEyxbmja7Nn664CqF5CD47udkqR4dppqNTtDprQ, 4158.04\n5AXZPsqsQvXaWk3Mjwn4TfisFbTyvmFaodiFLcoaHS2B, 1920.20\nCwaM5dYLzya3V26VHQjnZVxh3iigrxbgVQJm4npPSBdo, 1651.25\n4tjf9BB9yEaTDcwewGf78WWz1KvvXY7wpU6AHp7SwSzS, 954.88",
 "note": "option B — pay all six who held (locked wallet was filed manual by the scanner)"}
EOF

# 3. Send — a SEPARATE POST from step 2 (one request carrying both is refused). Signs on Railway
#    with the payer's operator key. The payer is the treasury (default — the prize supply sits
#    there) or the project pinned on the comp with payer= at /api/buycomp/start (master key).
#    Any other &from= is refused. expect= is the sealHash from the dry run you just read; a
#    missing or different one is a 409 seal_changed and nothing is sent. That 409 carries no
#    hash: go back to step 1, read the rows, and use the sealHash that comes with them.
curl -sS -X POST -H "$K" "$B&run=1&from=treasury&expect=<sealHash from step 1 or 2>"

# 4. If anything came back `pending` (confirm timed out, or the broadcast errored): resolve it
#    against the chain. Landed → settled. Landed with an error → voided, owed again (the chain
#    holds a definitive record that no tokens moved). NOT FOUND → stays pending, however old: a
#    lagging node or one with a history gap answers null for a transfer that DID land, and
#    clearing it would pay that winner twice.
curl -sS -X POST -H "$K" "$B&sweep=1"

# 5. The ONLY way a not-found row is cleared: you check the signature on an explorer yourself, and
#    only if it truly never landed, clear it with the exact recorded signature.
curl -sS -X POST -H "$K" "$B&unpay=<wallet>&sig=<recorded sig>"
```

Re-running step 3 is safe: `owed` is the sealed list minus every journaled wallet, so a retry
after a 524 or a mid-run redeploy pays only whoever was not sent. The same `expect=` keeps working
across retries, because the hash covers the sealed list, not the journal.

**If step 3 answers 409 `payout_in_flight`,** another server-signed run holds the lock. It may be
your own earlier send still running after Cloudflare cut its response, so do not just send again.
GET the comp's payout state (step 1) to see what is journaled; its `runLock` says whether a run
still holds the lock and how long ago it last wrote (`ageMs`). Once that run has finished
(`runLock` is null), POST `&sweep=1` (step 4) to settle its pending rows. Then read the dry run
again and send step 3 with its `sealHash`. A live run refreshes the lock on every row. The lock only
frees itself 10 minutes after a crashed run's last journal write.

## The ROSE horse race (`bc_ec2e5f9669`)

Owner decision 2026-09-15: **Option B — pay all six who held**, 27,708.53 ROSE
(`RoSeiVjW5H48ucPAJh1LJGBBzPpqvsokfDGpgHXDtdF`), from the treasury. The six-line `set` block above
is that list; the unit test parses the same block to 6 rows / 27,708.53 as a guard against a
typo here. A75SX… is out (dumped 216,357 ROSE to a runner wallet mid-hold); CwaM5… is in (no
in-window sell or transfer; disposed 2026-09-13, after the hold ended on the 12th).

## What this is not

- Not a generic "send tokens to these addresses" endpoint. The address list is state on the comp,
  written by a separate audited call (`set=` with the master key, or verify), never in the same
  request as the send.
- Not armed by a flag. There is nothing to leave on: each send is one explicit POST with the admin
  key, and the journal makes the second POST a no-op.
- Not the lock-to-earn payout. `/api/cuna-stake/payout` still exports batches for the airdropper;
  moving it onto this pattern is the next step of the same ask.
