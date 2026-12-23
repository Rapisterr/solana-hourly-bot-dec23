// Washout-and-trend hourly Solana bot (bars-replay/v1).
//
// Design for an unknown 72h final window, long-only, 25% max weight per asset,
// 10bp fee + 5bp slippage per side, fills at next bar's open:
//  - Cash is the default. Two sleeves only:
//    1) Capitulation dip: an asset down >=4% over 12h (or >=2.5% over 6h)
//       whose fall is decelerating and whose last bar is not still collapsing
//       gets a full-size tranche (up to the 24.5% weight cap); a second add
//       is allowed only if it falls a further 2% and still qualifies.
//    2) Trend rider: EMA8 > EMA21, +3.5% over 12h, at least half the
//       universe positive over 12h; top-3 by 12h return, full size.
//  - Exits: -3% hard stop, +2.5% profit with a 1.2% trailing give-back,
//    +8% outright take-profit, dip time-stop 24h, trend exit on EMA/12h
//    momentum break, probe time-stop 8h.
//  - Guardrails: 96% gross cap, 2-bar re-entry cooldown after an exit,
//    equity drawdown kill-switch at -9% from peak (flatten + 12h stand-down),
//    and small probe buys of the strongest asset at fixed hours when the
//    book is near-empty, so a quiet window still clears the 8-trade minimum
//    and keeps some upside participation against buy-and-hold.
// Deterministic: pure function of the bars and fills seen; no clock, no
// randomness, no network, no environment reads.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP12 = 0.04;
const DIP6 = 0.025;
const STAB = 0.008; // last bar may fall at most 0.8% for a dip entry
const DECEL = 0.6; // 3h return must be >= 60% of the 6h return (fall slowing)
const TREND12 = 0.035;
const BREADTH_MIN = 0.5;
const SIZE = 0.245; // per-position target weight (cap is 25%)
const GROSS_MAX = 0.96;
const STOP = 0.03;
const TP_ARM = 0.025;
const TRAIL = 0.012;
const TP_HARD = 0.08;
const DIP_HOLD = 24;
const PROBE_HOLD = 8;
const ADD_DROP = 0.02;
const COOLDOWN = 2;
const KILL_DD = 0.09;
const KILL_COOL = 12;
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 50; // USDC; far above the 1 USDC harness minimum

type Kind = 'dip' | 'trend' | 'probe';
interface Meta { kind: Kind; entryBar: number; peak: number; tranches: number }

const history = new Map<string, number[]>();
const meta = new Map<string, Meta>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let killUntil = -1;
let filledTrades = 0;

function ema(vals: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = vals[0]!;
  for (let i = 1; i < vals.length; i++) e = vals[i]! * k + e * (1 - k);
  return e;
}

interface Feat { px: number; r3: number; r6: number; r12: number; ema8: number; ema21: number; vol: number; last: number }

function features(h: number[]): Feat {
  const ret = (n: number) => (h.length > n ? h[h.length - 1]! / h[h.length - 1 - n]! - 1 : 0);
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) rets.push(Math.log(h[i]! / h[i - 1]!));
  let vol = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length);
  }
  return {
    px: h[h.length - 1]!,
    r3: ret(3), r6: ret(6), r12: ret(12),
    ema8: ema(h.slice(-30), 8),
    ema21: ema(h.slice(-40), 21),
    vol: Math.max(vol, 0.002),
    last: h.length > 1 ? h[h.length - 1]! / h[h.length - 2]! - 1 : 0,
  };
}

await runBars({
  onBatch(state, batch) {
    // Record closes (warm-up bars included: they build history, never trade).
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const px = Number(BigInt(bar.c)) / 10 ** scale;
      const h = history.get(bar.symbol) ?? [];
      h.push(px);
      if (h.length > 200) h.shift();
      history.set(bar.symbol, h);
    }
    // Fold fills into position metadata.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy' && !meta.has(fill.symbol)) {
        // A fill with no remembered intent (should not happen): treat as dip.
        // Tranche counting happens when the order is placed in buy(), so a
        // filled first tranche must not consume the second-tranche allowance.
        const h = history.get(fill.symbol);
        meta.set(fill.symbol, { kind: 'dip', entryBar: state.seq, peak: h ? h[h.length - 1]! : 0, tranches: 1 });
      }
    }
    // Drop metadata for positions the account no longer holds.
    for (const sym of [...meta.keys()]) if (!state.positions.has(sym)) meta.delete(sym);

    if (state.warmingUp) return [];
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const t = state.seq - state.warmupBars;

    const feats = new Map<string, Feat>();
    for (const s of state.hello.symbols) {
      const h = history.get(s.symbol);
      if (h && h.length >= 2) feats.set(s.symbol, features(h));
    }
    if (feats.size === 0) return [];
    const breadth = [...feats.values()].filter((f) => f.r12 > 0).length / feats.size;

    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    // Kill switch: flatten everything on a deep equity drawdown.
    if (state.positions.size > 0 && equity < peakEquity * (1 - KILL_DD)) {
      killUntil = t + KILL_COOL;
      for (const [sym, pos] of state.positions) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(sym, t + COOLDOWN);
      }
      return orders;
    }

    // Exits.
    for (const [sym, pos] of state.positions) {
      const f = feats.get(sym);
      if (!f) continue;
      const m = meta.get(sym) ?? { kind: 'dip' as Kind, entryBar: t, peak: f.px, tranches: 1 };
      meta.set(sym, m);
      m.peak = Math.max(m.peak, f.px);
      const value = Number(state.value(sym, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const fromPeak = m.peak > 0 ? f.px / m.peak - 1 : 0;
      const age = t - (m.entryBar - state.warmupBars);
      let exit = false;
      if (pnl <= -STOP) exit = true;
      if (pnl >= TP_ARM && fromPeak <= -TRAIL) exit = true;
      if (pnl >= TP_HARD) exit = true;
      if (m.kind === 'dip' && age >= DIP_HOLD) exit = true;
      if (m.kind === 'probe' && age >= PROBE_HOLD) exit = true;
      if (m.kind === 'trend' && age >= 3 && (f.ema8 < f.ema21 || f.r12 < 0)) exit = true;
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(sym);
        cooldownUntil.set(sym, t + COOLDOWN);
      }
    }

    let gross = 0;
    for (const [sym, pos] of state.positions) {
      if (!sold.has(sym)) gross += Number(state.value(sym, pos.qty)) / 1e6;
    }

    // Entry candidates.
    interface Cand { score: number; sym: string; kind: Kind; weight: number }
    const cands: Cand[] = [];
    for (const [sym, f] of feats) {
      if (sold.has(sym) || t < (cooldownUntil.get(sym) ?? -1) || t < killUntil) continue;
      const dip = (f.r12 <= -DIP12 || f.r6 <= -DIP6) && f.last >= -STAB && f.r3 >= f.r6 * DECEL;
      const trend = f.ema8 > f.ema21 && f.r12 >= TREND12 && breadth >= BREADTH_MIN;
      const pos = state.positions.get(sym);
      if (pos) {
        const m = meta.get(sym);
        const value = Number(state.value(sym, pos.qty)) / 1e6;
        const cost = Number(pos.cost) / 1e6;
        // Second dip tranche only into a further, still-qualifying washout.
        if (m && m.kind === 'dip' && m.tranches < 2 && dip && cost > 0 && value <= cost * (1 - ADD_DROP)) {
          cands.push({ score: 5, sym, kind: 'dip', weight: SIZE });
        }
        continue;
      }
      if (dip) cands.push({ score: 3 - f.r12 * 10, sym, kind: 'dip', weight: SIZE });
      else if (trend) cands.push({ score: 1 + f.r12 / (f.vol * 10), sym, kind: 'trend', weight: SIZE });
    }
    cands.sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));

    let trendTaken = 0;
    let cashLeft = cash;
    const buy = (sym: string, kind: Kind, weight: number) => {
      const pos = state.positions.get(sym);
      const cur = pos ? Number(state.value(sym, pos.qty)) / 1e6 : 0;
      const target = Math.min(weight * equity, SIZE * equity - cur, GROSS_MAX * equity - gross, cashLeft * 0.99);
      if (target < MIN_NOTIONAL) return false;
      orders.push({
        side: 'buy', symbol: sym,
        notional_quote_units: BigInt(Math.floor(target * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      gross += target;
      cashLeft -= target;
      // Remember the intended sleeve; the fill fold keeps kind from here.
      const f = feats.get(sym)!;
      const existing = meta.get(sym);
      if (existing) existing.tranches++;
      else meta.set(sym, { kind, entryBar: state.seq, peak: f.px, tranches: 1 });
      return true;
    };

    for (const c of cands) {
      if (c.kind === 'trend' && ++trendTaken > 3) continue;
      buy(c.sym, c.kind, c.weight);
    }

    // Probe sleeve: keep minimum-trade guardrail and some participation in
    // a quiet tape. Only when near-empty and no real signal fired.
    const probeHour = t === 20 || t === 38 || t === 56;
    if ((probeHour && gross < 0.25 * equity && filledTrades < 10) || (t >= 62 && filledTrades < 8 && gross < 0.5 * equity)) {
      const ranked = [...feats.entries()]
        .filter(([sym]) => !state.positions.has(sym) && !sold.has(sym) && t >= (cooldownUntil.get(sym) ?? -1))
        .sort((a, b) => b[1].r12 - a[1].r12 || (a[0] < b[0] ? -1 : 1));
      const n = t >= 62 && filledTrades < 6 ? 2 : 1;
      for (let i = 0; i < Math.min(n, ranked.length); i++) buy(ranked[i]![0], 'probe', 0.12);
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
