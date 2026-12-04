/**
 * The program guide, as `describe_toolkit` gives it to a model and as the code editor's reference panel shows it to
 * the trader. `toolkit` is the text of toolkit.ts, so both read the same declarations and neither keeps a copy.
 */
import { MINUTE_MAX_DAYS } from "../core/strategy";

export const ATTRIBUTION = "Market data by CoinGecko API. Every derived number is a GeckoStrategy computation.";

export const RSI_EXAMPLE = [
  "export default function onBar(t) {",
  "  const rsi = t.ta.rsi(14).value;",
  "  if (t.position === null && rsi < 30) t.buy({ tag: \"rsi-entry\" });",
  "  if (t.position !== null && rsi > 50) t.sell({ tag: \"rsi-exit\" });",
  "  if (t.position !== null) t.sellStop({ fromEntry: -15 }, { tag: \"stop\" });",
  "}",
].join("\n");

/** Who reads the guide. The workflow names the connector's tools, which only a model can call. */
export type Audience = "agent" | "trader";

const WORKFLOW = `Workflow
1. Read this once.
2. Call search_tokens with the token the trader named. Several tokens often share a symbol. Pick by mint, liquidity, and whether CoinGecko lists the token as a coin.
3. Call run_program with the program and the pool of the candidate you picked.
4. When run_program returns an error with a bar time, fix the program and call run_program again.
5. Call compare_runs with two stored run ids when refining a rule to see exact deltas in return, drawdown, trades, costs and random-entry beat share on the same pool and period.
6. Call test_cohort with the run's id when the trader asks whether the idea holds on other tokens, not only the one they picked. It reports the returns across the cohort, the pools that died and the survivorship gap. A plan with fixed prices or market caps cannot move to other tokens.
7. Tell the trader the result in plain words and send them the link. It opens the full replay.
`;

export function buildGuide(toolkit: string, audience: Audience = "agent"): string {
  return `GeckoStrategy tests one trader's idea on one Solana token's real CoinGecko prices, after fees and price impact. You write the idea as a strategy program and run it here.

${audience === "agent" ? `${WORKFLOW}\n` : ""}The program
- Write plain JavaScript. No TypeScript, no type annotations, no imports, no require.
- Export \`default function onBar(t)\`. Export \`onFill(t)\` only when the idea must act inside the bar right after a fill.
- onBar runs at the open of every bar and sees closed bars only. \`t.bar\` is the last closed bar. The bar still forming is never visible.
- Bars are hourly by default. Set \`timeframe\` to "minute" only when the idea acts within minutes, such as a scalp or a 5-minute breakout. A minute run covers at most ${MINUTE_MAX_DAYS} days, and the last ${MINUTE_MAX_DAYS} days when the trader named no period.
- \`t.daily\` holds the closed UTC days on either timeframe. Use it for daily levels, such as yesterday's high or a 20-day average.
- A buy spends the run's size unless it passes \`usd\`, as in \`t.buy({ usd: 250 })\`. Use it to scale in, ladder buys, or size by volatility.
- Use only the toolkit below. There is no clock, no randomness, no network and no other global.
- Prefer relative logic, such as percents from the entry, indicators, and recent highs and lows. Hard-code a price only when the trader named that price.
- One token. Set \`token\` to the token the trader named, as they wrote it.
- Tag every order with a short name, such as "rsi-exit", so the trader sees which rule fired.
- Set \`size\` and \`period\` only when the trader said them. Otherwise leave them out, and the run spends $1,000 per buy over the last 90 days.

Summary and assumptions
- \`summary\`: what the program does, in two to six short plain sentences, one per item, in the trader's words. The first one titles the link.
- \`assumptions\`: each choice the idea left open that you made, such as the RSI length or a stop you added. Empty when there were none.

What the data can't support
The program sees one token's prices and USD volume and nothing else. When the idea depends on holders, wallets, whales, social media, news, sentiment, another token, order books or funding rates, don't approximate it with price. Don't call run_program. Tell the trader in one or two plain sentences what the data lacks and what you could test instead.

Example. The trader says "Buy WIF when the RSI drops under 30 and sell when it gets back above 50, last 30 days". The program is:
${RSI_EXAMPLE}
The summary is "Buys when the 14-hour RSI closes under 30.", "Sells everything when it closes back above 50.", "Stops out 15% under the entry.". The assumptions are "RSI over 14 hourly bars of closes." and "A 15% stop, since the idea named none.". The period is {"type":"last_days","days":30}.

The toolkit, as TypeScript declarations. They document what \`t\` holds. Your program is JavaScript.
<toolkit>
${toolkit}
</toolkit>

${ATTRIBUTION}`;
}
