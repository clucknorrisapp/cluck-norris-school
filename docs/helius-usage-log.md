# Helius credit usage — daily tracking

**Plan:** 10,000,000 credits / month (Helius **Developer** tier).
**Upgraded Free (500k/mo) → Developer (10M/mo) on 2026-06-08.** The readings below were
captured earlier the SAME day while still on the FREE tier — whose ~500k/mo (~16.7k/day,
**~11.6/min**) budget the burn was well over, which is what tripped the credit cap that took
on-chain reads offline and motivated the failover layer (`lib/rpc.js`). From the upgrade
forward the 10M budget applies; the %-of-budget figures in the table are what each measured
rate means against the new 10M plan.
**Break-even budget (10M plan):** ~333,000 / day · ~13,900 / hour · **~231 / min** sustained.
Stay under these and we're within the 10M monthly plan.

> NOTE: the burn optimizations — vault tick **3m → 10m** + **shared per-tick position read**
> (~15× less vault RPC) — deployed ~09:00 CT on 2026-06-08. The cumulative counter before the
> 09:19 anchor includes pre-optimization burn, the post-upgrade catch-up, a USDC→SOL swap, and
> Claude-session testing — so the **clean optimized background rate is measured from 09:19 forward.**

## Readings (Central Time, 2026-06-08)
| Time (CT) | Cumulative | Δ credits | Δ min | rate (cr/min) | projected/day | notes |
|-----------|-----------:|----------:|------:|--------------:|--------------:|-------|
| 09:19 | 8,982 | — | — | — | — | baseline anchor (optimizations live; Claude testing stopped) |
| 09:30 | 10,561 | +1,579 | 11 | ~144 | ~207k | **62% of budget — under.** Window included Claude git pushes → redeploys (cold-cache boot ticks), so true steady-state is likely lower. |
| 11:23 | 22,827 | +12,266 | 113 | ~109 | ~157k | **47% of budget — under.** Nearly 2h window, cold-boot noise washed out → steady-state settling lower than the 09:30 reading, as expected. |
| 12:53 | 27,770 | +4,943 | 90 | ~55 | ~79k | **~24% of budget — well under.** Steady-state still dropping as boot/test noise fully clears; clean background burn ~55/min. |
| 14:18 | 39,824 | +12,054 | 85 | ~142 | ~204k | **~61% of budget — NOT steady-state.** Window dominated by Claude-session ops: rose-ray Raydium dry-run, repeated CLKN status/position polls, and the 3 position closes for the CLKN liquidity pull. CLKN vault now PAUSED (ticks early-return, no RPC), so background should drop from here. |
| 16:09 | 56,624 | +16,800 | 111 | ~151 | ~218k | **~65% of budget — STILL not steady-state.** Whole window was the CLKN staged redeploy: dozens of status/tick/dry-run/spread calls + a 9-min convergence watch, plus the vault unpaused and running both pools again. Expect the rate to fall once manual ops stop. |

_Each new reading: Δcredits ÷ Δmin = current background rate. Compare to the 231/min line._

## Monitoring (added 2026-11-30)

**Fixes 2026-12-01.** (1) The daily and hourly caller maps now fold into "other" independently against their own caps (the full day map had relabelled every new hourly entry "other" for the rest of the day). (2) Calls forwarded for clients by the public `/api/helius-rpc` proxy are labelled with the fixed caller `proxy` (`rpcFetch(url, init, { caller })`), never the client's JSON-RPC id; server-side callers keep their id-derived labels. (3) The caller alert needs 6 non-zero prior hours of the label's own history (see the rule table).

Owner ask: "monitor helius usage, to monitor for big spikes like when key got leaked". The readings above
were taken by hand from the Helius dashboard; since 2026-11-30 the server counts its own calls and watches them.

**What is counted.** Every call this server makes to Helius, by JSON-RPC method (or REST endpoint name), by a
caller label naming the subsystem, and by which key served it (`k1` = `HELIUS_API_KEY`, `k2` = `HELIUS_API_KEY_2`,
`other`; never the key itself). Two chokepoints cover everything: `rpc.rpcFetch` (the `rpcCall` wrappers, the
Orca/Meteora SDK reads, the public proxies) and `heliusUsage.hfetch(url, init, caller)` / `fetchAs(caller)` at the
~60 sites that talk to `mainnet.helius-rpc.com` or `api.helius.xyz` directly (the buy bots' `roseHeliusRpc`, the
holder/tool-gate checks, Wallet X-Ray, trace, snapshot, autopsy, the trade tape, hatchery, Normie Quest, the
web3.js `Connection`s). `hfetch` returns exactly what `fetch` returns; it only counts first. A call goes through
one of the two, never both. These are CALLS, not credits: the Enhanced-Transactions REST API bills far more per
request than a plain RPC read, so read the dashboard for credits and this for who is calling.

**Where to look.** `GET /api/helius-usage` (admin): the daily view as before, plus `hourly` (last 48 hours: total,
top callers, key split, busiest proxy IP), `keysUsed`, `monitor` (thresholds in force, last alerts, what would
alert right now) and `coverage` (this section in one paragraph). Data is persisted in the kv store: daily 14
days, per-hour detail 48 hours, per-hour totals 8 days, every map bounded.

**Alert rules.** A timer checks every 10 minutes. All alerts are SILENT to the private operator chat
(`operatorChatId() || OPERATOR_DM_FALLBACK`, through `tgSend`) — never a public room, X, or the OnlyRose room.

| Condition | Fires when |
|---|---|
| Hourly total | the last FULL hour is above `max(HELIUS_SPIKE_MIN_PER_HOUR, 600)` AND above `HELIUS_SPIKE_FACTOR` (3) x the median hourly total of the previous 7 days (hours available; from 6 to 23 hours of baseline the limit is `max(3 x the floor, factor x the median of the hours seen)`; under 6 hours nothing alerts) |
| One caller | a caller label is above 3x its own median hour and above `HELIUS_SPIKE_CALLER_MIN_PER_HOUR` (600). The median runs from the label's first non-zero hour in the 48 h window onward (later silent hours count as 0); a label whose span is under 6 hours has no history and is judged only against `HELIUS_SPIKE_NEW_CALLER_MIN_PER_HOUR` (5000, above the known steady bots at ~3,240/h; owner to tune). A steady new caller used to look infinite against a zero-filled median and sent false alerts on 2026-12-01. The hourly-total rule also still catches a heavy new caller, but only above its own limit, i.e. (factor - 1) x the hourly median |
| One proxy IP | a public-proxy IP made more than `HELIUS_PROXY_IP_ALERT_PER_HOUR` (2,000) REQUESTS in the last hour (requests, not billed calls: one open /bags tab sends about 20 signatures a request every minute; the billed calls are shown in the message, and the IP message says to rate-limit, not to rotate the key) |
| Daily pace | today's running total is on pace for more than `HELIUS_SPIKE_DAILY_FACTOR` (2) x the 7-day daily median and above `HELIUS_SPIKE_MIN_PER_DAY` (7200); not before 6 h into the day, not with fewer than 3 prior COMPARABLE days (days counted before the full-coverage build, `countingSince` in the usage blob, and the switch day itself are left out; the digest says "no comparable baseline yet" until then) |

One message per tick carries every new finding, with the numbers, the top callers or IPs, and the next step:
"check the Helius dashboard; if the calls are not ours, rotate the key". Dedupe: one alert per condition per
hour, and a sustained spike re-alerts at most every 6 hours. `tgSend` returns null on a failed send, so a send
that did not land marks nothing: the watermark and the digest date advance only after a delivered message, and
the next tick retries. A message is capped under Telegram's 4,096 characters: total and pace first, at most 10 IP and 10 caller lines, then "…and N more" (every finding is marked sent, so the rest is not re-sent each tick). Caller labels and IPs on the public proxy are client-controlled text and are escaped.

**Daily digest.** About 13:00 UTC (the first tick at or after `HELIUS_DIGEST_HOUR_UTC`), silent, to the same chat:
yesterday's total, the change against the 7-day median, the top 3 callers and the busiest proxy IP. Once per
UTC day, recorded only after a delivered send.

**Switches.** `HELIUS_SPIKE_ALERT_OFF=1` turns off the monitor AND the digest (counting continues). Thresholds
are env-tunable: `HELIUS_SPIKE_MIN_PER_HOUR`, `HELIUS_SPIKE_FACTOR`, `HELIUS_SPIKE_CALLER_MIN_PER_HOUR`,
`HELIUS_PROXY_IP_ALERT_PER_HOUR`, `HELIUS_SPIKE_MIN_PER_DAY`, `HELIUS_SPIKE_DAILY_FACTOR`, `HELIUS_DIGEST_HOUR_UTC`.
It runs inside the Telegram scheduler block, so it needs `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` set at boot
like the other alerts, and `SCHEDULERS_OFF=1` holds it off.

**What it cannot see: a leaked key used somewhere else.** The counters are on OUR server. A Helius key used from
anywhere else never passes through here, so a leaked key being drained from another machine shows up nowhere in
this data: this monitor catches OUR spikes (a runaway loop, a retry storm, someone farming the public proxy), not
a theft. Counts are also per server process. For a leak, use Helius's side:

1. **Access control on each key** (Helius dashboard, the key's settings): restrict by allowed domains / IP
   addresses so a copied key does not work from elsewhere, and restrict the RPC methods and the API surfaces
   the key may use. Our server's egress IP is what the key should be limited to where that is practical.
2. **Usage alerts** in the dashboard: turn on credit-usage alerts at the thresholds you want (for example 50% and 80%
   of the monthly plan, and a daily-spend alert if offered). This is the only detector for a key used outside our code.
3. **Rotate both keys** if anything looks wrong: create the new key, put it in Railway (`HELIUS_API_KEY`, and
   `HELIUS_API_KEY_2`), redeploy, then delete the old key in the Helius dashboard. Rotate `k1` and `k2` together; a
   leaked key stays valid until it is deleted there.
4. The usual cue that the calls are not ours: the Helius dashboard shows a jump that this endpoint's `hourly` series
   does not (`keysUsed` and the hourly totals stay flat while the dashboard climbs).

## The public proxy's budget (2026-12-22, SECURITY_SCAN G10 — reworked three times after review the same day)

`/api/helius-rpc` used to have only a per-IP REQUEST limiter (90/min, each request a batch of up to 25
calls). `lib/helius-proxy-guard.js` now admits each request in front of the forward, counting batch
MEMBERS. ⚠️ The first cut shared one transaction-path bucket the size of one client's share, so three
batches of `getLatestBlockhash` from one address made every other visitor's `sendTransaction` and status
poll answer 503 — a credit drain turned into an outage of every lock, burn, stake and payment. The second
cut had no shared lane ceiling at all, an hourly per-client lane cap that locked a whole IPv6 /64 out of
sends for ~50 minutes, a read "rate" that was a 60-second sum (300 reads in one second), a per-request
history the guard scanned on every call, and it spilled reads — `getLatestBlockhash` among them — to the
public node by default. Round 3 (2026-12-22):

- **The transaction lane** — `sendTransaction`, `getSignatureStatuses`, `getSignatureStatus`, and the
  three reads a "did it land / can it still land" decision is made of: `getLatestBlockhash`,
  `getBlockHeight`, `isBlockhashValid`. Helius only, **never spilled** and (round 4) **never failed
  over**, so a page never compares a status from one node with a height or a blockhash verdict from
  another. Limited per client (units and sends per 20 s — no hourly cap), and by
  a **shared lane rate** (a token bucket) that, when it is empty, refuses only clients ABOVE their fair
  share — the rate × 20 s ÷ the clients active in the last 20 s — never one under it.
- **Reads** — everything else, weighted by class. Per-client shares (60 s and hour), a **shared Helius
  read rate** (token bucket, small burst) and a shared read hour, with the same fair-share rule. A read
  over its fair share when the shared rate is spent **spills** — only to `HELIUS_PROXY_SPILL_URL` when
  set, else the `FALLBACK_RPC_URL` entries, and the public node only with
  `HELIUS_PROXY_OVERFLOW_PUBLIC=1` — with its **own** shared rate and per-client share, because that
  endpoint is also the server's own failover. With nowhere to spill, or for a DAS call (only Helius
  serves DAS), it is `503`.
- **Repeats** — the same single `getSignatureStatuses` / `getSignatureStatus` call from the same client
  inside 1 s is answered from the last Helius answer, not forwarded and not counted (two tabs, or a page
  plus its library, polling one signature).
- **Cost** — admission is O(sub-windows): each per-client counter is at most 20 fixed sub-window counts,
  keys idle for a window are evicted, and the key map is bounded (20,000). Timed in the test: 108,000
  admissions across 1,200 keys stay under 0.15 ms each with no growth.

Both shared buckets carry debt up to one fair-share window: what light clients take while a bucket is
empty is paid back before a client above its share gets in again, so the sustained total stays at the
rate (measured in the test: 30 lane clients → 4.2 calls/s, 40 readers → 3.1/s).

Client keys come from `lib/client-ip.js`: IPv4 per address, **IPv6 grouped by /64**, IPv4-mapped IPv6 as
the IPv4 address — for every per-IP limiter on the site, not only this one. (Round 4: the proxy's fair
share and floor use the coarser **fair key**, IPv6 by /56 — below.)

### Round 4 (2026-12-22, review R3-PX-01/03/04/06)

The review found that the round-3 fair share added up past its capacity. Each request was checked against
the identities active WHEN IT ARRIVED, so K identities arriving one after another took capacity × H(K).
In the reviewer's harmonic burst, 80 keys took 348 lane units in under a second. Every newcomer was then
under a share of one call, so every visitor's blockhash, send and status poll was refused for ~20 s.
Sustained (240 keys rotating), the proxy sent Helius 17.4 lane + 13.1 read units/s, and a visitor's
blockhash was refused 283 times out of 283. Round 4:

- **A floor per identity.** Every fair identity has a small guaranteed allowance per
  `HELIUS_PROXY_FLOOR_WINDOW_MS` (60 s): **20 lane units, of which 2 `sendTransaction`, and 12 non-DAS read
  units**. That is one transaction flow plus a page's few reads.
  - While an identity's TOTAL use in the window stays inside that, nothing another client does gets it
    refused. The floor bypasses the shared lane, send and read rates, the shared read hour and the fair
    share.
  - It never bypasses the client's own per-client shares, and it never carries DAS.
  - Floor traffic is charged to the shared buckets (as debt), so heavy clients wait longer.
- **The fair share is bounded.** Every unit admitted while a shared rate is empty is counted per fair
  window, across all identities. A fair-share admission needs room under the window's capacity (80 lane
  units, 60 read units), so arrival order cannot add up past it.
- **Fair identity = IPv4 address or IPv6 /56** (`HELIUS_PROXY_V6_FAIR_PREFIX`). The 256 /64s of one
  delegation get one fair share and one floor between them.
  - The per-client SHARES stay per /64. Aggregating them would let one heavy device lock the other devices
    of its /56 out of sends for a window (the round-3 neighbour lock-out).
  - The shared bound no longer depends on them.
  - The cost: devices on one /56 (a home, some mobile carriers) share one floor.
- ~~**A shared `sendTransaction` rate** (`HELIUS_PROXY_SEND_RATE` 0.7/s, burst 1)~~ — **REMOVED as a
  default in round 5** (below): it refused real users' sends that Helius would have taken, and gave a
  junk sender a share of 0.7/s to take from them. The knob is still there, default `0` = off.
- **No budget-free failover for strangers' calls.** The route forwards to Helius alone (`rpcFetch` with
  `endpoints: [helius]`).
  - Before, the default list replayed every Helius 429 to `FALLBACK_RPC_URL`, the second Helius key and
    the public node, with no budget, for every caller.
  - A send and every lane call stay on Helius. A read that Helius refuses or does not answer fails over
    only to the spill endpoints (the public node only with `HELIUS_PROXY_OVERFLOW_PUBLIC=1`, never the
    second key), and only inside the spill budget.
  - `lib/rpc.js` is unchanged: the engines, payouts and every other server caller fail over exactly as
    before.
  - ⚠️ The availability trade-off: during a Helius outage, proxy lane calls fail instead of falling back.
- **An unknown send outcome is `502` ambiguous.** A send whose upstream fetch threw, whose answer could
  not be read, or that the upstream answered 5xx or not-JSON is answered `502` with a JSON-RPC error
  carrying `error.data.ambiguous: true`: "it may be on chain, check its signature before sending again".
  - It used to be `500 {"error":"fetch failed"}`, which `CluckUtil.rpc` read as "refused, retrying is
    safe".
  - Nothing an upstream answers carries `notForwarded` (the route strips it), so only a refusal made here
    has it.
  - Helius's own 429 on a send (its rate limit: not accepted) is relayed as `429` without `notForwarded`,
    and since round 5 WITH `error.data.notAccepted: true` + `retryAfterSec` (below).
- **Repeat polls respect the slot.** The repeat cache keeps, per client, the newest `context.slot` a lane
  answer gave it, and never serves a cached status older than that. So the expiry proof's status re-read,
  made right after `isBlockhashValid`, is forwarded rather than answered with the earlier status.

Measured (the reviewer's simulations run against this code; `scripts/sec-helius-proxy-budget-test.cjs`
pins the bounds). Every visitor is a fresh IPv4 address and a fresh IPv6 address in another /56. Each
visitor flow is one blockhash, one send, ~10 polls, a height, a validity check and two reads.

| Attack | Round 3 | Round 4 |
|---|---|---|
| Harmonic burst, 80 /64s of one /56 | 348 lane + 261 read units; visitors refused ~20 s | 80 + 60, all on the shared rates; visitors' flows admitted at +1, 5, 10, 15, 19 s |
| Harmonic burst, 80 IPv4 addresses | 348 + 261; visitors refused | 322 + 221 (222 + 136 of it their floors); visitors admitted |
| Sustained 5 min, 240 /64s of one /56 | 17.4 lane + 13.1 read/s; visitors' blockhash refused 283/283 | 2.0 + 1.4/s; 20 visitor flows and 114 reads, 0 refused |
| Sustained 5 min, 240 IPv4 addresses (or /56s) | 17.4 + 13.1/s | 12.9 + 8.7/s (9.5 + 6.2/s of it floors); 0 refused |
| 5 junk senders, 120 s | 4.0 sends/s through (plan: 1/s) | 0.5–0.6/s; every visitor's first two sends a minute admitted (a visitor sending 6 a minute waits for the rest: in the reviewer's sim 8 of its 12 were `429` NOT sent + `Retry-After`, resendable). **Round 5 dropped the shared send rate that bought this row** — see "Round 5" for what governs sends now |

⚠️ **The owner's trade-off: what a Sybil keeps.** N IPv4 addresses (or N IPv6 /56s) can always push N ×
the floor through to Helius, on top of the shared rates:
- N × (20 lane + 12 read units) a minute, about 0.53 × N units/s;
- N × 2 sends a minute.

The floors alone reach the plan's 10 RPS at about 19 identities, and its 1 send/s at about 30. Helius then
429s, which lands on everyone's Helius calls, the server's own included. That is the price of "a visitor's
own transaction is never refused because strangers are busy".

Setting `HELIUS_PROXY_FLOOR_LANE_UNITS`, `HELIUS_PROXY_FLOOR_SENDS` and `HELIUS_PROXY_FLOOR_READ_UNITS` to
0 turns the floor off and goes back to the shared bound alone. With the floor off, the same 240-identity
flood refused visitors' blockhash 44–59 times and their polls 100–110 times in 5 minutes.

There is **no monthly or daily credit hard stop** in the code. The usage monitor above is the only thing
that sees a month running hot.

Answers: one client over its own share → `429` + `Retry-After`; **Helius's own `429` (round 5) → `429` +
`Retry-After` with `error.data.notAccepted: true`, never `notForwarded`**; a lane call with the shared rates spent,
its fair share gone and its floor spent → `429` + `Retry-After`; a spent read rate with nowhere to spill
and the floor spent → `503` + `Retry-After`; a bad batch shape → `400` / `413`. Every refusal is JSON-RPC shaped and carries `error.data.notForwarded:
true` and `error.data.retryAfterSec`. **A refused request that carried `sendTransaction` is always `429`
and says the transaction was NOT sent**. A send that was forwarded and got an UPSTREAM 5xx, a thrown
fetch or an unreadable answer is passed on as `502` with `error.data.ambiguous: true` (round 4). So
`notForwarded` from this route always means "nothing left this server, safe to resend the same signed
bytes" (the Locker Room reads a 429/503 that way), and `notAccepted` at `429` means "Helius would not take
it yet, resend the same signed bytes after `retryAfterSec`". `CluckUtil.rpc` tags such an error
`notForwarded` or `notAccepted`, with `retryAfterSec`, and `CluckUtil.sendOutcome(e)` names the three
outcomes of a send: `refused` / `notAccepted` / `ambiguous`. The Seeker app (submit, confirm, the
SKR-pass recovery search, Rent Reclaim) and the Airdropper (blockhash, confirm polls, ATA checks,
Reconcile) wait both out instead of failing. The server
logs `[helius-rpc] proxy read share of Helius spent — reads are spilling`, `[helius-rpc] shared read budget spent with nowhere to spill`,
`[helius-rpc] shared transaction-lane rate spent` and `[helius-rpc] budget sizing:` (at boot, when a knob breaks the
sizing below) at most once a minute each.

### Round 5 (2026-12-22, review of round 4) — what governs sends now

**There is no shared `sendTransaction` rate by default** (`HELIUS_PROXY_SEND_RATE` unset or `0`). The
round-4 rate (0.7/s) sat under the plan's 1/s, so it refused real users' sends that Helius would have
taken, and a junk sender's sends spent the same 0.7/s. A user refused is as bad as a stranger spending the
plan. What governs a send now:

1. **The per-client send caps** (16 sends and 60 lane units per 20 s per /64) and the shared lane rate
   with its bounded fair share. Every send is also a lane unit.
2. **The floor** (2 sends a minute per identity), as before.
3. **Helius's own 1 send/s.** A Helius `429` is relayed as `429` + `Retry-After` with
   `error.data.notAccepted: true` and `retryAfterSec` (Helius's `Retry-After`, seconds or an HTTP date,
   clamped 1–30 s, default 1). It is never `notForwarded`, and the route strips `notAccepted` from any
   upstream body, so a page sees it only when Helius really refused. Every client path that resends the
   same signed bytes after a `notForwarded` refusal does the same on it: Seeker `submitSigned` and
   Rent Reclaim, and the Airdropper's blockhash and confirm waits (the Seeker blockhash reads too). The
   web pages that send once through `CluckUtil.rpc` (Locker Room, CUNA lock, Hub pay, Project Burn,
   Firepit, LP Rescue, Token Lock and others) do NOT resend: they say "not sent" and the person signs
   again. Same bytes only, never re-signed. One signature executes once, so a resend can never
   double-spend. After a `notAccepted`, `submitSigned` treats any later refusal of those bytes ("already
   processed", a late BlockhashNotFound) as MAY HAVE LANDED, never as failed, and lets the confirm poll
   decide. Each resend waits `Retry-After` plus up to 400 ms of jitter, so clients told "1 s" do not
   stay phase-locked to Helius's refill.

**The three outcomes of a send** (`CluckUtil.sendOutcome`):
- `refused` — answered below 500: a node refusal (bad transaction, at 200) or our `notForwarded`. It did
  not land.
- `notAccepted` — Helius's 429. It did not land; resend the same bytes after the wait.
- `ambiguous` — a 5xx, an unreadable answer, or a network error. It MAY have landed. Check the
  signature; never resend blind, never call it failed.

A `notAccepted` tag on anything but a 429 is not believed.

Measured with throwaway simulations (not committed; the bounds they found are pinned in
`scripts/sec-helius-proxy-budget-test.cjs`, "Round 5"): the real guard plus a model of Helius's 1/s in two
shapes, a token bucket and a fixed one-second window, 6 jittered seeds each. The client resends after
max(250 ms, `retryAfterSec`) within a 30 s budget per batch. Round 4 ran with its 0.7/s send rate and no
`notAccepted` handling.

| Scenario | Round 4 | Round 5 |
|---|---|---|
| Reclaim (12 batches) vs J junk IPs, guard only | J=0–1: 12/12 in 21 s; J=2: 42 s; J=3: 10 sent, 2 expired; J=6: 4 sent, 2 not sent, 6 expired; J=10: 4 / 3 / 5 | 12/12 in 11 s for J ≤ 6, 15 s at J=10. Junk past the guard 1.0 / 2.0 / 3.0 / 4.5 / 4.4 sends/s at J=1/2/3/6/10 (the lane bounds it; Helius 429s the excess) |
| …with Helius modelled, bucket | J=1: 3–11 sent; J=6: 2–5; J=10: 3–6 | 12/12 for every J, in 11–50 s (J=10: 26–50 s) |
| …with Helius modelled, window | J=6: 3–5 sent | J ≤ 3: 12/12 within ~30 s; J=6: median 12, worst 7 sent + 3 not sent + 2 expired; J=10: median 10, worst 7 |
| 4 reclaims at once (3 s apart) | the 4th: 3 sent, 1 not sent, 8 expired | builder's run: all 12/12 (11, 24, 30, 42 s). The verifier's independent sim (bucket model, 20 trials): 11 of 20 end one reclaim at 11 sent + 1 not sent |
| 6 reclaims at once | the last three 2–3 sent | builder's run: the first four 12/12, the last two 11 + 1 not sent. The verifier's sim: in 17–20 of 20 trials one or two reclaims lose 3–8 batches past the blockhash's life. Helius's 1/s for the whole site is the hard limit; jitter was added after these runs |
| Junk senders vs a visitor sending 12, guard only | K=1–8: the visitor refused 8 of 12; junk 0.39–0.67 sends/s | the visitor refused 0 of 12; junk 0.80 / 1.60 / 4.00 / 4.06 sends/s past the guard at K=1/2/5/8 |
| …with Helius modelled | K=5: 0–2 of 5 refused; K=8: 0–3 refused | bucket model: 0 refused at every K. Window model with the visitor at a random phase (verifier): a median 1–7 of 12 'not sent' at K=5–10, worst 10 of 12 |

⚠️ **What round 5 trades.**
- Junk sends now reach Helius at up to the lane bound (~4/s) instead of 0.7/s. Helius 429s what is
  over 1/s, and those 429s land on the server's own sends too. `lib/rpc.js` fails a server write's 429
  over to `FALLBACK_RPC_URL` / the second key / the public node, so payouts and engines keep sending.
- An attempt Helius 429'd still counts against that client's own caps. It is not refunded, because a
  refund would let junk retry faster.
- One degenerate case: junk exactly phase-locked to Helius's refill on a 250 ms grid. At K=5, both
  Helius models refused the visitor 3 of 3. It burned its own 16-per-20 s cap on 429'd attempts, and
  client jitter did not help. Randomised arrivals never did this.
- Six or more reclaims at the same second exceed Helius's 1/s whatever the proxy does.
- Pages that send through `CluckWallet` / `CluckUtil.rpc` without a resend loop (Locker Room, CUNA
  staking, Hub pay, Project Burn, Firepit, LP rescue, Buy Special dashboard, Token Lock, Wallet
  Checkup, the tools pass) do not resend on `notAccepted`. `sendRefused` is true for it, so they say
  "not sent" and ask for a new signature: honest, but a second approval.

Also in round 5:
- **Project Burn** keeps an expired-unknown hold when the balance re-read answers `walletBalance: null`.
  It used to read null as "0" and release.
- **Token Lock**: "dropped" also needs `getBlockHeight` past the transaction's `lastValidBlockHeight`.
  `/api/token-metadata/prepare` and `/api/token-authority/prepare` now return `blockhash` +
  `lastValidBlockHeight`.

After round 5 (a review of the merge with the accessibility branch):
- **Token Lock** now sends through `CluckUtil.rpc` like the pages listed above. Its own `rpc()` ignored
  the HTTP status, so a 5xx, a non-JSON body or a dropped connection read as "send failed" and SIGN came
  back. Now no clear answer keeps the wallet's own signature on screen, keeps checking the chain with it,
  and holds every signing button on the page until the token is re-loaded
  (`scripts/sec-token-lock-send-test.cjs`). While a send runs, nothing else on the page can start one
  (the other revoke, BUILD UPDATE / LOCK, a fresh SIGN). LOAD waits for it to settle once the signed
  transaction is handed to the network; before that LOAD abandons it, so a wallet that never answers
  cannot lock the page, and anything it signs later is never sent. A change confirmed since the last
  LOAD is not offered again until the next one, and a rebuild or plan built for a token that LOAD
  replaced is dropped. LOAD shows no controls while it reads, only its own read may land (an older,
  slower one is dropped). A hold is lifted only on evidence about the held transaction — a status at
  `confirmed` or `finalized` (landed, or landed and failed; `processed` is not enough), or one
  `getEpochInfo` answer whose confirmed height is past its last valid height — and only by a read taken
  at or after the slot that evidence was seen at (`/api/token-metadata/read?minSlot=`, forwarded as
  `minContextSlot`; the answer carries `contextSlot`, and the page asks again a few times while the node
  catches up). A read alone, a failed read, an older read, or a read of another token changes nothing.
  Only the newest BUILD may land, none during a send, a rebuild, a LOAD or a wallet change, and each SIGN
  signs the plan it was drawn with — only for the wallet it was built for, while that wallet is the
  update authority. A BUILD whose server read differs from what LOAD showed draws nothing, and the LOCK
  card prints the URI it freezes. Signing is off while the mint box shows a token other than the one
  loaded, and the mint is printed on the state and plan cards. The wallet's signature is on screen from
  the moment the send is handed over (`scripts/sec-token-lock-page-test.cjs` drives the whole page).
  "Dropped — nothing changed" reads the expiry the same way: height and slot from one `getEpochInfo`
  answer (a lagging node reports a lower height), then `getSignatureStatuses` at or after that slot.
- **Hub pay** moves both pay buttons together. While one payment waits on the wallet the other is off,
  and a wallet error after approval holds both until a reload. Before, PAY IN CLKN stayed live after a
  SOL payment's wallet error and could pay a second month (`scripts/sec-send-outcome-test.cjs`). Both
  also stay off while a payment is still being verified, including in a browser that cannot save it,
  and while a payment is in the wallet — a SUBMIT-box check finishing meanwhile turned them back on.
  Checking a pasted signature only ever clears the record of that same payment
  A refusal that may have moved money (outside every quote's window, short, from a non-operator wallet,
  already used, quote gone) keeps the record and its signature on screen until the person clears it;
  only a payment that failed on chain is dropped on its own. A wallet error after approval is kept as a
  record too, and offered for clearing only once its blockhash can no longer land. PAY refuses a quote
  within five minutes of expiry and a wallet that is not an operator wallet before asking the wallet.
  Only an answer the server marks `verdict: true` offers that clear — a 429, a 5xx, payments switched off,
  the project not approved right now, an edge or proxy page, or a refusal of the signature string keep
  it and retry. A signed payment records its blockhash and last valid height; it is not sent once that
  height has passed (one `getBlockHeight` before the send), and a record that never landed is dropped
  only when the server's own last answer was "not visible on chain" AND on proof — one `getEpochInfo`
  answer past that height, then `getSignatureStatuses` at or after its slot with no status — instead of
  holding PAY off until its quote ages out. One payment at a time across tabs (Web Locks where the
  browser has them; a record another tab wrote is never replaced). A wallet's signature in base64 or
  bytes is converted; one the page cannot read keeps the hold (`scripts/sec-hub-pay-page-test.cjs`).
- The public `GET /api/verify-sol-payment` is retired (410): it read the chain on every call and had
  issued nothing since 2026-09-10. No client called it.

**Sizing** (from the pages' call patterns, read from the code — estimates, not measurements):

| Use | What it sends | Fits because |
|---|---|---|
| The plan | 10 RPC/s, 1 sendTransaction/s, 2 DAS/s, 1M credits/month (~1,400/hour) for the WHOLE site | the proxy is held to 4 lane + 3 read units/s (≤ 0.6 DAS/s), leaving ≥30% of 10/s and of 2/s to the server's own callers — lib/rpc.js users, the CUNA lock scan's ~1/s getProgramAccountsV2, engines, payouts. A knob that eats that share is named at boot |
| Airdropper, 5,000 rows of a fresh token | parse: ~50 getMultipleAccounts; send: 625 transactions, each a blockhash + ~3 one-second polls, ~5 s apart (wallet approvals) | ≈0.8 lane calls/s — under one client's 60 per 20 s, no hourly cap to run into (the test runs the whole drop: zero refusals) |
| Seeker Rent Reclaim, 300 accounts | 12 batches signed in one prompt, submitted 1 s apart, then 1/s confirms; a few single-account retries | 16 sends per 20 s per client; a send the proxy refuses or Helius 429s (`notAccepted`) is resent with the same bytes after Retry-After, and is never re-planned as singles. Helius's own 1 send/s is what paces it now (round 5) |
| SKR-pass recovery | up to ~150 history reads (2 units each) | waits out Retry-After (up to 90 s a check) and remembers what it already ruled out, so a busy wallet converges over a few checks |
| Locker Room / CUNA staking / Project Burn / Token Lock | status every 1.5–3 s while confirming | under the per-client lane share; repeats inside 1 s are served from the last answer |
| A busy evening | a few dozen visitors, a handful confirming at once | lane demand ~1–4/s against a 4/s rate; when it is full the busiest clients wait seconds, a client sending one transaction does not |

⚠️ These ceilings stop a flood and keep the per-second limits; they do not keep sustained use inside a 1M
month (4 + 3 units/s for an hour is far over ~1,400 credits). The usage monitor above is what catches a
month running hot. The honest limit of any shared ceiling: a flood spread over more addresses than the
lane has units per window (80) puts every client — the flooder's and everyone else's — over a fair share
of less than one call. Since round 4 the floor is what still lets each light visitor through, and it is
also what a flood that wide keeps (N × the floor, above).

| Env | Default | Meaning |
|---|---|---|
| `HELIUS_PROXY_BUDGET_OFF` | unset | `1` turns the budget off (allowlist, batch cap, per-IP request limiter stay) |
| `HELIUS_PROXY_WINDOW_MS` | 60000 | the per-client READ window |
| `HELIUS_PROXY_IP_UNITS` | 75 | one client's read units per window; a read batch heavier than this is `413` |
| `HELIUS_PROXY_IP_HOUR_UNITS` | 750 | one client's read units per hour (10% of the read hour) |
| `HELIUS_PROXY_READ_RATE` | 3 | the shared Helius read rate, units/s (`0` = off) |
| `HELIUS_PROXY_READ_BURST` | 15 | the read bucket's burst |
| `HELIUS_PROXY_READ_HOUR_UNITS` | 7500 | the shared Helius read units per hour |
| `HELIUS_PROXY_TX_WINDOW_MS` | 20000 | the per-client lane window |
| `HELIUS_PROXY_TX_IP_UNITS` | 60 | one client's lane calls per lane window (a 1/s poller plus its blockhash reads uses ~25) |
| `HELIUS_PROXY_TX_IP_SENDS` | 16 | one client's `sendTransaction` per lane window (a 12-batch reclaim plus retries) |
| `HELIUS_PROXY_LANE_RATE` | 4 | the shared lane rate, calls/s (`0` = off) |
| `HELIUS_PROXY_LANE_BURST` | 20 | the lane bucket's burst |
| `HELIUS_PROXY_FAIR_WINDOW_MS` | 20000 | the window a client's fair share of a shared rate is measured over; the fair-share total per window is the rate × this |
| `HELIUS_PROXY_V6_FAIR_PREFIX` | 56 | the IPv6 prefix one fair identity covers, for the fair share and the floor (clamped /16../64; per-client shares stay /64) |
| `HELIUS_PROXY_SEND_RATE` | 0 (off) | an OPTIONAL shared `sendTransaction` rate, sends/s. **Unset or `0` = no shared send rate (round 5)**: Helius's own 1/s governs, and its `429` reaches the client as `notAccepted` (same bytes resent). Set it only to hold the proxy's sends below the plan for the server's own; warned at boot when it leaves those less than 30% of the plan. A floor send bypasses it |
| `HELIUS_PROXY_SEND_BURST` | 1 | the send bucket's burst (only with a send rate set) |
| `HELIUS_PROXY_FLOOR_WINDOW_MS` | 60000 | the floor window (`0` = no floor; under 10 s is warned at boot) |
| `HELIUS_PROXY_FLOOR_LANE_UNITS` | 20 | lane units per identity per floor window that no other client can get refused (`0` = no lane floor) |
| `HELIUS_PROXY_FLOOR_SENDS` | 2 | of those, sendTransaction (`0` = no send floor; it only matters when the lane is full or a send rate is set) |
| `HELIUS_PROXY_FLOOR_READ_UNITS` | 12 | non-DAS read units per identity per floor window (`0` = no read floor) |
| `HELIUS_PROXY_SPILL_URL` | unset | comma-separated non-Helius RPC URLs reads spill to; unset = the `FALLBACK_RPC_URL` entries |
| `HELIUS_PROXY_OVERFLOW_PUBLIC` | off | `1` adds the public node to the spill (it is the server's own last resort; off since round 3) |
| `HELIUS_PROXY_SPILL_RATE` | 2 | the spill's shared rate, units/s |
| `HELIUS_PROXY_SPILL_BURST` | 20 | the spill bucket's burst |
| `HELIUS_PROXY_SPILL_IP_UNITS` | 40 | one client's spilled read units per read window |
| `HELIUS_PROXY_REPEAT_MS` | 1000 | a repeated single status poll inside this is answered from the last answer (`0` = off) |
| `HELIUS_PLAN_RPS` / `HELIUS_PLAN_DAS_RPS` / `HELIUS_PLAN_SEND_RPS` | 10 / 2 / 1 | the plan, for the boot sizing check |
| `HELIUS_PROXY_INTERNAL_SHARE` | 0.3 | the share of the plan the boot check keeps for the server's own callers |
| `HELIUS_PROXY_WEIGHT_DAS` | 5 | units per DAS call (getAsset, getAssetsByOwner, searchAssets, getAssetsByGroup, getTokenAccounts) |
| `HELIUS_PROXY_WEIGHT_HISTORY` | 2 | units per history call (getSignaturesForAddress, getTransaction, getParsedTransaction(s), getTokenLargestAccounts) |
| `HELIUS_PROXY_DAS_PER_BATCH` | 2 | DAS calls allowed in one batch |
| `HELIUS_PROXY_MAX_LIMIT` | 100 | the largest `limit` a list call may ask for; getSignaturesForAddress and the DAS list calls must pass one (over it is REFUSED, never clamped — a clamped page reads as the end of the list) |
| `HELIUS_PROXY_MAX_PAGE` | 10 | the deepest DAS `page` |

Retired (ignored, and named at boot if still set): `HELIUS_PROXY_READ_UNITS` (the 60 s shared read sum,
now `HELIUS_PROXY_READ_RATE`), `HELIUS_PROXY_TX_IP_HOUR_UNITS` (the hourly lane cap), and from the first
rework `HELIUS_PROXY_SEND_UNITS`, `HELIUS_PROXY_HOUR_UNITS`. Every other unit is 1. Regressions:
`scripts/sec-helius-proxy-budget-test.cjs` (the guard and the route), `scripts/sec-helius-proxy-upstream-test.cjs`
(the route against a stubbed Helius, offline: ambiguous sends, the failover policy, the repeat cache's
slots) and `scripts/sec-helius-client-patience-test.cjs` (the pages).
