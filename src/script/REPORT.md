# Spike: any prompt as a script on the engine

The question. Can a model write a TypeScript function against a small typed toolkit, run it bar by bar in a sandbox, and have the existing engine fill its orders with the real fee, impact and end valuation?

The answer is yes. Ten scripts for ten prompts ran on the demo bundle. Fourteen parser sentences gave the same fills as the JSON engine, to 1e-9, apart from one label. On synthetic minute and 15-second candles, 34 of 48 runs matched fill for fill. The other 14 differ at two timing gaps in the engine, where the script path is the more precise one.

Everything here is a throwaway spike under `src/script/`. Nothing is wired into the product. `bun src/script/report.ts` reruns every number below. `bun test src/script` runs the 28 tests.

## The toolkit type

`toolkit.ts` is the whole contract. It imports nothing, so its text goes to the type checker as it is.

```ts
export default function onBar(t: Toolkit): void;   // at every hour's open
export function onFill(t: Toolkit): void;          // optional, right after each fill

interface Toolkit {
  now: number;                 // unix s of this call
  bar: Bar | undefined;        // last closed hourly bar, OHLCV in USD
  bars: Bars;                  // closed bars only, at(0) is the newest
  position: Position | null;   // n, entryPrice, buys, openedAt, high, sold, filled tags
  positions: number;
  supply: number | null;       // so a market cap becomes a price
  ta: Ta;                      // sma, ema, rsi, atr, highest, lowest, crossover, crossunder
  buy(); sell({ portion });                        // market, at the next open
  buyLimit(level); buyStop(level); buyDip(pct, high);
  sellLimit(level, { portion }); sellStop(level); trailingStop(pct);
}
type Level = number | { fromEntry: number };     // a price, or a percent from the entry
```

Orders are declarative. Each call places the orders that rest until the next call, and the next call replaces them. There is no order id and no cancel. A replay of the same script on the same candles therefore converges to the same orders.

Look-ahead is impossible by construction. The host pushes a bar into the sandbox only after it closes, and nothing else enters. Indicators run inside the sandbox on those bars. A test checks that every call sees only bars with `time + 3600 <= now`.

Two additions came out of parity work.

- `buyDip(pct, high)` buys when the price falls `pct` below `high`, or below a higher high the price makes while the order rests. A plain limit at `0.8 × highest(24)` misses a spike that happens inside the hour. On BONK the limit bought an hour late and made +$140.96, where the engine made -$191.66.
- `onFill` lets a rule re-arm inside the hour. Without it, a script that sells at minute 53 cannot re-enter until the next hour, while the engine's `every_time` re-enters a candle later. A per-call re-run of `onBar` was rejected because a time-keyed script such as "DCA at midnight" would buy twice.

## The sandbox

QuickJS compiled to WebAssembly, through `quickjs-emscripten-core` with the single `@jitl/quickjs-wasmfile-release-sync` variant.

- **Time cap.** One deadline for the whole run, every zoom replay included. A `for (;;)` stops in under 1 s with a 150 ms cap.
- **Memory cap.** 32 MB heap and a 512 KB stack. An allocation loop stops with `memory`.
- **No network or host.** The interpreter has no I/O. A test checks that `fetch`, `require`, `process`, `Bun`, `XMLHttpRequest`, `WebSocket`, `setTimeout`, `std` and `os` are all absent.
- **Deterministic.** `Math.random`, `Date.now` and `new Date()` throw. Zoom replays depend on it.
- **Boundary.** The orders a call returns go through a zod schema, at most 32 per call. A script error comes back with its message and kind: `load`, `runtime`, `timeout`, `memory` or `orders`.

Other options, not built. `node:vm` runs in the host heap with no memory cap and no browser build. A Web Worker can be killed on time but has no memory cap. `isolated-vm` is a native Node addon, so it has no browser build, and Bun support is unverified.

Measured on this machine, one process, medians.

| Step | Measured |
|---|---|
| Load the QuickJS wasm module, once per process | 5.2 ms |
| Type check a script against the toolkit, first call | 157 ms |
| Type check a script, warm, median of 10 | 28 ms |
| Strip types, median of 10 | 2.0 ms |
| Open a sandbox (prelude and script), median of 9 | 0.6 to 0.8 ms |
| Buy and hold on WIF, 2,156 hourly bars, sandbox, walk and ledger, median of 9 | 24 ms |
| Same, per bar | 11 µs |
| JSON engine on the same bars, median of 9 | 0.8 ms |

The script path is about 30 times slower than the JSON engine and still far under any budget. The limiter is the boundary crossing. Buy and hold does nothing after its first call, yet over 9 runs its 2,156 calls took 10.4 ms (median, range 9.7 to 19.2) and its bar pushes 9.9 ms (9.3 to 23.7). That is about 4.8 µs per call and 4.6 µs per push. [INFERENCE] Most of it is JSON in and out, and passing numbers instead would cut it. The breakout script, with a 168-bar `highest`, spends 16 ms in calls. That `highest` scanned its whole window at first, and the breakout run took 130 ms. A monotonic queue brought it to 66 ms.

The dependency is new and lives in `src/script/package.json`, so the root manifest is untouched. Install size is 1.7 MB. The wasm file is 503 KB, 232 KB gzipped. The variant ships a browser ESM build, and `bun build --target=browser` bundles the sandbox to 149 KB of minified JS, 42 KB gzipped, plus the wasm. Running it in a browser is [INFERENCE]; no browser is installed here to check it. The type checker is `typescript`, already a dev dependency. It is 1.6 MB gzipped, so checking belongs on the server.

## The adapter

`adapter.ts` answers the engine's own protocol. `scriptTimeline(open, market)` returns `zoom` with the hours it needs, or `done` with `Intent[]` and notes. The server's zoom loop, `makeQuote` and `ledger` take it unchanged.

- Each hour, `onBar` runs with the closed bars and places orders. The hour is walked on its finest candles with the engine's rules. Market orders fill at the next open. Sells go before buys at an open. When two sells share a candle the stop wins and the fill is flagged ambiguous. A buy inside a candle leaves its sells for the next candle. A re-entry waits for a later candle than the exit.
- An order that fills inside an hour without minute candles asks for them. When the order of two fills decides what happens next, the walk stops and answers `zoom`. Minutes that still hold two events ask for 15-second candles.
- Every pass replays the script from the first bar in a fresh sandbox. What the script decided always matches the candles the engine has.
- Hours with no trade run on the clock, as in the engine. Market orders fill at the last traded price.
- Fees, impact, refusals, end valuation and every metric come from `costs.ts` and `ledger.ts` as they are.

### Proposed change to `src/engine`

The timeline cannot take script orders without a change, because its rules are a fixed `Strategy`. The adapter works today without touching the engine. The smallest change that removes its copies:

1. Export `reach`, `trailHit` and `fineCandles` from `timeline.ts`, or move them to `src/engine/fill.ts`. The adapter copies 40 lines of them now. No behavior change.
2. Make `LedgerFn` take `size: Size` instead of `strategy: Strategy`. The ledger reads nothing else, and a script has no strategy to pass.
3. Add `"signal"` to `FillReason` for a script's market orders. They borrow `"time"` for sells and `"entry"` for buys today. That label is the one difference on the bundle.
4. Make the server's `simulate` take `(market: Market) => Timeline` instead of a `Strategy`. `(m) => timeline(strategy, m)` keeps today's call site.

Two engine timing gaps surfaced, independent of scripts. Both leave an hour on hourly timing when minute candles would change the result.

- (a) Under `every_time`, an exit that fills at an hour's open does not mark the hour critical, so a re-entry later in that hour waits for the next hour. `evaluate` checks this only for exits inside the candle.
- (b) A scheduled buy at an hour's open does not check the exits it brings into reach in that hour. The new average can put a take profit inside the candle.

The fix for both is a `critical = true` in `evaluate` for those two cases. This is a proposal; the engine was not edited.

## Ten prompts on WIF, last 90 days

Hourly timing, since the bundle has no minute candles. $1,000 per buy, $50 for the DCA. Hold is buying at the first close and selling at the last, through the same quote.

| Prompt | Buys | Sells | Positions | P&L | P&L % | Hold % | Fees | Impact | Passes | ms |
|---|---|---|---|---|---|---|---|---|---|---|
| RSI under 30 then above 50 | 17 | 17 | 17 | $31.20 | 3.12% | -33.29% | $85.18 | $17.17 | 1 | 26.4 |
| 20/50 SMA cross | 26 | 25 | 26 | -$199.29 | -19.93% | -33.29% | $127.21 | $25.51 | 1 | 27.4 |
| Volume spike over 3x the 24h average | 36 | 36 | 36 | -$397.14 | -39.71% | -33.29% | $179.23 | $35.89 | 2 | 61.1 |
| DCA $50 every red day | 46 | 0 | 1 | -$553.35 | -24.06% | -33.24% | $5.75 | $0.06 | 1 | 23.8 |
| Breakout over the 7-day high, 15% trailing stop | 5 | 4 | 5 | -$218.90 | -21.89% | -33.29% | $21.99 | $4.35 | 2 | 66.1 |
| Two green hourly candles, sell after 6 hours | 175 | 174 | 175 | -$1,044.34 | -104.43% | -33.29% | $871.01 | $174.76 | 1 | 23.5 |
| 20% dip from the 24h high, TP 30%, stop 10% | 0 | 0 | 0 | $0.00 | 0.00% | -33.29% | $0.00 | $0.00 | 1 | 36.7 |
| ATR stop | 43 | 43 | 43 | -$382.61 | -38.26% | -33.29% | $214.31 | $42.96 | 2 | 57.5 |
| Buy and hold | 1 | 0 | 1 | -$324.66 | -32.47% | -33.29% | $2.50 | $0.50 | 1 | 23.6 |
| WIF: $0.20 entry, $0.26 TP, $0.17 stop | 1 | 1 | 1 | $292.02 | 29.20% | -33.29% | $5.74 | $1.35 | 2 | 44.3 |

The scripts are in `examples/`. Assumptions the prompts left open. The volume spike needs a green hour and sells after 24 hours or at a 10% stop. The ATR stop enters on a close above the 50-hour EMA and trails three 14-hour ATRs below the high. The DCA buys at UTC midnight when the day closed below its open. WIF never fell 20% inside 24 hours in this window, so that rule did not trade. Two green candles churned 175 round trips, and fees alone cost 87% of the size. P&L % is on the most money held at once, as in the product.

## Parity with the JSON engine

Each parser sentence was parsed, run through `timeline` and `ledger`, and compared with a hand-written script on the same candles and the same quote. Every fill is compared on side, time, reason, timing, gap, ambiguity, market price, average price, tokens, fee and impact.

On the demo bundle, hour timing, zoom answered empty as the demo does:

| Sentence | Engine fills | Script fills | Differences | P&L both |
|---|---|---|---|---|
| Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17. | 2 | 2 | none | $292.02 |
| Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%. | 2 | 2 | none | -$106.55 |
| Buy PUMP when it hits $0.0012, sell half at 2x and the rest at 5x, over the last 6 months. | 3 | 3 | none | $2,481.42 |
| Buy BOME when its market cap hits $30M, sell when it hits $90M, over the last 6 months. | 2 | 2 | none | $1,982.63 |
| Buy JUP when it breaks above $0.30, trailing stop 15%. | 2 | 2 | none | $57.65 |
| DCA $250 into TSLAx every week for the last 6 months. | 26 | 26 | reason label on 26 buys | $792.87 |
| Buy XTEN at launch, sell at 2x or after 6 hours. | 2 | 2 | none | $349.96 |
| Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10. | 1 | 1 | none | $123.57 |
| Buy BONK if it drops 20% from its 24h high, take profit at 30%, stop loss 10%, $500 per buy. | 2 | 2 | none | -$191.66 |
| Ape 2 SOL into POPCAT when mcap hits 100M, sell half at 2x and the rest at 5x. | 0 | 0 | none | $0.00 |
| DCA $50 into JUP every day for the last 3 months. | 90 | 90 | reason label on 90 buys | -$564.15 |
| Buy WIF at launch, sell when its market cap hits $1M or after 6 hours. | 2 | 2 | none | -$48.06 |
| Buy POPCAT whenever it's down 15% on the day and sell it the next day. | 8 | 8 | none | $172.20 |
| Every time POPCAT dips under 3 cents, buy $100. Sell each one at 4 cents. | 1 | 1 | none | -$7.12 |

The first seven are the demo's examples, the rest the parser's. GOAT and PENGU are not in the bundle, so POPCAT stands in at levels inside its range. FARTCOIN's rule has the shape of the JUP breakout and is left out. The POPCAT market cap rule never reached $100M, so its row proves little.

Every difference and its cause, on the bundle:

| Difference | Cause | Status |
|---|---|---|
| A scheduled buy is `schedule` in the engine and `entry` in a script | A script has no schedule, only a market buy | Label only. Proposal 3 |
| The JUP daily DCA bought at 04:00 in the engine and 05:00 in the script on 8 days | Hours with no trade. The engine's clock buys at the grid time, the script waited for the next bar | Fixed. The adapter now runs the clock through empty hours |
| BONK bought at $0.00000524 in the engine and $0.00000327 an hour later in the script | The engine's drop from a high counts a spike inside the hour. A limit placed at the hour's open cannot | Fixed with `buyDip` |
| XTEN at launch buys at the first close in the engine and the second open in the script | Not a difference in this data. CoinGecko's open equals the previous close | Equal here, could differ on a gap |

On synthetic minute and 15-second candles, 12 seeds per rule, 20 days, three hours missing per seed. `synthetic.ts` builds a seeded walk on 15-second candles and rolls it up, so every zoom the engine asks for has candles.

| Rule | Engine fills | Runs identical | The others |
|---|---|---|---|
| Touch entry, take profit and stop, every time | 5,494 | 10 of 12 | gap (a) |
| Dip from the 24-hour high, gain and loss exits, every time | 1,085 | 7 of 12 | gap (a) |
| Breakout with a 5% trailing stop, every time | 1,077 | 8 of 12 | gap (a) |
| Schedule every 6 hours, half at +4%, out after 24 hours | 1,237 | 9 of 12 | gap (b) |

`report.ts` classifies all 14 runs that differ. In each, the paths agree on every fill up to one at an hour's open, and on that fill only the timing label differs. In 11 it is a stop or trailing stop that gapped at the open, and the script re-enters later in the same hour while the engine waits for the next hour. That is gap (a). In 3 it is a scheduled buy at the open, and the script then sells in the same hour while the engine does not look. That is gap (b). Three of them were also traced fill by fill.

Scripts that match the engine follow two engine conventions the parser hides. A touch entry takes its side from the period's first price, for every re-entry. A touch exit is a take profit above the entry and a stop below it.

## Recommendation

Go, in stages.

The runtime question is settled. The sandbox is cheap, safe and deterministic, and the engine's fills, costs and books carry over without change. The open risk is the model, not the engine. This spike wrote the scripts by hand and did not test a model writing them.

What the integration would take:

1. **Engine.** Proposals 1 to 4 above, about 30 lines by guess, plus the two timing gaps as a separate fix.
2. **Model loop on the server.** Prompt with `toolkit.ts` and a few `examples/`. Type check the answer (28 ms warm) and send errors back, at most two retries. Show the script and a plain reading of it on the "what I'll test" card. This needs a model key and a cost cap next to the credit caps.
3. **Run route.** Accept a script beside a strategy. Compile, then run with the 2 s deadline and 32 MB cap per run. `simulate` gets `(m) => scriptTimeline(open, m)`.
4. **Dependency.** Move the two QuickJS packages to the root manifest. Only the server needs them unless the browser replays scripts.
5. **Keyless demo.** No model means no new scripts. It can replay scripts bundled at build time, compiled ahead, in the browser sandbox.

What a script still cannot say. More than one token. A different size per buy, which needs a `usd` on buy orders and a ledger change. Signals on minute bars, since a script sees hourly bars only. Any data beyond OHLCV and supply.

The longer view. The JSON `Strategy` is one fixed script. Once scripts ship, the parser could emit a script and the timeline could become the adapter's walker, leaving one engine path. That is a later step, and parity on the 14 sentences above is the test that would gate it.
