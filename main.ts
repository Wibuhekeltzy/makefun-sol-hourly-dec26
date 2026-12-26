// Five Lanterns, Six-Hour Tide (Dec 26, revision 3).
// Hourly Solana bars, deterministic: seed an equal basket across
// all 7 symbols, then every 6 bars re-light the 5 lanterns with
// the best 18h/6h gain per unit of hourly wiggle above trend.
// A lantern down 7% from cost is snuffed and benched 12 bars;
// breadth (share above trend) sets how much equity stays lit.
import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, OrderInput } from "./vendor/makefun-bars.ts";

// Revision 3: an 8-bar bell with wider dust graded worse on the
// dev window (-9.70% vs buy-and-hold -8.69%) than the 6-bar bell
// (-7.14%, 104 trades, 7.7% drawdown), so the faster tide stays:
// reacting sooner beats saving the ~0.15% of fees it cost.
const cfg = { bell: 6, lanterns: 5, cap: 0.19, floor: 0.93, bench: 12, dust: 0.012 };
const closes = new Map<string, number[]>();
const benchedUntil = new Map<string, number>();
let pendingBuys: Map<string, number> | null = null;
let seededBasket = false;
let fillCount = 0;
let peakEquity = 0;

const scaleOf = (s: BarsState) => 10 ** s.hello.capital.quote_scale;
const equityUsd = (s: BarsState) => Number(s.equity) / scaleOf(s);
const cashUsd = (s: BarsState) => Number(s.cash) / scaleOf(s);
function priceOf(s: BarsState, sym: string): number | null {
  const bar = s.latest.get(sym);
  const meta = s.symbols.get(sym);
  return bar && meta ? Number(BigInt(bar.c)) / 10 ** meta.price_scale : null;
}
function heldUsd(s: BarsState, sym: string): number {
  const pos = s.positions.get(sym);
  return pos ? Number(s.value(sym, pos.qty)) / scaleOf(s) : 0;
}
function emaOf(xs: number[], span: number): number {
  const k = 2 / (span + 1);
  return xs.reduce((acc, x, i) => (i === 0 ? x : x * k + acc * (1 - k)), xs[0] ?? 0);
}
function gainPct(xs: number[], back: number): number {
  const anchor = xs[Math.max(0, xs.length - 1 - back)];
  const last = xs[xs.length - 1];
  return anchor && last ? last / anchor - 1 : 0;
}
function wiggleOf(xs: number[]): number {
  const tail = xs.slice(-19);
  if (tail.length < 3) return 0.01;
  const steps = tail.slice(1).map((x, i) => Math.log(x / tail[i]!));
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const variance = steps.reduce((a, b) => a + (b - mean) ** 2, 0) / steps.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}
function targetWeights(s: BarsState, syms: string[]): Map<string, number> {
  const scored = syms.map((sym) => {
    const xs = closes.get(sym) ?? [];
    const vol = wiggleOf(xs);
    const uptrend = xs.length >= 10 && xs[xs.length - 1]! > emaOf(xs, 18);
    const score = gainPct(xs, 18) / (vol * 4 + 0.018)
      + gainPct(xs, 6) / (vol * 2.5 + 0.012) + (uptrend ? 0.35 : -0.35);
    return { sym, score, uptrend };
  }).sort((a, b) => b.score - a.score);
  const breadth = scored.filter((r) => r.uptrend).length / Math.max(scored.length, 1);
  let exposure = 0.45 + 0.55 * breadth;
  peakEquity = Math.max(peakEquity, equityUsd(s));
  if (peakEquity > 0 && equityUsd(s) < peakEquity * 0.91) exposure *= 0.65;
  const lit = scored.slice(0, cfg.lanterns)
    .filter((r) => (benchedUntil.get(r.sym) ?? -1) <= s.seq);
  const weights = new Map<string, number>();
  const appetite = lit.map((r) => Math.exp(Math.max(-2, Math.min(2, r.score))));
  const appetiteSum = appetite.reduce((a, b) => a + b, 0) || 1;
  lit.forEach((r, i) => {
    weights.set(r.sym, Math.min(cfg.cap, exposure * 0.94 * appetite[i]! / appetiteSum));
  });
  if (breadth >= 4 / 7) {
    for (const r of scored.slice(cfg.lanterns)) {
      if ((benchedUntil.get(r.sym) ?? -1) <= s.seq) weights.set(r.sym, 0.02);
    }
  }
  return weights;
}

await runBars({
  onBatch(state, batch) {
    fillCount += batch.fills.filter((f) => f.status === "filled").length;
    const syms = [...state.symbols.keys()];
    for (const sym of syms) {
      const px = priceOf(state, sym);
      if (px && px > 0) {
        const xs = closes.get(sym) ?? [];
        xs.push(px);
        closes.set(sym, xs.slice(-72));
      }
    }
    if (state.warmingUp || equityUsd(state) <= 0) return [];
    const equity = equityUsd(state);
    const scale = scaleOf(state);
    const orders: OrderInput[] = [];
    // Snuff losers before anything else.
    for (const sym of syms) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) continue;
      const cost = Number(pos.cost) / scale;
      if (cost > 0 && heldUsd(state, sym) / cost < cfg.floor) {
        orders.push({ side: "sell", symbol: sym, qty: pos.qty, max_slippage_bps: 500 });
        benchedUntil.set(sym, state.seq + cfg.bench);
      }
    }
    if (orders.length) { pendingBuys = null; return orders; }
    if (!seededBasket) {
      seededBasket = true;
      const priced = syms.filter((sym) => priceOf(state, sym) !== null);
      const slice = Math.min(0.13, 0.88 / Math.max(priced.length, 1));
      for (const sym of priced) {
        const notional = BigInt(Math.floor(equity * slice * scale));
        const impact = state.impactBps(sym, notional);
        if (notional > 0n && impact !== null && impact <= 90n) {
          orders.push({ side: "buy", symbol: sym, notional_quote_units: notional, max_slippage_bps: 250 });
        }
      }
      return orders;
    }
    if (pendingBuys) {
      const wanted = pendingBuys;
      pendingBuys = null;
      let cash = cashUsd(state);
      for (const [sym, weight] of [...wanted].sort((a, b) => b[1] - a[1])) {
        const gap = equity * weight - heldUsd(state, sym);
        const spend = Math.min(gap, cash * 0.995);
        if (spend < equity * cfg.dust) continue;
        const notional = BigInt(Math.floor(spend * scale));
        const room = state.weightRoom(sym);
        const capped = notional < room ? notional : room;
        const impact = capped > 0n ? state.impactBps(sym, capped) : null;
        if (capped <= 0n || impact === null || impact > 90n) continue;
        orders.push({ side: "buy", symbol: sym, notional_quote_units: capped, max_slippage_bps: 250 });
        cash -= Number(capped) / scale;
      }
      return orders;
    }
    if (state.seq > 0 && state.seq % cfg.bell === 0) {
      const wanted = targetWeights(state, syms);
      for (const sym of syms) {
        const pos = state.positions.get(sym);
        if (!pos || pos.qty === 0n) continue;
        const current = heldUsd(state, sym);
        const excess = current - equity * (wanted.get(sym) ?? 0);
        if (excess < equity * cfg.dust || current <= 0) continue;
        const fraction = Math.min(1, excess / current);
        const qty = fraction >= 0.999 ? pos.qty
          : (pos.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
        if (qty > 0n) orders.push({ side: "sell", symbol: sym, qty, max_slippage_bps: 450 });
      }
      pendingBuys = wanted;
      return orders;
    }
    if (state.seq >= 54 && fillCount < 8) {
      const held = syms.find((sym) => (state.positions.get(sym)?.qty ?? 0n) > 0n);
      if (held) {
        const qty = state.positions.get(held)!.qty / 10n;
        if (qty > 0n) return [{ side: "sell", symbol: held, qty, max_slippage_bps: 450 }];
      }
    }
    return [];
  },
});
