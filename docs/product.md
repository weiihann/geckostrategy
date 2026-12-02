# GeckoStrategy product

Type a trading idea in plain English. GeckoStrategy runs it on a Solana token's real price history from the CoinGecko API and shows every trade, with the fee and price impact the pool would have charged. If the rule holds up, the trader places it as a Jupiter order from their own wallet.

## Who it is for

A Solana trader who sets entries, take-profits and stops by feel. They want to know whether a rule would have worked before they put money behind it. They don't write code.

## The loop

1. **Say it.** One text box. "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10."
2. **Check it.** As the trader types, a strategy card shows what the engine will run, one plain sentence per rule, with every value editable. The token resolves to a real pool with its logo and liquidity. Values the trader didn't state are marked as defaults. Anything the parser can't read is shown in place, and the Run button waits.
3. **See it.** A verdict line with profit or loss in dollars and percent next to buy-and-hold. A price chart with the levels drawn and every buy and sell marked. A trade list with the fee and price impact of each fill. Risk numbers: worst drawdown, time in the market, stops hit.
4. **Tweak it.** The trader types a change, such as "make the stop 15%", or edits a value. Each run stays as a variant, so two versions compare side by side.
5. **Stress it.** One token flatters a rule, because people test tokens they know survived. The stress test reruns a percent or market-cap rule on every PumpSwap token launched in the last week, dead tokens included, and shows how many made money.
6. **Place it.** For rules Jupiter can hold, one button turns the tested rule into a Jupiter Trigger order. Phantom signs it.

## What the engine understands

| Part | What the trader can say |
|---|---|
| Buy when | a price level is touched, crossed down or crossed up; a market cap level; a drop of X% from the recent high; a rise of X% within N hours; at the start; at launch; every N hours or days (DCA) |
| Sell when | a price or market cap level; up X% (2x, 5x); down X% (stop); a trailing stop of X%; after N hours or days. The first rule to fire wins. Partial sells such as "half at 2x, the rest at 5x" work |
| Size | dollars or SOL per buy. Default $1,000 |
| Repeat | once, or every time the entry fires again. Default once |
| Period | last N days, a date range, or since launch. Default the last 90 days |

The parser refuses indicators such as RSI or moving averages, volume and holder conditions, conditions on another token, more than one token, shorting and leverage. It names the clause it refused and why.

## Plain English without a model key

The parser is deterministic TypeScript and runs in the browser. It reads the language above as the trader types, with no model call, no key and no cost. It never guesses. AI agents reach the same engine through the MCP server, where the agent's own model writes the strategy.

On 2 Dec a language model read 16 of 16 test phrasings into this schema correctly. The builder wrote and judged those phrasings, so the rate on strangers' phrasing will be lower. A fallback that sends unreadable text to the trader's own model key comes once it has been tested with a real key.

## How the numbers are made

- **Prices.** Pool OHLCV from the CoinGecko API in USD. Hourly candles scan the period. Minute candles time each trigger. 15-second candles settle triggers that land in the same minute. On 2 Dec the API returned WIF minute candles from May 2024 and 15-second candles from May 2025.
- **Fills.** A level order fills at the level, or at the candle open when price gaps through it. The fee comes from the pool, or 25 bps when the API has none. Price impact comes from the pool's own trades near the fill when CoinGecko has them, from April 2025 on, and from liquidity otherwise. Each fill says which method priced it.
- **Conflicts.** When the take-profit and the stop both sit inside the finest candle, the stop wins and the trade is flagged.
- **Context.** Every result shows buy-and-hold over the same period, total costs and the worst drawdown. A rule with fixed price levels gets a note that levels picked from a chart look better than they will next time.
- **Market cap.** A market cap level converts to a price through the token's circulating supply from CoinGecko, or total supply when circulating is missing. The result says which.

Every CoinGecko number carries "Data by CoinGecko API". Every number GeckoStrategy derives carries "GeckoStrategy computation".

## Place on Jupiter

Jupiter's Trigger API v2 takes single price orders (limit buy, take-profit, stop, trailing stop), take-profit and stop pairs, an entry followed by a take-profit and stop pair, and DCA. Orders run on mainnet only, need at least $10, and need a free Jupiter API key on the server. The trader's tokens move into a Jupiter vault until the order fills or is cancelled. The drawer shows which parts of the tested rule go live and which can't, such as "after 48 hours" or "a drop of 20% from the high".

## What happens to the first build

Kept: the CoinGecko client with its cache, throttle and credit cap; the typed endpoints; the fill model with fitted depth and refusals; the hourly recorder of new PumpSwap pools, which feeds the stress test; the Hono server and the MCP endpoint; the web shell, the gecko mark and the attribution.

Removed: the universe spec and its engine, the holdout and its Solana memo, the wallet replay page, and the funded server wallet.
