# GeckoStrategy product

Type a trading idea in plain English. GeckoStrategy runs it on a Solana token's real price history from the CoinGecko API and shows every trade, with the fee and price impact the pool would have charged.

## Who it is for

A Solana trader who sets entries, take-profits and stops by feel. They want to know whether a rule would have worked before they put money behind it. They don't write code.

## The loop

1. **Say it.** One text box. "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10."
2. **Check it.** As the trader types, a strategy card shows what the engine will run, one plain sentence per rule, with every value editable. The token resolves to a real pool with its logo and liquidity. Values the trader didn't state are marked as defaults. Anything the parser can't read is shown in place, and the Run button waits.
3. **See it.** A verdict line with profit or loss in dollars and percent next to buy-and-hold. A price chart with the levels drawn and every buy and sell marked. A trade list with the fee and price impact of each fill. Risk numbers: worst drawdown, time in the market, stops hit.
4. **Change it.** The trader edits a value on the card or the sentence and runs again. The new result replaces the last one. A reload of the page reopens the current result.

The stress test on fresh PumpSwap launches lives in tag `full-v1`, to be added back. Jupiter orders and the MCP server for agents are back in the product.

## What the engine understands

| Part | What the trader can say |
|---|---|
| Buy when | a price level is touched, crossed down or crossed up; a market cap level; a drop of X% from the recent high; a rise of X% within N hours; at the start; at launch; every N hours or days (DCA) |
| Sell when | a price or market cap level; up X% (2x, 5x); down X% (stop); a trailing stop of X%; after N hours or days. The first rule to fire wins. Partial sells such as "half at 2x, the rest at 5x" work |
| Size | dollars or SOL per buy. Default $1,000 |
| Repeat | once, or every time the entry fires again. Default once |
| Period | last N days, a date range, or since launch. Default the last 90 days |

The built-in reader handles price rules and common indicator templates (RSI, moving-average and EMA crosses, price against an average, Bollinger bands, MACD crosses, volume spikes and candle streaks). It refuses indicators no template computes, candle patterns, holder or whale conditions, conditions on another token, more than one token, shorting and leverage. It names the clause it refused and why, and offers a button to connect an AI agent over MCP.

## Plain English and AI agents over MCP

The parser is deterministic TypeScript and runs in the browser. It reads price rules and common indicator ideas as the trader types, with no model call, no key and no cost. It never guesses.

Anything the parser can't express runs through the MCP connector at `/mcp`. The trader's own AI agent reads the toolkit, writes a small JavaScript program, runs it on CoinGecko history, and links to the replay in the web app. The browser never asks for an API key.

## How the numbers are made

- **Prices.** Pool OHLCV from the CoinGecko API in USD. Hourly candles scan the period. Minute candles time each trigger. 15-second candles settle triggers that land in the same minute. On 2 Dec the API returned WIF minute candles from May 2024 and 15-second candles from May 2025.
- **Fills.** A level order fills at the level, or at the candle open when price gaps through it. The fee is the one the pool's program sets on Solana, read from the pool's own accounts; where CoinGecko lists one, that comes first, and when nothing could be read it is 25 bps with a warning. A PumpSwap pool Pump made for a migrated coin pays the tier of its market cap at each fill. Price impact comes from the pool's own trades before the fill (15 minutes, else 1 hour) when CoinGecko has them from April 2025 on, and falls back to today's pool liquidity with a note otherwise. Each fill says which method priced it.
- **Conflicts.** When the take-profit and the stop both sit inside the finest candle, the stop wins and the trade is flagged. Unzoomed fills whose trigger depends on whether a candle's extreme came before the move are also flagged as ambiguous.
- **Accounting and context.** Returns and drawdown are measured on the peak cash the plan ever needed at risk, so a spot plan never shows a drawdown below -100%. Drawdown checks hourly lows while a position is held, and the before-costs curve reruns the same intents at zero fee and zero impact. Every result shows buy-and-hold, a 200-trial random-entry baseline matching the run's trade count and hold lengths, longest time underwater, worst trade, and top-trade gain share. Warnings flag chart-picked levels, small closed-trade samples, and concentrated gains.
- **Market cap.** A market cap level converts to a price through the token's total supply from CoinGecko (or circulating supply when available in bundled data). The result says which.
Every page credits CoinGecko beside its data. The page footer says that returns, fees and fills are GeckoStrategy computations, not CoinGecko fields.

## What happens to the first build

Kept: the CoinGecko client with its cache, throttle and credit cap; the typed endpoints; the fill model with fitted depth and refusals; the Hono server; the web shell, the gecko mark and the attribution.

Removed: the universe spec and its engine, the holdout and its Solana memo, the wallet replay page, and the funded server wallet. The hourly recorder of new PumpSwap pools and the MCP endpoint went with the stress test into tag `full-v1`.

## The survivorship check

A result has one more action, "Test on similar tokens". It runs the same plan on a cohort of other Solana tokens of the same kind and shows the returns across them: the median, how many beat holding, the best and the worst, how many pools died during the period, and one line setting the survivors' median against every token's, which is the survivorship gap. Clicking a token opens that token's full run. The MCP tool `test_cohort` returns the same summary.

The live peers come from CoinGecko's coin categories, which it curates. The trader's token is looked up by its contract, and the most specific of its categories with at least 15 members is chosen: a Solana one such as Solana Meme before a theme such as Dog-Themed, before Meme, before an ecosystem or an index. Its ten largest members that trade on Solana become the peers, each on its deepest pool, besides the trader's own token, SOL, a stablecoin, a wrapped or bridged major or a staking token. CoinGecko has no list of pools as they were on a past day, and its categories hold only the coins it tracks today, so dead ones are looked for on purpose in its list of pools with under $1,000 in them, and have to share one of the trader's token's GeckoTerminal categories. Every candidate is then held to its own hourly candles: created before the period began, and trading at least twice the plan's order in its first day. The panel names the category, says all of this, and that dead pools are under-counted. A plan with a fixed price or market-cap level cannot move to other tokens and says so in one line. A row times fills to the hour and prices impact on the depth the pool's trades showed at the period's start. One check is capped at 120 credits on a cold cache and spends nothing on a warm one.
