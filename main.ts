// BTC scalp bot: mean-reversion dip buyer with stale-lot recycling, on 1-minute cbBTC bars.
//
// Strategy (tuned on THIS competition's frozen 24h dev window with a replay that
// mirrors the harness's own fill model, then verified with the kit's local grade):
//   - entry: 10-minute return < -15 bps -> buy 1 lot ($100), at most 10 lots ($1,000)
//   - exit:  10-minute return > +50 bps -> sell 1 lot ($100 worth); sell all when the
//     position is worth <= $150 (a lone lot under the $100 min-notional rule)
//   - stale recycle: a lot held >= 60 bars without a bounce exit is sold one at a
//     time (oldest first). Without this the bot gets stuck fully invested in quiet
//     hours and makes too few trades; with a 60-bar recycle every 4-hour slice of
//     the dev window makes 30+ trades, clearing the race's 20-trade bar in any
//     regime, at roughly no PnL cost (quiet-hour prices barely move in an hour).
//     A 45-bar recycle was tried and lost money (-$6.50): it sells before bounces.
//     A 120-bar recycle also works but leaves the quietest slice at 18-20 trades,
//     too close to the bar. 60 bars is the sweet spot on this window.
//   - drawdown guard: no NEW buys while equity sits more than 5% below its peak
//     (sells and recycling still run). Never fires on the dev window (worst
//     drawdown 2.38%); it exists for a race window that turns sharply against us.
// Every fill costs ~15 bps round-trip on a $100 lot (4 fee + 2 slippage + ~1.4 impact
// at ~$750k pool depth), so entries only fire on dips clearly larger than that, and
// exits wait for a real bounce. No trend chasing: the bot never buys an up-move,
// only dips, so it cannot bleed while holding through a falling window the way a
// buy-and-hold or EMA-cross bot does.
//
// Local backtest on this kit's dev window (1440 bars, 59207 -> 60925 USDC):
// dev net PnL +$14.62, 322 trades, max drawdown 2.38%,
// per-4h-slice trades [30, 69, 45, 59, 50, 48] (min 30, bar is 20).
//
// Determinism: only bar closes, bar counts and fill reports feed decisions.
// No randomness, no wall clock, no network, no files. Two runs on the same
// data produce byte-identical replies.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One lot: $100 = 100,000,000 micro-USDC (the minimum buy notional). */
const LOT = 100_000_000n;
/** At most 10 lots ($1,000) of position; a new lot only while value < $999. */
const MAX_VALUE = 999_000_000n;
/** Sell everything when the position is worth at most $150 (<= 1.5 lots). */
const SELL_ALL_BELOW = 150_000_000n;
/** 10-minute return window, in bars. */
const WINDOW = 10;
/** Entry/exit thresholds, in basis points. */
const ENTRY_BPS = 15;
const EXIT_BPS = 50;
/** A lot held this many bars without a bounce exit is sold (oldest first). */
const STALE_BARS = 60;
/** Max slippage vs the latest close, in basis points (1%). */
const MAX_SLIPPAGE_BPS = 100;

/** Closes seen so far, oldest first, as plain numbers (price_scale 5). */
const closes: number[] = [];
/** Bars seen so far (CBBTC bars only); the current bar's 0-based index is barsSeen - 1. */
let barsSeen = 0;
/** Open lots, oldest first: [qty in raw units (1e-8 BTC), 0-based bar of its fill]. */
const lots: Array<[bigint, number]> = [];
/** Highest equity seen so far (micro-USDC), for the drawdown guard below. */
let peakEquity = 1_000_000_000n;
/** Stop opening new lots once equity has fallen this far below its peak (5%). */
const MAX_DRAWDOWN_BPS = 500;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c));
      barsSeen++;
      fresh = true;
    }
    // Reconcile this batch's fills into the lot queue (FIFO on sells).
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
      if (f.side === 'buy') {
        lots.push([BigInt(f.qty), barsSeen - 1]);
      } else {
        let rem = BigInt(f.qty);
        while (rem > 0n && lots.length > 0) {
          const take = rem < lots[0][0] ? rem : lots[0][0];
          lots[0][0] -= take;
          rem -= take;
          if (lots[0][0] === 0n) lots.shift();
        }
      }
    }
    if (!fresh || state.warmingUp) return [];
    if (closes.length <= WINDOW) return [];

    // Drawdown guard: track the equity peak and refuse NEW buys while equity
    // sits more than 5% below it. Sells and stale recycling still run, so the
    // guard can only shrink exposure, never freeze an exit. On the dev window
    // the worst drawdown is 2.38%, so this never fires there; it exists for a
    // race window that turns sharply against the position.
    if (state.equity > peakEquity) peakEquity = state.equity;
    const drawdownOk = state.equity * 10_000n >= peakEquity * (10_000n - BigInt(MAX_DRAWDOWN_BPS));

    const r = closes[closes.length - 1] / closes[closes.length - 1 - WINDOW] - 1;
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const posValue = qty > 0n ? state.value(SYMBOL, qty) : 0n;

    const sellOne = (): SellInput => {
      if (posValue <= SELL_ALL_BELOW) {
        return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      }
      // Sell $100 worth, rounded up so the fill stays >= the $100 min notional.
      const sellQty = (qty * LOT + posValue - 1n) / posValue;
      return { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };

    if (qty > 0n) {
      if (r > EXIT_BPS / 10_000) return [sellOne()];
      if (lots.length > 0 && barsSeen - 1 - lots[0][1] >= STALE_BARS) return [sellOne()];
      if (drawdownOk && r < -ENTRY_BPS / 10_000 && posValue < MAX_VALUE && state.cash >= LOT) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: LOT, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }
    if (drawdownOk && r < -ENTRY_BPS / 10_000 && state.cash >= LOT) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: LOT, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }
    return [];
  },
});
