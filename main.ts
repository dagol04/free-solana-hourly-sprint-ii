// Kestrel Rotation — a paper bot for the make.fun solana-bars-1h replay.
//
// The bar to clear is the house buy-and-hold baseline: an equal slice of
// every symbol bought on the first tradable batch and held to the flatten.
// Over a 72-hour final window that baseline is pure beta. This bot tries
// to keep the beta when the tape is rising and shed it when it is not:
//
//   1. Probe: on the first tradable batch, buy a modest equal slice of
//      every priced symbol. That keeps upside participation from bar one
//      (waiting for a signal in a 72-bar window forfeits the move) while
//      leaving dry powder to concentrate into whatever actually trends.
//   2. Score: every bar, each symbol gets a momentum score from its
//      6h / 12h / 24h returns and its fast-vs-slow EMA gap, all computed
//      from closes seen so far in this run (no outside data, ever).
//   3. Rotate: every few bars, target weights are set proportional to
//      positive scores only, capped per symbol, with total exposure
//      scaled by market breadth (how many symbols trend up) and the
//      median 12h return. In a broad downtrend the target book is
//      mostly cash, which is exactly how you beat buy-and-hold there.
//   4. Cut: a position that is down several percent from its average
//      cost while its own momentum is negative is sold outright rather
//      than averaged into. A portfolio-level drawdown brake halves the
//      target exposure after a sharp equity drop from the run's peak.
//
// Costs are real in this replay (10 bps fee + 5 bps slippage each way,
// plus pool-depth impact), so rebalancing is deliberately lazy: a
// minimum trade size, a no-trade band around each target weight, and
// several bars between rotations. Orders use a generous slippage cap —
// the alternative, a rejected fill, leaves the book off-target for a
// whole extra bar, which costs more than the impact on these pools.
//
// Everything is a pure function of the bars received: no clock, no
// randomness, no network. Two runs on the same window produce the same
// orders byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (kept boring on purpose; see README for the rationale) ----
const PROBE_WEIGHT = 0.10; // per-symbol weight of the opening probe buys
const MAX_WEIGHT = 0.24; // per-symbol target cap, inside the 25% hard cap
const MAX_EXPOSURE = 0.97; // never target a fully-invested book
const ROTATE_EVERY = 6; // bars between scheduled rotations
const BAND = 0.06; // no-trade band, as a fraction of equity
const MIN_TRADE_FRAC = 0.012; // ignore dust trades below this equity fraction
const STOP_LOSS = -0.045; // exit a loser past this return vs average cost
const DD_BRAKE = 0.09; // halve exposure after this peak-to-now drawdown
const SLIPPAGE_BPS = 300; // generous cap: fills matter more than impact here

interface Series {
  closes: number[]; // close prices in USDC, oldest first
  emaFast: number;
  emaSlow: number;
}

const series = new Map<string, Series>();
let probed = false;
let peakEquity = 0;
let fillsSeen = 0;
let lastTradeSeq = -100;

function priceOf(state: BarsState, symbol: string): number | null {
  const meta = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!meta || close === null) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function ret(s: Series, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  const past = s.closes[n - 1 - bars];
  if (past <= 0) return null;
  return s.closes[n - 1] / past - 1;
}

/**
 * Momentum score for one symbol. Shorter horizons weigh more because the
 * whole final window is 72 bars; a 24h return is a third of the race.
 * Missing horizons (early bars) simply drop out of the blend.
 */
function score(s: Series): number {
  const parts: Array<[number, number]> = [];
  const r6 = ret(s, 6);
  const r12 = ret(s, 12);
  const r24 = ret(s, 24);
  if (r6 !== null) parts.push([r6, 0.45]);
  if (r12 !== null) parts.push([r12, 0.35]);
  if (r24 !== null) parts.push([r24, 0.2]);
  let total = 0;
  let weight = 0;
  for (const [value, w] of parts) {
    total += value * w;
    weight += w;
  }
  let blended = weight > 0 ? total / weight : 0;
  if (s.closes.length >= 8 && s.emaSlow > 0) {
    blended += 0.5 * (s.emaFast / s.emaSlow - 1);
  }
  return blended;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

await runBars({
  onBatch(state, batch) {
    // Fold this batch's bars into the per-symbol series.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(close > 0)) continue;
      let s = series.get(bar.symbol);
      if (!s) {
        s = { closes: [], emaFast: close, emaSlow: close };
        series.set(bar.symbol, s);
      }
      s.closes.push(close);
      s.emaFast += (2 / (8 + 1)) * (close - s.emaFast);
      s.emaSlow += (2 / (21 + 1)) * (close - s.emaSlow);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen += 1;
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const priced = symbols.filter((sym) => priceOf(state, sym) !== null);
    if (priced.length === 0) return [];

    const orders: OrderInput[] = [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 1e6;
    const minTrade = Math.max(minNotional * 2, equity * MIN_TRADE_FRAC);

    const heldValue = (sym: string): number => {
      const pos = state.positions.get(sym);
      if (!pos) return 0;
      return Number(state.value(sym, pos.qty)) / 1e6;
    };
    const buy = (sym: string, usdc: number) => {
      const room = Number(state.weightRoom(sym)) / 1e6;
      const spend = Math.min(usdc, room, Number(state.cash) / 1e6);
      if (spend < minTrade) return;
      orders.push({
        side: 'buy',
        symbol: sym,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    };
    const sellAll = (sym: string) => {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) return;
      if (heldValue(sym) < minNotional) return;
      orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    };
    const sellValue = (sym: string, usdc: number) => {
      const pos = state.positions.get(sym);
      const price = priceOf(state, sym);
      const meta = state.symbols.get(sym);
      if (!pos || price === null || !meta) return;
      const held = heldValue(sym);
      if (usdc >= held * 0.92) return sellAll(sym);
      const qty = BigInt(Math.floor((usdc / price) * 10 ** meta.qty_scale));
      if (qty <= 0n || qty >= pos.qty) return sellAll(sym);
      orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIPPAGE_BPS });
    };

    // 1) Opening probe: equal modest slices, once.
    if (!probed) {
      probed = true;
      lastTradeSeq = state.seq;
      for (const sym of priced) buy(sym, equity * PROBE_WEIGHT);
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // 2) Stop-loss exits run every bar, rotation or not.
    let stopped = false;
    for (const sym of priced) {
      const pos = state.positions.get(sym);
      const s = series.get(sym);
      if (!pos || !s || pos.cost === 0n) continue;
      const pnl = heldValue(sym) / (Number(pos.cost) / 1e6) - 1;
      if (pnl <= STOP_LOSS && score(s) < 0) {
        sellAll(sym);
        stopped = true;
      }
    }
    if (stopped) {
      lastTradeSeq = state.seq;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // 3) Scheduled rotation toward momentum target weights.
    const sinceTrade = state.seq - lastTradeSeq;
    const due = sinceTrade >= ROTATE_EVERY;
    // Guardrail insurance: the minimum is 8 trades. If fills are somehow
    // scarce late in a run, rotate sooner rather than rank below the bar.
    const hungry = fillsSeen < 10 && state.seq >= 24 && sinceTrade >= 2;
    if (!due && !hungry) return [];

    const scores = new Map<string, number>();
    for (const sym of priced) {
      const s = series.get(sym);
      scores.set(sym, s ? score(s) : 0);
    }
    const breadth = priced.filter((sym) => (scores.get(sym) ?? 0) > 0).length / priced.length;
    const med12 = median(priced.map((sym) => {
      const s = series.get(sym);
      return s ? (ret(s, 12) ?? ret(s, 6) ?? 0) : 0;
    }));

    // Exposure: full when breadth is strong and the median coin rises,
    // scaled down toward cash as either leg deteriorates.
    let exposure = MAX_EXPOSURE * Math.min(1, Math.max(0.12, (breadth - 0.2) / 0.6));
    if (med12 < -0.005) exposure *= Math.max(0.12, 1 + med12 * 10);
    if (med12 > 0.01 && breadth >= 0.6) exposure = MAX_EXPOSURE;
    if (peakEquity > 0 && equity / peakEquity - 1 <= -DD_BRAKE) exposure *= 0.5;

    // Target weights: the three strongest positive scores share the
    // exposure in proportion to score, capped per symbol with the cap
    // overflow redistributed once to the uncapped names. Everything
    // else targets zero — concentration is the point.
    const positive = priced
      .filter((sym) => (scores.get(sym) ?? 0) > 0.002)
      .sort((x, y) => (scores.get(y) ?? 0) - (scores.get(x) ?? 0))
      .slice(0, 3);
    const targets = new Map<string, number>();
    if (positive.length > 0 && exposure > 0) {
      const totalScore = positive.reduce((acc, sym) => acc + (scores.get(sym) ?? 0), 0);
      let overflow = 0;
      for (const sym of positive) {
        const raw = (exposure * (scores.get(sym) ?? 0)) / totalScore;
        if (raw > MAX_WEIGHT) overflow += raw - MAX_WEIGHT;
        targets.set(sym, Math.min(raw, MAX_WEIGHT));
      }
      const uncapped = positive.filter((sym) => (targets.get(sym) ?? 0) < MAX_WEIGHT);
      if (overflow > 0 && uncapped.length > 0) {
        const share = overflow / uncapped.length;
        for (const sym of uncapped) {
          targets.set(sym, Math.min(MAX_WEIGHT, (targets.get(sym) ?? 0) + share));
        }
      }
    }

    // Sells first (they fund the buys next bar), then buys with the cash
    // actually on hand — pending sells are not spendable yet.
    for (const sym of priced) {
      const target = (targets.get(sym) ?? 0) * equity;
      const held = heldValue(sym);
      if (held - target > equity * BAND && held - target >= minTrade) {
        sellValue(sym, held - target);
      }
    }
    let cashLeft = Number(state.cash) / 1e6;
    const ranked = [...priced].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0));
    for (const sym of ranked) {
      const target = (targets.get(sym) ?? 0) * equity;
      const held = heldValue(sym);
      const want = target - held;
      if (want > equity * BAND && want >= minTrade && cashLeft >= minTrade) {
        const spend = Math.min(want, cashLeft);
        buy(sym, spend);
        cashLeft -= spend;
      }
    }

    if (orders.length > 0) lastTradeSeq = state.seq;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
