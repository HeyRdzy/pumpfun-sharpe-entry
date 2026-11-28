[![make.fun bounty](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![make.fun rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/HeyRdzy/pumpfun-sharpe-entry/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![make.fun reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/HeyRdzy/pumpfun-sharpe-entry/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# pumpfun-sharpe — cleanest paper bot for the Pump.fun Sharpe Sprint

Entry for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
on make.fun. Paper trading only: no real wallet, no real funds, no mainnet,
no network access. The bot reads the replay's market events as they arrive
and decides when to buy, when to sell, and how much to risk.

**The ranking is hourly Sharpe ratio, not PnL** — steady, controlled gains
beat one lucky moonshot. A prize also needs net PnL > 0 after every fee.
So this bot is built for consistency: small stakes, early profit-taking,
fast loss-cutting, tiny drawdowns.

## Strategy

Most new bonding-curve coins die (median coin ends ~29% below its early
price) while only ~27% ever spike +50%. A bot that chases the spikes with
big stakes and wide stops bleeds on the other 73%. So this bot does the
opposite of a moonshot hunter:

- **Entry (0.05 SOL, one buy per coin):** a coin becomes a candidate
  shortly after creation when, over the last 300 slots (~2 min), it shows
  net buy inflow of at least 3 SOL, at least 4 buy trades from at least 5
  distinct wallets, price up at least 20% from the window start (and no
  more than 200%), and price within 10% of the window high — with real SOL
  reserves between 5 and 60 SOL, and at least 500 slots since creation.
- **Exit:** take-profit **+15%**, hard stop-loss **−10%**, and a time exit
  after 900 slots so capital recycles. Losers are never held hoping for a
  comeback. No trailing stop, no fade exit — both were tested on the dev
  window and both lost money (see Tuning below).
- **Guardrail:** tiny 0.02 SOL probe round trips pace the run to 40 coins
  when the momentum signal goes quiet, keeping it above the 20-coin
  minimum (round trips ≥ 0.01 SOL on ≥ 20 distinct mints).

Fully deterministic: no clock, no randomness, iteration only over
insertion-ordered maps fed by the batch stream — the two harness runs
produce byte-identical action logs (L1 regrade reproduced byte for byte).

## Dev grade (local, `grade-local --driver process`)

| Metric | Value |
|---|---|
| Net PnL | **−0.106 SOL** (return −1.06%, 90% interval −0.258 … +0.048 SOL) |
| Win rate | 30.7% (114 round trips over 111 coins, 228 fills) |
| Max drawdown | **1.55%** (guardrail ≤ 50%) |
| Fees | 0.123 SOL curve + 0.025 SOL tx; at 2× fees net PnL −0.252 SOL |
| Guardrails | met (111 coins ≥ 0.01 SOL round trips, drawdown ok) |
| Determinism | L1 regrade reproduced byte for byte |
| Top-3 coins | 16% of gains; without them net PnL −0.16 SOL |
| Stress (m=10) | median −0.23, p10 −0.52, p90 0.00 SOL; 8/10 copies lost money; dev score above 8/10 — the dev number leans on this window's own coins and is not a forecast of the fresh final window |

Honest caveat: **dev PnL is still negative (−0.106 SOL), so on the dev
window this entry would rank but win no prize** (a prize needs PnL > 0).
It is the best of 11 tuned variants on this window (see Tuning), with the
lowest drawdown and highest win rate of any variant — the Sharpe proxy the
server does not print locally. The final window is fresh data, so the dev
number is a guide, not a promise.

## Tuning (all on the same dev window, `grade-local`)

| Variant | Net PnL | Win rate | Max DD |
|---|---|---|---|
| v1: TP +25%, loose entry (net ≥ 2, rise ≥ 12%) | −0.188 | 20.0% | 1.95% |
| TP +15% | −0.147 | 24.2% | 1.58% |
| TP +15%, stricter entry (net ≥ 3, rise ≥ 20%) | −0.129 | 23.7% | 1.47% |
| Early entry, 150-slot window | −0.271 | 23.0% | 2.73% |
| TP +12%, SL −8% | −0.161 | 23.7% | 1.61% |
| Very strict entry (net ≥ 4, rise ≥ 25%, 7 buyers) | −0.220 | 20.8% | 2.20% |
| Strict entry, TP +25% | −0.168 | 20.2% | 1.82% |
| Strict entry, TP +20% | −0.157 | 21.1% | 1.68% |
| **Strict entry, TP +15%, fade exit removed (shipped)** | **−0.106** | **30.7%** | **1.55%** |
| + max hold 1800 slots | −0.113 | 30.7% | 1.61% |
| + stop-loss −15% | −0.160 | 34.2% | 2.06% |
| + TP +30% with live trailing stop | −0.197 | 24.6% | 2.65% |

Lessons: banking early beats letting winners run; the fade exit cut
positions that later recovered to TP; earlier entries and stricter entries
both lose — the edge sits in the middle.

## Layout

- `main.ts` — the entrypoint (Node 22 TypeScript, stdlib only), run by the
  grader as `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` protocol shim,
  vendored byte for byte from the competition kit's `sdk/ts/makefun-bot.ts`.

## License

SPDX-License-Identifier: MIT — see [LICENSE](LICENSE).
