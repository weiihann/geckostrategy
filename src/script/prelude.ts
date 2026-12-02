import type { Bar, Bars, BuyOptions, Level, Line, OrderOptions, Position, SellOptions, Source, Ta, Toolkit } from "./toolkit";

/**
 * The toolkit's runtime inside the sandbox. Its source text is injected as it is, so the body may reference nothing
 * outside itself; the type imports above are erased.
 *
 * Look-ahead is impossible by construction: the host hands bars in through `__push` only once they have closed, and
 * no other data enters. Indicators are computed here, incrementally, from those bars alone.
 *
 * Installs `__push(barsJson, daysJson)`, which appends closed bars and closed UTC days as
 * `[time, open, high, low, close, volume]` rows, and `__step(now, positionJson, positions, event)`, which calls the
 * script's `__onBar` at a bar's open or its `__onFill` after a fill, and returns its orders as JSON.
 */
export function installRuntime(g: Record<string, unknown>, maxOrders: number, supply: number | null): void {
  const MAX_INDICATORS = 64;
  const MAX_PERIOD = 10_000;
  const bars: Bar[] = [];
  const days: Bar[] = [];
  const cols: Record<Source, number[]> = { open: [], high: [], low: [], close: [], volume: [] };

  interface Indicator {
    readonly line: Line;
    update(i: number): void;
  }
  const indicators = new Map<string, Indicator>();

  const lineOf = (values: readonly number[]): Line => ({
    get value() {
      const v = values[values.length - 1];
      return v === undefined ? Number.NaN : v;
    },
    at(barsAgo: number) {
      const v = values[values.length - 1 - barsAgo];
      return v === undefined ? Number.NaN : v;
    },
  });

  const checkPeriod = (period: number): void => {
    if (!Number.isInteger(period) || period < 1 || period > MAX_PERIOD) throw new RangeError(`A period is a whole number of bars from 1 to ${MAX_PERIOD}, not ${period}.`);
  };
  const checkSource = (source: string): void => {
    if (!(source in cols)) throw new RangeError(`No price source named ${source}.`);
  };

  /** Builds an indicator once, catches it up on the bars so far, and keeps it current from then on. */
  function indicator(key: string, make: (values: number[]) => (i: number) => void): Line {
    const found = indicators.get(key);
    if (found !== undefined) return found.line;
    if (indicators.size >= MAX_INDICATORS) throw new RangeError(`A script uses at most ${MAX_INDICATORS} indicators.`);
    const values: number[] = [];
    const update = make(values);
    for (let i = 0; i < bars.length; i++) update(i);
    const made = { line: lineOf(values), update };
    indicators.set(key, made);
    return made.line;
  }

  const sma = (period: number, source: Source): Line =>
    indicator(`sma:${period}:${source}`, (values) => {
      const xs = cols[source];
      let sum = 0;
      return (i) => {
        sum += xs[i]!;
        if (i >= period) sum -= xs[i - period]!;
        values.push(i >= period - 1 ? sum / period : Number.NaN);
      };
    });

  const ema = (period: number, source: Source): Line =>
    indicator(`ema:${period}:${source}`, (values) => {
      const xs = cols[source];
      const alpha = 2 / (period + 1);
      let seed = 0;
      let prev = Number.NaN;
      return (i) => {
        const x = xs[i]!;
        if (i < period) {
          seed += x;
          prev = i === period - 1 ? seed / period : Number.NaN;
        } else {
          prev = alpha * x + (1 - alpha) * prev;
        }
        values.push(prev);
      };
    });

  const rsi = (period: number, source: Source): Line =>
    indicator(`rsi:${period}:${source}`, (values) => {
      const xs = cols[source];
      let gain = 0;
      let loss = 0;
      return (i) => {
        if (i === 0) {
          values.push(Number.NaN);
          return;
        }
        const change = xs[i]! - xs[i - 1]!;
        const up = Math.max(change, 0);
        const down = Math.max(-change, 0);
        if (i <= period) {
          gain += up / period;
          loss += down / period;
        } else {
          gain = (gain * (period - 1) + up) / period;
          loss = (loss * (period - 1) + down) / period;
        }
        values.push(i < period ? Number.NaN : loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
      };
    });

  const atr = (period: number): Line =>
    indicator(`atr:${period}`, (values) => {
      let avg = 0;
      return (i) => {
        const high = cols.high[i]!;
        const low = cols.low[i]!;
        const prevClose = i === 0 ? undefined : cols.close[i - 1];
        const tr = prevClose === undefined ? high - low : Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
        if (i < period) {
          avg += tr / period;
          values.push(i === period - 1 ? avg : Number.NaN);
        } else {
          avg = (avg * (period - 1) + tr) / period;
          values.push(avg);
        }
      };
    });

  const extreme = (period: number, source: Source, highest: boolean): Line =>
    indicator(`${highest ? "highest" : "lowest"}:${period}:${source}`, (values) => {
      const xs = cols[source];
      // Indexes of a monotonic window, best first, so each bar costs O(1) on average.
      const window: number[] = [];
      let head = 0;
      return (i) => {
        const x = xs[i]!;
        while (window.length > head && (highest ? xs[window[window.length - 1]!]! <= x : xs[window[window.length - 1]!]! >= x)) window.pop();
        window.push(i);
        if (window[head]! <= i - period) head++;
        values.push(i < period - 1 ? Number.NaN : xs[window[head]!]!);
      };
    });

  const valueAt = (x: Line | number, barsAgo: number): number => (typeof x === "number" ? x : x.at(barsAgo));

  const ta: Ta = Object.freeze({
    sma(period: number, source: Source = "close") {
      checkPeriod(period);
      checkSource(source);
      return sma(period, source);
    },
    ema(period: number, source: Source = "close") {
      checkPeriod(period);
      checkSource(source);
      return ema(period, source);
    },
    rsi(period = 14, source: Source = "close") {
      checkPeriod(period);
      checkSource(source);
      return rsi(period, source);
    },
    atr(period = 14) {
      checkPeriod(period);
      return atr(period);
    },
    highest(period: number, source: Source = "high") {
      checkPeriod(period);
      checkSource(source);
      return extreme(period, source, true);
    },
    lowest(period: number, source: Source = "low") {
      checkPeriod(period);
      checkSource(source);
      return extreme(period, source, false);
    },
    crossover(a: Line | number, b: Line | number) {
      return valueAt(a, 0) > valueAt(b, 0) && valueAt(a, 1) <= valueAt(b, 1);
    },
    crossunder(a: Line | number, b: Line | number) {
      return valueAt(a, 0) < valueAt(b, 0) && valueAt(a, 1) >= valueAt(b, 1);
    },
  });

  const seriesOf = (list: Bar[]): Bars =>
    Object.freeze({
      get length() {
        return list.length;
      },
      at(barsAgo: number) {
        return list[list.length - 1 - barsAgo];
      },
    });
  const history = seriesOf(bars);
  const daily = seriesOf(days);

  const rowsOf = (json: string): Bar[] => {
    const rows: unknown = JSON.parse(json);
    if (!Array.isArray(rows)) throw new TypeError("bars must be an array");
    return rows.map((row: unknown) => {
      if (!Array.isArray(row)) throw new TypeError("a bar must be an array");
      const [time, open, high, low, close, volume] = row;
      return Object.freeze({ time, open, high, low, close, volume });
    });
  };

  g.__push = (barsJson: string, daysJson: string): void => {
    for (const bar of rowsOf(barsJson)) {
      bars.push(bar);
      cols.open.push(bar.open);
      cols.high.push(bar.high);
      cols.low.push(bar.low);
      cols.close.push(bar.close);
      cols.volume.push(bar.volume);
      for (const ind of indicators.values()) ind.update(bars.length - 1);
    }
    days.push(...rowsOf(daysJson));
  };

  const copyLevel = (price: Level): Level => (typeof price === "number" ? price : { fromEntry: price.fromEntry });

  g.__step = (now: number, positionJson: string, positions: number, event: "bar" | "fill"): string => {
    const handler = event === "bar" ? g.__onBar : g.__onFill;
    if (typeof handler !== "function") throw new TypeError("The script must export a default function onBar(t).");
    // The host writes this JSON from its own state, so it is the toolkit's Position as it is.
    const position: Position | null = JSON.parse(positionJson);
    if (position !== null) {
      Object.freeze(position.filled);
      Object.freeze(position);
    }
    const orders: Record<string, unknown>[] = [];
    let open = true;
    const place = (order: Record<string, unknown>, options: BuyOptions | undefined): void => {
      if (!open) throw new Error("Orders can be placed only while the script's call runs.");
      if (orders.length >= maxOrders) throw new RangeError(`A script places at most ${maxOrders} orders per call.`);
      if (options?.tag !== undefined) order.tag = String(options.tag);
      if (options?.usd !== undefined) order.usd = options.usd;
      orders.push(order);
    };
    const t: Toolkit = Object.freeze({
      now,
      bar: bars[bars.length - 1],
      bars: history,
      daily,
      position,
      positions,
      supply,
      ta,
      buy: (options?: BuyOptions) => place({ type: "buy" }, options),
      sell: (options?: SellOptions) => place({ type: "sell", portion: options?.portion ?? "rest" }, options),
      buyLimit: (price: Level, options?: BuyOptions) => place({ type: "buy_limit", price: copyLevel(price) }, options),
      buyStop: (price: Level, options?: BuyOptions) => place({ type: "buy_stop", price: copyLevel(price) }, options),
      buyDip: (pct: number, high: number, options?: BuyOptions) => place({ type: "buy_dip", pct, high }, options),
      sellLimit: (price: Level, options?: SellOptions) => place({ type: "sell_limit", price: copyLevel(price), portion: options?.portion ?? "rest" }, options),
      sellStop: (price: Level, options?: OrderOptions) => place({ type: "sell_stop", price: copyLevel(price) }, options),
      trailingStop: (pct: number, options?: OrderOptions) => place({ type: "trailing_stop", pct }, options),
    });
    try {
      handler(t);
    } finally {
      open = false;
    }
    return JSON.stringify(orders);
  };
}
