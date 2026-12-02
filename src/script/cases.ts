import { readFileSync } from "node:fs";
import type { Size } from "../core/strategy";

/** Reads a script that ships next to this file, as a model's script would arrive: TypeScript text. */
export const scriptText = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");

export const toolkitText = (): string => scriptText("./toolkit.ts");

/** The ten prompts, each as the script a model would write for it, run on WIF's last 90 days. */
export interface PromptCase {
  readonly prompt: string;
  readonly file: string;
  readonly size: Size;
}

const usd = (amount: number): Size => ({ amount, currency: "USD" });

export const PROMPTS: readonly PromptCase[] = [
  { prompt: "RSI under 30 then above 50", file: "./examples/rsi-30-50.ts", size: usd(1000) },
  { prompt: "20/50 SMA cross", file: "./examples/sma-cross.ts", size: usd(1000) },
  { prompt: "Volume spike over 3x the 24h average", file: "./examples/volume-spike.ts", size: usd(1000) },
  { prompt: "DCA $50 every red day", file: "./examples/dca-red-day.ts", size: usd(50) },
  { prompt: "Breakout over the 7-day high, 15% trailing stop", file: "./examples/breakout-trailing.ts", size: usd(1000) },
  { prompt: "Two green hourly candles, sell after 6 hours", file: "./examples/two-green.ts", size: usd(1000) },
  { prompt: "20% dip from the 24h high, TP 30%, stop 10%", file: "./examples/dip-24h.ts", size: usd(1000) },
  { prompt: "ATR stop", file: "./examples/atr-stop.ts", size: usd(1000) },
  { prompt: "Buy and hold", file: "./examples/buy-hold.ts", size: usd(1000) },
  { prompt: "WIF: $0.20 entry, $0.26 TP, $0.17 stop", file: "./examples/wif-rule.ts", size: usd(1000) },
];

/**
 * Parser sentences next to the script that says the same. The first seven are the demo's examples; the rest are the
 * parser's, with GOAT and PENGU, which the bundle lacks, swapped for POPCAT at levels inside its range. FARTCOIN's
 * rule has the same shape as the JUP breakout, so it is left out.
 */
export interface ParityCase {
  readonly sentence: string;
  readonly file: string;
}

export const PARITY: readonly ParityCase[] = [
  { sentence: "Buy WIF when it hits $0.20, sell at $0.26, stop at $0.17.", file: "./examples/wif-rule.ts" },
  { sentence: "Buy JUP if it drops 15% from its 7-day high, take profit at 20%, stop loss 10%.", file: "./parity/jup-dip.ts" },
  { sentence: "Buy PUMP when it hits $0.0012, sell half at 2x and the rest at 5x, over the last 6 months.", file: "./parity/pump-halves.ts" },
  { sentence: "Buy BOME when its market cap hits $30M, sell when it hits $90M, over the last 6 months.", file: "./parity/bome-mcap.ts" },
  { sentence: "Buy JUP when it breaks above $0.30, trailing stop 15%.", file: "./parity/jup-breakout.ts" },
  { sentence: "DCA $250 into TSLAx every week for the last 6 months.", file: "./parity/dca-weekly.ts" },
  { sentence: "Buy XTEN at launch, sell at 2x or after 6 hours.", file: "./parity/xten-launch.ts" },
  { sentence: "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10.", file: "./parity/wif-low.ts" },
  { sentence: "Buy BONK if it drops 20% from its 24h high, take profit at 30%, stop loss 10%, $500 per buy.", file: "./parity/bonk-dip.ts" },
  { sentence: "Ape 2 SOL into POPCAT when mcap hits 100M, sell half at 2x and the rest at 5x.", file: "./parity/popcat-mcap.ts" },
  { sentence: "DCA $50 into JUP every day for the last 3 months.", file: "./parity/dca-daily.ts" },
  { sentence: "Buy WIF at launch, sell when its market cap hits $1M or after 6 hours.", file: "./parity/wif-launch.ts" },
  { sentence: "Buy POPCAT whenever it's down 15% on the day and sell it the next day.", file: "./parity/popcat-daily-dip.ts" },
  { sentence: "Every time POPCAT dips under 3 cents, buy $100. Sell each one at 4 cents.", file: "./parity/popcat-under.ts" },
];
