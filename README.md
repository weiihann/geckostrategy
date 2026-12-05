# GeckoStrategy

Type a trading idea for a Solana token in plain English, copy a Solana wallet's swaps, or ask your own AI agent to write one. GeckoStrategy runs it on the token's real price history from the CoinGecko API, charges the fee and price impact the pool would have charged, and shows every trade. Price rules and common indicator ideas, such as "Buy WIF when hourly RSI drops under 30, sell above 50", run with no API key. Results measure returns on the peak cash the plan needed, check entry timing against a 200-trial random-entry baseline when trades have room to shift, and split longer runs into three market windows. You can pin a run as a baseline to compare edits, test nearby settings in a 5 by 5 grid with a 60/40 holdout check, and test portable ideas across similar Solana tokens, including dead pools. Anything the built-in reader cannot parse, your AI agent writes as a small JavaScript program through the MCP connector, and the same engine tests it.

Built for the CoinGecko x Superteam "Long Tail" hackathon, Track 3 (Trading).

**Live at https://geckostrategy.fly.dev.** The MCP endpoint for AI agents is `https://geckostrategy.fly.dev/mcp`.

![An RSI rule on WIF after its run](docs/screenshots/result.png)

## Try it without a key

```
bun install
bun run dev:web
```

Open http://localhost:5173. This is the demo build. It bundles 180 days of real CoinGecko hourly candles for eight tokens (`WIF`, `BONK`, `POPCAT`, `JUP`, `PUMP`, `BOME`, `TSLAx`, and `XTEN`), and the same engine as the server runs in the browser. Nothing in it spends credits, and the header displays **Demo data**. Rules and indicator ideas run with no key.

The full app, with any Solana token that has a pool on CoinGecko's onchain data, needs a CoinGecko Pro API key. The Analyst plan covers every endpoint the server calls. See [Setup](#setup).

## What it does

1. **Type or pick an example.** Start from one of three landing chips (**Price level**, **RSI rule**, **DCA rule**) or type an idea in plain English. Examples include "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10" and "Buy WIF when hourly RSI drops under 30, sell above 50". The sentence parses in the browser as you type, with no model call. Each clause tints by role, and a card lists how every phrase was read. RSI levels, moving-average and EMA crosses, price against an average, Bollinger bands, MACD crosses, volume spikes, and candle streaks compile into a small JavaScript program shown under **View code**. Any value the sentence left out is marked **Default** and can be edited in place.
2. **Ask your AI agent.** When the reader cannot parse part of an idea, such as candle patterns or multi-step exits, connect your AI agent through MCP. The agent writes a JavaScript program against a toolkit of closed bars (minute, hourly, or daily), indicators, and orders, runs it here, and links to the full replay. The card lists what the program does in plain sentences, the choices the agent made, and the code. An idea the data cannot test, such as one about whales, social media, or another token, gets a plain refusal and an alternative to test. **Sage mode** in the composer also replays prepared demo programs without connecting an agent.
3. **Write it in code.** Click **Write code** beside **Connect your AI agent** to open a code editor, or **Edit code** in a program's **View code** to start from that program on the same pool and period. The editor starts from one of the examples or an empty program and completes the toolkit after `t.`, with the same program guide the agent reads under **Reference**. Pick the token, the period, the size and the bars beside the code, then press Ctrl or Cmd plus Enter to run. A syntax error or a runtime error shows at its line in the sandbox's own words and makes no result, and drafts save in this browser. Runs you write are labelled **Written by you**, with the code open beside the result, and share and pin like any run. Programs from the editor and from agents take the same `POST /api/scripts` route and limits.
4. **Copy a wallet.** Click **Copy a wallet** beside **Write code**, or type `Copy` and a Solana wallet address into the idea box. The line under the box then reads "Opens Copy a wallet for" and the first and last four characters of the address, and Enter opens the form with the address filled in. Pick the last 7, 14 or 30 days. The token defaults to the one the wallet traded most against SOL, USDC or USDT, and the wallet's other tokens are one pick away. With no address to paste, type a token under **Or start from a token's top traders** instead. That lists up to 50 of the wallets CoinGecko ranks as the token's most profitable, at most 11 credits. People come first, the ones with a buy in the last 30 days ahead of the rest, and most profit first in each group. The count above the list says which wallets are in view, such as "Showing 1 to 4 of 50 wallets. Scroll for more." A wallet with more than 1,000 trades on the token sinks to the end tagged **Looks automated**, and one with more than 2,500 is marked **Too many trades to copy in full**. The ten most profitable people that bought also show what they did in the last 30 days, such as "Traded XTEN 15 times in the last 30 days" or "No WIF swaps in the last 30 days". Click a row's **Copy** to fill in that wallet and the shortest period that holds its newest buy. The copy starts flat with $1,000, each buy spends all the cash and each sell sells the whole position. It fills at the next minute's open when the run covers at most 14 days and at the next hour's open on longer runs, after the same fees and price impact as every run. The card says how many swaps it read, how many the copy filled, how many it skipped as swaps between two other tokens or on the pump.fun bonding curve, and the dates of the swaps it read. Swaps that land in the same bar as a later one, or repeat the side the copy is already on, are counted and said. A wallet that trades more than 12 calls can read is copied up to that point and says so. This is a backtest. GeckoStrategy can't follow a wallet live. A copy's link carries the wallet, the window and the token.
5. **Pick the pool.** Symbols repeat on Solana. The card names the token mint and the exact DEX pool the run prices from, with its liquidity. The picker ranks exact symbol matches first, then tokens CoinGecko lists as coins, then the deepest pools.
6. **Run and read the verdict.** Progress streams in as data loads. A fresh run draws across the period in 1.1 seconds and settles at the end, while reopened and shared runs open settled at once. The chart plots price, net equity after costs, a dashed **Before costs** line rerun at zero fee and zero impact, and buy-and-hold after the same costs. **Play** replays the period on demand. **What happened** lists every buy and sell with its price, fee, price impact, and expandable **Pricing** details. The headline measures return on the **peak cash needed** to fund the plan without margin, beside buy-and-hold. When an hourly run closes at least 2 trades and has room to shift their entries, a **random-entry baseline** compares it with 200 trials matching the same trade count, hold lengths, and per-buy spend sizes. The line is hidden under 2 closed trades and shown muted as a small sample from 2 to 4 closed trades. It is absent on minute runs and whenever there is nothing to randomize, such as a single position held the whole period, DCA to the end, or a continuously invested plan.
7. **Check the risk strip and warnings.** Five risk stats sit under the chart. They report **Worst drawdown** (bounded between -100% and 0%), **Longest underwater** (with days in the market), **Worst trade**, **Stops hit**, and **Fees and impact**. Amber warnings under the verdict flag fewer than 5 closed trades, a single trade making over 60% of gains, fixed price levels picked with the chart in view, and ambiguous candles where price order inside a bar mattered without finer data.
8. **Check across the period.** For runs covering at least 15 days and 3 trades, **Across the period** sits below the risk strip and splits the run into three equal windows on the already-loaded data at zero extra credits. Each window starts flat and marks any open position at its end. Each cell labels the market **Up** when buy-and-hold gained over 15%, **Down** when it fell more than 15%, or **Flat** in between, and shows plan return, holding return, and trade count. When only one of the three windows made money, a plain line calls it out.
9. **Check nearby values.** The **Nearby values** tab runs a 5 by 5 grid around the plan's two main settings and outlines yours. Green cells made money, red cells lost, and a dot marks cells that beat buy-and-hold. Below the grid, a 60/40 holdout line fits every valid cell on the first 60% of the period and scores both the first-60% winner and your own settings on the last 40% at zero extra credits. When the best cell sits far above its neighbors, the grid warns that it may be luck. Click any cell to run it in full.
10. **Pin as baseline and compare.** Click **Pin as baseline** in the result header to save a run across reloads. The next run on the same pool and period shows a **vs baseline** compare bar under the verdict with signed deltas for **Net return**, **Worst drawdown**, **Trades**, **Fees and impact**, and **Beat random** when both runs have a visible random-entry baseline. Deltas tint green when better and red when worse, and the chart overlays a muted **Baseline** equity line that you can toggle with **Baseline line**. Running a different token, pool, or period notes that comparison needs the same token and period and offers **Rerun baseline** or **Clear baseline**.
11. **Test on similar tokens.** The **Similar tokens** tab runs any portable plan (percent rules, indicator templates, and hourly scripts) across comparable Solana tokens over the same period, capped at 120 CoinGecko credits. Live peers come from up to 10 Solana tokens in the token's most specific CoinGecko coin category with at least 15 members, largest market cap first. A dead-pool arm checks up to 20 near-empty Solana pools (under $1,000 liquidity today, created before the period began, sharing one of the token's GeckoTerminal categories) on purpose for pools that stopped trading at least 24 hours before the period ended. The tab reports median return, how many beat holding, best and worst, how many pools died, and the survivorship gap between survivors and all tokens. Click any row to run that token in full.
12. **Audit data used and share links.** **Data used** expands to show every CoinGecko endpoint called for the run, with call counts, cached hits, credits spent, and covered date spans. **Copy link** copies a `/?run=<id>&say=<sentence>` link. Shared links open settled without auto-playing, mount with matched-height skeletons, and serve run-specific `<title>`, `<meta name="description">`, Open Graph, and Twitter preview tags from the server. An identical run returns the stored result and spends no credits.
13. **Connect wallet and rehearse on Jupiter.** **Connect wallet** in the header connects Phantom, Solflare, or Backpack through Wallet Standard and displays mainnet SOL and USDC balances. **Trade on Jupiter** turns a price rule into a Jupiter Trigger limit buy (with take profit and stop attached when both are present) or a schedule into a Jupiter Recurring order. On the live site (`JUPITER_MODE=rehearsal`), your real wallet signs Jupiter's sign-in challenge and real deposit after GeckoStrategy inspects every instruction. Solana then simulates the signed deposit on mainnet, the drawer displays the outcome, and the signed transaction is discarded. Nothing is sent. Indicator ideas and agent programs decide on closed bars, so they get no Jupiter button.

The stress test on fresh PumpSwap launches lives in tag `full-v1`.

## Connect your AI agent

GeckoStrategy runs a stateless streamable-HTTP MCP server at `/mcp`, so you can ask your own AI agent to write and test strategies on real CoinGecko history. The agent runs the program here, receives the metrics, baselines, period splits, fills, and `data_used` ledger, and returns a link to the full replay in the web app. Click **Connect your AI agent** on the home page to copy the URL.

- **Claude Code.** With the server running locally, run `claude mcp add --transport http geckostrategy http://localhost:8787/mcp`.
- **claude.ai, Claude Desktop, and the mobile app.** Add a custom connector with `https://geckostrategy.fly.dev/mcp` and choose no sign-in.

The MCP server exposes six tools (`src/server/mcp.ts`).

| Tool | What it does |
|---|---|
| `describe_toolkit` | Returns the program rules, workflow, an example, and the full TypeScript toolkit declarations |
| `search_tokens` | Finds Solana tokens by symbol, name, or mint, ranked by exact symbol match, CoinGecko coin listing, and pool depth |
| `run_program` | Runs a JavaScript program on one pool's CoinGecko history and returns peak-cash return, buy-and-hold and gated random-entry baselines, a three-window regime split (`splits`), risk stats, first fills, `data_used`, and a replay link |
| `get_run` | Returns a stored run by id with the same summary and link as `run_program`, at zero credit cost |
| `compare_runs` | Compares two stored runs on the same pool and period at zero credit cost, refuses mismatched pools or periods, and returns signed deltas for net return, worst drawdown, trades, fees and impact, and random-entry beat share |
| `test_cohort` | Tests a stored run's plan on up to 10 category peers plus the dead-pool arm (up to 120 credits on a cold cache) and returns median return, dead pools, survivorship gap, rows, and `data_used` |

When a program throws, `run_program` returns the bar time and the error message so the agent can fix the code and run it again.

In `src/script/parity.test.ts`, 14 parser sentences produce identical fills whether run as built-in rules or as JavaScript programs on the demo bundle, and 4 strategy types match across 12 seeded synthetic minute and 15-second histories (48 runs).

## Screenshots

The RSI rule pinned as a baseline against the same rule with an 8% stop, showing signed deltas and the muted baseline equity line.

![Comparing an 8% stop against the pinned RSI baseline](docs/screenshots/compare.png)

The RSI rule at nearby values. Green made money, red lost, dots mark cells that beat holding, and yours is outlined.

![The Nearby values grid](docs/screenshots/whatif.png)

The same RSI rule on **Similar tokens**, tested across Solana Meme peers from CoinGecko's coin categories.

![The Similar tokens tab](docs/screenshots/similar.png)

The RSI starter run from **Write code**. It is labelled **Written by you**, its code is open on the card, and the result on WIF sits beside it.

![A program written in the code editor, run on WIF](docs/screenshots/script.png)

The **Copy a wallet** form listing the top traders of WIF. Each row shows a wallet's profit, its trade counts, and what it did with the token in the last 30 days.

![The Copy a wallet form with the top traders of WIF](docs/screenshots/copy.png)

A finished copy. `Copy` and a wallet address over the last 30 days, on the token the wallet traded most, after the pool's fee and price impact.

![The result of copying a wallet on HUSS](docs/screenshots/copy-result.png)

A price rule rehearsed on Jupiter with a real connected wallet. The drawer inspects Jupiter's deposit, simulates it on Solana mainnet, and never sends it.

![Trade on Jupiter rehearsal](docs/screenshots/jupiter.png)

## How CoinGecko API is used

Market data is by CoinGecko API, on the Analyst plan. Every return, fill, fee, price impact, baseline, period split, and cohort summary is a GeckoStrategy computation. The app credits CoinGecko below the chart and in the footer. Every result includes a collapsible **Data used** ledger (and `data_used` in MCP responses) showing each endpoint called, call count, cache hits, credits spent, and covered date range.

Every response is cached by URL in one SQLite file (`data/coingecko.sqlite`), so repeated runs read the cache. Each process caps credits (`MAX_CREDITS_PER_PROCESS`, default 20,000), a monthly cap persists in SQLite (`MAX_CREDITS_PER_MONTH`, default 300,000), a single run caps at 1,000 credits, a **Nearby values** grid caps at 40 credits, a **Similar tokens** check caps at 120 credits, a wallet lookup caps at 12 credits, and a top-trader list caps at 11 credits. Calls space at 120 ms to stay under 500 calls a minute.

| Endpoint | Used for |
|---|---|
| `/onchain/search/pools` | Finding Solana pools for a typed symbol or name |
| `/onchain/networks/solana/tokens/{address}` | Resolving a pasted mint and checking a run's token name, price, market cap, and supply |
| `/onchain/networks/solana/tokens/{address}/pools` | Listing a token's pools deepest first for search candidates, SOL pricing, and category peers |
| `/onchain/networks/solana/tokens/multi/{addresses}` | Batch details (up to 30 per call) for search candidates, coin listing status, and cohort rows |
| `/onchain/networks/solana/pools/{pool}` | Reading a run's pool liquidity, fee, base token, and creation time |
| `/onchain/networks/solana/pools/multi/{addresses}` | Batch fees and reserves (up to 30 per call) for **Similar tokens** pools |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly candles scanning the test period back to the pool's creation hour |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | Minute candles for hours where a trigger fires, and for minute-bar scripts |
| `/onchain/networks/solana/pools/{pool}/ohlcv/second` | 15-second candles when a take profit and a stop share a minute |
| `/onchain/networks/solana/pools/{pool}/trades/range` | The pool's trades before each fill (and at the period's start for **Similar tokens**) to fit price impact, back to April 2025 |
| `/onchain/networks/solana/wallets/{wallet}/trades` | A wallet's swaps over a window of at most 30 days, for **Copy a wallet**, and the last 30 days of a token that a top-trader row shows |
| `/onchain/networks/solana/tokens/{address}/top_traders` | Up to 50 of a token's most profitable wallets, for **Copy a wallet** when the trader has no address to paste |
| `/onchain/networks/solana/tokens/{address}/info` | GeckoTerminal categories for the trader's token, category peers, and dead-pool candidates |
| `/onchain/pools/megafilter` | Near-empty Solana pools (under $1,000 reserve today, created before the period started) for the dead-pool arm |
| `/coins/solana/contract/{address}` | CoinGecko coin record and curated categories for the trader's token |
| `/coins/categories/list` | Mapping CoinGecko coin category names to category ids |
| `/coins/markets` | Members of the chosen CoinGecko category (up to 2 pages of 100), largest market cap first |
| `/coins/list` | Active CoinGecko coins with `include_platform=true`, mapping category coin ids to Solana mints |

The full request and response reference, with quirks found while building, is in [docs/coingecko-endpoints.md](docs/coingecko-endpoints.md). The cost-model tests are in [docs/data-tests.md](docs/data-tests.md).

## How Solana is used

- **Solana onchain data.** Every pool, candle, and trade comes from CoinGecko's Solana onchain endpoints. Runs work on any Solana token with a pool on CoinGecko's onchain data, across Raydium, Orca, Meteora, PumpSwap, and other tracked DEXes.
- **Pools, not tickers.** A run prices from one pool, named on the card with its token mint, DEX, and liquidity. The picker lists the token's pools so you see which market prices the test before it runs.
- **The pool's own costs.** Each fill pays the pool's fee and price impact fitted from the pool's trades before that fill. A rule that buys at launch starts at the pool's creation hour.
- **Connect wallet and Jupiter rehearsal.** Click **Connect wallet** in the header to connect Phantom, Solflare, or Backpack through Wallet Standard and read live mainnet SOL and USDC balances. **Trade on Jupiter** maps a price rule to a Jupiter Trigger limit buy (with take profit and stop attached when both exist) or a schedule to a Jupiter Recurring order. On the live site (`JUPITER_MODE=rehearsal`), your wallet signs Jupiter's sign-in message and real deposit, and Solana simulates the signed deposit on mainnet. The drawer then shows either the balance changes, compute units, and network fee or a plain-English failure reason such as 0 USDC, and discards the signed deposit without sending it. Before asking the wallet to sign, `web/src/jupiter/inspect.ts` decodes every instruction against a default-deny allowlist. No more than the order's size may leave the wallet, tokens may land only in accounts Jupiter named for the order, account-creation rent and priority fees (at most 0.001 SOL) are capped, and a cancel may only pay back to the wallet's own account. Visitors without a wallet can click **Try with a mock wallet**. A server set to `JUPITER_MODE=live` places real orders, and one with `JUPITER_MODE` unset runs on a browser mock. `scripts/jupiter-live.ts` runs the same client code with a keypair, inspecting a crafted order by default or running a mainnet simulation with `--simulate`.
- **Read-only Solana RPC routes.** Connected wallet balances (`/api/solana/balances`) and rehearsal simulations (`/api/solana/simulate`) read Solana mainnet through the server using `SOLANA_MAINNET_RPC_URL` or the public mainnet endpoint. No RPC key reaches the browser, and `sendRawTransaction` does not exist in `src/server/solana.ts`.

## How the numbers are made

- **Timing.** Hourly candles scan the period. When a level or time trigger lands inside an hour, the engine fetches that hour's minute candles. When a take profit and a stop share a minute, it fetches 15-second candles. If a stop and take profit still share the finest candle, or if finer data is unavailable past the 300-hour zoom cap, the stop wins and the fill is flagged ambiguous. A buy and an exit sharing an unzoomed candle are flagged ambiguous too.
- **Fill price.** A fill executes at the trigger level when price crosses it, and at the candle open when price gaps through it.
- **Fee.** Each swap pays the fee the pool's own program sets on Solana, read from the pool's account for Raydium AMM v4 and Meteora DLMM, from the config the pool names for Raydium CPMM, and from PumpSwap's tier table for a pool Pump made for a migrated coin. A PumpSwap pool of that kind pays the tier of its market cap at each fill, in SOL or USDC. Meteora DLMM's base fee is charged and its variable fee is left out. Where CoinGecko lists a fee, that comes first. A read that fails, for a program GeckoStrategy does not read yet or when Solana does not answer, charges 25 basis points and warns. The result's header shows the fee and where it came from, and a stored run keeps it. A run made while Solana did not answer is the exception: asking for its plan again runs it again, so it reads the fee once Solana answers.
- **Price impact.** Each fill fits constant-product depth from the pool's trades in the 15 minutes before the fill, widening to the 1 hour before the fill if needed, and swaps against 0.85 of that depth. The window never looks past the fill timestamp, so future trades never influence past fills. When the fit fails, or for fills before April 2025 when trade history begins, impact falls back to half the pool's reported liquidity. Every fill records which method priced it. A run prices at most 150 fill times from trades and notes when later fills use liquidity.
- **Refusals.** An order over 5% of pool depth, or against less than $1 of depth, is refused and listed in **What happened** rather than filled at an impossible price. A refused sell leaves the position open and valued at the period end.
- **End valuation.** Any position still open at the period end is valued at what selling it at the last close would fetch after fee and impact. A drained pool values the position at $0.
- **Return, drawdown, and before costs.** Return divides net profit or loss by the peak cash ever required to fund buys without margin (`maxInvestedUsd`). Buy-and-hold pays the same fees and impact. When the pool refuses a buy of the plan's size at the first close, holding is the price move alone, and a note says so. Drawdown measures account equity (`maxInvestedUsd + cash + held value`) against its running peak while a position is held, so a spot plan stays between -100% and 0%. The ledger walks zoomed or minute candles when present and applies a bar's low only to positions held at or bought at that bar's open. The dashed **Before costs** line reruns the same trade intents at zero fee and zero impact while preserving pool refusals from the net run.
- **Random-entry baseline and risk stats.** On hourly runs with room to shift entries, GeckoStrategy runs 200 deterministic trials at zero extra API calls, seeded from the run id on the server and from the plan, pool, and period in the demo build. Each trial places non-overlapping random entries with the same trade count, hold lengths, and per-buy spend legs under the same fee and pool depth model. Exact ties count as half, dead tail candles after a pool drain are trimmed, and trials that reach a drained pool exit at $0. No baseline runs for minute-timeframe scripts, for sub-hour holds that hourly rounding would inflate, or when there is nothing to randomize, including one position held the whole period, DCA to the end, or a continuously invested plan whose holds fill the window. Both the UI and MCP summaries gate the result through `presentBaseline`. It hides the baseline under 2 closed trades, shows it muted and labels it a small sample from 2 to 4 closed trades, and shows it normally at 5 or more closed trades. The risk strip reports **Worst drawdown**, **Longest underwater**, **Worst trade**, **Stops hit**, and **Fees and impact**. Warnings flag fewer than 5 closed trades and top-trade gain share above 60%.
- **Across the period and 60/40 holdout.** Every run of at least 3 hours is cut into three equal hour-aligned windows on the already-loaded candles and zoom data at zero extra API credits. Each window starts flat, keeps prior hourly candles for indicator warmup, and marks any open position at its end through the same fee and impact model. Windows are labeled **Up** when buy-and-hold exceeds +15%, **Down** below -15%, and **Flat** between -15% and +15%, and a note flags when only one window made money. MCP summaries return `splits`, while the web app shows **Across the period** on runs of at least 15 days and 3 trades. In **Nearby values**, runs of at least 5 hours also run a 60/40 holdout on the already-loaded hourly candles at zero extra credits. Every valid grid cell runs on the first 60%, and only cells with at least 1 trade can win so an inactive setting cannot win a down market. Both the first-60% winner and your own cell start flat and run on the last 40%.
- **Baseline comparison.** Both **Pin as baseline** in the browser and `compare_runs` over MCP require the exact same pool and period and spend zero credits. They report signed deltas for net return, worst drawdown depth where shallower is better, trade count, total fees and impact where lower is better, and random-entry beat share when both runs have a visible baseline.
- **Similar tokens.** Live peers are up to 10 Solana tokens from the token's most specific CoinGecko coin category with at least 15 members, largest first. The dead-pool arm reads up to 20 pools with under $1,000 liquidity today, created before the period started, that share one of the token's GeckoTerminal categories. Stablecoins, wrapped or bridged majors, staking tokens, and pools trading under twice the plan's order size on the period's first day are left out. Pools with no volume in the final 24 hours count as died. Rows time fills to the hour and fit price impact from start-of-period trades, capped at 120 CoinGecko credits per check.
- **Programs.** A script's `onBar` runs at every bar open and sees closed bars only, so it cannot peek ahead. Scripts run inside a QuickJS WebAssembly sandbox on a pool of 2 runner processes with no network, clock, or randomness, 32 MB of memory for a script (a runner stays under 96 MB), 2 seconds per pass (a runner still busy 250 ms later is killed and replaced), and 10 seconds per run. The Nearby values grid and the Similar tokens check draw every pass of their programs from one run's worth of script time, so a slow program leaves the cells it did not reach marked **Not run** and the tokens it did not reach untested. Orders fill through the same timing, fee, impact, and end-valuation rules as parsed sentences.
- **Limits on use.** Each client IP may have 1 run going at a time, plus 1 **Nearby values** grid and 1 **Similar tokens** check of its own. Each may spend 2,500 uncached CoinGecko credits per hour, post 30 scripts per minute, make 60 Jupiter proxy calls per minute, and make 30 Solana RPC checks per minute. An MCP `run_program` or `test_cohort` call takes the run's place. Monthly CoinGecko credits are capped in SQLite.

Custom indicators, volume conditions, and candle patterns that the built-in parser refuses can be written by an AI agent over MCP. No path tests holder or wallet conditions, social media, news, another token, shorting, or leverage, because the market data does not carry them.

## Setup

You need Bun 1.4 or later.

1. Install dependencies.

   ```
   bun install
   ```

2. Copy the environment template and add your CoinGecko API key. `.env` is gitignored. Only the server reads the key, and the browser bundle never contains it.

   ```
   cp env.example .env
   ```

   `COINGECKO_API_KEY` is required for the full app. `env.example` documents `JUPITER_MODE`, `JUPITER_API_KEY`, `SOLANA_MAINNET_RPC_URL`, and the credit caps.

3. Run typecheck and tests.

   ```
   bun run typecheck
   bun test
   ```

4. Build the web app and start the server on port 8787.

   ```
   bun run build:web
   bun run serve
   ```

   Open http://localhost:8787. For UI work, keep the server running and use `bun run dev:web:live` on port 5173.

The demo build's bundled data is regenerated with `bun run scripts/demo-data.ts` (default `--max-credits 600`).

`Dockerfile` and `fly.toml` configure deployment on Fly.io with a `/data` volume and `JUPITER_MODE = "rehearsal"`. Import the secrets and deploy with `fly deploy`.

```
grep -E '^(COINGECKO|JUPITER)_API_KEY=' .env | fly secrets import
```

## Project layout

| Path | Holds |
|---|---|
| `src/core/` | Strategy schemas, result and API contracts, cohort summary, Jupiter and Solana schemas, shared formatting |
| `src/parse/` | Deterministic plain-English parser, suggestions, and card edits |
| `src/engine/` | Timing, fills, cost model, ledger accounting, random-entry baseline, and three-window period splits (runs on server and browser) |
| `src/script/` | Agent toolkit declarations, indicator templates, QuickJS sandbox, engine adapter, and parity tests |
| `src/whatif/` | Nearby-values grid axes, hourly grid runner, and 60/40 holdout check |
| `src/ingest/` | SQLite-cached CoinGecko client, credit metering, provenance tracking, and typed endpoints |
| `src/server/` | Hono HTTP API, MCP server, Similar tokens runner, Jupiter proxy, read-only Solana RPC routes, share-link meta injection, and client limits |
| `web/` | React web app, Wallet Standard integration, Jupiter transaction inspector, demo bundle, and live client |
| `scripts/` | Demo data builder, Jupiter rehearsal and dry-run harnesses, and day-1 data tests |

## Built during the hackathon

Everything here was written from 1 Dec 2026. The first build, an agent-driven backtester over a universe of new pools, was replaced on 2 Dec by this product because a trader's question starts from a rule about a token they already watch. The commit history has both.

## Limits

- Price impact is an estimate. The 0.85 depth factor is a safety margin for a 12% disagreement between two depth estimators measured on three active pools (`docs/data-tests.md`).
- One token per idea, long only. A token with no Solana pool on CoinGecko's onchain data cannot run.
- **Nearby values** cells and their 60/40 holdout time fills to the hour and price impact on pool liquidity, so a cell can differ slightly from its full run.
- **Similar tokens** uses today's CoinGecko categories and today's near-empty pools list because CoinGecko does not expose historical pool listings. Dead pools are under-counted, and pools CoinGecko no longer lists cannot be found.
- A program on minute bars covers at most 14 days.
