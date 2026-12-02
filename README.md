# GeckoStrategy

Type a trading idea for a Solana token in plain English. GeckoStrategy runs it on the token's real price history from the CoinGecko API, charges the fee and price impact the pool would have charged, and shows every trade. A rule its built-in reader understands runs instantly. Anything else, such as an RSI dip, a moving-average cross or a volume spike, Claude writes as a small JavaScript program with your own Anthropic key, and the same engine tests it.

Built for the CoinGecko × Superteam "Long Tail" hackathon, Track 3 (Trading).

![A rule on WIF after its run](docs/screenshots/result.png)

## Try it without a key

```
bun install
bun run dev:web
```

Open http://localhost:5173. This is the demo build. It bundles real CoinGecko candles for eight tokens, and the same engine as the server runs in the browser. Nothing in it spends credits, and the header says "Demo data". The example scripts run with no key at all.

The full app, with any Solana token and any period, needs a CoinGecko Pro API key. The Analyst plan covers every endpoint it calls. See [Setup](#setup).

## What it does

1. **Type.** "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17." The sentence is read as you type. Each clause is tinted by what it does, and a card below lists how every phrase was read. A value the sentence did not give, such as the size, is marked as a default and can be changed in place.
2. **Or let Claude write it.** When the reader can't run part of an idea, such as "buy when RSI drops under 30" or "after two green hours in a row", Claude writes it as a program against a small toolkit of closed hourly bars, indicators and orders. The card shows what the program does in plain sentences, the choices it made where the idea was vague, and the code. An idea the data can't test, such as one about whales, tweets or another token, gets an honest answer and a suggestion instead of a guess. Your key stays in your browser and goes only to api.anthropic.com.
3. **Pick the pool.** Symbols are not unique on Solana. The card names the pool the run will use, with its liquidity, and its picker lists the others with their DEX. Tokens CoinGecko lists as coins rank above look-alikes.
4. **Run.** The rule or program runs on the pool's history. Progress streams in as the data loads. The replay plays the period, and "What happened" lists every buy and sell with its price, fee, impact and, for a program, the name of the order that fired.
5. **Compare.** The headline compares the result with buying the token and holding it over the same period, after the same costs.
6. **Change.** Click a number on the card, or edit the sentence, and run again. Changing a program's size, period or pool reruns it without asking Claude again.

The address bar keeps the run and its sentence, so a reload reopens the same result. An identical run returns the stored result and spends no credits.

The stress test on fresh PumpSwap launches and Jupiter orders from Phantom live in tag `full-v1`, to be added back.

## Use it from the Claude app, with no API key

GeckoStrategy is also an MCP connector. You ask your own Claude for the idea, on your own Claude plan. Claude writes the program, runs it here on real CoinGecko history, tells you the result, and links to the full replay in the web app.

- **Claude Code**, with the server running locally: `claude mcp add --transport http geckostrategy http://localhost:8787/mcp`
- **claude.ai, Claude Desktop and the mobile app**: add a custom connector with the server's URL, `https://<host>/mcp`, and choose no sign-in. Claude reaches connectors from Anthropic's servers, so this needs the server on a public HTTPS address. Free plans allow one custom connector.

The tools are `describe_toolkit` (the rules, the toolkit and an example), `search_tokens`, `run_program` and `get_run`. A program that fails comes back with the bar time and the error, so Claude fixes it and runs it again. Anthropic does not let third-party apps sign in with a Claude subscription, so a connector is how the Claude app talks to GeckoStrategy without a key.

## How well Claude writes the programs

16 test ideas went through the same system prompt and toolkit, written with claude-opus-5-5. The app's default is Claude Sonnet 5.5, which has not been tried with a real key yet. All 13 programs ran on the demo history the first time, with no fixes needed. They covered RSI, moving-average and MACD crosses, Bollinger bands, volume spikes, candle patterns, DCA on red days, staged take profits and an ATR stop. The 3 ideas the data can't support, about whales, tweets and SOL's price, were declined, and each answer suggested a test the data can support. When a program does fail, the error and its bar time go back to Claude, which fixes it, up to twice.

## Screenshots

The sentence and how it was read, before the run.

![Typing a rule](docs/screenshots/compose.png)

An idea the reader can't run, as a program: what it does, the choices it made, and its fills on WIF.

![A program run on WIF](docs/screenshots/script.png)

## How CoinGecko API is used

Market data is by CoinGecko API, on the Analyst plan. Every return, fill, fee, impact and score is a GeckoStrategy computation, and the pages label which is which. Every response is cached by URL in one SQLite file, so a repeated run reads the cache. Each process has a credit cap, and calls are spaced to stay under 500 a minute.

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

What the built-in reader refuses, with the reason it gives, goes to Claude when a key is set: indicators, volume and candle patterns. No path can test holder or wallet conditions, news, another token, shorting or leverage, because the data has none of them.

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

`Dockerfile` and `fly.toml` describe the server with a volume at `/data`.

## Project layout

| Path | Holds |
|---|---|
| `src/core/` | The strategy schema, the result and API contracts, formatting shared by server and web |
| `src/parse/` | The plain-English parser, its suggestions and the edits the card makes |
| `src/engine/` | Timing, fills, costs and the ledger. Pure code that runs on the server and in the browser |
| `src/script/` | The toolkit programs are written against, the QuickJS sandbox, the adapter into the engine, and the example programs |
| `src/ingest/` | The cached CoinGecko client and typed endpoints |
| `src/server/` | The HTTP API, the run and its store, and the per-client limits |
| `web/` | The React app, the Claude client and its prompt (`web/src/agent/`), the demo data and the live data source |
| `scripts/` | The demo data builder and the first day's data tests |

## Built during the hackathon

Everything here was written from 1 Dec 2026. The first build, an agent-driven backtester over a whole universe of new pools, was replaced on 2 Dec by this product, because a trader's question starts from a rule about a token they already watch. The commit history has both.

## Limits

- Price impact is an estimate. The 0.85 depth factor is a margin for a 12% disagreement between two estimators, measured on three busy pools.
- One token per rule. A token CoinGecko has no Solana pool for cannot run.
- The Claude path has run against a stubbed Anthropic API and through the same prompt with a model from this repo's tooling, but not yet with a real key from a browser.
- Programs see hourly bars. They act inside the hour only through resting orders and `onFill`, not by reading minute bars.
