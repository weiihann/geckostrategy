import { describe, expect, test } from "bun:test";
import { complete, StrategySchema, type Draft, type Entry, type Exit, type LevelOp, type Period, type Portion, type Signal, type Size } from "../core/strategy";
import {
  cardLines, EXAMPLES, parseStrategy, setValue, suggest,
  type CardLine, type ParseResult,
} from "./index";
import { BUY_VERBS, CONNECTORS, FILLER, SELL_VERBS, STOP_VERBS, TRAIL_VERBS } from "./lexicon";
import { isPunct, tokenize, type Tok } from "./tokens";

/**
 * The sentences a caller can type, and what the parser makes of each. A row checks the draft fields it names, the
 * refused clauses in order, the unread words in order, and the number of questions.
 */
const now = new Date("2026-12-02T12:00:00Z");
const parse = (text: string): ParseResult => parseStrategy(text, { now });

const price = (usd: number, op: LevelOp = "touch"): Entry => ({ type: "price", op, usd });
const cap = (usd: number, op: LevelOp = "touch"): Entry => ({ type: "market_cap", op, usd });
const drop = (pct: number, lookback_hours: number): Entry => ({ type: "drop_from_high", pct, lookback_hours });
const rise = (pct: number, within_hours: number): Entry => ({ type: "rise_within", pct, within_hours });
const schedule = (every_hours: number): Entry => ({ type: "schedule", every_hours });
const start: Entry = { type: "at_start" };
const sell = (usd: number, op: LevelOp = "touch", portion: Portion = 1): Exit => ({ type: "price", op, usd, portion });
const sellCap = (usd: number, op: LevelOp = "touch", portion: Portion = 1): Exit => ({ type: "market_cap", op, usd, portion });
const gain = (pct: number, portion: Portion = 1): Exit => ({ type: "gain_pct", pct, portion });
const loss = (pct: number): Exit => ({ type: "loss_pct", pct });
const trail = (pct: number): Exit => ({ type: "trailing_pct", pct });
const after = (hours: number): Exit => ({ type: "after_hours", hours });
const days = (d: number): Period => ({ type: "last_days", days: d });
const range = (from: string, to: string): Period => ({ type: "range", from, to });
const launch: Period = { type: "since_launch" };
const usd = (amount: number): Size => ({ amount, currency: "USD" });
const sol = (amount: number): Size => ({ amount, currency: "SOL" });
const rsi = (level: number, side: "above" | "below", trigger: "cross" | "state" = "state", length = 14): Signal => ({ type: "rsi", length, level, side, trigger });

interface Row {
  readonly text: string;
  readonly draft?: Partial<Draft>;
  readonly refusals?: readonly string[];
  readonly unread?: readonly string[];
  readonly questions?: number;
  readonly assumed?: readonly string[];
}

const WIF = "Buy WIF at $0.12";

const TABLE: readonly Row[] = [
  // The 16 phrasings of the 2 Dec model probe. Four read "sell at X" and "reaches" as a touch, and DCA leaves repeat null,
  // as the wording rules say; the model's drafts there differ.
  { text: "I want to buy WIF when its price hits $0.12 and sell when it hits $0.18.", draft: { token: "WIF", entry: price(0.12), exits: [sell(0.18)] } },
  { text: "Buy BONK if it drops 20% from its 24h high, take profit at +30%, stop loss -10%. $500 per trade, every time.", draft: { token: "BONK", entry: drop(20, 24), exits: [gain(30), loss(10)], repeat: "every_time", size: usd(500) } },
  { text: "DCA $50 into JUP every day for the last 3 months.", draft: { token: "JUP", entry: schedule(24), exits: [], repeat: null, period: days(90), size: usd(50) } },
  { text: "Ape 2 SOL into POPCAT when mcap hits 100M, sell half at 2x and the rest at 5x, stop at -50%.", draft: { token: "POPCAT", entry: cap(1e8), exits: [gain(100, 0.5), gain(400, "rest"), loss(50)], size: sol(2) } },
  { text: "buy sol at 120 sell at 150 stop 110 last 6 months", draft: { token: "sol", entry: price(120), exits: [sell(150), sell(110, "<=")], period: days(180) } },
  { text: "Buy TRUMP when RSI is below 30 and sell when it's above 70.", draft: { token: "TRUMP", entry: null, signal: rsi(30, "below"), signal_exits: [rsi(70, "above")], exits: [] }, assumed: ["/signal/length"] },
  { text: "Buy at 0.002 and sell at 0.004", draft: { token: null, entry: price(0.002), exits: [sell(0.004)] }, questions: 1 },
  { text: "Buy FARTCOIN when it breaks above $1.20, trailing stop 15%.", draft: { token: "FARTCOIN", entry: price(1.2, ">="), exits: [trail(15)] } },
  { text: "Hold WIF for 48 hours after it pumps 10% in an hour, then sell.", draft: { token: "WIF", entry: rise(10, 1), exits: [after(48)] } },
  { text: "Buy 7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr at launch, sell when market cap reaches $1M or after 6 hours.", draft: { token: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr", entry: start, exits: [sellCap(1e6), after(6)], period: launch } },
  { text: "Every time PENGU dips under 1 cent, buy $100. Sell each one at 1.5 cents.", draft: { token: "PENGU", entry: price(0.01, "<="), exits: [sell(0.015)], repeat: "every_time", size: usd(100) } },
  { text: "Short JUP if it goes above $1", draft: { token: "JUP", entry: null, exits: [] }, refusals: ["Short JUP if it goes above $1"], questions: 1 },
  { text: "Buy TSLAx when it's under $300, sell at $350.", draft: { token: "TSLAx", entry: price(300, "<="), exits: [sell(350)] } },
  { text: "Buy BONK and WIF when SOL drops 5%", draft: { token: null, entry: null, exits: [] }, refusals: ["Buy BONK and WIF", "when SOL drops 5%"], questions: 2 },
  { text: "Take initials at 2x, ride the rest with a 25% trailing stop. Entry: buy MEW at $0.004.", draft: { token: "MEW", entry: price(0.004), exits: [gain(100, 0.5), trail(25)] } },
  { text: "Buy GOAT whenever it's down 15% on the day and sell it the next day", draft: { token: "GOAT", entry: drop(15, 24), exits: [after(24)], repeat: "every_time" } },

  // Prices and tokens.
  { text: "Buy WIF at 12 cents, sell at 15 cents", draft: { token: "WIF", entry: price(0.12), exits: [sell(0.15)] } },
  { text: "buy dogwifhat at 0.0000234", draft: { token: "dogwifhat", entry: price(0.0000234) } },
  { text: "Buy $WIF at 0.12", draft: { token: "WIF", entry: price(0.12) } },
  { text: "buy wif at 0.12 stop at $0.10", draft: { token: "wif", entry: price(0.12), exits: [sell(0.1, "<=")] } },
  { text: `${WIF}, sell at 0.18`, draft: { entry: price(0.12), exits: [sell(0.18)] } },
  { text: "WIF: buy at $0.12 and sell at $0.18", draft: { token: "WIF", entry: price(0.12), exits: [sell(0.18)] } },
  { text: "Buy at $0.12 and sell at $0.18 on WIF", draft: { token: "WIF", entry: price(0.12), exits: [sell(0.18)] } },

  // Sizes.
  { text: "Buy WIF with 500 USDC when it hits $0.12", draft: { token: "WIF", entry: price(0.12), size: usd(500) } },
  { text: "Buy WIF at $0.12 with $1,000 per trade", draft: { size: usd(1000) } },
  { text: "Buy 2 SOL of WIF at $0.12", draft: { token: "WIF", entry: price(0.12), size: sol(2) } },
  { text: "Buy 0.5 SOL worth of WIF at $0.12", draft: { entry: price(0.12), size: sol(0.5) } },
  { text: "Buy 500 WIF when it hits $0.12", draft: { token: "WIF", entry: price(0.12), size: usd(500) } },

  // Market caps and multiples.
  { text: "Buy WIF when its market cap hits 500k", draft: { entry: cap(5e5) } },
  { text: "Buy WIF when mcap crosses 1B", draft: { entry: cap(1e9) } },
  { text: "Buy WIF when the market cap breaks above $2.5M", draft: { entry: cap(2.5e6, ">=") } },
  { text: `${WIF}, sell half at 2x, sell a third at 3x`, draft: { exits: [gain(100, 0.5), gain(200, 0.333333)] } },
  { text: `${WIF}, sell the rest at 5x`, draft: { exits: [gain(400, "rest")] } },
  { text: `${WIF}, take initials at 2x`, draft: { exits: [gain(100, 0.5)] } },
  { text: `${WIF}, sell 30% at 2x`, draft: { exits: [gain(100, 0.3)] } },
  { text: `${WIF}, sell 1/4 at 2x`, draft: { exits: [gain(100, 0.25)] } },
  { text: "Buy WIF, sell when it's up 50%", draft: { entry: null, exits: [gain(50)] }, questions: 1 },
  { text: "Buy WIF, sell when it doubles", draft: { entry: null, exits: [gain(100)] }, questions: 1 },
  { text: "Buy WIF, take profit at $0.20", draft: { entry: null, exits: [sell(0.2, ">=")] }, questions: 1 },
  { text: "Buy WIF, sell at 30%", draft: { entry: null, exits: [gain(30)] }, questions: 1 },

  // Stops.
  { text: `${WIF}, stop loss 10%`, draft: { exits: [loss(10)] } },
  { text: `${WIF}, stop at -15%`, draft: { exits: [loss(15)] } },
  { text: `${WIF}, cut losses at 20%`, draft: { exits: [loss(20)] } },
  { text: `${WIF}, stop at $0.10`, draft: { exits: [sell(0.1, "<=")] } },
  { text: `${WIF}, trailing stop 15%`, draft: { exits: [trail(15)] } },
  { text: `${WIF}, trail 20%`, draft: { exits: [trail(20)] } },
  { text: `${WIF}, sell with a 25% trailing stop`, draft: { exits: [trail(25)] } },

  // Time.
  { text: `${WIF}, sell after 48 hours`, draft: { exits: [after(48)] } },
  { text: `${WIF}, sell after 2 days`, draft: { exits: [after(48)] } },
  { text: `${WIF}, sell the next day`, draft: { exits: [after(24)] } },
  { text: `${WIF}, sell it in a week`, draft: { exits: [after(168)] } },
  { text: `${WIF}, sell after 7 days`, draft: { exits: [after(168)] } },

  // Repeat.
  { text: `${WIF}, every time`, draft: { repeat: "every_time" } },
  { text: `${WIF}, once`, draft: { repeat: "once" } },
  { text: "Whenever WIF hits $0.12, buy $500", draft: { token: "WIF", entry: price(0.12), repeat: "every_time", size: usd(500) } },
  { text: "Once it hits $0.12, buy WIF once", draft: { token: "WIF", entry: price(0.12), repeat: "once" } },

  // Schedule.
  { text: "Buy WIF every day", draft: { entry: schedule(24) } },
  { text: "Buy WIF every 4 hours", draft: { entry: schedule(4) } },
  { text: "DCA into WIF weekly", draft: { entry: schedule(168) } },
  // With no period typed, the buys count over the default 90 days, so a schedule that would stop early asks first.
  { text: "Buy WIF every 15 minutes", draft: { entry: schedule(0.25), period: null }, questions: 1 },
  { text: "Buy WIF every 2 days, last 30 days", draft: { entry: schedule(48), period: days(30) } },

  // Period.
  { text: `${WIF} for the last 30 days`, draft: { period: days(30) } },
  { text: `${WIF} over the past week`, draft: { period: days(7) } },
  { text: `${WIF}, last 6 months`, draft: { period: days(180) } },
  { text: `${WIF} in 2025`, draft: { period: range("2025-01-01", "2025-12-31") } },
  { text: `${WIF} since January`, draft: { period: range("2026-01-01", "2026-12-02") } },
  { text: `${WIF} since March 2025`, draft: { period: range("2025-03-01", "2026-12-02") } },
  { text: `${WIF} from 2025-03-01 to 2025-04-30`, draft: { period: range("2025-03-01", "2025-04-30") } },
  { text: `${WIF} between March and April 2025`, draft: { period: range("2025-03-01", "2025-04-30") } },
  { text: `${WIF} since launch`, draft: { period: launch } },
  { text: "Buy WIF at launch", draft: { token: "WIF", entry: start, period: launch } },
  { text: "Buy WIF at the start", draft: { token: "WIF", entry: start, period: null } },

  // Dip and rise entries.
  { text: "Buy WIF when it drops 20% from its high", draft: { entry: drop(20, 24) }, assumed: ["/entry/lookback_hours"] },
  { text: "Buy WIF when it drops 20% from its 7-day high", draft: { entry: drop(20, 168) } },
  { text: "Buy WIF when it's down 15% on the day", draft: { entry: drop(15, 24) } },
  { text: "Buy WIF when it pumps 10% in an hour", draft: { entry: rise(10, 1) } },
  { text: "Buy WIF when it rises 5% within 24 hours", draft: { entry: rise(5, 24) } },
  { text: "Buy WIF when it jumps 10%", draft: { entry: rise(10, 24) }, assumed: ["/entry/within_hours"] },

  // Comparison words.
  { text: "Buy WIF when it goes over $1 and sell when it falls below $0.8", draft: { entry: price(1, ">="), exits: [sell(0.8, "<=")] } },
  { text: "Buy WIF when it's under $0.12, sell above $0.18, stop below $0.10", draft: { entry: price(0.12, "<="), exits: [sell(0.18, ">="), sell(0.1, "<=")] } },
  { text: "Buy WIF when it dips to $0.12 and sells when it reaches $0.18", draft: { entry: price(0.12, "<="), exits: [sell(0.18)] } },
  { text: "Buy WIF when its market cap reaches $1M or after 6 hours", draft: { entry: cap(1e6) } },
  { text: `${WIF}, sell when its market cap reaches $1M or after 6 hours`, draft: { exits: [sellCap(1e6), after(6)] } },

  // The examples, each a range of the language in one sentence.
  { text: "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10.", draft: { token: "WIF", entry: price(0.12), exits: [sell(0.18), sell(0.1, "<=")] } },
  { text: "Buy BONK if it drops 20% from its 24h high, take profit at 30%, stop loss 10%, $500 per buy.", draft: { token: "BONK", entry: drop(20, 24), exits: [gain(30), loss(10)], size: usd(500) } },
  { text: "Ape 2 SOL into POPCAT when mcap hits 100M, sell half at 2x and the rest at 5x.", draft: { token: "POPCAT", entry: cap(1e8), exits: [gain(100, 0.5), gain(400, "rest")], size: sol(2) } },
  { text: "Buy WIF at launch, sell when its market cap hits $1M or after 6 hours.", draft: { token: "WIF", entry: start, exits: [sellCap(1e6), after(6)], period: launch } },
  { text: "Buy GOAT whenever it's down 15% on the day and sell it the next day.", draft: { token: "GOAT", entry: drop(15, 24), exits: [after(24)], repeat: "every_time" } },
  // The 12 phrasings the root tried on 3 Dec.
  { text: "buy bonk if it falls 30% from the top of the last 3 days, take profit 50%, stop 20%", draft: { token: "bonk", entry: drop(30, 72), exits: [gain(50), loss(20)] } },
  { text: "ape $200 into WIF now and sell when it doubles", draft: { token: "WIF", entry: start, exits: [gain(100)], size: usd(200) } },
  { text: "When JUP breaks above $1.10 buy 5 SOL worth, trailing stop of 12%, every time it happens", draft: { token: "JUP", entry: price(1.1, ">="), exits: [trail(12)], size: sol(5), repeat: "every_time" } },
  { text: "DCA 100 dollars into POPCAT weekly for the past 6 months, sell everything at 3x", draft: { token: "POPCAT", entry: schedule(168), exits: [gain(200)], size: usd(100), period: days(180) } },
  { text: "buy WIF at 20 cents, sell half at 30 cents and the rest at 40 cents, stop loss 15%, last year", draft: { token: "WIF", entry: price(0.2), exits: [sell(0.3, "touch", 0.5), sell(0.4, "touch", "rest"), loss(15)], period: days(365) } },
  { text: "Buy the dip on BONK: 25% drop in 24 hours, sell after 3 days", draft: { token: "BONK", entry: drop(25, 24), exits: [after(72)] } },
  { text: "I'd buy FARTCOIN when market cap drops to 500M and sell at 1B", draft: { token: "FARTCOIN", entry: cap(5e8, "<="), exits: [sellCap(1e9)] } },
  { text: "Buy SOL when it's up 5% in 4 hours, take profit 10%, stop loss 5%", draft: { token: "SOL", entry: rise(5, 4), exits: [gain(10), loss(5)] } },
  { text: "buy WIF when it hits $0.12 sell at $0.18 stop at $0.10 using 2 sol over the last 60 days", draft: { token: "WIF", entry: price(0.12), exits: [sell(0.18), sell(0.1, "<=")], size: sol(2), period: days(60) } },
  { text: "Buy GOAT when RSI < 30", draft: { token: "GOAT", entry: null, signal: rsi(30, "below") }, assumed: ["/signal/length"] },
  { text: "buy at launch, sell at 5x or after 12 hours", draft: { token: null, entry: start, exits: [gain(400), after(12)], period: launch }, questions: 1 },
  { text: "Buy WIF with 10x leverage", draft: { token: "WIF", entry: null }, refusals: ["Buy WIF with 10x leverage"], questions: 1 },
  // A percent after "take profit" is the gain, not a portion.
  { text: `${WIF}, tp 50%`, draft: { exits: [gain(50)] } },
  { text: `${WIF}, take profit +50%`, draft: { exits: [gain(50)] } },
  { text: `${WIF}, take profits at 50%`, draft: { exits: [gain(50)] } },
  { text: `${WIF}, sell at +50%`, draft: { exits: [gain(50)] } },
  { text: `${WIF}, sell at 50% profit`, draft: { exits: [gain(50)] } },
  // "now" and its friends buy at the start; "buy the dip" is an idiom, never a token.
  { text: "buy WIF right away, sell at 2x", draft: { token: "WIF", entry: start, exits: [gain(100)] } },
  { text: "Buy WIF immediately and sell when it doubles", draft: { token: "WIF", entry: start, exits: [gain(100)] } },
  { text: "Buy the dip on WIF when it drops 20% from its 7-day high", draft: { token: "WIF", entry: drop(20, 168) } },
  { text: "buy WIF when it's 20% below its high", draft: { token: "WIF", entry: drop(20, 24) }, assumed: ["/entry/lookback_hours"] },
  { text: "Buy WIF every 2 weeks", draft: { entry: schedule(336) } },
  // The engine buys at most once a minute and at most 1,000 times a run; the parser says so before the run.
  { text: "Buy WIF every 30 seconds", draft: { token: "WIF", entry: null }, refusals: ["every 30 seconds"], questions: 1 },
  { text: "Buy WIF every 30 sec, last 30 days", draft: { entry: null, period: days(30) }, refusals: ["every 30 sec"], questions: 1 },
  { text: "Buy WIF every 60 seconds for the last 7 days", draft: { entry: schedule(1 / 60), period: days(7) }, questions: 1 },
  { text: "Buy WIF every 15 minutes for the last 90 days", draft: { entry: schedule(0.25), period: days(90) }, questions: 1 },
  { text: "Buy WIF every hour from 2025-03-01 to 2025-04-30", draft: { entry: schedule(1), period: range("2025-03-01", "2025-04-30") }, questions: 1 },
  { text: "Buy WIF every 15 minutes since launch", draft: { entry: schedule(0.25), period: launch } },
  { text: "Buy WIF every day for the last 90 days", draft: { entry: schedule(24), period: days(90) } },
  // A rule that a later rule replaces goes back to unread, so the input shows which one won.
  { text: "Buy WIF at $0.12, buy at $0.20", draft: { entry: price(0.2) }, unread: ["at $0.12"] },
  { text: "Buy WIF at $0.12 with $500 and $600", draft: { entry: price(0.12), size: usd(600) }, unread: ["$500"] },
  // Indicators a template reads, and refusals.
  { text: "Buy WIF when RSI is below 30", draft: { token: "WIF", entry: null, signal: rsi(30, "below") }, assumed: ["/signal/length"] },
  // A percent or a multiple after an indicator clause is about the price, a bare number about the indicator.
  { text: "Buy TRUMP when RSI is below 30 and sell at 2x", draft: { token: "TRUMP", signal: rsi(30, "below"), exits: [gain(100)] }, assumed: ["/signal/length"] },
  { text: "Buy TRUMP when RSI is below 30 then sell at 2x", draft: { signal: rsi(30, "below"), exits: [gain(100)] }, assumed: ["/signal/length"] },
  { text: "Buy TRUMP when RSI is below 30, sell at 2x", draft: { signal: rsi(30, "below"), exits: [gain(100)] }, assumed: ["/signal/length"] },
  { text: "Buy TRUMP when RSI is below 30 or sell at 2x", draft: { signal: rsi(30, "below"), exits: [gain(100)] }, assumed: ["/signal/length"] },
  { text: "Buy TRUMP when RSI is below 30, stop loss 10%", draft: { signal: rsi(30, "below"), exits: [loss(10)] }, assumed: ["/signal/length"] },
  { text: "Buy TRUMP when VWAP is below 30 and sell at 2x", draft: { entry: null, signal: null, exits: [gain(100)] }, refusals: ["when VWAP is below 30"], questions: 1 },
  { text: "Buy TRUMP when volume is above 1M and sell when it's up 50%", draft: { entry: null, exits: [gain(50)] }, refusals: ["when volume is above 1M"], questions: 1 },
  { text: "Buy WIF when the MACD crosses", draft: { signal: { type: "macd", fast: 12, slow: 26, signal_length: 9, side: "above" } }, assumed: ["/signal/fast", "/signal/slow", "/signal/signal_length", "/signal/side"] },
  { text: "Buy WIF when the 20 EMA is above the 50 SMA", draft: { signal: { type: "ma_cross", fast: { kind: "ema", length: 20 }, slow: { kind: "sma", length: 50 }, side: "above", trigger: "state" } } },
  { text: "Buy WIF when the moving average turns up", draft: { entry: null }, refusals: ["when the moving average turns up"], questions: 1 },
  { text: "Buy WIF when Bollinger bands squeeze", draft: { entry: null }, refusals: ["when Bollinger bands squeeze"], questions: 1 },
  { text: "Buy WIF when volume is above 1M", draft: { entry: null }, refusals: ["when volume is above 1M"], questions: 1 },
  { text: "Buy WIF when holders drop", draft: { entry: null }, refusals: ["when holders drop"], questions: 1 },
  { text: "Buy WIF when whales buy", draft: { entry: null }, refusals: ["when whales buy"], questions: 1 },
  { text: "Buy WIF when SOL drops 5%", draft: { entry: null }, refusals: ["when SOL drops 5%"], questions: 1 },
  { text: "Buy WIF with 10x leverage", draft: { entry: null, size: null }, refusals: ["Buy WIF with 10x leverage"], questions: 1 },
  { text: "Buy WIF perps", draft: { entry: null }, refusals: ["Buy WIF perps"], questions: 1 },
  { text: "Buy WIF when the news is good", draft: { entry: null }, refusals: ["when the news is good"], questions: 1 },
  { text: "Buy WIF when sentiment turns positive", draft: { entry: null }, refusals: ["when sentiment turns positive"], questions: 1 },
  { text: "Buy WIF if it drops 20% from its all-time high", draft: { entry: null }, refusals: ["if it drops 20% from its all-time high"], questions: 1 },
  // A number that counts hours or bars is never a price, and an average or a candle streak is a signal.
  { text: "Buy WIF when the 20 hour average crosses the 50 hour average", draft: { token: "WIF", signal: { type: "ma_cross", fast: { kind: "sma", length: 20 }, slow: { kind: "sma", length: 50 }, side: "above", trigger: "cross" } }, assumed: ["/signal/side"] },
  { text: "Buy JUP when it closes green two hours in a row", draft: { token: "JUP", signal: { type: "streak", color: "green", count: 2 } } },
  { text: "Buy JUP when the Ichimoku cloud turns green", draft: { token: "JUP", signal: null }, refusals: ["when the Ichimoku cloud turns green"], questions: 1 },
  { text: "Buy WIF when it hits 20 hours", draft: { entry: null }, unread: ["hits 20 hours"], questions: 1 },
  { text: `${WIF}, stop after 3 days`, draft: { entry: price(0.12), exits: [] }, unread: ["3 days"] },
  { text: "Buy WIF for 2 days", draft: { entry: null, size: null }, unread: ["2 days"], questions: 1 },
  { text: `${WIF}, stop loss 10% below my average`, draft: { exits: [loss(10)] } },
  // A level in SOL is refused, never read as dollars. A size in SOL stays a size.
  { text: "Buy WIF at 1 sol", draft: { token: "WIF", entry: null }, refusals: ["at 1 sol"], questions: 1 },
  { text: "Buy 2 SOL of WIF when it hits 0.5 SOL", draft: { token: "WIF", entry: null, size: sol(2) }, refusals: ["when it hits 0.5 SOL"], questions: 1 },
  { text: `${WIF}, sell at 2 SOL`, draft: { entry: price(0.12), exits: [] }, refusals: ["sell at 2 SOL"], questions: 1 },

  // Filler and unread words.
  { text: "I want to buy WIF when it hits $0.12 and then sell at $0.18", draft: { entry: price(0.12), exits: [sell(0.18)] } },
  { text: "Buy WIF quickly when it hits $0.12", draft: { token: "WIF", entry: price(0.12) }, unread: ["quickly"] },
  { text: "Buy WIF when it hits $0.12 but I'm nervous", draft: { entry: price(0.12) }, unread: ["nervous"] },
  { text: "", draft: { token: null, entry: null, exits: [], size: null, repeat: null, period: null }, questions: 0 },
  { text: "Buy WIF when the moon is full", draft: { entry: null }, unread: ["moon is full"], questions: 1 },
];

/** Indicator, volume and candle-pattern phrasings across tokens and verbs. None may become a price the trader did not write. */
const SWEEP: readonly string[] = [
  "Buy WIF when the 20 hour average crosses the 50 hour average",
  "Buy WIF when the 20 hour moving average crosses above the 50 hour moving average",
  "Buy BONK when it crosses its 50 day average",
  "Buy JUP when the price is above its 50 hour average",
  "Sell WIF when it falls below the 200 day average",
  "Buy POPCAT when the 9 EMA crosses the 21 EMA",
  "Buy WIF when price crosses above the 50 SMA",
  "Buy BONK when it dips under the 20 MA",
  "Buy WIF when the 50ma crosses the 200ma",
  "Buy WIF when ema20 crosses sma50",
  "Buy WIF when it touches VWAP",
  "Buy WIF when it hits the lower Bollinger band",
  "Buy JUP when the stochastic is below 20",
  "Buy WIF when the 14 period RSI is under 30",
  "Buy WIF on a golden cross",
  "Buy WIF at $0.12, sell on a death cross",
  "Buy WIF when it reclaims the 20 day average",
  "Buy WIF when it's above the 200 day",
  "Buy WIF when it crosses the 14 period",
  "Ape into WIF when it breaks the 50-day average",
  "Buy WIF at $0.12, stop if it closes under the 20 hour average",
  "Buy WIF at the 50 hour average",
  "Buy SOL when it's above its 20 period average and sell when it's below it",
  "Long WIF when the 9 EMA crosses the 21 EMA",
  "Grab WIF when it's below the 100 hour average",
  "DCA into WIF when it's under its 20 day average",
  "Buy WIF at $0.12, sell half when it crosses the 50 hour average",
  "Buy WIF when WIF crosses above its 50 day average",
  "Buy WIF when the average crosses 20",
  "Buy WIF when volume doubles",
  "Buy BONK when the 24h volume is above 10M",
  "Buy WIF when vol spikes 3x",
  "Buy JUP when liquidity crosses 5M",
  "Buy WIF at $0.12, sell when volume drops 50%",
  "Buy JUP when it closes green two hours in a row",
  "Buy WIF after three green candles",
  "Buy WIF when it prints a red candle",
  "Buy BONK when it closes red 3 days in a row",
  "Buy WIF on a bullish engulfing",
  "Buy WIF when a doji forms",
  "Buy WIF at $0.12, sell when it closes red",
  "Buy WIF when it turns green",
  "Buy WIF when it's red on the day",
  "Buy WIF after 3 red candles in a row",
  "Buy WIF when the 4 hour candle closes green",
  "Buy WIF when it closes green 2 hours in a row, sell at $0.20",
  "Buy POPCAT after 5 consecutive red hours",
  "Stack BONK when it closes green 3 times in a row",
  "Buy WIF 3 days in a row",
  "Buy WIF at 1 sol",
  "Buy BONK when it drops below 0.002 SOL",
  "Buy WIF at $0.12, sell at 2 SOL",
  "Buy WIF when its market cap hits 500k SOL",
  "Ape 2 SOL into POPCAT when it hits 0.5 SOL",
];

const DRAFT_KEYS = ["token", "entry", "signal", "exits", "signal_exits", "size", "repeat", "period"] as const;

const sliceWords = (text: string, ranges: readonly { readonly start: number; readonly end: number }[]): string[] =>
  ranges.map((r) => text.slice(r.start, r.end));

describe("the sentence table", () => {
  for (const row of TABLE) {
    test(row.text, () => {
      const r = parse(row.text);
      for (const key of DRAFT_KEYS) {
        if (row.draft && key in row.draft) expect(JSON.stringify(r.draft[key])).toBe(JSON.stringify(row.draft[key]));
      }
      expect(r.refusals.map((x) => x.text)).toEqual([...(row.refusals ?? [])]);
      expect(sliceWords(row.text, r.unread)).toEqual([...(row.unread ?? [])]);
      expect(r.questions).toHaveLength(row.questions ?? 0);
      expect(r.assumed ?? []).toEqual([...(row.assumed ?? [])]);
    });
  }

  test("holds more than 60 sentences and every example", () => {
    expect(TABLE.length).toBeGreaterThanOrEqual(60);
    for (const example of EXAMPLES) expect(TABLE.some((row) => row.text === example)).toBe(true);
  });
});

describe("indicator, volume and candle phrasings never become a price", () => {
  // A level the trader wrote as money: a dollar sign, cents, or a currency word.
  const WRITTEN_PRICE = /\$|\bcents?\b|\bdollars?\b|\busdc?\b|\bbucks?\b/i;

  test("covers at least 40 phrasings", () => {
    expect(SWEEP.length).toBeGreaterThanOrEqual(40);
  });

  for (const text of SWEEP) {
    test(text, () => {
      const r = parse(text);
      const rules = [["/entry", r.draft.entry] as const, ...r.draft.exits.map((x, n) => [`/exits/${n}`, x] as const)];
      for (const [path, rule] of rules) {
        if (rule?.type !== "price" && rule?.type !== "market_cap") continue;
        const level = r.spans.find((sp) => sp.path === `${path}/usd`);
        expect(level ? text.slice(level.start, level.end) : `${path} has no typed level`).toMatch(WRITTEN_PRICE);
      }
      // Each is read as an indicator signal, refused, or left unfinished with its words unread.
      const unfinished = !complete(r.draft).ok && r.unread.length > 0;
      const signal = r.draft.signal !== null || r.draft.signal_exits.length > 0;
      expect(r.refusals.length > 0 || unfinished || signal).toBe(true);
    });
  }
});

describe("the strategy card", () => {
  const line = (lines: readonly CardLine[], role: CardLine["role"]) => lines.find((l) => l.role === role);

  test("one plain sentence per rule, values pointing into the draft", () => {
    const text = "Buy $1,000 of WIF when it hits $0.12, sell at $0.18, last 30 days";
    const parsed = parse(text);
    const c = complete(parsed.draft);
    if (!c.ok) throw new Error("expected a complete draft");
    const lines = cardLines(parsed.draft, c.defaulted, parsed.assumed);
    const flat = lines.map((l) => l.parts.map((p) => p.kind === "value" ? `[${p.text}${p.defaulted ? "*" : ""}]` : p.text).join(""));
    expect(flat).toEqual([
      "Trade [WIF]",
      "Buy [$1,000] when the price [touches] [$0.12]",
      "Sell [everything] when the price [touches] [$0.18]",
      "Repeat [once*]",
      "Period: the last [30] days",
    ]);
    const values = lines.flatMap((l) => l.parts.filter((p) => p.kind === "value"));
    for (const v of values) {
      const typed = parsed.spans.some((sp) => sp.path === v.path) || (parsed.inserts ?? []).some((x) => x.path === v.path);
      expect(typed || v.defaulted).toBe(true);
    }
  });

  test("marks what the trader did not type, including an assumed window", () => {
    const text = "Buy WIF when it drops 20% from its high, sell half at 2x";
    const parsed = parse(text);
    const c = complete(parsed.draft);
    if (!c.ok) throw new Error("expected a complete draft");
    const lines = cardLines(parsed.draft, c.defaulted, parsed.assumed);
    expect(line(lines, "entry")?.parts.map((p) => p.kind === "value" && p.defaulted ? p.text : "")).toContain("24-hour");
    expect(line(lines, "repeat")?.parts.some((p) => p.kind === "value" && p.defaulted)).toBe(true);
  });

  test("long-tail prices stay readable", () => {
    const parsed = parse("buy dogwifhat at 0.0000234");
    expect(cardLines(parsed.draft).find((l) => l.role === "entry")?.parts.some((p) => p.kind === "value" && p.text === "$0.0₄234")).toBe(true);
  });

  test("prices keep their cents, whole sizes drop them, schedules read as people say them", () => {
    const card = (text: string): string[] => {
      const parsed = parse(text);
      const c = complete(parsed.draft);
      if (!c.ok) throw new Error(`expected a complete draft: ${text}`);
      return cardLines(parsed.draft, c.defaulted, parsed.assumed).map((l) => l.parts.map((p) => p.text).join(""));
    };
    expect(card("Buy $200 of WIF at 0.1, sell at 1.1")).toEqual(expect.arrayContaining([
      "Buy $200 when the price touches $0.10",
      "Sell everything when the price touches $1.10",
    ]));
    expect(card("Buy WIF at $0.12 with $1,000 per trade")).toContain("Buy $1,000 when the price touches $0.12");
    expect(card("Buy 2 SOL of WIF at $0.12")).toContain("Buy 2 SOL when the price touches $0.12");
    for (const [text, want] of [
      ["Buy WIF every day", "every day · 90 buys over 90 days"], ["DCA into WIF weekly", "every week · 12 buys over 90 days"],
      ["Buy WIF every 4 hours", "every 4 hours · 540 buys over 90 days"], ["Buy WIF hourly", "every hour · 2,160 buys over 90 days"],
      ["Buy WIF every 2 weeks", "every 2 weeks · 6 buys over 90 days"], ["Buy WIF every 15 minutes", "every 15 minutes · 8,640 buys over 90 days"],
    ] as const) {
      expect(card(text)).toContain(`Buy $1,000 ${want}`);
    }
    expect(card("Buy WIF every 15 minutes for the last 90 days")).toContain("Buy $1,000 every 15 minutes · 8,640 buys over 90 days");
    expect(card("Buy WIF every hour from 2025-03-01 to 2025-04-30")).toContain("Buy $1,000 every hour · 1,464 buys over 61 days");
    expect(card("Buy WIF every day for the last 90 days")).toContain("Buy $1,000 every day · 90 buys over 90 days");
    expect(card("Buy WIF every 4 hours since launch")).toContain("Buy $1,000 every 4 hours");
    for (const [text, want] of [
      [`${WIF}, sell after 3 days`, "Sell everything after 3 days"],
      [`${WIF}, sell after 48 hours`, "Sell everything after 2 days"],
      [`${WIF}, sell after 6 hours`, "Sell everything after 6 hours"],
      [`${WIF}, sell the next day`, "Sell everything after 24 hours"],
      ["Buy WIF when it drops 20% from its 7-day high", "Buy $1,000 when the price drops 20% from its 7-day high"],
      ["Buy WIF when it drops 20% from its 24h high", "Buy $1,000 when the price drops 20% from its 24-hour high"],
      ["Buy WIF when it rises 5% within 48 hours", "Buy $1,000 when the price rises 5% in 2 days"],
      [`${WIF}, sell at 10`, "Sell everything when the price touches $10.00"],
      [`${WIF}, stop at $0.10`, "Stop: sell everything when the price drops to $0.10"],
      [`${WIF}, sell below $0.10`, "Stop: sell everything when the price drops to $0.10"],
      [`${WIF}, sell half when it falls below $0.10`, "Stop: sell half when the price drops to $0.10"],
      [`${WIF}, stop loss 12%`, "Stop: sell everything at a 12% loss"],
      [`${WIF}, sell above $0.18`, "Sell everything when the price rises above $0.18"],
    ] as const) {
      expect(card(text)).toContain(want);
    }
  });
});

describe("setValue", () => {
  const base = "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10.";
  const bare = "Buy at 0.002 and sell at 0.004";
  const dip = "Buy WIF when it drops 20% from its high";
  const cases: readonly [string, string, string, string, (r: ParseResult) => unknown, unknown][] = [
    ["token", base, "/token", "BONK", (r) => r.draft.token, "BONK"],
    ["entry price", base, "/entry/usd", "0.15", (r) => r.draft.entry, price(0.15)],
    ["entry op", base, "/entry/op", ">=", (r) => r.draft.entry, price(0.12, ">=")],
    ["size when never typed", base, "/size", "500", (r) => r.draft.size, usd(500)],
    ["size in SOL when never typed", base, "/size", "2 SOL", (r) => r.draft.size, sol(2)],
    ["sell price", base, "/exits/0/usd", "0.2", (r) => r.draft.exits[0], sell(0.2)],
    ["portion when never typed", base, "/exits/0/portion", "half", (r) => r.draft.exits[0], sell(0.18, "touch", 0.5)],
    ["stop price", base, "/exits/1/usd", "0.09", (r) => r.draft.exits[1], sell(0.09, "<=")],
    ["stop op", base, "/exits/1/op", "touch", (r) => r.draft.exits[1], sell(0.1, "touch")],
    ["repeat", base, "/repeat", "every time", (r) => r.draft.repeat, "every_time"],
    ["period", base, "/period/days", "60", (r) => r.draft.period, days(60)],
    ["token for a sentence without one", bare, "/token", "BONK", (r) => r.draft.token, "BONK"],
    ["exit when none", "Buy WIF when it hits $0.12", "/exits", "sell at 2x", (r) => r.draft.exits, [gain(100)]],
    ["entry when none", "Sell WIF at 2x", "/entry", "when it hits $0.12", (r) => r.draft.entry, price(0.12)],
    ["assumed window", dip, "/entry/lookback_hours", "168", (r) => r.draft.entry, drop(20, 168)],
    ["typed window", "Buy WIF when it drops 20% from its 24h high", "/entry/lookback_hours", "72", (r) => r.draft.entry, drop(20, 72)],
    ["schedule hours", "Buy WIF every day", "/entry/every_hours", "12", (r) => r.draft.entry, schedule(12)],
    ["schedule in words", "Buy WIF every day", "/entry/every_hours", "2 weeks", (r) => r.draft.entry, schedule(336)],
    ["time exit", `${WIF}, sell the next day`, "/exits/0/hours", "72", (r) => r.draft.exits[0], after(72)],
    ["gain", `${WIF}, sell half at 2x`, "/exits/0/pct", "150", (r) => r.draft.exits[0], gain(150, 0.5)],
    ["loss", `${WIF}, stop loss 10%`, "/exits/0/pct", "25", (r) => r.draft.exits[0], loss(25)],
    ["range period", `${WIF} from March to April 2025`, "/period/to", "2025-05-31", (r) => r.draft.period, range("2025-03-01", "2025-05-31")],
  ];
  for (const [name, text, path, value, pick, want] of cases) {
    test(`${name}: ${path} = ${value}`, () => {
      const out = setValue(text, parse(text), path, value);
      const r = parse(out);
      expect(pick(r)).toEqual(want);
      expect(r.refusals).toHaveLength(0);
      expect(r.unread).toHaveLength(0);
    });
  }
});

describe("suggestions and examples", () => {
  const completeSuggestion = (suggestion: string) => (suggestion.trimEnd().endsWith("$") ? `${suggestion}0.12` : suggestion);

  test("every completed suggestion parses with no refusal", () => {
    const starts = [
      "", "Buy WIF when", "Buy WIF when it hits $0.12 and sell when", "Buy WIF", "Buy WIF at launch", "Buy BONK if it drops 20% from its 24h high",
      "Buy WIF when it hits $0.12", "Buy WIF when it hits $0.12, sell at 2x", "Buy WIF every", "Buy WIF when it hits $0.12 for the last",
      "Buy WIF at $0.12, sell after", "Buy WIF at $0.12, since", "Buy WIF at $0.12, stop", "Buy WIF at $0.12, trailing", "Sell", "Buy",
      "Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10", "Buy at 0.002 and sell at 0.004", "Buy WIF at $0.12 and",
      "Buy WIF when it hits $0.12,",
    ];
    let count = 0;
    for (const text of starts) {
      const suggestions = suggest(text);
      expect(suggestions.length).toBeLessThanOrEqual(4);
      if (text !== "") expect(suggestions.length).toBeGreaterThan(0);
      for (const s of suggestions) {
        const full = completeSuggestion(text + s);
        const r = parseStrategy(full, { now });
        expect(r.refusals.map((x) => x.text)).toEqual([]);
        expect(sliceWords(full, r.unread)).toEqual([]);
        count++;
      }
    }
    expect(count).toBeGreaterThan(20);
  });

  test("a finished sentence gets no suggestion, and a bare condition only follows when or if", () => {
    for (const done of ["Buy WIF when it hits $0.12, sell at $0.18, stop at $0.10.", "Buy WIF when VWAP is below 30, sell at $0.18.", "Buy WIF at $0.12!"]) {
      expect(suggest(done)).toEqual([]);
    }
    expect(suggest("Buy WIF")[0]).toBe(" when it hits $");
    expect(suggest("Buy WIF when")[0]).toBe(" it hits $");
    expect(suggest("Buy WIF when VWAP is below 30, sell at $0.18")[0]).toBe(", buy when it hits $");
  });

  test("every example parses with no refusal, no unread word and no question", () => {
    expect(EXAMPLES.length).toBeGreaterThanOrEqual(6);
    expect(EXAMPLES.length).toBeLessThanOrEqual(8);
    for (const text of EXAMPLES) {
      const r = parse(text);
      expect(r.refusals.map((x) => x.text)).toEqual([]);
      expect(r.questions).toEqual([]);
      expect(sliceWords(text, r.unread)).toEqual([]);
    }
  });

  test("every typed card value round-trips through the sentence", () => {
    for (const text of EXAMPLES) {
      const parsed = parse(text);
      const c = complete(parsed.draft);
      if (!c.ok) throw new Error(`example does not complete: ${text}`);
      const lines = cardLines(parsed.draft, c.defaulted, parsed.assumed);
      for (const part of lines.flatMap((l) => l.parts)) {
        if (part.kind !== "value" || part.defaulted) continue;
        const out = setValue(text, parsed, part.path, part.text);
        const r = parseStrategy(out, { now });
        expect(r.draft).toEqual(parsed.draft);
        expect(r.refusals).toHaveLength(0);
      }
    }
  });
});

describe("parsing is pure and deterministic", () => {
  test("the same sentence and the same now give the same result", () => {
    const a = parseStrategy("Buy WIF when it hits $0.12, sell at $0.18", { now: new Date(now.getTime()) });
    const b = parseStrategy("Buy WIF when it hits $0.12, sell at $0.18", { now: new Date(now.getTime()) });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(now.getUTCMonth()).toBe(11);
  });
});

describe("questions", () => {
  test("a leverage refusal asks about leverage, not shorting", () => {
    const [question] = parse("Buy WIF with 10x leverage").questions;
    expect(question).toContain("Leverage");
    expect(question).not.toContain("hort");
  });

  test("a short refusal asks about shorting", () => {
    const [question] = parse("Short JUP if it goes above $1").questions;
    expect(question).toContain("hort");
  });

  test("a schedule faster than a minute is refused for the engine's floor, and a minute passes the schema", () => {
    expect(parse("Buy WIF every 30 seconds").refusals[0]?.reason).toContain("The engine buys at most once a minute.");
    const minute = parse("Buy WIF every 60 seconds, sell at 2x");
    expect(minute.refusals).toEqual([]);
    const c = complete(minute.draft);
    if (!c.ok) throw new Error("expected a complete draft");
    expect(StrategySchema.safeParse(c.strategy).success).toBe(true);
  });

  test("a schedule that makes more than 1,000 buys says how many, over the typed or the default period", () => {
    const want = "That makes 8,640 buys over 90 days. A run makes at most 1,000. Make the interval longer or the period shorter.";
    expect(parse("Buy WIF every 15 minutes for the last 90 days").questions).toEqual([want]);
    expect(parse("Buy WIF every 15 minutes").questions).toEqual([want]);
    expect(parse("Buy WIF every 15 minutes since launch").questions).toEqual([]);
  });

  test("an indicator, a candle pattern and a price in SOL are refused for what they are, and each says a script can do it", () => {
    const [indicator] = parse("Buy WIF when it touches VWAP").refusals;
    const [candle] = parse("Buy JUP on a bullish engulfing").refusals;
    const [inSol] = parse("Buy WIF at 1 sol").refusals;
    expect(indicator?.reason).toContain("uses an indicator");
    expect(candle?.reason).toContain("depends on a candle pattern");
    expect(inSol?.reason).toContain("Prices in SOL aren't supported yet. Name a USD price, or a script can do it.");
    for (const refusal of [indicator, candle]) expect(refusal?.reason).toContain("A script can");
  });
});

describe("no silent drops", () => {
  // Words the parser may read without producing a value: the filler, the connectors, and the verbs that open a clause.
  const READ_WITHOUT_A_VALUE = new Set([...FILLER, ...CONNECTORS, ...BUY_VERBS, ...SELL_VERBS, ...STOP_VERBS, ...TRAIL_VERBS, "hold"]);
  const covers = (ranges: readonly { readonly start: number; readonly end: number }[], t: Tok) => ranges.some((r) => r.start <= t.start && t.end <= r.end);
  // The words no span, refusal, unread range or filler covers, and every empty span: a span always covers typed words.
  const uncovered = (text: string): string[] => {
    const r = parse(text);
    const empty = r.spans.filter((sp) => sp.start >= sp.end).map((sp) => `empty span ${sp.path ?? ""} at ${sp.start}`);
    return tokenize(text)
      .filter((t) => !isPunct(t.lower) && t.lower !== "$" && !covers(r.unread, t) && !covers(r.spans, t) && !covers(r.refusals, t) && !READ_WITHOUT_A_VALUE.has(t.lower))
      .map((t) => t.text)
      .concat(empty);
  };

  test("every word of every table and sweep sentence is read into a value, refused, unread or filler, and no span is empty", () => {
    const texts = [...TABLE.map((row) => row.text).filter((text) => text !== ""), ...SWEEP];
    const drops = texts.map((text) => [text, uncovered(text)] as const).filter(([, words]) => words.length > 0);
    expect(drops).toEqual([]);
  });

  test("every word of every example and every completed suggestion", () => {
    const texts = [...EXAMPLES];
    for (const start of ["", "Buy WIF when", "Buy WIF", "Buy WIF at launch", "Buy WIF when it hits $0.12", "Buy WIF every", "Buy WIF at $0.12, sell after", "Sell", "Buy"]) {
      for (const s of suggest(start)) texts.push(start + s + (s.trimEnd().endsWith("$") ? "0.12" : ""));
    }
    const drops = texts.map((text) => [text, uncovered(text)] as const).filter(([, words]) => words.length > 0);
    expect(drops).toEqual([]);
  });
});
