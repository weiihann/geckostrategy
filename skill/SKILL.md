---
name: geckostrategy
description: Backtest Solana memecoin trading rules on real PumpSwap pool history with the fee and slippage the pool really charged. Use when a trader wants to test a take-profit, stop-loss or trailing rule, compare gross against net returns, or replay their own wallet entries under a rule.
---

# GeckoStrategy

You write a strategy as a JSON spec. GeckoStrategy replays it over every PumpSwap pool created in a window, dead or alive, and prices each fill against the real trades in that pool. You pay nothing for model calls and the trader keeps their own agent.

Connect the MCP server at `https://<host>/mcp`. It has three tools.

## Tools

1. `describe_spec` with `{ "spec": ... }`. Validates the spec and returns it as plain English. Always call this first. If a spec is refused, the reply names every bad field and explains why.
2. `run_backtest` with `{ "spec": ..., "lineage_id": "optional id for this conversation" }`. Runs the backtest. Returns the verdict as gross against net, a data-quality strip, the training result and a locked holdout.
3. `get_result` with `{ "run_id": "..." }`. Returns a finished result, or says the run is still going.

The published schema is at `https://<host>/api/schema`.

## Spec

```json
{
  "name": "First green candle with a 50% take-profit",
  "universe": {
    "dex": ["pumpswap"],
    "created_after": "2026-12-02",
    "created_before": "2026-12-03"
  },
  "entry": {
    "bar": "1m",
    "expr": "close > open and volume > 0.5 and age_bars >= 3",
    "min_age_bars": 3,
    "latency_bars": 1
  },
  "exits": {
    "take_profit": [{ "profit_pct": 50, "size_pct": 100 }],
    "stop_pct": 20,
    "trailing_stop_pct": 15,
    "time_stop_bars": 120
  },
  "sizing": { "size_usd": 10, "max_open": 3 }
}
```

- `universe.created_after` and `created_before` bound the pool creation dates. Use at most 3 days per run. Windows before 2 Dec 2026 carry a survivorship warning, because the listing only shows their survivors.
- `entry.expr` and `universe.eligibility` read only point-in-time series: `open`, `high`, `low`, `close` in SOL per token, `volume` in SOL, `volume_usd`, `age_bars`, `buys`, `sells`. Functions: `min`, `max`, `abs`, `log`, `sqrt`, `round`, `avg(series, n)`, `maxv(series, n)`, `minv(series, n)`, `change(series, n)`.
- `latency_bars` is 1 or more. The engine decides on a closed bar and fills on a later bar.
- `exits.take_profit` tiers close a share of the position at each gain. `stop_pct`, `trailing_stop_pct` and `time_stop_bars` close the rest.
- `sizing.size_usd` converts to SOL at the bar's price. `max_open` caps positions open at once.

Refused on purpose: `gt_score`, holder fields, mint and freeze authority, `reserve_in_usd`, market cap, megafilter filters and checks. Each exists only as today's snapshot, so using it would leak the present into the past. When a trader asks for one, explain that and offer a point-in-time series instead.

## How to read a result

Every number is GeckoStrategy's computation. Market data is by CoinGecko API.

- Gross return ignores costs. Net return is after the pool's 25 bps fee and the price impact of the order. A large gap means the rule only looks good on paper.
- Fills carry an APPROX badge. Depth comes from the real trades around the fill.
- A pool with no sells or no reserves is valued at its exit price, never at its last candle.
- The holdout is the last 30% of the window by pool creation date. It stays locked until the spec hash is committed in a Solana memo. A holdout much worse than training means the rule was tuned to the past. Say so.
- `specs_tried` counts the distinct specs in this conversation. The more tries, the more the training result flatters the rule.
- The buy-everything baseline shows what no rule would have done. A rule that loses to the baseline has no edge.

Tell the trader plainly when a rule loses.
