# Apex-Ultra V8 V23 — BTC scalp race bot (btc-race-4h-20261129-1500)

Akun trial b27. Bot scalping BTC (CBBTC/USDC) di bar 1 menit, 5 layer:

1. **L1 Anti-Chop** — blokir entry saat range(30m) < 64 bps atau Kaufman ER(30) < 0.37.
2. **L2 Trend + Pure-LP** — entry hanya saat EMA(21) > EMA(52) + ROC(35) ≥ 56 bps + pureL (c_depth/sqrt(close)) naik ≥ +12 bps (window 26) + anti-chase ROC(10) < 84 bps.
3. **L3 Scale-in** — $100/bar (1×$100, maks 10 bar, full $1.000), buy max_slippage_bps=12.
4. **L4 Stop & Staged Exit** — stop awal −84 bps; setelah profit ≥ 30 bps → trailing stop 122 bps dari peak; staged exit 2 bar chunk $100. Sell max_slippage_bps=100.
5. **L5 Quota Engine** — dari scored bar 200, selama filled trades < 20: flat → micro-probe $136.50 (buy bar t, sell bar t+1); hold menang (≥$300) → trim $142 lalu re-buy $139; hold kalah/kecil di bar ≥220 → staged exit dulu baru flat pacer. Probe/trim/re-buy yang kena reject di-retry bar berikut.

## File

- `main.ts` — entrypoint (Node 22, TypeScript erasable, stdlib only, deterministik).
- `vendor/makefun-bars.ts` — SDK kit (byte-identik dengan kit).
- `LICENSE` — MIT.
