<h1 align="center">GeckoStrategy</h1>

<p align="center"><strong>Test a Solana trading idea on real prices, after fees and slippage.</strong></p>

<p align="center">
  <a href="https://geckostrategy.fly.dev"><img alt="Live site" src="https://img.shields.io/badge/live_site-geckostrategy.fly.dev-C2410C"></a>
  <a href="#try-it-without-a-key"><img alt="Demo build, no API key" src="https://img.shields.io/badge/demo_build-no_API_key-78716C"></a>
  <a href="https://geckostrategy.fly.dev/mcp"><img alt="MCP endpoint" src="https://img.shields.io/badge/MCP-geckostrategy.fly.dev%2Fmcp-3F6212"></a>
</p>

GeckoStrategy tests a trading idea for one Solana token on that token's price history from the CoinGecko API. Type a rule in plain English, ask your AI agent to write one, open the code editor, or paste a wallet to copy. The engine shows every trade.

Each trade pays what the pool would have charged. The fee is read from the pool's own program on Solana, and price impact is fitted from the pool's trades just before the fill. Every result stands beside buy-and-hold, a 200-trial random-entry baseline and three windows of the period.

Built for the CoinGecko x Superteam "Long Tail" hackathon, Track 3 (Trading).

<p align="center"><img src="docs/screenshots/result.png" alt="An RSI rule on WIF after its run" width="880"></p>

## Contents

**Using it:** [At a glance](#at-a-glance) · [Try it without a key](#try-it-without-a-key) · [Bring an idea four ways](#bring-an-idea-four-ways) · [Reading a result](#reading-a-result) · [Checking a result](#checking-a-result) · [Trade on Jupiter](#trade-on-jupiter) · [Connect your AI agent](#connect-your-ai-agent) · [Screenshots](#screenshots)

**Under the hood:** [How CoinGecko API is used](#how-coingecko-api-is-used) · [How Solana is used](#how-solana-is-used) · [How the numbers are made](#how-the-numbers-are-made) · [What has never been run for real](#what-has-never-been-run-for-real) · [Setup](#setup) · [Project layout](#project-layout) · [Built during the hackathon](#built-during-the-hackathon) · [Limits](#limits)

## At a glance

| | |
|---|---|
| Live site | <https://geckostrategy.fly.dev> |
| MCP endpoint | `https://geckostrategy.fly.dev/mcp`, six tools for your own AI agent, no key |
| Demo build | `bun run dev:web`, then <http://localhost:5173>. No key, no credits. |
| What needs a key | Only the server, for everything the demo bundle cannot do. It reads `COINGECKO_API_KEY`, and the browser never sees the key. |
| Stack | Bun, TypeScript, Hono, React, Vite, QuickJS, zod, the MCP TypeScript SDK, the CoinGecko Pro API |

## Try it without a key

```
bun install
bun run dev:web
```

Open <http://localhost:5173>. This is the demo build. The same engine as the server runs in the browser on candles bundled from the CoinGecko API, the header shows **Demo data**, and nothing spends credits.

The bundle holds up to 180 days of hourly candles for WIF, BONK, POPCAT, JUP, PUMP, BOME and TSLAx, plus ten hours of one PumpSwap launch, XTEN. It has no minute candles, cannot copy a wallet or reach an AI agent, and plays Jupiter orders on a mock. Its **Similar tokens** runs on the other bundled tokens.

The full app needs the server and a CoinGecko Pro API key. See [Setup](#setup).

## Bring an idea four ways

| Way | What you do | What you get |
|---|---|---|
| Type a sentence | Type a rule in plain English or pick an example chip. It is read as you type, with no model call. | A card lists how each phrase was read. Values you left out are marked **Default** and can be edited. |
| Ask your AI agent | Connect your own agent through the [MCP endpoint](#connect-your-ai-agent). It writes a program and runs it here. | A card says what the program does, lists the agent's choices, and shows the code and a replay link. **Sage mode** replays prepared programs with no agent. |
| Write code | Click **Write code** on the home screen, or **Edit code** under **View code**. | The editor completes the toolkit, keeps drafts in the browser, and sits beside the result. |
| Copy a wallet | Click **Copy a wallet**, or type `Copy` and a wallet address. | The wallet's swaps of one token, replayed from $1,000 after the same fees and price impact. |

Programs are labelled **Written by you**, **From your AI agent**, **Custom program**, **Example script** or **Sage demo, prepared in advance**, by where each came from.

<details>
<summary>Each way in detail</summary>

**Type a sentence.** Each clause tints by role. The reader handles RSI levels, moving-average and EMA crosses, price against an average, Bollinger bands, MACD crosses, volume spikes and candle streaks. **View code** shows the rule as a small JavaScript program. One example is "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10". An idea the data cannot test, such as holders, news or another token, gets a plain refusal that names the clause.

**Pick the pool.** Symbols repeat on Solana. The card names the token mint and the exact pool the run prices from, with its liquidity. The picker ranks exact symbol matches first, then tokens CoinGecko lists as coins, then the deepest pools.

**Ask your AI agent.** The toolkit gives the program closed bars on minute, hourly or daily timeframes, indicators and orders. The agent picks the token, the period, the size and the bars. An idea about shorting or leverage gets a plain refusal, and so does one about another token.

**Write code.** The editor starts from one of the example scripts or an empty program. Pick the token, the period, the size and the bars beside the code, then press Ctrl or Cmd plus Enter to run. A syntax error or a runtime error shows at its line and makes no result. Runs you write share and pin like any run. Programs from the editor and from agents take the same `POST /api/scripts` route and limits.

**Copy a wallet.**

- The line under the box reads "Opens Copy a wallet for" and the first and last four characters of the address, and Enter opens the form with the address filled in.
- Pick the last 7, 14 or 30 days. The token defaults to the one the wallet traded most against SOL, USDC or USDT, and the wallet's other tokens are one pick away.
- A copy starts flat with $1,000. Each buy spends all the cash and each sell sells the whole position. A swap fills at the open of the next minute candle when the window is at most 14 days, and at the next hour's open on longer windows, after the same fees and price impact as every run.
- The card says how many swaps it read, how many the copy filled, how many it skipped as swaps between two other tokens or on the pump.fun bonding curve, and the dates of the swaps it read. Swaps that land in the same bar as a later one, or repeat the side the copy is already on, are counted and said.
- A wallet that trades too much for the read is copied up to the point the read reached, and the card says so. This is a backtest. GeckoStrategy cannot follow a wallet. A copy's link carries the wallet, the window and the token.

**Start from a token instead.**

- With no address to paste, type a token under **Or start from a token's top traders**.
- The list holds up to 50 of the wallets CoinGecko ranks as the token's most profitable, and CoinGecko's ranking shows winners only.
- People come before wallets with more than 1,000 trades on the token, which are tagged **Looks automated**. A wallet with more than 2,500 is marked **Too many trades to copy in full**.
- The ten most profitable people that bought also show what they did in the last 30 days.
- Click a row's **Copy** to fill in that wallet and the shortest period that holds its newest buy.

</details>

## Reading a result

The headline is the plan's net return on the **peak cash needed** to fund it without margin, beside buy-and-hold after the same costs. One line compares the entry timing with 200 random-entry trials. The chart plots price, net equity, a dashed **Before costs** line and holding. The risk strip shows **Worst drawdown**, **Longest underwater**, **Worst trade**, **Stops hit** and **Fees and impact**. **What happened** lists every buy and sell with its price, fee and price impact.

<details>
<summary>The result page in order</summary>

**Progress.** Progress streams in as data loads. A fresh run draws across the period in 1.1 seconds and settles at the end. Reopened and shared runs open settled at once. **Play** replays the period on demand.

**The random-entry line.** It appears when an hourly run closes at least 2 trades and has room to shift its entries. It is hidden under 2 closed trades, reads as a small sample from 2 to 4 closed trades, and reads normally from 5. It is absent on minute runs and when there is nothing to randomize, such as one position held for the whole period.

**Warnings.** Amber warnings flag fewer than 5 closed trades, one trade making over 60% of the gains, fixed price levels picked with the chart in view, and ambiguous candles where the order of prices inside a bar mattered without finer data. Each fill's **Pricing** disclosure says what priced it.

</details>

## Checking a result

| Check | Where it sits | What it gives you |
|---|---|---|
| **Across the period** | Under the risk strip | Three equal windows that each start flat |
| **Nearby values** | A tab under the result | A 5 by 5 grid around two settings, and a holdout line |
| **Pin as baseline** | The result header | A **vs baseline** bar on the next run with the same pool and period |
| **Similar tokens** | A tab under the result | The plan on up to 10 category peers and up to 20 near-empty pools |
| **Data used** | Under the result | Every CoinGecko endpoint called, with calls, cache hits, credits and dates |
| **Copy link** | The result header | A link that opens the same stored result |

The checks run on data the run already loaded. **Similar tokens** is the exception, capped at 120 credits.

<details>
<summary>How to use each check</summary>

- **Across the period.** It appears from 15 days and 3 trades. Each window labels the market **Up**, **Down** or **Flat**. When only one window made money, a line says so.
- **Nearby values.** Green cells made money and red cells lost. A dot marks a cell that beat holding, and yours is outlined. Click any cell to run it in full. The holdout line names the best cell on the first 60% of the period and what it made on the last 40%. When the best cell sits 10 points or more above the average of the cells around it, and that average is under half its return, a line says it may be luck.
- **Pin as baseline.** The pin is kept in the browser, across reloads. The **vs baseline** bar shows signed deltas for **Net return**, **Worst drawdown**, **Trades**, **Fees and impact** and **Beat random** when both runs have a visible baseline. A muted **Baseline** line overlays the chart, and **Baseline line** toggles it. A run on another pool or period offers **Rerun baseline** or **Clear baseline**.
- **Similar tokens.** The tab reports the median return, how many tokens beat holding, the best and the worst, how many pools died, and the gap between survivors and all tokens. Click a row to run that token in full. A plan with a fixed price or market-cap level, a minute-bar program and a wallet copy cannot move to other tokens, and the tab says so.
- **Data used.** Each line names an endpoint, its calls, its cache hits, its credits and the dates it covered.
- **Copy link.** The link is `/?run=<id>&say=<sentence>`. For a shared run the server writes the page title, description, and Open Graph and Twitter preview tags from the run. An identical run returns the stored result and spends no credits. A copy's link carries the wallet, the window and the token.

</details>

## Trade on Jupiter

**Trade on Jupiter** turns a price rule into a Jupiter Trigger limit buy, with the take profit and stop attached when the rule has both. A schedule becomes a Jupiter Recurring order. Indicator ideas and programs get no Jupiter button, because they decide on closed bars.

The site runs in rehearsal mode (`JUPITER_MODE = "rehearsal"` in `fly.toml`). Your wallet signs Jupiter's sign-in challenge and the deposit, which GeckoStrategy inspects instruction by instruction first. Solana then simulates the signed deposit on mainnet, the drawer shows the outcome, and the deposit is dropped. No order is placed and nothing is sent. [Screenshot](#screenshots).

<details>
<summary>What the inspector allows, and the three server modes</summary>

**What the inspector allows.**

- `web/src/jupiter/inspect.ts` checks every instruction of a deposit or a withdrawal against a list of shapes taken from Jupiter's own transactions. Any instruction outside the list stops the drawer before the wallet is asked to sign.
- The wallet pays the network fee, with at most 0.001 SOL of it as priority fee.
- A deposit moves at most the order's amount of the order's token, and only into the accounts Jupiter named for it. The SOL it may spend to create accounts is capped.
- A withdrawal moves nothing out of the wallet, apart from the fee and the rent of the account it receives into, and returns the order's token to the wallet's own account for it.

**Three server modes.** `JUPITER_MODE=rehearsal` is what the site runs. `JUPITER_MODE=live` places real orders, and the deposit lands on Solana mainnet. With `JUPITER_MODE` unset, and on the demo build, the drawer plays each order on a mock in the browser. A visitor on the site with no wallet can click **Try with a mock wallet**.

**What has been exercised.** `scripts/wallet-preview.ts` opens the site in a headless Chrome with a stand-in test wallet injected before the page loads. That wallet holds the keypair from `SOLANA_PAYER_SECRET_KEY`, signs in the page, and has no feature that could send anything. `scripts/jupiter-live.ts` runs the browser's client code with the same keypair and no browser. With no flag it reads balances, prices WIF, signs in, crafts a $10 deposit and inspects it. With `--simulate` the keypair signs the checked deposit and the server has Solana simulate it on mainnet.

</details>

## Connect your AI agent

The MCP endpoint is a stateless streamable-HTTP server at `/mcp` with six tools (`src/server/mcp.ts`). Your agent writes a program, runs it here, and gets back the metrics, baselines, `splits`, fills, `data_used` and a replay link.

| Tool | What it does |
|---|---|
| `describe_toolkit` | The program rules, the workflow, an example and the full TypeScript toolkit |
| `search_tokens` | Solana tokens by symbol, name or mint, each with the pool a run prices from |
| `run_program` | Runs a program on one pool's history. Returns peak-cash return, both baselines, `splits`, risk stats, the first 10 fills, `data_used` and a replay link |
| `get_run` | A stored run by id, at no credit cost |
| `compare_runs` | Signed deltas between two stored runs on the same pool and period. No credits |
| `test_cohort` | Tests a stored run's plan on category peers and dead pools, with the median and the survivorship gap. Up to 120 credits on a cold cache |

<details>
<summary>Connecting an agent, and what run_program takes</summary>

**Connect.** Click **Connect your AI agent** on the home screen to copy the URL.

**Claude Code.** With the server running locally, run `claude mcp add --transport http geckostrategy http://localhost:8787/mcp`.

**claude.ai, Claude Desktop and the mobile app.** Add a custom connector with `https://geckostrategy.fly.dev/mcp` and choose no sign-in.

**What `run_program` takes.** A token, the pool from `search_tokens`, the program's source, a one-line summary, and the choices the program made. The size, the period and the timeframe are optional. The defaults are $1,000 per buy and the last 90 days. A minute program covers at most 14 days. When a program throws, the answer names the bar and the sandbox's own error, so the agent can fix the code and call again.

**How the two paths are kept equal.** In `src/script/parity.test.ts`, 14 parser sentences give identical fills whether they run as built-in rules or as JavaScript programs on the demo bundle. 4 strategy types match across 12 seeded synthetic histories of minute and 15-second candles, which is 48 comparisons. Each comparison checks every fill's side, time, price, fee and impact, and the run's profit.

</details>

## Screenshots

The result page is the image at the top of this README. Three more follow.

**Nearby values.** The same rule in a grid of nearby RSI buy and sell levels, with the rule's own cell outlined.

![The Nearby values grid](docs/screenshots/whatif.png)

**A copy of a wallet.** A wallet's swaps of JIMMY, read from 24 to 28 Nov 2026 and replayed from $1,000. It made +61%, and the page's own warning says two closed trades are too small a sample to trust.

![A wallet copied on JIMMY](docs/screenshots/copy-result.png)

**Trade on Jupiter in rehearsal.** The drawer shows a drafted limit buy, the inspector's reading of its deposit, and Solana's mainnet simulation. The wallet is a stand-in test wallet with a test key and no funds, so the simulation says the deposit would fail. Solana names the error `InvalidAccountForFee`: the test wallet has never held SOL on mainnet, so it has no account to pay the fee from.

![The Trade on Jupiter drawer in rehearsal](docs/screenshots/jupiter.png)

All four are remade from the live site by `scripts/readme-shots.ts`. The price charts in them show CoinGecko API data. Returns, fees and fills are GeckoStrategy computations.

## How CoinGecko API is used

<a href="https://www.coingecko.com/en/api"><picture><source media="(prefers-color-scheme: dark)" srcset="web/public/coingecko-api-on-dark.svg"><img src="web/public/coingecko-api-on-light.svg" alt="CoinGecko API" width="220"></picture></a>

Data powered by [CoinGecko API](https://www.coingecko.com/en/api).

Pools, candles, trades, wallets and categories come through the CoinGecko API's Solana onchain endpoints, read with an Analyst-plan key on the server. The chart credits the CoinGecko API. Every return, fill, fee, price impact, baseline, period split and cohort summary is a GeckoStrategy computation, never a CoinGecko field. Every result shows a **Data used** ledger, and MCP responses carry `data_used`.

| Endpoint | Used for |
|---|---|
| `/onchain/search/pools` | Finding pools for a typed symbol or name |
| `/onchain/networks/solana/tokens/{address}` | A run's token name, price, market cap and supply |
| `/onchain/networks/solana/tokens/{address}/pools` | A token's pools, deepest first |
| `/onchain/networks/solana/tokens/multi/{addresses}` | Batch token details, up to 30 a call |
| `/onchain/networks/solana/pools/{pool}` | A run's pool creation time, reserve and base token |
| `/onchain/networks/solana/pools/multi/{addresses}` | Batch pool details, up to 30 a call, for **Similar tokens** |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly candles over the period |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | Minute candles where a trigger lands, and for minute-bar programs |
| `/onchain/networks/solana/pools/{pool}/ohlcv/second` | 15-second candles when a take profit and a stop share a minute |
| `/onchain/networks/solana/pools/{pool}/trades/range` | The pool's trades before each fill, to fit price impact |
| `/onchain/networks/solana/wallets/{wallet}/trades` | A wallet's swaps over at most 30 days, for **Copy a wallet** |
| `/onchain/networks/solana/tokens/{address}/top_traders` | Up to 50 of a token's most profitable wallets |
| `/onchain/networks/solana/tokens/{address}/info` | A token's GeckoTerminal categories, for peers and dead pools |
| `/onchain/pools/megafilter` | Solana pools with under $1,000 today, for the dead-pool arm |
| `/coins/solana/contract/{address}` | The coin listed for a mint, with its categories |
| `/coins/categories/list` | Category names mapped to ids |
| `/coins/markets` | A category's members, up to 2 pages of 100, largest first |
| `/coins/list` | Coins with `include_platform=true`, mapping coin ids to Solana mints |

The full request and response reference is in [docs/coingecko-endpoints.md](docs/coingecko-endpoints.md).

<details>
<summary>Caching, credit caps and rate limits</summary>

- **Cache.** Every response is cached by URL in one SQLite file, `data/coingecko.sqlite`, so repeated runs read the cache and spend nothing.
- **Process and month.** Each server process caps its credits at 20,000 (`MAX_CREDITS_PER_PROCESS`). All processes on one database share a monthly cap of 300,000 (`MAX_CREDITS_PER_MONTH`), counted in SQLite so a restart does not reset it.
- **Per piece of work.** One run spends at most 1,000 credits, a **Nearby values** grid 40 and a **Similar tokens** check 120. A wallet lookup makes at most 12 CoinGecko calls and a top-trader list at most 11.
- **Spacing.** Calls are spaced 120 ms apart, which keeps them within 500 a minute.

</details>

## How Solana is used

- **Solana onchain data.** Pools, candles and trades come from CoinGecko's Solana onchain endpoints, for any Solana token with a pool there.
- **Pools, not tickers.** Each run prices from one pool, named on the card with its mint, DEX and liquidity.
- **The pool's own costs.** Each fill pays the fee the pool's program sets and price impact fitted from the pool's trades before it.
- **Wallet and Jupiter.** **Connect wallet** connects Phantom, Solflare or Backpack through Wallet Standard and reads mainnet balances. **Trade on Jupiter** rehearses an order.
- **Read-only RPC.** Balances and simulations read mainnet through the server. `src/server/solana.ts` has no method that sends a transaction.

<details>
<summary>What each use covers</summary>

- **Solana onchain data.** A run works on any Solana token with a pool on CoinGecko's onchain data, whatever its DEX. The picker lists the token's pools, so you see which market prices the test before it runs.
- **The pool's own costs.** GeckoStrategy reads the fee for Raydium AMM v4, Raydium CPMM, Meteora DLMM and PumpSwap pools. Any other pool is charged 25 bps with a warning. A rule that buys at launch starts at the pool's creation hour.
- **Wallet and Jupiter.** **Connect wallet** reads mainnet SOL and USDC balances. The three server modes are listed under [Trade on Jupiter](#trade-on-jupiter).
- **Read-only RPC.** The server uses `SOLANA_MAINNET_RPC_URL` or the public mainnet endpoint. No RPC key reaches the browser.

</details>

## How the numbers are made

Each block below is one rule the engine applies, on the server and in the demo build alike.

<details>
<summary>Timing and fill price</summary>

- Hourly candles scan the period. When a level or time trigger lands inside an hour, the engine fetches that hour's minute candles. When a take profit and a stop share a minute, it fetches 15-second candles.
- If a stop and take profit still share the finest candle, or when a run has made its 300th fetch of finer candles, the stop wins and the fill is flagged ambiguous. A buy and an exit that share an hourly candle because finer data was not fetched are flagged ambiguous too.
- A fill executes at the trigger level when price crosses it, and at the candle open when price gaps through it.
- A rule that buys at launch starts at the pool's creation hour.

</details>

<details>
<summary>Fee</summary>

CoinGecko lists no fee for a Solana pool, so a run reads the fee from the pool's own program on Solana (`src/server/fees.ts`). The reader decodes four programs.

| Pool's program | What a run charges | One pool's fee |
|---|---|---|
| Raydium AMM v4 | The trade fee in the pool's own state | WIF, 0.25% from Raydium AMM v4, pool state |
| Raydium CPMM | The fee in the config the pool names, plus the config's creator fee when the pool has it on | STEADY, 2.05% from Raydium CPMM, config 2 |
| Meteora DLMM | The base fee. The variable fee is left out, and the result says so | JUP, 0.15% from Meteora DLMM, base fee |
| PumpSwap | A pool Pump made for a migrated coin pays the tier of its market cap at each fill. Any other PumpSwap pool pays the table's flat fee | PUMP, 0.30% from PumpSwap, flat fee |

A PumpSwap coin with its own creator fee pays that fee on top of the global LP and protocol fee. The tests in `src/server/fees.test.ts` read captured accounts for each program.

A read that fails charges 25 bps, marks the fee as assumed and adds a warning that says why. That happens for a pool on a program the reader does not decode yet, such as Raydium CLMM where TSLAx trades, for a pool whose accounts are not what its program writes, and when Solana does not answer. In the last case the plan runs again the next time it is asked for, so the fee is read once Solana answers. A fee that was read is kept in the store for a day. The token card shows the fee and its source after a run has priced the pool.

</details>

<details>
<summary>Price impact and refusals</summary>

- Each fill fits constant-product depth from the pool's trades in the 15 minutes before the fill. When those hold too little to fit, it widens to the hour before. The swap then goes through against 0.85 of the fitted depth. A fit needs at least 10 pairs of trades and 3 sellers.
- The window never looks past the fill, so later trades cannot change an earlier fill's cost.
- When the fit fails, or for fills before April 2025 when CoinGecko's trade history begins, impact falls back to half the pool's reported liquidity. Every fill records which method priced it.
- A run prices at most 150 fill times from trades. Later fills use the pool's liquidity, and a note says so.
- An order over 5% of the depth it is priced against, or against less than $1 of depth, is refused and listed in **What happened** instead of filled at an impossible price. The mark of a position still held at the period end is the one order that may exceed 5%.
- A refused sell leaves the position open. A position still open at the period end is valued at what selling it at the last close would fetch after fee and impact. A drained pool values it at $0.

</details>

<details>
<summary>Return, drawdown and before costs</summary>

- Return divides net profit or loss by the peak cash ever required to fund buys without margin.
- Buy-and-hold pays the same fees and impact. When the pool refuses a buy of the plan's size at the first close, holding is the price move alone, and a note says so.
- Drawdown measures account equity against its running peak while a position is held, so a spot plan stays between -100% and 0%. The ledger applies a bar's low only to a position held at, or bought at, that bar's open.
- The dashed **Before costs** line reruns the same trade intents at zero fee and zero impact, and keeps the pool's refusals from the net run.

</details>

<details>
<summary>Random-entry baseline and risk stats</summary>

- On hourly runs with room to shift entries, GeckoStrategy runs 200 trials. Each is seeded from the plan, the pool and the period, so the same program shows the same baseline whether it came from the page or from an agent.
- Each trial places random entries with the same trade count, hold lengths and per-buy spend, under the same fee and depth model as the run.
- An exact tie counts as half. A trial that reaches a drained pool exits at $0.
- No baseline runs for minute-bar programs, for holds shorter than an hour, or when there is nothing to randomize, such as one position held for the whole period.
- The risk strip reports worst drawdown, longest underwater, worst trade, stops hit, and fees and impact.

</details>

<details>
<summary>Across the period and the holdout</summary>

- Every run of at least 3 hours is cut into three equal windows on whole hours. Each window starts flat, keeps earlier candles for indicator warmup, and marks an open position at its end through the same fee and impact model.
- A window is **Up** when holding gained over 15%, **Down** when it lost over 15%, and **Flat** between. MCP summaries carry the splits on every run. The web app shows them from 15 days and 3 trades.
- The holdout in **Nearby values** runs on periods of at least 5 hours. Every valid cell runs on the first 60% of the period. Only a cell with at least one trade can win, so an inactive setting cannot win a down market. The winner and your own cell then start flat on the last 40%.
- A grid cell times fills to the hour and prices impact on the pool's liquidity, so a cell can differ slightly from its full run.

</details>

<details>
<summary>Baseline comparison</summary>

**Pin as baseline** in the browser and `compare_runs` over MCP both need the same pool and the same period, and both spend no credits. They compare net return, drawdown depth where shallower is better, trade count, fees and impact where lower is better, and the random-entry beat share when both runs have a visible baseline.

</details>

<details>
<summary>Similar tokens</summary>

- Peers that still trade are up to 10 Solana tokens from the token's most specific CoinGecko coin category with at least 15 members, largest market cap first. SOL, USDC, USDT, stablecoins, wrapped or bridged majors and staking tokens are never peers.
- The dead-pool arm reads up to 20 Solana pools with under $1,000 in them today that were created before the period began and share one of the token's GeckoTerminal categories.
- A peer is left out unless it traded at least twice the plan's order in the period's first day. A pool counts as dead when its last traded hour ended at least 24 hours before the period ended.
- Each row times fills to the hour and fits price impact from the pool's trades in the 15 minutes after the period's start, widening to the first hour. Each pool pays its own fee, read the same way as the run's.
- The check stops at 120 credits, and a row it did not reach says so.

</details>

<details>
<summary>Programs</summary>

- A script runs inside QuickJS compiled to WebAssembly, on a pool of 2 runner processes. It has no network, files, clock or randomness. A pass gets 2 seconds and 32 MB of memory. A whole run gets 10 seconds of script time, and a runner still busy 250 ms past its limit is killed and replaced.
- A script's `onBar` runs at every bar open and sees closed bars only, so it cannot peek ahead.
- The **Nearby values** grid and the **Similar tokens** check draw every pass of their programs from one run's worth of script time. A slow program leaves the cells it did not reach marked **Not run**, and the tokens it did not reach untested.
- Orders fill through the same timing, fee, impact and end-valuation rules as a typed sentence.

</details>

<details>
<summary>Limits on use</summary>

- Each client may have 1 run going at a time, plus 1 **Nearby values** grid and 1 **Similar tokens** check of its own. An MCP `run_program` or `test_cohort` call takes the run's place.
- Each client may spend 2,500 CoinGecko credits an hour, post 30 scripts a minute, make 60 Jupiter calls a minute and make 30 Solana checks a minute. A server restart forgets these counters.
- A script's source is at most 16,000 characters. The server keeps a posted script for 30 minutes, and at most 1,000 of them.

</details>

## Setup

You need Bun 1.4 or later.

1. Install dependencies.

   ```
   bun install
   ```

2. Copy the environment template and add your CoinGecko Pro API key. `.env` is gitignored, and only the server and the data scripts read it.

   ```
   cp env.example .env
   ```

   `env.example` also documents `JUPITER_MODE`, `JUPITER_API_KEY`, `SOLANA_MAINNET_RPC_URL` and the credit caps.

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

   Open <http://localhost:8787>. For UI work, keep the server running and use `bun run dev:web:live` on port 5173.

<details>
<summary>Rebuilding the demo bundle, and deploying</summary>

The demo bundle is rebuilt with `bun run scripts/demo-data.ts`, which spends at most 600 credits by default.

`Dockerfile` and `fly.toml` deploy to Fly.io with a `/data` volume and `JUPITER_MODE = "rehearsal"`. Import the secrets and deploy with `fly deploy`.

```
grep -E '^(COINGECKO|JUPITER)_API_KEY=' .env | fly secrets import
```

</details>

## Project layout

<details>
<summary>The folders, and what each holds</summary>

| Path | Holds |
|---|---|
| `src/core/` | Strategy schemas, result and API contracts, fee facts, cohort summary, Jupiter and Solana schemas |
| `src/parse/` | The plain-English parser, suggestions and card edits |
| `src/engine/` | Timing, fills, cost model, ledger, random-entry baseline, period splits and copy timeline. It runs on the server and in the browser. |
| `src/script/` | Agent toolkit, indicator templates, the QuickJS sandbox, the engine adapter, Sage programs and the parity tests |
| `src/whatif/` | Nearby values grid axes, the grid runner and the holdout check |
| `src/ingest/` | The SQLite-cached CoinGecko client, credit metering and typed endpoints |
| `src/server/` | The Hono API, MCP server, Similar tokens runner, wallet copy, fee reader, Jupiter proxy, Solana RPC routes, share-link meta and client limits |
| `web/` | The React app, wallet integration, Jupiter inspector, code editor, the demo bundle and the client for the server |
| `scripts/` | The demo data builder, the Jupiter harnesses, the browser scripts for the wallet check and these screenshots, and the day-1 data tests |
| `docs/` | The endpoint reference, data tests, demo script and screenshots |

</details>

## What has never been run for real

GeckoStrategy is a backtester and a rehearsal. Four things have not been done.

- **A transaction sent to Solana.** The deployed site runs in rehearsal mode, where the server closes every order route, so no order can be placed and nothing is sent. The code also has a live mode, `JUPITER_MODE=live`, in which a signed deposit goes to Jupiter and lands on Solana mainnet. The site has never run it, and no order has ever been placed with it. In rehearsal, a stand-in test wallet signed Jupiter's sign-in challenge and one deposit, the inspector read every instruction, and Solana simulated the deposit on mainnet. The simulation said it would fail, because the test key holds no SOL and no USDC. The first build on 1 Dec had a script to commit a hash in a memo transaction. It never ran. Solana shows the test wallet's whole history is one incoming airdrop on devnet and nothing on mainnet.
- **A funded Jupiter order.** Trigger and Recurring orders are drafted and rehearsed, never placed with funds behind them. Nothing watches prices after a rehearsal.
- **A copy checked trade by trade.** `src/server/copy.ts` turns a wallet's swaps into a plan and `src/engine/copy.ts` turns it into fills. Both are tested on made-up swap rows only. No test or script compares a copy's fills with a wallet's own swap list.
- **A browser wallet in the rehearsal.** The wallet in `scripts/wallet-preview.ts` is a stand-in injected into the page, not Phantom, Solflare or Backpack. The repo holds no recording of a rehearsal with a browser wallet.

## Built during the hackathon

Everything here was written from 1 Dec 2026. The first build, an agent-driven backtester over a universe of new pools, was replaced on 2 Dec by this product, because a trader's question starts from a rule about one token. The commit history has both, and the stress test on fresh PumpSwap launches is in tag `full-v1`.

## Limits

- Price impact is an estimate. The 0.85 depth factor is a margin for a 12% disagreement between two ways of fitting the same trades, measured on 1 Dec 2026 (`docs/data-tests.md`). It was not checked against real fills.
- CoinGecko's pool trades reach back to April 2025. Fills before that price impact on the pool's liquidity today.
- One token per idea, long only, on a token with a Solana pool on CoinGecko's onchain data.
- **Nearby values** cells time fills to the hour, so a cell can differ slightly from its full run.
- **Similar tokens** uses today's categories and today's near-empty pools, because CoinGecko has no historical pool listings. Dead pools are under-counted.
- A program on minute bars covers at most 14 days.
