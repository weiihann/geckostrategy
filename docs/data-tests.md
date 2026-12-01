# Data tests, 1 Dec 2026

Four tests ran against the CoinGecko Pro API on the first day. They settle two design points for GeckoStrategy: which pools the default backtest group contains, and whether an exact fill tier is possible. Every raw response is cached in `data/coingecko.sqlite`, keyed by URL. Each script under `scripts/day1/` writes its result to `research/day1/`. Reruns at the same cutoff read the cache and spend no credits.

Credits spent on these tests: 189 of the 500,000 monthly allowance.

## 1. Dead pools keep their data, but megafilter stops listing them

Seven PumpSwap pools with under $100 of reserves, created 60 days earlier, all returned data.

| Endpoint | Result on 7 dead pools |
|---|---|
| Pool OHLCV, hourly | 7 of 7, candles from the creation hour |
| Token OHLCV with `include_inactive_source=true` | 7 of 7 |
| Token OHLCV without the flag | 404 on 2 of 2 probed |
| Trades in range, first week | 7 of 7, first trade within minutes of creation |

Megafilter lists pools by creation window, but the listing thins out as the window ages. One hour of creation was sampled at each age.

| Age | Pools listed in one hour | Under $100 |
|---|---|---|
| 0 to 5 days | 118 to 246 | 65% to 90% |
| 7 days | 33 | 55% |
| 10 days | 14 | 0% |
| 14 to 30 days | 5 to 18 | 0% to 33% |

About 150 PumpSwap pools are created per hour. Megafilter keeps dead pools for about 5 to 6 days, then drops them.

Decision: the default pool group is every pool recorded by the forward recorder from 2 Dec 2026 onward. Windows before that date carry a bias warning with the table above, because megafilter only lists their survivors.

## 2. Trade history reaches PumpSwap's launch

Three pools created 12, 17 and 20 months ago each returned trades from their first hour. The oldest, created on 10 Apr 2025, has its first trade 12 minutes after creation. Backtests can read trades for any pool they know about.

## 3. The composition is not the curve, so the exact tier stays off

Pool data with `include_composition=true` returns the vault balances. Three actively traded pools were rebuilt backward from that composition through their trades.

| Pool | Quote SOL | Trades | Pricing ratio over composition ratio | Fitted fee |
|---|---|---|---|---|
| GqC6zJ… | 20.7 | 1,500 | 15% to 22% | 20 bps |
| 8L43oG… | 2,043 | 806 | 0.87% | 24 bps |
| D4vs4b… | 488 | 852 | 3.3% | 51 bps |

On the 2,043 SOL pool, the implied fee is +112 bps on 748 buys and −62 bps on 58 sells under the composition ratio. The split is symmetric around a 25 bps fee, so the trader's fee is 25 bps and the composition ratio sits 0.87% off the pool's pricing ratio. The offset varies by pool and reaches 22%.

Scale is also off. Pairs of consecutive same-side trades measure depth without a fee or ratio assumption, since the fee cancels in the price ratio. On the two pools with trades over 0.1% of the pool, that depth is 0.88× the composition balance at the median, on both the SOL and the base side.

The depth regression in the handoff is mis-specified. It regresses the price change between two trades on the mean of both flows, but only the later trade moves that price. On the same data, the corrected regressor doubles the fitted Q. With it, the fitted depth is 0.89 to 1.09× the composition balance on the three dense pools, which is consistent with the composition overstating depth by about 12%.

Three more facts: `pool_fee_percentage` is null on every PumpSwap pool. `liquidity_events` returned zero events on the three live pools and one remove event on a pool that was rugged two minutes after creation. Output errors are the same for trades that share a second with a neighbour and for isolated trades, so the order of trades inside a block does not matter at this precision.

Decisions:
- The exact tier stays off. Vault balances differ from the curve in both ratio and scale.
- Fills use the approximate tier with the corrected regressor in `src/engine/depth.ts`.
- Fill depth is 0.85 × the fitted Q, which covers the 12% overstatement with a margin.
- The fee is 25 bps per side.

Limits: only three pools in the 1 to 3 day band had dense trading, so the 20 pool re-tune could not run. The recorder's data from 2 Dec onward can re-tune it later. A public RPC probe of the vault balances failed with a parameter error and was not retried.

## 4. Recorder runs hourly

`scripts/record-pools.ts` lists every PumpSwap pool created in the last N complete hours and inserts them into `recorded_pools`. The insert ignores duplicates. One run over two hours listed 298 pools for 15 credits. A systemd user timer runs it every hour with a two hour window, so one missed run loses nothing.
