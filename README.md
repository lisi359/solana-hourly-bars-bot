# Free Solana Hourly Bars Sprint Bot

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/lisi359/solana-hourly-bars-bot/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/lisi359/solana-hourly-bars-bot/reward.svg)

Entry for [Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid) on make.fun](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e).

`main.ts` (Node 22, standard library only) is a deterministic paper-trading
bot for the `agent-fun/bars-replay/v1` hourly-bars replay. It scores each
symbol by a blend of 12h/36h momentum, holds the top 5 above a small
threshold equal-weighted under the weight cap, and scales total exposure by
market breadth (median score and share of positive symbols) so it de-risks
into cash in broad downtrends instead of riding beta like buy-and-hold.
Rebalancing every second bar with a 1.5%-of-equity band keeps turnover low.
No clock, no randomness, no network: the same stream always produces the
same orders. Paper money only.
