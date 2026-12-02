/**
 * What Claude is told: the system prompt, with the toolkit's own text as the reference, and the one tool it answers
 * with. The tool's JSON schema stays inside what strict tool use accepts, and `SubmitSchema` checks the same shape.
 */
import { z } from "zod";
import toolkit from "../../../src/script/toolkit.ts?raw";
import { MINUTE_MAX_DAYS, PeriodSchema, ScriptSchema, SizeSchema } from "../../../src/core/strategy";
import type { Tool } from "./anthropic";

export const TOOL_NAME = "submit_script";

const RSI_EXAMPLE = {
  token: "WIF",
  source: [
    "export default function onBar(t) {",
    "  const rsi = t.ta.rsi(14).value;",
    "  if (t.position === null && rsi < 30) t.buy({ tag: \"rsi-entry\" });",
    "  if (t.position !== null && rsi > 50) t.sell({ tag: \"rsi-exit\" });",
    "  if (t.position !== null) t.sellStop({ fromEntry: -15 }, { tag: \"stop\" });",
    "}",
  ].join("\n"),
  summary: ["Buys when the 14-hour RSI closes under 30.", "Sells everything when it closes back above 50.", "Stops out 15% under the entry."],
  assumptions: ["RSI over 14 hourly bars of closes.", "A 15% stop, since the idea named none."],
  period: { type: "last_days", days: 30 },
};

const CANNOT_EXAMPLE = {
  token: "BONK",
  source: "",
  summary: [],
  assumptions: [],
  cannot: "Whale wallets aren't in the data. The test sees BONK's price and volume only. I can test buying after a volume spike instead.",
};

export const SYSTEM = `You turn one trader's idea into a strategy program for GeckoStrategy. It tests the idea on one Solana token's real CoinGecko prices, after fees and price impact.

Always answer by calling ${TOOL_NAME}. Never answer in plain text.

The program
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
- \`summary\`: what the program does, in two to six short plain sentences, one per item, in the trader's words.
- \`assumptions\`: each choice the idea left open that you made, such as the RSI length or a stop you added. Empty when there were none.

What the data can't support
The program sees one token's prices and USD volume and nothing else. When the idea depends on holders, wallets, whales, social media, news, sentiment, another token, order books or funding rates, don't approximate it with price. Set \`cannot\` to one or two plain sentences that say what the data lacks and what you could test instead. Then leave \`source\` empty and \`summary\` and \`assumptions\` as empty arrays.

When a run fails, the error comes back with the bar time. Fix the program and call ${TOOL_NAME} again.

Example. The trader says "Buy WIF when the RSI drops under 30 and sell when it gets back above 50, last 30 days". You call ${TOOL_NAME} with:
${JSON.stringify(RSI_EXAMPLE, null, 2)}

Example. The trader says "Buy BONK when whales start accumulating". You call ${TOOL_NAME} with:
${JSON.stringify(CANNOT_EXAMPLE, null, 2)}

The toolkit, as TypeScript declarations. They document what \`t\` holds. Your program is JavaScript.
<toolkit>
${toolkit}
</toolkit>`;

const period = (type: string, properties: Record<string, unknown>) => ({
  type: "object",
  properties: { type: { type: "string", const: type }, ...properties },
  required: ["type", ...Object.keys(properties)],
  additionalProperties: false,
});

export const SUBMIT_TOOL: Tool = {
  name: TOOL_NAME,
  description: "Submit the strategy program for the trader's idea, or say through `cannot` why the data can't test it.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      token: { type: "string", description: "The one Solana token, as the trader named it: a symbol, a name or a mint address." },
      source: { type: "string", description: "The JavaScript program. Empty when `cannot` is set." },
      summary: { type: "array", items: { type: "string" }, description: "What the program does, one short plain sentence per item." },
      assumptions: { type: "array", items: { type: "string" }, description: "Choices the idea left open that the program made." },
      size: {
        type: "object",
        description: "USD or SOL spent on each buy that names no usd. Only when the trader said it.",
        properties: { amount: { type: "number" }, currency: { type: "string", enum: ["USD", "SOL"] } },
        required: ["amount", "currency"],
        additionalProperties: false,
      },
      period: {
        description: "The test window. Only when the trader said it. Dates are UTC days, both ends included.",
        anyOf: [
          period("last_days", { days: { type: "integer" } }),
          period("range", { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } }),
          period("since_launch", {}),
        ],
      },
      timeframe: {
        type: "string",
        enum: ["hour", "minute"],
        description: `The bars onBar runs on. Leave it out for hourly bars. "minute" for ideas that act within minutes, over at most ${MINUTE_MAX_DAYS} days.`,
      },
      cannot: { type: "string", description: "Set only when the data can't test the idea: what it lacks and what could be tested instead." },
    },
    required: ["token", "source", "summary", "assumptions"],
    additionalProperties: false,
  },
};

/** The tool input as the model sends it. Its size, period and timeframe meet the same schemas as a script's. */
export const SubmitSchema = z.object({
  token: z.string(),
  source: z.string(),
  summary: z.array(z.string()),
  assumptions: z.array(z.string()),
  size: SizeSchema.optional(),
  period: PeriodSchema.optional(),
  timeframe: ScriptSchema.shape.timeframe,
  cannot: z.string().optional(),
});
export type Submit = z.infer<typeof SubmitSchema>;
