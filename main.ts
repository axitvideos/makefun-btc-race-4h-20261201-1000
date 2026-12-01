// CBBTC 1-minute scalp bot for make.fun bars-replay/v1.
//
// Strategy in one line: stay mostly long in CBBTC, trimming into strength
// and adding on dips, in 10%-of-equity steps, so the bot rides BTC's drift
// while harvesting the 130-220 bps swings inside each 4-hour window.
//
// How the bot talks to the harness: the harness sends one `hello` line first
// (universe, capital, caps, fees, seed), then one `batch` per closed 1-minute
// `bar`, then `done`. Every batch carries the bar that just closed, the
// fills of the orders decided on the previous batch, and the account. The bot
// answers every batch with exactly one reply echoing its seq, carrying its
// orders (at most one order per batch here). An order decided on a batch fills
// at the next bar's open, one minute later, so every decision is made on
// closed bars only; nothing here reads the wall clock, the environment, or
// any randomness, so two runs on the same bars produce the same orders byte
// for byte (hello.seed is the only seed, and this bot does not even need it).
//
// Rules of the race that shape the design:
// - Long only, no leverage, at most one open position, at most 100% of equity.
// - Every buy spends at least 100 USDC and every sell is worth at least that
//   unless it empties the position, so one step is 10% of equity but never
//   below the 100 USDC minimum notional.
// - A full-size round trip costs about 26 bps (4 bps fee + 2 bps slippage +
//   price impact per leg), so trades must catch moves clearly bigger than
//   that; the bot therefore trades 10% slices, whose impact is a tenth of a
//   full-size trade, and only on 12+ bps swings.
// - The guardrail needs at least 20 filled orders on the 4-hour race window,
//   so the bot keeps a swing layer that trades small slices often, instead of
//   a slow trend system that would trade only a handful of times.
//
// Signals (all integer bps where it matters, EMA in float64):
// - Slow target from price vs EMA(20) of closes: 40+ bps below the EMA ->
//   100% long (buy the dip); 40+ bps above -> 50% (trim the rip); inside the
//   band -> 90% (stay long, keep the drift).
// - Swing adjustment, in 10% steps between -30% and +30%: the trailing peak
//   and trough of closes are tracked; a 12 bps rally off the trough trims
//   10%, a 12 bps dip off the peak adds 10%. The adjustment is added to the
//   slow target and the sum is clamped to [30%, 100%].
// - Each batch the bot moves its position one 10% step toward the target.
//   That is the whole system: no stops beyond the target itself, no
//   re-entry timers, no lookahead.

import * as readline from "node:readline";

const SYMBOL = "CBBTC";
const MIN_NOTIONAL = 100_000_000n; // 100 USDC in micro-USDC
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on

// Strategy parameters (tuned on the 24h dev window, checked on rolling
// 240-bar windows; the whole neighbourhood of these values behaves alike,
// so nothing here is fitted to a single window).
const EMA_SPAN = 20;
const BAND_BPS = 40n;
const TARGET_LOW = 1.0; // price BAND_BPS below EMA(20): fully long
const TARGET_MID = 0.9; // price inside the band: mostly long
const TARGET_HIGH = 0.5; // price BAND_BPS above EMA(20): half long
const STEP_BPS = 1000n; // one trade = 10% of equity
const SWING_BPS = 12n; // trailing peak/trough swing that moves the target
const SWING_MAX_BPS = 3000n; // swing adjustment capped at +/-30%
const TARGET_FLOOR = 0.3;
const TARGET_CEIL = 1.0;

interface Bar {
  symbol: string;
  c: string;
}

interface Position {
  symbol: string;
  qty: string;
}

interface Batch {
  seq: number;
  bars: Bar[];
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}

interface Order {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

class Bot {
  private priceScale: number;
  private qtyScale: number;
  private quoteScale: number;
  private warmupBars: number;
  private cash: bigint;
  private equity: bigint;
  private qty: bigint = 0n;
  private ema: number | null = null;
  private peak: bigint | null = null;
  private trough: bigint | null = null;
  private swingBps: bigint = 0n;
  private orderNo: number = 0;

  constructor(hello: any) {
    const sym = hello.symbols[0];
    this.priceScale = sym.price_scale;
    this.qtyScale = sym.qty_scale;
    this.quoteScale = hello.capital.quote_scale;
    this.warmupBars = hello.warmup_bars ?? 0;
    this.cash = BigInt(hello.capital.quote_units);
    this.equity = this.cash;
  }

  /** What qty is worth at price, in quote units (integer math). */
  private value(qty: bigint, price: bigint): bigint {
    return (
      (qty * price * 10n ** BigInt(this.quoteScale)) /
      10n ** BigInt(this.qtyScale + this.priceScale)
    );
  }

  onBatch(batch: Batch): Order[] {
    // The account the batch carries is authoritative: cash, positions,
    // equity after the fills of the previous batch's orders.
    this.cash = BigInt(batch.account.cash_quote_units);
    this.equity = BigInt(batch.account.equity_quote_units);
    this.qty = 0n;
    for (const pos of batch.account.positions) {
      if (pos.symbol === SYMBOL) this.qty = BigInt(pos.qty);
    }
    const bars = batch.bars.filter((b) => b.symbol === SYMBOL);
    if (batch.seq < this.warmupBars) {
      // Warm-up batches build history only; orders on them are rejected.
      for (const bar of bars) this.observe(BigInt(bar.c));
      return [];
    }
    if (bars.length === 0) return []; // a minute with no bar: nothing new
    return this.decide(BigInt(bars[bars.length - 1].c));
  }

  private observe(close: bigint): void {
    if (this.ema === null) {
      this.ema = Number(close);
      this.peak = close;
      this.trough = close;
      return;
    }
    this.ema += (2 / (EMA_SPAN + 1)) * (Number(close) - this.ema);
    if (this.peak !== null && close > this.peak) this.peak = close;
    if (this.trough !== null && close < this.trough) this.trough = close;
  }

  private decide(close: bigint): Order[] {
    if (this.ema === null) {
      this.ema = Number(close);
      this.peak = close;
      this.trough = close;
      return [];
    }
    this.observe(close);
    const peak = this.peak as bigint;
    const trough = this.trough as bigint;
    // Swing adjustment: 12 bps off the trailing trough trims 10%,
    // 12 bps off the trailing peak adds 10%.
    if (
      ((close - trough) * 10000n) / trough >= SWING_BPS &&
      this.swingBps > -SWING_MAX_BPS
    ) {
      this.swingBps -= STEP_BPS;
      this.trough = close;
    } else if (
      ((peak - close) * 10000n) / peak >= SWING_BPS &&
      this.swingBps < SWING_MAX_BPS
    ) {
      this.swingBps += STEP_BPS;
      this.peak = close;
    }
    // Slow target from price vs EMA(20).
    const emaInt = BigInt(Math.trunc(this.ema));
    const diffBps = ((close - emaInt) * 10000n) / emaInt;
    let slow: number;
    if (diffBps <= -BAND_BPS) slow = TARGET_LOW;
    else if (diffBps >= BAND_BPS) slow = TARGET_HIGH;
    else slow = TARGET_MID;
    let target = slow + Number(this.swingBps) / 10000;
    if (target < TARGET_FLOOR) target = TARGET_FLOOR;
    if (target > TARGET_CEIL) target = TARGET_CEIL;
    const heldValue = this.value(this.qty, close);
    const curFrac = this.equity === 0n ? 0 : Number(heldValue) / Number(this.equity);
    const diff = target - curFrac;
    if (Math.abs(diff) * 10000 < Number(STEP_BPS)) return [];
    this.orderNo += 1;
    if (diff > 0) {
      let notional = (this.equity * STEP_BPS) / 10000n;
      if (notional < MIN_NOTIONAL) notional = MIN_NOTIONAL;
      if (notional > this.cash) notional = this.cash;
      if (notional < MIN_NOTIONAL) return [];
      return [
        {
          side: "buy",
          client_id: `b${this.orderNo}`,
          symbol: SYMBOL,
          notional_quote_units: notional.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    let targetValue = (this.equity * STEP_BPS) / 10000n;
    if (targetValue < MIN_NOTIONAL) targetValue = MIN_NOTIONAL;
    if (heldValue <= 0n) return [];
    let qty = (this.qty * targetValue) / heldValue;
    if (qty > this.qty) qty = this.qty;
    if (qty <= 0n || this.value(qty, close) < MIN_NOTIONAL) {
      if (Math.abs(diff) > 0.5 && heldValue >= MIN_NOTIONAL) {
        return [
          {
            side: "sell",
            client_id: `s${this.orderNo}`,
            symbol: SYMBOL,
            qty: this.qty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }
    return [
      {
        side: "sell",
        client_id: `s${this.orderNo}`,
        symbol: SYMBOL,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let bot: Bot | null = null;
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "hello") {
    bot = new Bot(msg);
  } else if (msg.type === "batch") {
    const orders = bot !== null ? bot.onBatch(msg as Batch) : [];
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  } else if (msg.type === "done") {
    process.exit(0);
  }
});
// If the harness ever closes the stream without a done line (an aborted
// run), exit instead of waiting out the think budget.
rl.on("close", () => {
  process.exit(0);
});
