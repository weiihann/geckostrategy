---
name: geckostrategy
description: Backtest a Solana trader's rule (entry, take profit, stop, trailing stop, DCA) on one token's real CoinGecko price history, with the fee and price impact the pool would have charged, and return a share link. Use when a trader asks whether a trading idea on a Solana token would have worked.
---

# GeckoStrategy

GeckoStrategy runs one trading rule on one Solana pool's real history. Hourly CoinGecko candles scan the period, minute candles time each trigger, and 15-second candles split a take profit from a stop that share a minute. Price impact is fitted from the pool's own trades: the 15 minutes before each fill, then the hour before it, then that hour and the hour after. Trades exist from April 2025 on. When no window fits, and for earlier fills, impact comes from the pool's liquidity. Every fill says which method priced it.

Connect the MCP server at `https://<host>/mcp` (streamable HTTP, stateless). Market data is by CoinGecko API; every derived number is a GeckoStrategy computation. Say so when you quote a result.

## Tools

1. `describe_language`: the strategy language, its JSON schema, what it refuses and how fills are priced. Read it once per conversation.
2. `parse_strategy` with `{ "text": "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17" }`: the deterministic parser the web app uses. It returns `runnable`, the `strategy` JSON and the fields it `defaulted`, or the clauses it `refusals` and the `questions` to ask the trader. You may also write the strategy JSON yourself from the schema.
3. `search_tokens` with `{ "query": "WIF" }`: candidates with mint, pool address, DEX and liquidity. Many tokens share a symbol. Pick the deepest pool of the token the trader means, and ask when two candidates are close.
4. `run_strategy` with `{ "strategy": {...}, "pool": "<pool address>", "defaulted": ["size"] }`: runs it and returns the result, the first fills and a `link` to the full result page. An identical run returns the stored result at no cost.
5. `get_run` with `{ "run_id": "..." }`: the same summary for a stored run.

## Strategy JSON

```json
{
  "token": "WIF",
  "entry": { "type": "price", "op": "touch", "usd": 0.2 },
  "exits": [
    { "type": "price", "op": "touch", "usd": 0.26, "portion": "rest" },
    { "type": "loss_pct", "pct": 15 }
  ],
  "size": { "amount": 1000, "currency": "USD" },
  "repeat": "once",
  "period": { "type": "last_days", "days": 90 }
}
```

`token` must name the token the pool trades: its symbol, name or mint.

## Reading a result

- `result.pnl_pct` is on the most money the rule had in the market at once. Compare it with `buy_and_hold_pct`, which pays the same costs.
- `fees_usd` and `impact_usd` are what the pool charged. A large impact means the size is too big for the pool; try a smaller size.
- Each fill has `impact.method`: `pool_trades` (fitted from that many trades) or `liquidity`. `timed_on` says which candles timed it. `ambiguous` means a take profit and a stop shared the finest candle and the engine took the stop.
- `skips` are orders the pool could not fill, such as an order over 5% of its depth.
- `notes` explain what to discount, such as levels picked with the chart in view.

Send the trader the `link`. The page shows the chart, every fill, and a stress test that reruns the rule on recent PumpSwap launches, dead ones included.

## Refused on purpose

Indicators (RSI, moving averages), volume or holder conditions, conditions on another token, more than one token, shorting and leverage. Tell the trader the engine cannot express them rather than approximating.
