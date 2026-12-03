# GeckoStrategy

Type a trading idea for a Solana token in plain English, or ask your own AI agent to. GeckoStrategy runs it on the token's real price history from the CoinGecko API, charges the fee and price impact the pool would have charged, and shows every trade. Price rules and the common indicator ideas, such as "buy when the RSI hits 30 and sell when it hits 70", run instantly with no key. A grid under the result shows the same idea at nearby values, so a lucky number stands out. Anything else, your AI agent writes as a small JavaScript program through the MCP connector, and the same engine tests it.

Built for the CoinGecko × Superteam "Long Tail" hackathon, Track 3 (Trading).

**Live at https://geckostrategy.fly.dev.** Its MCP endpoint for AI agents is `https://geckostrategy.fly.dev/mcp`.

![A rule on WIF after its run](docs/screenshots/result.png)

## Try it without a key

```
bun install
bun run dev:web
```

Open http://localhost:5173. This is the demo build. It bundles real CoinGecko candles for eight tokens, and the same engine as the server runs in the browser. Nothing in it spends credits, and the header says "Demo data". Rules and indicator ideas run with no key at all.

The full app, with any Solana token and any period, needs a CoinGecko Pro API key. The Analyst plan covers every endpoint it calls. See [Setup](#setup).

## What it does

1. **Type.** "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17", or "buy WIF when the RSI hits 30 and sell when it hits 70". The sentence is read as you type, with no model. Each clause is tinted by what it does, and a card below lists how every phrase was read. RSI levels, moving-average and EMA crosses, the price against an average, Bollinger bands, MACD crosses, volume spikes and candle streaks become a small program built from your numbers, and "View code" shows it. A value the sentence did not give, such as the RSI length or the size, is marked as a default and can be changed in place.
2. **Or ask your AI agent.** When the reader can't run part of an idea, such as "after a doji at the 24-hour low" or "when it closes above yesterday's high", connect your AI agent through MCP. The agent writes it as a program against a small toolkit of closed bars (minute, hourly or daily), indicators and orders, runs it here, and links to the full replay. The card shows what the program does in plain sentences, the choices it made where the idea was vague, and the code. An idea the data can't test, such as one about whales, tweets or another token, gets an honest answer and a suggestion instead of a guess.
3. **Pick the pool.** Symbols are not unique on Solana. The card names the pool the run will use, with its liquidity, and its picker lists the others with their DEX. Tokens CoinGecko lists as coins rank above look-alikes.
4. **Run.** The idea runs on the pool's history. Progress streams in as the data loads. The replay plays the period, and "What happened" lists every buy and sell with its price, fee, impact and the rule that fired it.
5. **Compare.** The headline compares the result with buying the token and holding it over the same period, after the same costs.
6. **Check the nearby values.** A 5 by 5 grid runs the same sentence with its two main settings moved, such as the RSI buy and sell levels, and outlines yours. When your result is far better than its neighbours, the grid says it may be luck. Click a cell to run it in full.
7. **Change.** Click a number on the card, or edit the sentence, and run again. Changing an agent program's size, period or pool reruns it without asking the agent again.
8. **Trade it on Jupiter.** A price rule can rest as real orders. "Trade on Jupiter" turns its entry level into a Jupiter limit buy, with its take profit and stop attached as one order, and a repeating buy into a Jupiter recurring order. Your wallet signs, and requests go through the server. Indicator ideas and agent programs decide on closed bars, so they can't rest as orders and get no button. The live site rehearses the order: you connect Phantom, Solflare or Backpack, the wallet signs Jupiter's real deposit, and Solana simulates it on mainnet. Nothing is sent. Real orders are placed only on a server set to `JUPITER_MODE=live`; one left unset plays the order on a mock.

The address bar keeps the run and its sentence, so a reload reopens the same result. An identical run returns the stored result and spends no credits.

The stress test on fresh PumpSwap launches lives in tag `full-v1`, to be added back.

## Connect your AI agent

GeckoStrategy is an MCP server, so a trader can ask their own AI agent to test an idea. The agent writes the program, runs it here on real CoinGecko history, reports the result and links to the full replay in the web app. With Claude this uses the trader's own Claude plan, with no API key. The home page's "Connect your AI agent" shows the URL.

- **Claude Code**, with the server running locally: `claude mcp add --transport http geckostrategy http://localhost:8787/mcp`
- **claude.ai, Claude Desktop and the mobile app**: add a custom connector with `https://geckostrategy.fly.dev/mcp` and choose no sign-in. Free plans allow one custom connector.

The tools are `describe_toolkit` (the rules, the toolkit and an example), `search_tokens`, `run_program` and `get_run`. A program that fails comes back with the bar time and the error, so the agent fixes it and runs it again. Anthropic does not let third-party apps sign in with a Claude subscription, so a connector is how the Claude app talks to GeckoStrategy without a key.

## How well Claude writes the programs

Over MCP, 16 test ideas went through the same toolkit and rules, written with Claude Opus 5.5. All 13 programs ran on the demo history the first time, with no fixes needed. They covered RSI, moving-average and MACD crosses, Bollinger bands, volume spikes, candle patterns, DCA on red days, staged take profits and an ATR stop. The 3 ideas the data can't support, about whales, tweets and SOL's price, were declined, and each answer suggested a test the data can support. When a program does fail, `run_program` returns the bar time and the error so the agent can fix it and run it again.

## Screenshots

The RSI idea at nearby values. Yours is outlined, and a click runs a cell in full.

![The what-if grid](docs/screenshots/whatif.png)

A program Claude wrote through the MCP connector: what it does, the choices it made, and its fills on JUP.

![A program run on JUP](docs/screenshots/script.png)

A price rule's orders on Jupiter, in mock mode.

![Trade on Jupiter](docs/screenshots/jupiter.png)

## How CoinGecko API is used

Market data is by CoinGecko API, on the Analyst plan. Every return, fill, fee, impact and score is a GeckoStrategy computation. The app credits CoinGecko by the chart and in the footer. Every response is cached by URL in one SQLite file, so a repeated run reads the cache. Each process has a credit cap, and calls are spaced to stay under 500 a minute.

| Endpoint | Used for |
|---|---|
| `/onchain/search/pools` | Finding the pools for a typed symbol or name |
| `/onchain/networks/solana/tokens/{address}` | A pasted mint, and for a run the check that the pool trades the named token, with its name, price and supply |
| `/onchain/networks/solana/tokens/{address}/pools` | The pools that trade a token, deepest first |
| `/onchain/networks/solana/tokens/multi/{addresses}` | Details for every search candidate, including whether CoinGecko lists the token as a coin |
| `/onchain/networks/solana/pools/{pool}` | The run's pool: liquidity, fee, base token and creation time |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | The candles that scan the period, back to the pool's first hour |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | Minute candles for each hour where a trigger fires, back to May 2024 |
| `/onchain/networks/solana/pools/{pool}/ohlcv/second` | 15-second candles when a take profit and a stop share a minute, back to May 2025 |
| `/onchain/networks/solana/pools/{pool}/trades/range` | The pool's own trades around each fill, which set its price impact, back to April 2025 |

The request and response reference, with the quirks found on the way, is in [docs/coingecko-endpoints.md](docs/coingecko-endpoints.md). The tests behind the cost model are in [docs/data-tests.md](docs/data-tests.md).

## How Solana is used

- **Solana onchain data.** Every pool, candle and trade comes from CoinGecko's Solana onchain endpoints. Runs work on any Solana pool CoinGecko tracks, on Raydium, Orca, Meteora, PumpSwap and the rest.
- **Pools, not tickers.** A run prices from one pool, named on the card. The picker lists every pool CoinGecko has for the token, with its DEX and liquidity, so the trader sees which token and pool the run prices from before it runs.
- **The pool's own costs.** Each fill pays the pool's own fee and an impact fitted from the pool's own trades near the fill. A rule that buys at launch starts at the pool's creation hour.
- **Jupiter orders from your own wallet.** "Trade on Jupiter" turns a price rule into a Jupiter Trigger limit buy with its take profit and stop attached, or a schedule into a Jupiter Recurring order. The live site rehearses the order. You connect Phantom, Solflare or Backpack in the header, which then shows the wallet's SOL and USDC balances. The wallet signs Jupiter's sign-in message and the real deposit, Solana simulates the signed deposit on mainnet, and the drawer shows what would happen: either the balance changes it would cause and the compute units it would use, or why it would fail in plain words, such as a wallet that holds 0 USDC. The signed deposit is then discarded. Nothing is placed or sent. Before the wallet signs, the app decodes every instruction and refuses the transaction unless each one matches a shape Jupiter's real deposits use: no more than the order's size leaves the wallet, tokens land only in accounts Jupiter named for the order, rent and the priority fee are capped, and a cancel can only pay back into the wallet's own account. A server set to `JUPITER_MODE=live` places real orders instead, and one left unset plays each order on a mock. `scripts/jupiter-live.ts` runs the same client code against the real Jupiter API with a keypair: by default it signs in, crafts a $10 USDC order and inspects it without sending anything; with `--simulate` it signs the deposit, has Solana simulate it and stops there.
- **What the server reads from Solana.** A connected wallet's balances, and the simulation of a signed deposit, come from mainnet through the server, which alone knows the RPC endpoint (`SOLANA_MAINNET_RPC_URL`, or the public one). No key reaches the browser, and these routes never send a transaction.

## How the numbers are made

- **Timing.** Hourly candles scan the period. When a level or a time lands inside an hour, the engine asks for that hour's minute candles. When a take profit and a stop share a minute, it asks for 15-second candles. If they still share the finest candle, it takes the stop and marks the fill ambiguous.
- **Fill price.** A fill happens at the level when the price crosses it, and at the candle's open when the price gaps through it.
- **Fee.** The pool's own fee from CoinGecko, or 25 basis points when the pool does not report one.
- **Price impact.** The pool's trades in the 15 minutes before a fill are fitted for depth, and the fill swaps against 0.85 of that depth on constant product. When the fit fails, it tries the hour before, then the hour after as well, then falls back to the pool's liquidity. Every fill says which method priced it. Trades exist from April 2025, so older fills use liquidity. A run prices at most 150 fills from trades, and says so when it prices the rest on liquidity.
- **Refusals.** An order over 5% of the depth is refused and listed, not filled at a fantasy price. A sell the pool refuses stays open and is valued at the end.
- **The end.** A position still held at the end is valued at what selling it would fetch, after fee and impact, not at the last candle. A pool that was drained values the position at $0.
- **Return.** The return is on the most money the rule had in the market at once. Buy and hold pays the same costs.
- **Programs.** A program's `onBar` runs at every hour's open and sees closed bars only, so it cannot peek at the future even by mistake. It runs in a QuickJS sandbox with no network, clock or randomness, 2 seconds per call and 10 seconds per run. Its orders fill through the same timing, fee, impact and end rules as a rule's. On the demo history, the 14 example rules give the same fills written as rules or as programs. They match on synthetic minute data too.
- **Limits on use.** Each client may run 2 tests at once and spend 2,500 uncached CoinGecko credits an hour. A month's credits are capped across the server.

What the built-in reader refuses, with the reason it gives, can be written by an AI agent over MCP: custom indicators, volume rules and candle patterns. No path can test holder or wallet conditions, news, another token, shorting or leverage, because the data has none of them.

## Setup

You need Bun 1.4 or later.

1. Install.

   ```
   bun install
   ```

2. Copy the settings and add your CoinGecko API key. `.env` is gitignored. Only the server reads the key, and the browser bundle never contains it.

   ```
   cp env.example .env
   ```

   `COINGECKO_API_KEY` is required for the full app. `env.example` lists the rest.

3. Check the build and the tests.

   ```
   bun run typecheck
   bun test
   ```

4. Build the web app and start the server on port 8787.

   ```
   bun run build:web
   bun run serve
   ```

   Open http://localhost:8787. For UI work, keep the server running and use `bun run dev:web:live`, which serves the app on 5173 against it.

The demo build's data is made by `bun run scripts/demo-data.ts`, which spent about 650 credits.

`Dockerfile` and `fly.toml` describe the server with a volume at `/data`. Deploy with `fly deploy`, after importing only the API keys as secrets: `grep -E '^(COINGECKO|JUPITER)_API_KEY=' .env | fly secrets import`.

## Project layout

| Path | Holds |
|---|---|
| `src/core/` | The strategy schema, the result and API contracts, formatting shared by server and web |
| `src/parse/` | The plain-English parser, its suggestions and the edits the card makes |
| `src/engine/` | Timing, fills, costs and the ledger. Pure code that runs on the server and in the browser |
| `src/script/` | The toolkit programs are written against, the programs built from indicator sentences, the QuickJS sandbox, the adapter into the engine, and the examples |
| `src/whatif/` | The nearby values a grid tries for each kind of plan |
| `src/ingest/` | The cached CoinGecko client and typed endpoints |
| `src/server/` | The HTTP API, the run and its store, and the per-client limits |
| `web/` | The React app, the demo data and the live data source |
| `scripts/` | The demo data builder and the first day's data tests |

## Built during the hackathon

Everything here was written from 1 Dec 2026. The first build, an agent-driven backtester over a whole universe of new pools, was replaced on 2 Dec by this product, because a trader's question starts from a rule about a token they already watch. The commit history has both.

## Limits

- Price impact is an estimate. The 0.85 depth factor is a margin for a 12% disagreement between two estimators, measured on three busy pools.
- One token per idea, long only. A token CoinGecko has no Solana pool for cannot run.
- Grid cells time fills to the hour and price impact on the pool's liquidity, so a cell can differ a little from its full run. The grid says so.
- A program on minute bars covers at most 14 days.
