# GeckoStrategy

Type a trading rule for a Solana token in plain English. GeckoStrategy runs it on the token's real price history from the CoinGecko API, charges the fee and price impact the pool would have charged, and shows every trade. Then it moves the rule to fresh PumpSwap launches, dead ones included, to show what the rule does on tokens nobody picked. A rule that holds up can be placed as a Jupiter order from Phantom.

Built for the CoinGecko × Superteam "Long Tail" hackathon, Track 3 (Trading).

![A rule on WIF after its run](docs/screenshots/result.png)

## Try it without a key

```
bun install
bun run dev:web
```

Open http://localhost:5173. This is the demo build. It bundles real CoinGecko candles for eight tokens and 120 PumpSwap launches, and the same engine as the server runs in the browser. Nothing in it spends credits, and the header says "Demo data".

The full app, with any Solana token and any period, needs a CoinGecko Pro API key. The Analyst plan covers every endpoint it calls. See [Setup](#setup).

## What it does

1. **Type.** "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17." The sentence is read as you type. Each clause is tinted by what it does, and a card below lists how every phrase was read. A value the sentence did not give, such as the size, is marked as a default and can be changed in place. A phrase the engine cannot run, such as an RSI condition, is marked in red with the reason, and the run waits until it is reworded.
2. **Pick the pool.** Symbols are not unique on Solana. The card names the pool the run will use, with its liquidity, and its picker lists the others with their DEX. Tokens CoinGecko lists as coins rank above look-alikes.
3. **Run.** The rule runs on the pool's history. Progress streams in as the data loads. The replay plays the period, and "What happened" lists every buy and sell with its price, fee and impact.
4. **Compare.** The headline compares the rule with buying the token and holding it over the same period, after the same costs.
5. **Tweak.** Change a number on the card or type a change. Each run becomes a version, and the next one says what changed from the last.
6. **Stress.** One token flatters a rule. The stress test reruns it on 120 recent PumpSwap launches, picked at random from every launch the recorder saw, including the ones that went to zero. Size chips show how much of it survives at $1,000, $250 and $100. For a rule that buys at launch, it shows what a buy within the first minute made against a buy an hour in.
7. **Place.** The Jupiter drawer turns the rule into the order Jupiter's Trigger API can hold, such as a limit buy that arms a take profit and a stop. It lists any part of the rule Jupiter cannot hold, with the reason, and Phantom signs.

Every run has a share link at `/r/<id>`. An identical run returns the stored result and spends no credits.

## Screenshots

The sentence and how it was read, before the run.

![Typing a rule](docs/screenshots/compose.png)

The stress test on recent PumpSwap launches.

![Stress test](docs/screenshots/stress.png)

The order Jupiter can hold, and what it can't.

![Jupiter drawer](docs/screenshots/jupiter.png)

## How CoinGecko API is used

Market data is by CoinGecko API, on the Analyst plan. Every return, fill, fee, impact and score is a GeckoStrategy computation, and the pages label which is which. Every response is cached by URL in one SQLite file, so a repeated run reads the cache. Each process has a credit cap, and calls are spaced to stay under 500 a minute.

| Endpoint | Used for |
|---|---|
| `/onchain/search/pools` | Finding the pools for a typed symbol or name |
| `/onchain/networks/solana/tokens/{address}` | A pasted mint, and for a run the check that the pool trades the named token, with its name, price and supply |
| `/onchain/networks/solana/tokens/{address}/pools` | The pools that trade a token, deepest first |
| `/onchain/networks/solana/tokens/multi/{addresses}` | Details for every search candidate, including whether CoinGecko lists the token as a coin, and for every launch in the stress test |
| `/onchain/networks/solana/pools/{pool}` | The run's pool: liquidity, fee, base token and creation time |
| `/onchain/networks/solana/pools/multi/{addresses}` | The end reserve of every launch in the stress test |
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | The candles that scan the period, back to the pool's first hour |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | Minute candles for each hour where a trigger fires, back to May 2024 |
| `/onchain/networks/solana/pools/{pool}/ohlcv/second` | 15-second candles when a take profit and a stop share a minute, back to May 2025 |
| `/onchain/networks/solana/pools/{pool}/trades/range` | The pool's own trades around each fill, which set its price impact, back to April 2025 |
| `/onchain/pools/megafilter` | Listing every new PumpSwap pool each hour, for the stress test's launch record |

The request and response reference, with the quirks found on the way, is in [docs/coingecko-endpoints.md](docs/coingecko-endpoints.md). The tests behind the cost model are in [docs/data-tests.md](docs/data-tests.md).

## How Solana is used

- **Solana market data.** Every pool, candle and trade comes from CoinGecko's Solana onchain endpoints. Runs work on any Solana pool CoinGecko tracks, on Raydium, Orca, Meteora, PumpSwap and the rest.
- **PumpSwap launches.** A recorder lists every new PumpSwap pool each hour, so the stress test samples from all launches, not just the survivors.
- **Jupiter Trigger API v2.** The drawer builds the order from the tested rule. The server holds the Jupiter key and proxies sign-in, vault, deposit, order and cancel calls. The browser keeps the session token.
- **Phantom.** The wallet signs the sign-in message and the deposit transaction. Funds go from the wallet into the trader's own Jupiter vault, never through GeckoStrategy.

## How the numbers are made

- **Timing.** Hourly candles scan the period. When a level or a time lands inside an hour, the engine asks for that hour's minute candles. When a take profit and a stop share a minute, it asks for 15-second candles. If they still share the finest candle, it takes the stop and marks the fill ambiguous.
- **Fill price.** A fill happens at the level when the price crosses it, and at the candle's open when the price gaps through it.
- **Fee.** The pool's own fee from CoinGecko, or 25 basis points when the pool does not report one.
- **Price impact.** The pool's trades in the 15 minutes before a fill are fitted for depth, and the fill swaps against 0.85 of that depth on constant product. When the fit fails, it tries the hour before, then the hour after as well, then falls back to the pool's liquidity. Every fill says which method priced it. Trades exist from April 2025, so older fills use liquidity. A run prices at most 150 fills from trades, and says so when it prices the rest on liquidity.
- **Refusals.** An order over 5% of the depth is refused and listed, not filled at a fantasy price. A sell the pool refuses stays open and is valued at the end.
- **The end.** A position still held at the end is valued at what selling it would fetch, after fee and impact, not at the last candle. A pool that was drained values the position at $0.
- **Return.** The return is on the most money the rule had in the market at once. Buy and hold pays the same costs.
- **Stress test.** Fixed price levels become percents from the source run's entry price, and the entry becomes a buy at launch. Launch depth is fitted from each pool's earliest trades. A launch with no trade in its final hours counts as dead. A launch that had stopped trading before the rule's buy is counted on its own, apart from orders too big to fill, so rugs stay visible. For a rule that buys at launch, the panel shows the result twice, for a buy within the pool's first minute and for one an hour after launch, because launch results swing on entry speed. A launch with too few or too erratic trades to price an order is listed, not tested, and a note says that fast rugs are likely among them.
- **Limits on use.** Each client may run 2 tests at once and spend 2,500 uncached CoinGecko credits an hour. A month's credits are capped across the server.

What the engine refuses, with the reason it gives: indicators such as RSI and moving averages, volume and holder conditions, conditions on another token, more than one token, shorting and leverage.

## For AI agents

The server speaks MCP at `/mcp` (streamable HTTP). Its tools are `describe_language`, `parse_strategy`, `search_tokens`, `run_strategy` and `get_run`. The skill file for agents is at `/skill.md` and in [skill/SKILL.md](skill/SKILL.md). The server makes no model calls. The parser is deterministic and is the same one the web app uses.

## Setup

You need Bun 1.4 or later.

1. Install.

   ```
   bun install
   ```

2. Copy the settings and add your CoinGecko API key. `.env` is gitignored. Only the server reads the keys, and the browser bundle never contains them.

   ```
   cp env.example .env
   ```

   `COINGECKO_API_KEY` is required for the full app. `JUPITER_API_KEY` (free at https://developers.jup.ag/portal) turns on order placement. Without it the drawer explains why Sign is off. `env.example` lists the rest.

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

5. Record launches for the stress test. `scripts/record-pools.ts` lists the PumpSwap pools created in the last hours and stores them. `deploy/` has a systemd user timer that runs it hourly, or set `RECORDER=1` and the server runs it itself.

The demo build's data is made by `bun run scripts/demo-data.ts`, which spent about 650 credits.

`Dockerfile` and `fly.toml` describe the server with a volume at `/data`.

## Project layout

| Path | Holds |
|---|---|
| `src/core/` | The strategy schema, the result and API contracts, formatting shared by server and web |
| `src/parse/` | The plain-English parser, its suggestions and the edits the card makes |
| `src/engine/` | Timing, fills, costs and the ledger. Pure code that runs on the server and in the browser |
| `src/ingest/` | The cached CoinGecko client, typed endpoints and the launch loader |
| `src/server/` | The HTTP API, run store, stress test, MCP server and Jupiter proxy |
| `web/` | The React app, the demo data and the live data source |
| `scripts/` | The pool recorder, the demo data builder and the first day's data tests |

## Built during the hackathon

Everything here was written from 1 Dec 2026. The first build, an agent-driven backtester over a whole universe of new pools, was replaced on 2 Dec by this product, because a trader's question starts from a rule about a token they already watch. The commit history has both.

## Limits

- No real Jupiter order has been placed yet. The requests are tested against Jupiter's documented fields, but a real order needs a key and a funded mainnet wallet.
- The launch record starts on 1 Dec 2026, so the stress test samples a short window of launches.
- Price impact is an estimate. The 0.85 depth factor is a margin for a 12% disagreement between two estimators, measured on three busy pools.
- One token per rule. A token CoinGecko has no Solana pool for cannot run.
