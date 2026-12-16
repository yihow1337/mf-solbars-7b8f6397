// Research tool, not part of what the entry runs: replays strategy.ts on many 72-bar windows made
// from the kit's dev bars and compares each run with buy-and-hold on the same window.
//
//   node tools/backtest.ts <kit dir> [paths per synthetic set]
//
// Windows: (a) real, every 72-bar slice of the dev window, 8 bars apart; (b) mirrored, the same slices
// with every log return negated (a rising market with the dev window's own texture); (c) resampled,
// 72 bars stitched from blocks of the dev window's joint returns (all symbols together, so their
// correlation survives), each block's sign flipped by a coin so there is no built-in drift; (d) the
// same with a steady drift added, up or down; (e) the same at half and at twice the volatility, and
// with shorter and longer blocks. A fourth argument `trace` prints the mirrored slices bar by bar
// instead. Each table row is one parameter set against buy-and-hold on the same windows: the share of
// windows it beat it in, then the median, mean, 10th percentile, worst and best margin in USDC, the
// median net PnL, the worst max drawdown and the fewest / mean trades.
// The fill model follows sim/bars/engine.ts: next open,
// fee, slippage, constant-product impact against the bar's depth, decision-time cash and weight
// checks, a flatten at the last close. Prices are integers as in the replay; the impact factor runs in
// float64, which is ample for comparing variants. The generator is seeded: the same paths every run.

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { createStrategy, type Batch, type Fill, type Hello, type HelloSymbol, type Order, type Params } from '../strategy.ts';

interface Row { t: number; o: number; c: number; od: number[]; cd: number[] }
interface Series { symbols: HelloSymbol[]; rows: Map<string, Row[]>; bars: number }
interface Bot { onHello(h: Hello): void; onBatch(b: Batch): Order[] }
interface Result { pnl: number; dd: number; trades: number }

const CAPITAL = 10_000_000_000n;
const FEE_BPS = 10n;
const SLIP_BPS = 5n;
const WEIGHT_BPS = 2500n;
const MIN_NOTIONAL = 1_000_000n;
const QUOTE_SCALE = 6;

function load(kit: string): Series {
  const manifest = JSON.parse(readFileSync(join(kit, 'dataset', 'manifest.json'), 'utf8'));
  const symbols: HelloSymbol[] = [];
  const rows = new Map<string, Row[]>();
  let bars = 0;
  for (const s of manifest.symbols) {
    symbols.push({ symbol: s.symbol, mint: s.mint, price_scale: s.price_scale, qty_scale: s.qty_scale });
    const text = gunzipSync(readFileSync(join(kit, 'dataset', s.file))).toString('utf8');
    const list = text.split('\n').filter((l) => l !== '').map((l) => {
      const b = JSON.parse(l);
      return { t: b.t, o: Number(b.o), c: Number(b.c), od: b.o_depth.map(Number), cd: b.c_depth.map(Number) };
    });
    rows.set(s.symbol, list);
    bars = bars === 0 ? list.length : Math.min(bars, list.length);
  }
  return { symbols, rows, bars };
}

const slice = (d: Series, start: number, len: number): Series => {
  const rows = new Map<string, Row[]>();
  for (const [k, v] of d.rows) rows.set(k, v.slice(start, start + len));
  return { symbols: d.symbols, rows, bars: len };
};

/** Every log return negated: p'_t = p_0^2 / p_t. */
const mirror = (d: Series): Series => {
  const rows = new Map<string, Row[]>();
  for (const [k, v] of d.rows) {
    const p0 = v[0]!.o;
    rows.set(k, v.map((r) => ({ ...r, o: Math.round((p0 * p0) / r.o), c: Math.round((p0 * p0) / r.c) })));
  }
  return { symbols: d.symbols, rows, bars: d.bars };
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `len` bars stitched from blocks of the source's joint returns; a block's sign flips on a coin when `flip`; `drift` is added per bar (log); every return is multiplied by `vol`. */
function resample(d: Series, len: number, block: number, rnd: () => number, flip: boolean, drift: number, vol = 1): Series {
  const rows = new Map<string, Row[]>();
  for (const s of d.symbols) rows.set(s.symbol, []);
  const prevClose = new Map<string, number>();
  for (const s of d.symbols) prevClose.set(s.symbol, d.rows.get(s.symbol)![0]!.o);
  let made = 0;
  while (made < len) {
    const start = 1 + Math.floor(rnd() * (d.bars - block - 1));
    const sign = flip && rnd() < 0.5 ? -1 : 1;
    for (let j = 0; j < block && made < len; j++, made++) {
      for (const s of d.symbols) {
        const src = d.rows.get(s.symbol)!;
        const cur = src[start + j]!;
        const gap = vol * Math.log(cur.o / src[start + j - 1]!.c);
        const body = vol * Math.log(cur.c / cur.o);
        const o = prevClose.get(s.symbol)! * Math.exp(sign * gap);
        const c = o * Math.exp(sign * body + drift);
        rows.get(s.symbol)!.push({ t: 3_600_000 * (made + 1), o: Math.round(o), c: Math.round(c), od: cur.od, cd: cur.cd });
        prevClose.set(s.symbol, c);
      }
    }
  }
  return { symbols: d.symbols, rows, bars: len };
}

/** One run of a bot on a window, with the replay's fill model. */
function simulate(bot: Bot, d: Series): Result {
  const hello: Hello = {
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1', symbols: d.symbols,
    capital: { quote: 'USDC', quote_scale: QUOTE_SCALE, quote_units: CAPITAL.toString() }, bar_interval: '1h',
    first_close_ms: d.rows.get(d.symbols[0]!.symbol)![0]!.t,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: Number(WEIGHT_BPS), shorts: false, leverage: false },
    fees: { fee_bps: Number(FEE_BPS), slippage_bps: Number(SLIP_BPS), min_notional_quote_units: MIN_NOTIONAL.toString() }, latency_bars: 1,
  };
  bot.onHello(hello);
  const spec = new Map(d.symbols.map((s) => [s.symbol, s]));
  const den = (s: HelloSymbol) => 10n ** BigInt(s.qty_scale + s.price_scale);
  const val = (s: HelloSymbol, qty: bigint, price: bigint) => (qty * price * 10n ** BigInt(QUOTE_SCALE)) / den(s);
  let cash = CAPITAL;
  const pos = new Map<string, { qty: bigint; cost: bigint }>();
  let pending: { order: Order; reject: string | null; close: bigint }[] = [];
  let trades = 0;
  let peakEq = Number(CAPITAL);
  let dd = 0;
  const mark = (eq: bigint) => {
    const e = Number(eq);
    if (e > peakEq) peakEq = e;
    dd = Math.max(dd, (peakEq - e) / peakEq);
  };
  const depthOf = (hops: number[]) => 1 / hops.reduce((a, x) => a + 1 / x, 0);

  for (let k = 0; k < d.bars; k++) {
    const fills: Fill[] = [];
    const poolY = new Map<string, number>();
    for (const p of pending) {
      const o = p.order;
      const s = spec.get(o.symbol)!;
      const bar = d.rows.get(o.symbol)![k]!;
      const base = { client_id: o.client_id, symbol: o.symbol, side: o.side, decided_bar: k - 1, fill_bar: k };
      const refuse = (reason: string) => fills.push({ ...base, status: 'rejected', reason, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
      if (p.reject !== null) {
        refuse(p.reject);
        continue;
      }
      const D = depthOf(bar.od);
      const y = poolY.get(o.symbol) ?? D;
      const open = BigInt(bar.o);
      if (o.side === 'buy') {
        const notional = BigInt(o.notional_quote_units);
        const spend = (notional * (10_000n - FEE_BPS)) / 10_000n;
        const factor = (y * (y + Number(spend))) / (D * D);
        const price = BigInt(Math.floor(Number((open * (10_000n + SLIP_BPS)) / 10_000n) * factor));
        if (price * 10_000n > p.close * BigInt(10_000 + o.max_slippage_bps)) {
          refuse('max_slippage');
          continue;
        }
        const qty = (spend * den(s)) / (price * 10n ** BigInt(QUOTE_SCALE));
        poolY.set(o.symbol, y + Number(spend));
        cash -= notional;
        const cur = pos.get(o.symbol) ?? { qty: 0n, cost: 0n };
        pos.set(o.symbol, { qty: cur.qty + qty, cost: cur.cost + notional });
        trades++;
        fills.push({ ...base, status: 'filled', reason: null, price: price.toString(), qty: qty.toString(), notional_quote_units: notional.toString(), fee_quote_units: (notional - spend).toString() });
      } else {
        const qty = BigInt(o.qty);
        const v = Number(val(s, qty, open));
        const factor = (D * D + v * y) / (y * y);
        const price = BigInt(Math.max(1, Math.floor(Number((open * (10_000n - SLIP_BPS)) / 10_000n) / factor)));
        if (price * 10_000n < p.close * BigInt(10_000 - o.max_slippage_bps)) {
          refuse('max_slippage');
          continue;
        }
        const gross = val(s, qty, price);
        const proceeds = (gross * (10_000n - FEE_BPS)) / 10_000n;
        poolY.set(o.symbol, (D * D * y) / (D * D + v * y));
        cash += proceeds;
        const cur = pos.get(o.symbol)!;
        if (cur.qty === qty) pos.delete(o.symbol);
        else pos.set(o.symbol, { qty: cur.qty - qty, cost: cur.cost });
        trades++;
        fills.push({ ...base, status: 'filled', reason: null, price: price.toString(), qty: qty.toString(), notional_quote_units: gross.toString(), fee_quote_units: (gross - proceeds).toString() });
      }
    }
    const closes = new Map<string, bigint>();
    for (const s of d.symbols) closes.set(s.symbol, BigInt(d.rows.get(s.symbol)![k]!.c));
    let equity = cash;
    for (const [symbol, p] of pos) equity += val(spec.get(symbol)!, p.qty, closes.get(symbol)!);
    mark(equity);
    const batch: Batch = {
      type: 'batch', seq: k, t: d.rows.get(d.symbols[0]!.symbol)![k]!.t,
      bars: d.symbols.map((s) => {
        const r = d.rows.get(s.symbol)![k]!;
        return { symbol: s.symbol, t: r.t, o: String(r.o), h: String(Math.max(r.o, r.c)), l: String(Math.min(r.o, r.c)), c: String(r.c), v: null, o_depth: r.od.map(String), c_depth: r.cd.map(String) };
      }),
      fills,
      account: { cash_quote_units: cash.toString(), positions: [...pos].map(([symbol, p]) => ({ symbol, qty: p.qty.toString(), cost_quote_units: p.cost.toString() })), equity_quote_units: equity.toString() },
    };
    const orders = bot.onBatch(batch);
    // Decision-time checks, in reply order.
    pending = [];
    let cashLeft = cash;
    const bought = new Map<string, bigint>();
    const sold = new Map<string, bigint>();
    for (const order of orders.slice(0, 16)) {
      const s = spec.get(order.symbol)!;
      const close = closes.get(order.symbol)!;
      let reject: string | null = null;
      if (k === d.bars - 1) reject = 'after_end';
      else if (order.side === 'buy') {
        const amount = BigInt(order.notional_quote_units);
        const heldValue = val(s, pos.get(order.symbol)?.qty ?? 0n, close);
        const b = bought.get(order.symbol) ?? 0n;
        if (amount < MIN_NOTIONAL) reject = 'below_min_notional';
        else if (amount > cashLeft) reject = 'insufficient_cash';
        else if ((heldValue + b + amount) * 10_000n > WEIGHT_BPS * equity) reject = 'max_weight';
        else {
          cashLeft -= amount;
          bought.set(order.symbol, b + amount);
        }
      } else {
        const qty = BigInt(order.qty);
        const available = (pos.get(order.symbol)?.qty ?? 0n) - (sold.get(order.symbol) ?? 0n);
        if (qty === 0n || qty > available) reject = 'insufficient_position';
        else sold.set(order.symbol, (sold.get(order.symbol) ?? 0n) + qty);
      }
      pending.push({ order, reject, close });
    }
  }
  // The flatten: every position sold at its last close against that close's depth.
  for (const [symbol, p] of pos) {
    const s = spec.get(symbol)!;
    const bar = d.rows.get(symbol)![d.bars - 1]!;
    const D = depthOf(bar.cd);
    const close = BigInt(bar.c);
    const v = Number(val(s, p.qty, close));
    const price = BigInt(Math.max(1, Math.floor(Number((close * (10_000n - SLIP_BPS)) / 10_000n) / (1 + v / D))));
    cash += (val(s, p.qty, price) * (10_000n - FEE_BPS)) / 10_000n;
  }
  mark(cash);
  return { pnl: Number(cash - CAPITAL) / 1e6, dd, trades };
}

/** The house buy-and-hold, as baselines/buy-and-hold/main.ts decides it. */
function buyAndHold(): Bot {
  let symbols: string[] = [];
  let decided = false;
  return {
    onHello(h) {
      symbols = h.symbols.map((s) => s.symbol);
    },
    onBatch(b) {
      if (decided) return [];
      decided = true;
      const slice = BigInt(b.account.cash_quote_units) / BigInt(symbols.length);
      return symbols.map((symbol, i) => ({ side: 'buy', client_id: `h${i}`, symbol, notional_quote_units: slice.toString(), max_slippage_bps: 10_000 }));
    },
  };
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))]!;
const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;

function report(name: string, windows: Series[], variants: [string, Partial<Params>][]): void {
  const hold = windows.map((w) => simulate(buyAndHold(), w));
  const held = hold.map((r) => r.pnl).sort((a, b) => a - b);
  console.log(`\n== ${name}: ${windows.length} windows; buy-and-hold median ${quantile(held, 0.5).toFixed(0)} mean ${mean(held).toFixed(0)} min ${held[0]!.toFixed(0)} max ${held[held.length - 1]!.toFixed(0)}`);
  console.log('variant                     win%   med    mean    p10    min    max  | pnl med  maxDD  trades(min/mean)');
  for (const [label, params] of variants) {
    const runs = windows.map((w) => simulate(createStrategy(params), w));
    const margin = runs.map((r, i) => r.pnl - hold[i]!.pnl);
    const sorted = [...margin].sort((a, b) => a - b);
    const wins = margin.filter((m) => m > 0).length;
    const pnl = runs.map((r) => r.pnl).sort((a, b) => a - b);
    const f = (x: number) => x.toFixed(0).padStart(6);
    console.log(
      `${label.padEnd(26)} ${((100 * wins) / margin.length).toFixed(0).padStart(4)} ${f(quantile(sorted, 0.5))} ${f(mean(margin))} ${f(quantile(sorted, 0.1))} ${f(sorted[0]!)} ${f(sorted[sorted.length - 1]!)}  | ${f(quantile(pnl, 0.5))}  ${Math.max(...runs.map((r) => r.dd)).toFixed(3)}  ${Math.min(...runs.map((r) => r.trades))}/${mean(runs.map((r) => r.trades)).toFixed(1)}`,
    );
  }
}

const VARIANTS: [string, Partial<Params>][] = [
  ['default', {}],
  ['no reserve (hold)', { reserveBps: 0 }],
  ['dip 0 (any close under)', { dipMin: 0, dipMax: 0 }],
  ['dip 0.05%', { dipMin: 0.0005, dipMax: 0.0005 }],
  ['dip 0.25%', { dipMin: 0.0025, dipMax: 0.0025 }],
  ['dip 0.5%', { dipMin: 0.005, dipMax: 0.005 }],
  ['dip 1.5 sigma [0.7,2]%', { dipK: 1.5, dipMin: 0.007, dipMax: 0.02 }],
  ['chase 3%', { chase: 0.03 }],
  ['chase 4%', { chase: 0.04 }],
  ['chase 6%', { chase: 0.06 }],
  ['no chase', { chase: 9 }],
  ['reserve 15%', { reserveBps: 1500 }],
  ['reserve 35%', { reserveBps: 3500 }],
  ['no drawdown stop', { stopLossBps: 0 }],
  ['drawdown stop 12%', { stopLossBps: 1200 }],
  ['drawdown stop 18%', { stopLossBps: 1800 }],
  ['half trails, rebound 1.5%', { firstShareBps: 5000, rebound: 0.015 }],
];

const kit = process.argv[2];
if (kit === undefined) throw new Error('usage: node tools/backtest.ts <kit dir> [paths]');
const paths = Number(process.argv[3] ?? 200);
const data = load(kit);
const LEN = 72;
const real: Series[] = [];
for (let start = 0; start + LEN <= data.bars; start += 8) real.push(slice(data, start, LEN));
const rnd = mulberry32(20261217);
const flat: Series[] = [];
const up: Series[] = [];
const down: Series[] = [];
for (let i = 0; i < paths; i++) flat.push(resample(data, LEN, 8, rnd, true, 0));
for (let i = 0; i < paths; i++) up.push(resample(data, LEN, 8, rnd, true, 0.001));
for (let i = 0; i < paths; i++) down.push(resample(data, LEN, 8, rnd, true, -0.001));
if (process.argv[4] === 'trace') {
  // Each mirrored slice under the default parameters: the margin, and the basket level bar by bar.
  for (const [i, w] of real.map(mirror).entries()) {
    const run = simulate(createStrategy(), w);
    const hold = simulate(buyAndHold(), w);
    const level = (k: number) => mean(w.symbols.map((s) => w.rows.get(s.symbol)![k]!.c / w.rows.get(s.symbol)![0]!.c));
    const path = Array.from({ length: w.bars }, (_, k) => ((level(k) - 1) * 100).toFixed(1)).join(' ');
    console.log(`mirrored slice ${i}: margin ${(run.pnl - hold.pnl).toFixed(0)} trades ${run.trades}\n  ${path}`);
  }
  process.exit(0);
}
report('full dev window (136 bars)', [data], VARIANTS);
report('real 72-bar slices', real, VARIANTS);
report('mirrored 72-bar slices (rising)', real.map(mirror), VARIANTS);
report('resampled, no drift', flat, VARIANTS);
report('resampled, drift +0.1%/bar', up, VARIANTS);
report('resampled, drift -0.1%/bar', down, VARIANTS);
// The same texture at other volatilities and block lengths: the final window need not look like the dev one.
const sets: [string, number, number, number][] = [
  ['resampled, half the volatility', 8, 0, 0.5],
  ['resampled, twice the volatility', 8, 0, 2],
  ['resampled, twice the volatility, drift +0.1%/bar', 8, 0.001, 2],
  ['resampled, twice the volatility, drift -0.1%/bar', 8, -0.001, 2],
  ['resampled, 3-bar blocks', 3, 0, 1],
  ['resampled, 24-bar blocks', 24, 0, 1],
  ['resampled, 24-bar blocks, drift +0.05%/bar', 24, 0.0005, 1],
];
for (const [name, block, drift, vol] of sets) {
  const windows: Series[] = [];
  for (let i = 0; i < paths; i++) windows.push(resample(data, LEN, block, rnd, true, drift, vol));
  report(name, windows, VARIANTS);
}
