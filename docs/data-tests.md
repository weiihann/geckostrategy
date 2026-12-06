# Data tests, 1 Dec 2026

Four tests ran against the CoinGecko Pro API on the first day. They settle two design points for GeckoStrategy: which pools the default backtest group contains, and whether an exact fill tier is possible. Every raw response is cached in `data/coingecko.sqlite`, keyed by URL. Each script under `scripts/day1/` writes its result to `research/day1/`. Reruns at the same cutoff read the cache and spend no credits.

Credits: the surviving call logs under `data/` sum to 147. Several reruns overwrote their logs, and the cache held 219 pages before any ingest run, so the day-1 total is about 230 of the 500,000 monthly allowance. The whole first day, including the engine's ingest runs and two real backtests, spent about 2,000.

A bug found by the trail audit on the same day: `poolOhlcv` sent its time bound as `beforeTimestamp` and the API ignores unknown parameters, so bounded candle requests returned the newest candles. The wrapper now maps every query name to the API's snake_case and floors the bound to whole seconds. `src/ingest/coingecko.test.ts` fails if a camelCase name comes back. The candle results below were rerun after the fix.

## 1. Dead pools keep their data, and megafilter thins out as windows age

Seven PumpSwap pools with under $100 of reserves, created 60 days earlier, all returned data.

| Endpoint | Result on 7 dead pools |
|---|---|
| Pool OHLCV, hourly, bounded to the first week | 7 of 7, first candle in the creation hour, last candle when trading stopped |
| Token OHLCV with `include_inactive_source=true` | 7 of 7, 1 to 16 daily rows |
| Token OHLCV without the flag | 3 of 5 probed returned rows, 2 returned 404 |
| Trades in range, first week | 7 of 7, first trade within minutes of creation |

Megafilter lists pools by creation window, but the listing thins as the window ages. One hour of creation was sampled at each age. The per-hour figure is 20 rows divided by the time span of the first page, and the under-$100 share comes from those 20 rows.

| Age | Pools listed per hour, estimated | Under $100 |
|---|---|---|
| 0 to 5 days | 118 to 246 | 65% to 90% |
| 7 days | 33 | 55% |
| 10 days | 14 | 0% |
| 14 to 30 days | 5 to 18 | 0% to 33% |

The recorder corroborates the recent rate with 278 new pools in two hours. Megafilter keeps most dead pools for about 5 days, then lists fewer and fewer of them.

Decision: the default pool group is every pool the forward recorder has seen, from its earliest hour on 1 Dec 2026 onward. Windows that reach before that hour carry a bias warning with the table above, because megafilter lists only part of their pools.

## 2. Trade history reaches back to PumpSwap's launch

Three pools created 12, 17 and 20 months ago each returned trades from their first hour. The oldest, created on 10 Apr 2025, has its first trade 12 minutes after creation. Backtests can read trades for any pool they know about.

## 3. The composition is not the curve, so the exact tier stays off

Pool data with `include_composition=true` returns two balances. Three actively traded pools were rebuilt backward from that composition through their trades, and the constant-product fee was solved per trade. When the fee is split by side, buys and sells come out symmetric around the true fee, and the distance between them is how far the composition ratio sits from the pool's pricing ratio.

| Pool | Quote SOL | Trades | Buys, sells | Implied fee from the split | Composition ratio off the pricing ratio by |
|---|---|---|---|---|---|
| 8L43oG… | 2,043 | 806 | 748, 58 | 25 bps | 0.87% |
| D4vs4b… | 488 | 852 | 496, 356 | 53 bps | 3.6% |
| GqC6zJ… | 20.7 | 1,500 | 844, 656 | -81 bps | 15.1% |

On the calm 2,043 SOL pool the buy and sell implied fees are +112 and -62 bps, each within 1 bp across four fifths of trades (`research/day1/fee-check.json`). The split gives a 25 bps fee. The other two pools move too fast within the hour for the split to pin a fee, and their ratio offsets of 3.6% and 15% are the finding: the composition ratio is not the pool's pricing ratio, and the gap varies by pool.

Scale is harder to pin. Two estimators disagree by about 12%:

- Pairs of consecutive same-side trades measure depth without a fee or ratio assumption, since the fee cancels in the price ratio. With pairs filtered to trades between 0.05% and 20% of the pool, the depth is 0.86× and 0.91× the composition balance at the median on the SOL side, and 0.76× and 0.83× on the base side, on the two pools with large trades (`research/day1/depth-pairs.json`). The spread is wide: p10 0.17 to 0.52, p90 1.02 to 1.30. Without the size filter the same estimate falls to 0.52 to 0.59×.
- The regression, `fitDepth` in `src/engine/costs.ts`, puts the fitted Q at 0.89 to 1.09× the composition balance on the three pools with 300 or more trades in the hour.

The handoff's regression is mis-specified. It regresses the price change between two trades on the mean of both flows, but only the later trade moves that price. On the same cached trades the corrected regressor gives 1.73 to 2.50× the Q of the original, median 1.78 on three pools (`research/day1/depth-regressor.json`). The fitted fee on those pools is 14, 24 and 51 bps, and 20, 24 and 56 bps on the three pools of the re-tune run. The median of the six is 24 bps, and the calm pool's split gives 25.

Three more facts. `pool_fee_percentage` is null on every PumpSwap pool. `liquidity_events` returned zero events on the three live pools and one remove event on a pool that was rugged two minutes after creation. Output errors are the same for trades that share a second with a neighbour and for isolated trades, so the order of trades inside a block does not matter at this precision.

Decisions:
- The exact tier stays off. Vault balances differ from the curve in ratio, by 0.9% to 15%, and the scale is uncertain by about 12%.
- Fills use the approximate tier with the corrected regressor.
- Fill depth is 0.85 × the fitted Q. This is a margin for the disagreement between the two estimators, not a measured correction. The recorder's data can re-tune it.
- The fee is 25 bps per side. Since then, a run reads each pool's fee from its own program on Solana (`src/server/fees.ts`).

Limits: the re-tune run asked megafilter for pools created 1 to 14 days ago and got one page of 18 pools, all created inside one two-hour slice about 24 hours earlier. It meant to filter on 24-hour volume too, but the wrapper never sent that parameter, which the endpoint audit on 2 Dec found. Fifteen were quiet. Only three pools had dense trading, so the 20 pool re-tune could not run. An on-chain check of the vault balances, which would separate a stale composition from a vault that is not the curve, did not succeed: the public RPC returned null for `getAccountInfo` on every account including the Memo program. It needs a real RPC provider.

## 4. Recorder runs hourly

`scripts/record-pools.ts`, which lives in tag `full-v1`, lists every PumpSwap pool created in the last N complete hours and inserts them into `recorded_pools`. The insert ignores duplicates. The first manual run over two hours listed 298 pools, 278 of them new, for 15 credits. A systemd user timer runs it every hour with a two hour window, so one missed run loses nothing. For five hours the timer did record nothing: the listing URL carries a relative hour window, so it repeats while the hour it means moves on, and the page cache served the first listing. The recorder now bypasses the read cache for those calls, and a backfill over six hours found 694 pools the stale pages had hidden.

## 5. Launches, 2 Dec

The stress test moved a rule onto 120 PumpSwap launches picked from the recorder's pools by the lowest sha256 of their address. Picking by liquidity measured after launch had favoured tokens that pumped early. The findings below decided how a launch is simulated. The stress test left the product on 2 Dec to keep it simple; its last state is tag `full-v1`.

**The recorded reserve of a fresh pool is unusable.** 74 of the 120 pools had a recorded reserve under $1 while trading a median $42,150 in their first hour. Launch depth is fitted from each pool's own early trades instead, with the same regression as single-token runs.

**A new pool's first print is a seed trade.** ABR's first hourly candle opened at 0.0000305 and closed at 8.2. Nobody could buy at that open, so a buy at launch fills at the close of the first candle.

**At minute resolution, entry speed decides the result.** The same rule, a buy at launch with a 30% take profit and a 15% stop, at $100, on the recorder's sample of 120 launches from 1,916 recorded 1 Dec 09:56 to 2 Dec 00:00 UTC:

| Buy | Emptied before the buy | Tested | Made money | Median |
|---|---|---|---|---|
| Within a minute, a median 28 s after creation | 1 | 84 | 61 | +25.0% |
| An hour after launch | 61 | 25 | 10 | −2.5% |

A second sample, 120 of the 2,884 launches megafilter listed for 1 Dec, was measured once, before launch depth moved to the earliest trades and before emptying was dated by liquidity removal: 50 of 70 at +24.8% within a minute, and 13 of 28 at −13.8% an hour after. It was not rerun.

A probe of the first run's 56 take-profit entries found the close of a launch's first minute a median 21% below the typical close of minutes 2 to 10. Only 5 of the 56 sat below half of it, so this is real early trading, not a lone seed print. In the current run, 46 of the 61 take profits fired within 5 minutes of the buy. The stress panel therefore showed both passes for a rule that buys at launch, and a note gave the entry's speed.

The first version of the late pass bought at the close of the UTC hour that held the launch, which falls anywhere from 0 to 60 minutes in. It read 19 of 39 at a median of −1.8% on the recorder sample and +23.4% on the megafilter sample. A numbers review caught the mislabel, and the late pass then started a full hour after launch. On that pass the two samples agreed in direction, a loss at the median an hour in, though only the recorder sample was rerun after the later fixes.

**An emptied pool is dated by its liquidity removal.** A buy placed after a pool was emptied used to fill on launch depth and be marked at −100%. It is now refused, and the launch is counted as emptied before the buy, apart from orders that were too big, so rugs stay visible. A fresh `include_composition` read of 65 such pools found under $1 on the quote side for all 65, but that read came 6.9 to 19.9 hours after their last trade, so it shows they are empty later, not when the buy would land. Taking liquidity out is not a trade, so the emptying is dated from `liquidity_events`. 64 of the 65 list a remove. The pool counts as emptied at the first remove where the SOL removed reaches 99% of all its removes took, which moved three pools whose first remove was partial. Most removals came a median 27.6 minutes before the end of the last traded hour, the time the test had used before. 6 came after the hour-after buy, so those buys now fill and end at −100%. For the one pool with no remove listed, the emptying falls back to when trading stopped: its last trade when the loaded trades reach it, and the end of its last candle with volume otherwise. On a past range, a quiet last hour does not count: the pool must also show no trade in the 24 hours after the range.

**Launch depth comes from the earliest trades.** The trades API returns a window's newest 300 trades, so a busy launch's first hour gave only its last minutes, after the opening pump. Depth now fits from the first 10 minutes, widening to an hour and then six only while fewer than 30 trades come back.

**Untested launches lean toward rugs.** 15 of the recorder sample's launches had too few or too erratic trades to fit a depth, so no order could be priced. Fast rugs are likely among them, and the panel said so in a note.

Each launch was cached once its window closed at the end of a UTC day, so a repeated stress test spent nothing. The window was short, because the recorder started on 1 Dec and stopped when the stress test left the product.
