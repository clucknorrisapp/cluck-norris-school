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
