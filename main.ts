// Apex-Ultra V8 V23 — BTC scalp race bot (btc-race-4h-20261129-1500), akun trial b27.
// 5-Layer: L1 Anti-Chop, L2 Trend + Pure-LP, L3 scale-in $100/bar, L4 stop/trailing/staged exit,
// L5 Quota Engine (micro-probe / trim-rebuy / flat pacer). Long only, deterministik, stdlib only.
//
// V23 params: L1 range(30m)<64bps | ER(30)<0.37 block; L2 EMA(21)>EMA(52) + ROC(35)>=56bps +
// pureL +12bps win26 + ROC(10)<84bps; L3 $100/bar 1x$100 max 10 bar, buy slip 12; L4 stop 84bps,
// trailing 122bps dari peak setelah profit>=30bps, staged exit 2 bar chunk $100, sell slip 100;
// L5 dari scored bar 200 selama filled<20: probe $136.50, trim $142, re-buy $139.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
// quote units: 1 USDC = 1_000_000
const MIN_BUY = 100_000_000n; // $100 (4h min_notional)
const RANGE_WIN = 30;
const RANGE_MIN_BPS = 64;
const ER_SPAN = 30;
const ER_MIN = 0.37;
const EMA_F = 21;
const EMA_S = 52;
const ROC_N = 35;
const ROC_MIN_BPS = 56;
const PUREL_WIN = 26;
const PUREL_MIN_BPS = 12;
const CHASE_N = 10;
const CHASE_MAX_BPS = 84;
const TRANCHE = 100_000_000n; // $100 per bar
const MAX_SCALE = 10; // filled scale-in chunks per entry
const BUY_SLIP = 12;
const SELL_SLIP = 100;
const STOP_BPS = 84;
const TRAIL_ARM_BPS = 30;
const TRAIL_DROP_BPS = 122;
const QUOTA_FROM = 200; // scored bar
const QUOTA_TRADES = 20;
const PROBE_NOTIONAL = 136_500_000n; // $136.50
const TRIM_NOTIONAL = 142_000_000n; // $142 sell
const REBUY_NOTIONAL = 139_000_000n; // $139 buy
const WIN_VALUE = 300_000_000n; // $300
const EXIT_FROM = 220; // scored bar
const TRIM_COOLDOWN = 30; // bars between trims

// ---- history (float64, seeded on every bar incl. warm-up) ----
const closes: number[] = []; // USDC
const highs: number[] = [];
const lows: number[] = [];
const pureLs: number[] = []; // c_depth / sqrt(close)

interface Ema { span: number; warm: number[]; value: number | null }
const emaF: Ema = { span: EMA_F, warm: [], value: null };
const emaS: Ema = { span: EMA_S, warm: [], value: null };

function stepEma(e: Ema, c: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (c - e.value); return; }
  e.warm.push(c);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function pushBar(bar: Bar): void {
  const c = Number(bar.c) / 100000; // price_scale 5 -> USDC
  const h = Number(bar.h) / 100000;
  const l = Number(bar.l) / 100000;
  const depth = Number(bar.c_depth[0]) / 1000000; // USDC
  closes.push(c);
  highs.push(h);
  lows.push(l);
  pureLs.push(depth / Math.sqrt(c));
  stepEma(emaF, c);
  stepEma(emaS, c);
}

function roc(n: number): number | null {
  const m = closes.length;
  if (m <= n) return null;
  const old = closes[m - 1 - n];
  return ((closes[m - 1] - old) / old) * 10000;
}

function rangeBps(): number | null {
  const m = closes.length;
  if (m < RANGE_WIN) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let k = m - RANGE_WIN; k < m; k++) { if (highs[k] > hi) hi = highs[k]; if (lows[k] < lo) lo = lows[k]; }
  return ((hi - lo) / closes[m - 1]) * 10000;
}

function kaufmanEr(): number | null {
  const m = closes.length;
  if (m <= ER_SPAN) return null;
  let change = Math.abs(closes[m - 1] - closes[m - 1 - ER_SPAN]);
  let vol = 0;
  for (let k = m - ER_SPAN; k < m; k++) vol += Math.abs(closes[k] - closes[k - 1]);
  if (vol === 0) return null;
  return change / vol;
}

function pureLChange(): number | null {
  const m = pureLs.length;
  if (m <= PUREL_WIN) return null;
  const old = pureLs[m - 1 - PUREL_WIN];
  if (old === 0) return null;
  return ((pureLs[m - 1] - old) / old) * 10000;
}

function l1Blocked(): boolean {
  const r = rangeBps();
  const er = kaufmanEr();
  if (r === null || er === null) return true; // not enough history yet
  return r < RANGE_MIN_BPS || er < ER_MIN;
}

function l2Signal(): boolean {
  if (emaF.value === null || emaS.value === null) return false;
  if (!(emaF.value > emaS.value)) return false;
  const r35 = roc(ROC_N);
  const r10 = roc(CHASE_N);
  const pl = pureLChange();
  if (r35 === null || r10 === null || pl === null) return false;
  return r35 >= ROC_MIN_BPS && pl >= PUREL_MIN_BPS && r10 < CHASE_MAX_BPS;
}

// ---- run state ----
let filledTrades = 0;
let scaleFilled = 0; // filled scale-in chunks in current entry
let peakGainBps = 0; // max gain bps since entry
let exitStage = 0; // 0 none, 1 first chunk sent, sell rest next bar
let probeActive = false; // probe position held, sell it next bar
let probeBuyBar = -1; // scored bar the probe buy was decided on
let probeCid = '';
let rebuyPending = false;
let rebuyCid = '';
let trimCid = '';
let exitCid = '';
let trimCooldownUntil = -1;

function qtyForNotional(notional: bigint, priceRaw: bigint): bigint {
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  // qty = notional * 10^(8+5) / (price * 10^6) = notional * 10^7 / price
  if (priceRaw <= 0n) return 0n;
  return (notional * 10_000_000n) / priceRaw;
}

function buyOrder(state: BarsState, i: number, notional: bigint, prefix: string): BuyInput | null {
  const room = state.weightRoom(SYM);
  let n = notional;
  if (n > state.cash) n = state.cash;
  if (n > room) n = room;
  if (n < MIN_BUY) return null;
  return { side: 'buy', symbol: SYM, client_id: `${prefix}${i}`, notional_quote_units: n, max_slippage_bps: BUY_SLIP };
}

function sellQtyOrder(state: BarsState, i: number, qty: bigint, prefix: string): SellInput {
  return { side: 'sell', symbol: SYM, client_id: `${prefix}${i}`, qty, max_slippage_bps: SELL_SLIP };
}

await runBars({
  onBatch(state, batch) {
    const i = state.seq - state.warmupBars; // scored bar index
    // --- reconcile fills from previous decisions (anti-deadlock: rejected -> retry next bar) ---
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        filledTrades++;
        if (f.client_id.startsWith('b')) scaleFilled++;
        // re-buy only after the trim actually filled (never on a rejected trim)
        if (f.client_id === trimCid) { trimCid = ''; rebuyPending = true; }
      } else if (f.status === 'rejected') {
        if (f.client_id === probeCid) { probeCid = ''; probeBuyBar = -1; probeActive = false; }
        if (f.client_id === rebuyCid) { rebuyCid = ''; rebuyPending = true; }
        if (f.client_id === trimCid) { trimCid = ''; }
        if (f.client_id === exitCid) { exitCid = ''; exitStage = 0; }
      }
    }
    // --- feed indicators ---
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYM) continue;
      pushBar(bar);
      fresh = true;
    }
    if (!fresh || state.warmingUp) return [];
    const close = state.close(SYM);
    if (close === null) return [];
    const held = state.positions.get(SYM);
    const orders: (BuyInput | SellInput)[] = [];

    if (held === undefined) {
      // flat: reset per-position state
      scaleFilled = 0;
      peakGainBps = 0;
      exitStage = 0;
      probeActive = false;
      if (l2Signal() && !l1Blocked()) {
        const o = buyOrder(state, i, TRANCHE, 'b');
        if (o !== null) orders.push(o);
      } else if (i >= QUOTA_FROM && filledTrades < QUOTA_TRADES && probeBuyBar < 0) {
        const o = buyOrder(state, i, PROBE_NOTIONAL, 'p');
        if (o !== null) { probeCid = o.client_id!; probeBuyBar = i; probeActive = true; orders.push(o); }
      }
      return orders;
    }

    // --- holding ---
    const value = state.value(SYM, held.qty);
    const gainBps = held.cost > 0n ? Number(((value - held.cost) * 10000n) / held.cost) : 0;
    if (gainBps > peakGainBps) peakGainBps = gainBps;

    // staged exit, second bar: dump the rest
    if (exitStage === 1) {
      exitStage = 0;
      const o = sellQtyOrder(state, i, held.qty, 'y');
      exitCid = o.client_id;
      orders.push(o);
      return orders;
    }

    // probe position: sell it on the bar after the probe buy
    if (probeActive && i > probeBuyBar) {
      probeActive = false;
      probeBuyBar = -1;
      probeCid = '';
      const o = sellQtyOrder(state, i, held.qty, 'q');
      orders.push(o);
      return orders;
    }

    // L4 stop / trailing -> staged exit (chunk $100 now, rest next bar)
    const stopHit = gainBps <= -STOP_BPS;
    const trailHit = peakGainBps >= TRAIL_ARM_BPS && gainBps <= peakGainBps - TRAIL_DROP_BPS;
    if (stopHit || trailHit) {
      exitStage = 1;
      if (value <= 105_000_000n) {
        exitStage = 0;
        const o = sellQtyOrder(state, i, held.qty, 'y');
        exitCid = o.client_id;
        orders.push(o);
      } else {
        const q = qtyForNotional(TRANCHE, close);
        const o = sellQtyOrder(state, i, q < held.qty ? q : held.qty, 'x');
        exitCid = o.client_id;
        orders.push(o);
      }
      return orders;
    }

    // L5 losing/small hold at bar >= 220: staged exit first, then flat pacer resumes
    if (i >= EXIT_FROM && filledTrades < QUOTA_TRADES && (gainBps <= 0 || value < WIN_VALUE)) {
      exitStage = 1;
      if (value <= 105_000_000n) {
        exitStage = 0;
        const o = sellQtyOrder(state, i, held.qty, 'y');
        exitCid = o.client_id;
        orders.push(o);
      } else {
        const q = qtyForNotional(TRANCHE, close);
        const o = sellQtyOrder(state, i, q < held.qty ? q : held.qty, 'x');
        exitCid = o.client_id;
        orders.push(o);
      }
      return orders;
    }

    // re-buy after a trim (retry if it was rejected)
    if (rebuyPending) {
      rebuyPending = false;
      const o = buyOrder(state, i, REBUY_NOTIONAL, 'r');
      if (o !== null) { rebuyCid = o.client_id!; orders.push(o); }
      else rebuyPending = true;
      return orders;
    }

    // winning hold (>= $300, gain > 0): trim $142, re-buy $139 next bar
    if (value >= WIN_VALUE && gainBps > 0 && i >= trimCooldownUntil && scaleFilled > 0 && trimCid === '') {
      const q = qtyForNotional(TRIM_NOTIONAL, close);
      if (q > 0n && q < held.qty) {
        const o = sellQtyOrder(state, i, q, 't');
        trimCid = o.client_id;
        trimCooldownUntil = i + TRIM_COOLDOWN;
        orders.push(o);
        return orders;
      }
    }

    // trend scale-in while L2 holds
    if (l2Signal() && !l1Blocked() && scaleFilled < MAX_SCALE) {
      const o = buyOrder(state, i, TRANCHE, 'b');
      if (o !== null) orders.push(o);
    }
    return orders;
  },
});
