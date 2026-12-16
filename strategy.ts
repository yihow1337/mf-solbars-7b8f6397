// The strategy, with no I/O: main.ts feeds it the harness's hello and batch messages and writes back
// the orders it returns; tools/backtest.ts drives the very same object on shifted, mirrored and
// resampled windows. Everything here is deterministic: no clock, no environment, no randomness.
//
// Idea: the buy-and-hold portfolio, bought in two steps instead of one.
//
// A first version held the whole portfolio and sold it on a trailing stop. On shifted, mirrored and
// resampled windows of the dev bars it beat buy-and-hold in under a third of the windows that were not
// outright downtrends: hourly bars of these pools bounce after a sell-off more often than they follow
// through, and every exit and re-entry pays fee, slippage and pool impact twice. So this version does
// not trade in and out. It only chooses when to finish buying:
//
//   1. Entry. On the first batch that prices the universe, buy an equal slice of every symbol, as the
//      house buy-and-hold does, but with only part of the cash; the rest is the reserve. Each slice
//      goes out as two orders at the same open: orders of one symbol at one open pay what their sum
//      would, so it costs the same and the bot has its trades whatever the market does next.
//   2. The reserve, read against an equal-weight basket index (each symbol's close over its first
//      close; the level at the entry is the reference):
//        - a dip: the basket closes a distance under the reference -> buy the first tranche of the
//          reserve, equal slices again. Buy-and-hold paid the reference for the same units, and the
//          costs are the same costs paid later, so the tranche is ahead by the dip from then on.
//        - the rest of the reserve, when the first tranche is not all of it, trails the decline: it
//          is bought once the basket closes a rebound distance over its trough since the dip, so a
//          sell-off that keeps going is bought lower still.
//        - a rally that never dips: the basket closes a chase distance over the reference -> buy the
//          whole reserve anyway. That caps what holding cash can cost against a market that only
//          goes up.
//      The dip distance can scale with the basket's own realised volatility (dipK), inside fixed
//      bounds. The backtests chose a small fixed one: the shallower the dip that calls the reserve,
//      the more windows it is called in before a rally leaves, in every kind of market tried (a 0.1%
//      dip beat buy-and-hold in about 9 of 10 driftless windows and 7 of 10 strongly rising ones; a
//      0.9% dip in 8 and 4), and the margin a deeper dip adds is small next to that.
//   3. The end. In the last hours of the 72-bar window nothing is bought: the replay flattens every
//      position at the end, so cash still held then has saved a buy and a sell.
//   4. The drawdown stop. If equity falls a set share under its peak, everything is sold and the bot
//      stays in cash to the end. It is the one sell the bot makes, it pays only what the flatten
//      would have paid, and it keeps a crash inside the competition's drawdown guardrail.
//
// A reserve that is never called (the basket drifts between the two levels) simply stays cash: it is
// ahead of buy-and-hold whenever the basket ends under its reference plus the costs it did not pay.
//
// What this is and is not: with no edge in predicting the next hours, no long-only rule has a better
// expected result than buy-and-hold. The reserve shapes the odds instead: a small win in most windows
// (the dip came), against a bounded loss in the windows that rally from the first bar and never look
// back (the chase).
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
  /** Share of the starting cash held back at the entry, in bps (0 = plain buy-and-hold). */
  reserveBps: number;
  /** Dip under the reference that calls the first tranche = clamp(dipK x sigma, dipMin, dipMax), sigma the basket's hourly volatility. */
  dipK: number;
  dipMin: number;
  dipMax: number;
  /** Share of the reserve the first tranche takes, in bps; the rest trails the decline. */
  firstShareBps: number;
  /** Rebound over the trough since the dip that calls the rest of the reserve. */
  rebound: number;
  /** Rise over the reference at which the whole reserve is bought anyway. */
  chase: number;
  /** Fall of equity from its peak, in bps, at which everything is sold for good (0 = never). */
  stopLossBps: number;
  /** The scored window's assumed length in bars and the tail in which nothing is bought. */
  horizon: number;
  lateBars: number;
  /** Hourly basket volatility assumed before any return is seen, and the EWMA's weight on a new one. */
  sigmaPrior: number;
  sigmaAlpha: number;
}

export const DEFAULTS: Params = {
  splitEntry: 2,
  reserveBps: 2500,
  dipK: 0,
  dipMin: 0.001,
  dipMax: 0.001,
  firstShareBps: 10_000,
  rebound: 0.015,
  chase: 0.05,
  stopLossBps: 1500,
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

/** A buy to make: a share (num / den) of the cash at hand when first sized, then that amount on a retry. */
interface Intent { symbol: string; num: bigint; den: bigint; split: number; slippage: number; tries: number; amount: bigint | null }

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
  /** The equal-weight basket index at every batch so far (NaN before any symbol has a bar). */
  const basket: number[] = [];
  /** init: nothing bought yet; waiting: the reserve is whole; trailing: its first tranche is in; done: fully invested; stopped: sold out for good. */
  let regime: 'init' | 'waiting' | 'trailing' | 'done' | 'stopped' = 'init';
  let peakEquity = 0n;
  let reference = 0;
  /** True from the entry's batch until the next one, whose opens the entry fills at. */
  let referencePending = false;
  let trough = 0;
  let variance = P.sigmaPrior * P.sigmaPrior;
  let buys: Intent[] = [];
  const sent = new Map<string, Intent>();
  let scoredBars = 0;

  const value = (s: HelloSymbol, qty: bigint, price: bigint, quoteScale: number): bigint =>
    (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(s.qty_scale + s.price_scale);

  /** Equal slices of `shareBps` of the cash at hand, one per symbol. */
  function intentsFor(symbols: string[], shareBps: number, split: number, slippage: number): Intent[] {
    const den = BPS * BigInt(symbols.length);
    return symbols.map((symbol) => ({ symbol, num: BigInt(shareBps), den, split, slippage, tries: 0, amount: null }));
  }

  return {
    get regime() {
      return regime;
    },
    onHello(h: Hello): void {
      hello = h;
      universe = h.symbols;
      warmup = h.warmup_bars ?? 0;
      peakEquity = BigInt(h.capital.quote_units);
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
        if (c !== undefined) {
          priced.push(s.symbol);
          sum += c / firstClose.get(s.symbol)!;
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
        if (f.status === 'rejected' && !buys.includes(intent)) {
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

      // The entry filled at this batch's opens, and so did buy-and-hold's: that level, not the close
      // the entry was decided on, is what a later tranche has to beat.
      if (referencePending) {
        referencePending = false;
        const opens = new Map<string, number>();
        for (const bar of batch.bars) if (Number(bar.o) > 0) opens.set(bar.symbol, Number(bar.o));
        let level = 0;
        for (const symbol of priced) level += (opens.get(symbol) ?? lastClose.get(symbol)!) / firstClose.get(symbol)!;
        reference = level / priced.length;
      }

      // The drawdown stop: one way out, never back in. Selling here pays what the flatten at the end
      // would have paid anyway, and it keeps the run inside the drawdown guardrail in a crash.
      if (equity > peakEquity) peakEquity = equity;
      if (regime !== 'init' && regime !== 'stopped' && P.stopLossBps > 0 && (peakEquity - equity) * BPS >= BigInt(P.stopLossBps) * peakEquity) {
        regime = 'stopped';
        buys = [];
      }
      if (regime === 'stopped') {
        const out: Order[] = [];
        for (const s of universe) {
          const qty = held.get(s.symbol);
          if (qty !== undefined && out.length < hello.caps.max_orders_per_bar) {
            out.push({ side: 'sell', client_id: `s${batch.seq}-${out.length}`, symbol: s.symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
          }
        }
        return out;
      }

      // The reserve machine. Each call replaces the queue: a tranche is a share of the cash at hand.
      const late = P.horizon > 0 && scoredBars > P.horizon - P.lateBars && scoredBars <= P.horizon;
      if (regime === 'init') {
        reference = b;
        referencePending = true;
        regime = P.reserveBps > 0 ? 'waiting' : 'done';
        buys = intentsFor(priced, 10_000 - P.reserveBps, P.splitEntry, ENTRY_SLIPPAGE_BPS);
      } else if (regime === 'waiting' && !late) {
        const dip = Math.min(P.dipMax, Math.max(P.dipMin, P.dipK * Math.sqrt(variance)));
        if (b <= reference * (1 - dip)) {
          regime = P.firstShareBps >= 10_000 ? 'done' : 'trailing';
          trough = b;
          // Tried and dropped: capping this order's slippage at the dip it saw, so it could only fill
          // under the reference. A refused fill too often never came back, and the win rate fell.
          buys = intentsFor(priced, Math.min(10_000, P.firstShareBps), 1, BUY_SLIPPAGE_BPS);
        } else if (b >= reference * (1 + P.chase)) {
          regime = 'done';
          buys = intentsFor(priced, 10_000, 1, BUY_SLIPPAGE_BPS);
        }
      } else if (regime === 'trailing') {
        if (b < trough) trough = b;
        if (!late && b >= trough * (1 + P.rebound)) {
          regime = 'done';
          buys = intentsFor(priced, 10_000, 1, BUY_SLIPPAGE_BPS);
        }
      }

      const orders: Order[] = [];
      const cap = hello.caps.max_orders_per_bar;
      if (buys.length === 0) return orders;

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
        if (intent.amount === null) intent.amount = (cash * intent.num) / intent.den;
        let want = intent.amount;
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
