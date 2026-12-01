# GeckoStrategy

Replay your Solana memecoin rules against real PumpSwap pool history, with the slippage the pool really charged. Your AI agent writes the strategy. The backtest reads every CoinGecko API candle and trade, prices each fill on the depth that existed at that minute, and says plainly when a rule loses.

Memecoin backtests lie three ways. They test winners only, they assume free fills, and they are tuned to the past. GeckoStrategy is built against each one:

- Every PumpSwap pool created in the window is in, dead or alive, for windows the recorder covers or that are less than five days old. A pool with no sells or no reserves is valued at its exit price, never at its last candle.
- Every fill pays a 25 bps fee and the impact of its order against the fitted depth of the real trades around it. The results page shows gross against net with the gap shaded as costs.
- The last 30% of the window is a holdout. It stays locked until the spec hash is committed in a Solana memo transaction, and the page counts how many specs this conversation has tried.

![Results page](docs/screenshots/results.png)

## What you get

- A remote MCP server with three tools: `describe_spec`, `run_backtest`, `get_result`. Claude, Cursor or any MCP client writes the spec. The server makes no model calls.
- A results page: verdict, data-quality strip, holdout, concentration against a buy-everything baseline, an equity chart, and a fill table where every fill shows its mid, price, fee, impact and depth.
- A wallet replay page: connect Phantom, and your real entries run under the rule's exits. You see what you made, what the rule would have made on the same entries, and what is left after the pool's fee and impact.

Market data is by CoinGecko API. Every return, fill and score on these pages is GeckoStrategy's computation.

## Setup

You need Bun 1.4 or later and a CoinGecko API key on the Analyst plan.

1. Clone and install.

   ```
   bun install
   ```

2. Put the key in `.env`. The file is gitignored. Only server code and the ingest CLI read it. The browser bundle never contains it.

   ```
   cp env.example .env
   ```

   Then set `COINGECKO_API_KEY=` in `.env`. `env.example` lists every other variable. All of them are optional.

3. Check the build and the tests.

   ```
   bun run typecheck
   bun test
   ```

4. Ingest a window of pools. This spends credits: about 2 per pool for candles, plus one trades page per fill when a backtest runs. A one hour window is a good first run. Use a past hour.

   ```
   bun run ingest -- --from 2026-12-01T16:00:00Z --to 2026-12-01T17:00:00Z
   ```

   The ingest is idempotent. A second run over the same window inserts nothing and spends nothing.

5. Serve the API, the MCP endpoint and the built web app on port 8787.

   ```
   bun run build:web
   bun run serve
   ```

   For UI work, `bun run dev:web` serves the app on 5173 with the API proxied.

6. Connect your agent to `http://localhost:8787/mcp`. The skill file for the agent is at `http://localhost:8787/skill.md` and in `skill/SKILL.md`.

Optional: the pool recorder. It lists every PumpSwap pool created in the last two hours and stores it, so backtests have a complete universe from the hour it started on. Install the systemd user units in `deploy/`, or set `RECORDER=1` and the server runs it hourly in-process. `Dockerfile` and `fly.toml` describe the same server for Fly with a volume at `/data`. The image builds and serves the app, the skill file and the MCP endpoint. It has not been deployed to Fly yet: that needs a Fly account.

## How CoinGecko API is used

Every response is cached by URL in one SQLite file, so a rerun spends nothing. A client cap refuses any process that would spend past its budget, and calls are spaced to stay under 500 per minute.

| Endpoint | Used for |
|---|---|
| `/onchain/pools/megafilter` | Listing pools by creation hour. Only for pools created in the last five days, where the listing is complete |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | Candles in SOL and in USD for every pool, back to its creation hour |
| `/onchain/networks/solana/pools/{pool}/trades/range` | The real trades before every fill, for depth and fee. Trade counts for `buys` and `sells` |
| `/onchain/networks/solana/pools/{pool}?include_composition=true` | Pool balances, used in the data tests |
| `/onchain/networks/solana/pools/{pool}/liquidity_events` | Liquidity adds and removes, used in the data tests |
| `/onchain/networks/solana/tokens/{token}/ohlcv/day?include_inactive_source=true` | Token candles for dead tokens, used in the data tests |
| `/onchain/networks/solana/wallets/{wallet}/trades` | Your swaps for the wallet replay, 30 days |
| `/onchain/wallets/{wallet}/pnl` | CoinGecko's own PnL figures, shown as theirs |

The full request and response reference is in `docs/coingecko-endpoints.md`.

## How Solana is used

- **Wallet replay.** You connect Phantom in the browser. The page sends the address to the server, which pulls your swaps from CoinGecko and replays each entry under the spec's exits.
- **Pre-registration.** The holdout stays locked until the spec hash appears in a Solana memo. In the browser, Phantom signs the memo and the server verifies the transaction on chain before it shows the holdout. For MCP clients without a wallet, set `SOLANA_PAYER_SECRET_KEY` and the server pays for the memo. `bun run scripts/memo-check.ts` sends one real memo and verifies it once a payer is configured.

## The strategy spec

A JSON document validated against `schema/strategy.schema.json`. It names a creation window, an entry expression over point-in-time series, the exits and the sizing.

```json
{
  "name": "First green candles",
  "universe": { "dex": ["pumpswap"], "created_after": "2026-12-01T16:00:00Z", "created_before": "2026-12-01T17:00:00Z" },
  "entry": { "bar": "1m", "expr": "close > avg(close, 3) and volume > 0.05 and age_bars >= 3", "min_age_bars": 3, "latency_bars": 1 },
  "exits": { "take_profit": [{ "profit_pct": 30, "size_pct": 100 }], "stop_pct": 15, "trailing_stop_pct": 10, "time_stop_bars": 90 },
  "sizing": { "size_usd": 10, "max_open": 5 }
}
```

Expressions read only what was known when the bar closed: `open`, `high`, `low`, `close`, `volume`, `volume_usd`, `age_bars`, `buys`, `sells`. GT score, holder fields, mint and freeze authority, `reserve_in_usd`, market cap and megafilter filters exist only as today's snapshot, so the validator refuses them and explains why. `describe_spec` returns the spec as plain English. The engine decides on a closed bar and fills `latency_bars` later, never sooner.

## How fills are priced

Depth comes from the real trades around the fill. A regression of price changes on the trade that caused them gives the pool's SOL depth, and the fill is priced on constant product at 0.85 × that depth with a 25 bps fee. A fill is refused when the fitted slope is not positive, when the order is over 5% of the depth, or when fewer than three wallets sold in the window. Every fill carries an APPROX badge.

The day-1 tests behind these choices are in `docs/data-tests.md`. The main one: the pool balances CoinGecko returns are not the curve's reserves. Their ratio sits 0.9% to 15% off the pool's pricing ratio, so an exact tier was not possible and the approximate tier is the default.

## Project layout

| Path | Holds |
|---|---|
| `src/core/` | The spec schema, the expression evaluator, and the types every other part shares |
| `src/ingest/` | The page cache client, the typed CoinGecko layer, parsed tables and the ingest CLI |
| `src/engine/` | Depth fit, exit rules, fill pricing, the simulator and the metrics |
| `src/server/` | The run store, the Hono API, the MCP server, Solana memo, wallet replay |
| `web/` | The React app |
| `scripts/day1/` | The data tests, rerunnable from the cache |
| `schema/` | The published JSON Schema and the allowed series |

## Screenshots

A fill opened from the table: mid, price, fee, impact and the depth it was priced against.

![Fill detail](docs/screenshots/fills.png)

Wallet replay on a real wallet, a scalper bot: the rule lost on all nine entries it closed, and the page says so. CoinGecko's own figures sit apart.

![Wallet replay](docs/screenshots/replay.png)

## Limits

- Fills are approximate. The exact tier needs on-chain reserves, which the public RPC would not serve during the tests.
- The 0.85 depth factor is a margin on about 12% of disagreement between two estimators, measured on three pools with dense trading.
- Megafilter drops dead pools from its listing about five days after creation. Windows before the recorder's first hour carry a bias warning.
- Only PumpSwap pools. Only one quote token, SOL.
- The on-chain memo path has not run against mainnet. It needs a funded payer, and public airdrops on devnet and testnet are gone.
- Phantom connect follows the documented injected provider. It was exercised with that provider stubbed in a headless browser, not with the extension.
- This repository's development spent about 2,000 credits on the first day.
