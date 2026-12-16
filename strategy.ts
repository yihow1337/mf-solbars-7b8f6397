// The strategy, with no I/O: main.ts feeds it the harness's hello and batch messages and writes back
// the orders it returns; tools/backtest.ts drives the very same object on shifted, mirrored and
// resampled windows. Everything here is deterministic: no clock, no environment, no randomness.
//
// Idea: hold the buy-and-hold portfolio, but step aside while the basket is falling.
//
//   1. Entry. On the first batch that prices the universe, buy an equal slice of every symbol, as the
//      house buy-and-hold does, so a market that only rallies is tracked from the first open. Each
//      slice goes out as two orders at the same open: orders of one symbol at one open pay what their
//      sum would, so it costs the same and the bot has its trades whatever the market does next.
//   2. Regime, read from an equal-weight basket index (each symbol's close over its first close):
//        risk-on  -> risk-off when the basket closes a stop distance under its peak since (re)entry;
//                    every position is sold at the next open.
//        risk-off -> risk-on  when the basket closes a rebound distance over its trough since the
//                    exit; the portfolio is bought back at the next open.
//      The stop distance scales with the basket's own realised volatility, inside fixed bounds, so a
//      quiet tape is not stopped by noise and a wild one is not held too long.
//   3. Cost control. A round trip costs about 0.4% of what it moves (fee, slippage, pool impact), so
//      the number of exits is capped, and no re-entry is made in the last hours of the 72-bar window
//      (the replay flattens everything at the end, so a late re-entry only pays costs).
//
// Orders are sized in exact integers (bigint) from the account the batch carries; the indicators run
// in float64 on + - * / and Math.sqrt alone, which are correctly rounded, so two runs on the same bars
// give the same replies byte for byte.

export interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
export interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
export interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
export interface Fill {
  client_id: string; symbol: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; reason: string | null;
  decided_bar: number; fill_bar: number; price: string; qty: string; notional_quote_units: string; fee_quote_units: string;
}
export interface Account { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string }
export interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
export type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

export interface Params {
  /** Orders each entry slice is cut into at the first open (same cost, more trades). */
  splitEntry: number;
  /** Stop distance under the basket's peak = clamp(volK x sigma x sqrt(24), stopMin, stopMax). */
  volK: number;
  stopMin: number;
  stopMax: number;
  /** Rebound over the trough that turns risk back on. */
  reentry: number;
  /** Full exits allowed in a run; after the last one the bot stays in cash. */
  maxExits: number;
  /** Names bought on a re-entry: the strongest topK by trailing return (0 = the whole universe). */
  topK: number;
  /** Bars the trailing return is measured over. */
  rsLookback: number;
  /** The scored window's assumed length in bars and the tail in which no re-entry is made. */
  horizon: number;
  lateBars: number;
  /** Hourly basket volatility assumed before any return is seen, and the EWMA's weight on a new one. */
  sigmaPrior: number;
  sigmaAlpha: number;
}

export const DEFAULTS: Params = {
  splitEntry: 2,
  volK: 1.0,
  stopMin: 0.02,
  stopMax: 0.04,
  reentry: 0.015,
  maxExits: 3,
  topK: 0,
  rsLookback: 24,
  horizon: 72,
  lateBars: 6,
  sigmaPrior: 0.006,
  sigmaAlpha: 0.08,
};

const BPS = 10_000n;
const ENTRY_SLIPPAGE_BPS = 10_000;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1_000;
const MAX_BUY_TRIES = 3;

interface Intent { symbol: string; num: bigint; den: bigint; split: number; slippage: number; tries: number }

export interface Strategy {
  onHello(hello: Hello): void;
  onBatch(batch: Batch): Order[];
  /** What the regime machine is doing, for diagnostics (stderr, backtests). */
  readonly regime: string;
}

export function createStrategy(overrides: Partial<Params> = {}): Strategy {
  const P: Params = { ...DEFAULTS, ...overrides };
  let hello: Hello | null = null;
  let universe: HelloSymbol[] = [];
  let warmup = 0;
  const firstClose = new Map<string, number>();
  const lastClose = new Map<string, number>();
  const lastCloseUnits = new Map<string, bigint>();
  /** Each symbol's normalised close at every batch so far (NaN before its first bar). */
  const history = new Map<string, number[]>();
  const basket: number[] = [];
  let regime: 'init' | 'on' | 'off' = 'init';
  let peak = 0;
  let trough = 0;
  let exits = 0;
  let variance = P.sigmaPrior * P.sigmaPrior;
  let buys: Intent[] = [];
  const sells = new Set<string>();
  const sent = new Map<string, Intent>();
  let scoredBars = 0;

  const value = (s: HelloSymbol, qty: bigint, price: bigint, quoteScale: number): bigint =>
    (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(s.qty_scale + s.price_scale);

  /** The symbols to hold after a re-entry: all priced ones, or the strongest topK by trailing return. */
  function pick(priced: string[]): string[] {
    if (P.topK <= 0 || P.topK >= priced.length) return priced;
    const at = basket.length - 1;
    const from = Math.max(0, at - P.rsLookback);
    const ranked = priced.map((symbol) => {
      const h = history.get(symbol)!;
      const then = h[from]!;
      const now = h[at]!;
      return { symbol, r: then > 0 && now > 0 ? now / then : 0 };
    });
    ranked.sort((a, b) => (a.r > b.r ? -1 : a.r < b.r ? 1 : a.symbol < b.symbol ? -1 : 1));
    return ranked.slice(0, P.topK).map((x) => x.symbol).sort();
  }

  function intentsFor(symbols: string[], split: number, slippage: number): Intent[] {
    const n = BigInt(symbols.length);
    return symbols.map((symbol) => ({ symbol, num: 1n, den: n, split, slippage, tries: 0 }));
  }

  return {
    get regime() {
      return regime;
    },
    onHello(h: Hello): void {
      hello = h;
      universe = h.symbols;
      warmup = h.warmup_bars ?? 0;
      for (const s of universe) history.set(s.symbol, []);
    },
    onBatch(batch: Batch): Order[] {
      if (hello === null) return [];
      const quoteScale = hello.capital.quote_scale;
      for (const bar of batch.bars) {
        const c = Number(bar.c);
        if (!(c > 0)) continue;
        if (!firstClose.has(bar.symbol)) firstClose.set(bar.symbol, c);
        lastClose.set(bar.symbol, c);
        lastCloseUnits.set(bar.symbol, BigInt(bar.c));
      }
      const priced: string[] = [];
      let sum = 0;
      for (const s of universe) {
        const c = lastClose.get(s.symbol);
        const norm = c === undefined ? NaN : c / firstClose.get(s.symbol)!;
        history.get(s.symbol)!.push(norm);
        if (c !== undefined) {
          priced.push(s.symbol);
          sum += norm;
        }
      }
      if (priced.length === 0) {
        basket.push(NaN);
        return [];
      }
      const b = sum / priced.length;
      const prev = basket.length > 0 ? basket[basket.length - 1]! : NaN;
      basket.push(b);
      if (prev > 0) {
        const r = b / prev - 1;
        variance = (1 - P.sigmaAlpha) * variance + P.sigmaAlpha * r * r;
      }

      // What became of the buys sent on the batch before: a filled one is done, a refused one is retried.
      for (const f of batch.fills) {
        const intent = sent.get(f.client_id);
        if (intent === undefined) continue;
        sent.delete(f.client_id);
        if (f.status === 'rejected' && regime === 'on' && !buys.includes(intent)) {
          intent.tries++;
          if (intent.tries < MAX_BUY_TRIES) buys.push(intent);
        }
      }
      sent.clear();

      if (batch.seq < warmup) return [];
      scoredBars++;

      const cash = BigInt(batch.account.cash_quote_units);
      const equity = BigInt(batch.account.equity_quote_units);
      const held = new Map<string, bigint>();
      for (const p of batch.account.positions) if (BigInt(p.qty) > 0n) held.set(p.symbol, BigInt(p.qty));

      // The regime machine.
      if (regime === 'init') {
        regime = 'on';
        peak = b;
        buys = intentsFor(priced, P.splitEntry, ENTRY_SLIPPAGE_BPS);
      } else if (regime === 'on') {
        if (b > peak) peak = b;
        const sigma = Math.sqrt(variance);
        const stop = Math.min(P.stopMax, Math.max(P.stopMin, P.volK * sigma * Math.sqrt(24)));
        if (exits < P.maxExits && b <= peak * (1 - stop)) {
          regime = 'off';
          exits++;
          trough = b;
          buys = [];
          for (const symbol of held.keys()) sells.add(symbol);
        }
      } else {
        if (b < trough) trough = b;
        const late = P.horizon > 0 && scoredBars > P.horizon - P.lateBars && scoredBars <= P.horizon;
        if (!late && exits < P.maxExits + 1 && b >= trough * (1 + P.reentry)) {
          regime = 'on';
          peak = b;
          sells.clear();
          buys = intentsFor(pick(priced), 1, BUY_SLIPPAGE_BPS);
        }
      }

      const orders: Order[] = [];
      const cap = hello.caps.max_orders_per_bar;
      // Sells first: a sell's proceeds land at the next open and never fund a buy of the same reply.
      for (const s of universe) {
        if (!sells.has(s.symbol)) continue;
        const qty = held.get(s.symbol);
        if (qty === undefined) {
          sells.delete(s.symbol);
          continue;
        }
        if (orders.length < cap) orders.push({ side: 'sell', client_id: `s${batch.seq}-${orders.length}`, symbol: s.symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
      if (orders.length > 0 || buys.length === 0) return orders;

      const minNotional = BigInt(hello.fees.min_notional_quote_units);
      const weightCap = (BigInt(hello.caps.max_weight_bps) * equity) / BPS;
      let cashLeft = cash;
      const queue = buys;
      buys = [];
      for (const intent of queue) {
        const s = universe.find((u) => u.symbol === intent.symbol)!;
        const price = lastCloseUnits.get(intent.symbol);
        if (price === undefined) continue;
        const have = value(s, held.get(intent.symbol) ?? 0n, price, quoteScale);
        // The slice is a share of the cash at hand, as buy-and-hold's is, under the weight cap.
        let want = (cash * intent.num) / intent.den;
        if (have + want > weightCap) want = weightCap - have;
        if (want > cashLeft) want = cashLeft;
        const pieces = Math.max(1, Math.min(intent.split, cap - orders.length));
        if (want <= 0n || want / BigInt(pieces) < minNotional || orders.length >= cap) continue;
        let left = want;
        for (let i = 0; i < pieces; i++) {
          const part = i === pieces - 1 ? left : want / BigInt(pieces);
          left -= part;
          const client_id = `b${batch.seq}-${orders.length}`;
          orders.push({ side: 'buy', client_id, symbol: intent.symbol, notional_quote_units: part.toString(), max_slippage_bps: intent.slippage });
          if (i === 0) sent.set(client_id, intent);
        }
        cashLeft -= want;
      }
      return orders;
    },
  };
}
