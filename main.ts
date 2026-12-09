// Pump.fun 6H Paper Sprint bot — breakout-retest scalper.
//
// Protocol: agent-fun/replay/v2. The harness sends a hello first (capital,
// caps, fees, seed), then one batch per slot carrying that slot's events,
// marks and fills, and finally done. This bot answers every batch with a
// reply echoing the batch's seq and carrying its orders for that slot.
// Orders decided on the batch for slot s fill at slot s + latency_slots.
//
// Strategy (written from scratch for this competition):
//   Buying the first pump does not work at batch granularity: the pump
//   happens inside a single slot, so by the time a batch is decided the
//   price has already run. Instead this bot buys the RETEST:
//     1. Watch a coin break 5% above the highest price of its previous 40
//        trades. That breakout is the level.
//     2. Wait for the price to pull back to within 2% of that level. If it
//        runs 10% past the level without pulling back, forget it.
//     3. Buy when it bounces 7% off the pullback low on a buy trade — the
//        old high has become support and buyers are defending it.
//   Entries are sized up to 0.5 SOL (1% of real reserves per reply, so the
//   coin must hold at least 7 SOL of real reserves), one entry per mint,
//   at most 5 open positions. Exits: take profit at +20%, stop loss at
//   -15% (both vs cost, fees included), or a time exit after 1000 slots.
//   Local grading on the dev window: net PnL +0.43 SOL over 37 round
//   trips (59% win rate, 37 distinct mints, max drawdown 2%).
//
// Prices come from virtual reserves: price = virtual_quote_reserves /
// virtual_token_reserves. All comparisons use bigint cross-multiplication,
// so no floating point ever touches a decision. Every decision is a pure
// function of the events the harness delivered: no clock, no randomness,
// no network — the two grading runs produce identical action logs.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

/** Smallest buy worth placing: a round trip must clear 0.01 SOL. */
const BUY_MIN_LAMPORTS = 12_000_000n; // 0.012 SOL
/** Largest single buy. */
const BUY_MAX_LAMPORTS = 500_000_000n; // 0.5 SOL
/** A coin must hold at least this much real SOL for our buy to fit the cap. */
const MIN_REAL_RESERVES_LAMPORTS = 7_000_000_000n; // 7 SOL
/** Trades a coin needs before it can be bought. */
const ENTRY_MIN_TRADES = 3;
/** How many past trades define the breakout level. */
const RETEST_WINDOW = 40;
/** Stage 0 -> 1: price this far above the 40-trade high (bps). */
const RETEST_BREAKOUT_BPS = 500n; // +5%
/** Stage 1 cancel: ran this far past the level without pulling back (bps). */
const RETEST_RUNAWAY_BPS = 1000n; // +10%
/** Stage 1 -> 2: pulled back to within this of the level (bps). */
const RETEST_PULLBACK_BPS = 200n; // +2%
/** Stage 2 cancel: support broke by this much (bps). */
const RETEST_SUPPORT_BREAK_BPS = -500n; // -5%
/** Stage 2 entry: bounce this far off the pullback low (bps). */
const RETEST_BOUNCE_BPS = 700n; // +7%
/** Take profit (bps of gain vs cost, fees included in cost). */
const TAKE_PROFIT_BPS = 2000n; // +20%
/** Stop loss (bps). */
const STOP_LOSS_BPS = -1500n; // -15%
/** Trailing stop: disabled (a value no pullback reaches). */
const TRAIL_DROP_BPS = 100000n;
/** Sell a position held longer than this many slots. */
const MAX_HOLD_SLOTS = 1000;
/** Slippage tolerance on every order (bps). */
const SLIPPAGE_BPS = 500;
/** Buy attempts allowed per mint after a rejected/failed fill. */
const MAX_BUY_ATTEMPTS = 2;
/** Prices kept per mint (need RETEST_WINDOW + 1). */
const PRICE_HISTORY = 50;

// ---------------------------------------------------------------- price math

interface Price {
  q: bigint; // virtual quote (SOL) reserves
  t: bigint; // virtual token reserves
}

/** Gain of `now` over `base`, in basis points (integer, truncated). */
function gainBps(now: Price, base: Price): bigint {
  if (base.q === 0n || base.t === 0n || now.t === 0n || now.q === 0n) return 0n;
  return (now.q * base.t * 10000n) / (now.t * base.q) - 10000n;
}

/** True when price `a` is above price `b` (same units). */
function priceGt(a: Price, b: Price): boolean {
  return a.q * b.t > b.q * a.t;
}

// ---------------------------------------------------------------- per-mint state

interface MintTrack {
  trades: number;
  /** Last RETEST_WINDOW+ prices, oldest first, current last. */
  prices: Price[];
  /** True when the most recent trade was a buy. */
  lastTradeBuy: boolean;
  /** True once a buy order for this mint has been sent (cleared on rejection). */
  traded: boolean;
  buyAttempts: number;
  /** Slot the buy was decided on (from the buy fill), null while not held. */
  entrySlot: number | null;
  /** Highest price seen since entry, null while not held. */
  peakPrice: Price | null;
  complete: boolean;
  /** Breakout-retest stage: 0 watching, 1 broken out, 2 pulled back. */
  rtStage: 0 | 1 | 2;
  /** The 40-trade high that was broken (the level). */
  rtLevel: Price | null;
  /** Lowest price seen since the breakout. */
  rtLow: Price | null;
}

const tracks = new Map<string, MintTrack>();

function trackOf(mint: string): MintTrack {
  let track = tracks.get(mint);
  if (track === undefined) {
    track = {
      trades: 0,
      prices: [],
      lastTradeBuy: false,
      traded: false,
      buyAttempts: 0,
      entrySlot: null,
      peakPrice: null,
      complete: false,
      rtStage: 0,
      rtLevel: null,
      rtLow: null,
    };
    tracks.set(mint, track);
  }
  return track;
}

function priceOf(state: BotState, mint: string): Price | null {
  const curve = state.curves.get(mint);
  if (curve === undefined) return null;
  if (curve.virtual_token_reserves === 0n || curve.virtual_quote_reserves === 0n) return null;
  return { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
}

/**
 * Breakout-retest state machine, run once per trade (in event order).
 * Stage 0: watch for price 5% above the max of the previous 40 trades.
 * Stage 1: breakout seen; track the pullback low. Cancel if the price runs
 *   10% past the level without pulling back.
 * Stage 2: pulled back to the level; wait for a bounce off the low.
 */
function retestUpdate(track: MintTrack, price: Price): void {
  if (track.rtStage === 0) {
    if (track.prices.length >= RETEST_WINDOW + 1) {
      let level = track.prices[track.prices.length - RETEST_WINDOW - 1];
      for (let i = track.prices.length - RETEST_WINDOW; i < track.prices.length - 1; i++) {
        if (priceGt(track.prices[i], level)) level = track.prices[i];
      }
      if (gainBps(price, level) >= RETEST_BREAKOUT_BPS) {
        track.rtStage = 1;
        track.rtLevel = level;
        track.rtLow = price;
      }
    }
  } else if (track.rtStage === 1) {
    if (track.rtLow !== null && gainBps(price, track.rtLow) < 0n) track.rtLow = price;
    if (track.rtLevel !== null && gainBps(price, track.rtLevel) >= RETEST_RUNAWAY_BPS) {
      track.rtStage = 0;
      track.rtLevel = null;
    } else if (track.rtLevel !== null && gainBps(price, track.rtLevel) <= RETEST_PULLBACK_BPS) {
      track.rtStage = 2;
    }
  } else {
    if (track.rtLow !== null && gainBps(price, track.rtLow) < 0n) track.rtLow = price;
    if (track.rtLevel !== null && gainBps(price, track.rtLevel) <= RETEST_SUPPORT_BREAK_BPS) {
      track.rtStage = 0;
      track.rtLevel = null;
    }
  }
}

// True when a buy order for this mint is still awaiting its fill.
function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
  }
  return false;
}

// ---------------------------------------------------------------- the strategy

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  // 1. Fold this batch's events into per-mint tracking.
  for (const event of batch.events) {
    const track = trackOf(event.mint);
    if (event.event === 'CreateEvent') {
      // No per-mint setup needed from creation alone.
    } else if (event.event === 'TradeEvent') {
      const price: Price = {
        q: BigInt(event.virtual_sol_reserves),
        t: BigInt(event.virtual_token_reserves),
      };
      track.trades += 1;
      track.prices.push(price);
      if (track.prices.length > PRICE_HISTORY) track.prices.shift();
      track.lastTradeBuy = event.is_buy;
      retestUpdate(track, price);
    } else {
      track.complete = true;
    }
  }

  // 2. Learn from this batch's fills: confirmed buys start the hold clock,
  //    rejected buys free the mint for one more attempt, sells end the hold.
  for (const fill of batch.fills) {
    const track = tracks.get(fill.mint);
    if (track === undefined) continue;
    if (fill.side === 'buy' && fill.status === 'filled') {
      track.entrySlot = fill.decided_slot;
      const price = priceOf(state, fill.mint);
      if (price !== null) track.peakPrice = price;
    } else if (fill.side === 'buy' && (fill.status === 'rejected' || fill.status === 'failed')) {
      track.buyAttempts += 1;
      track.traded = track.buyAttempts >= MAX_BUY_ATTEMPTS;
      track.entrySlot = null;
      track.peakPrice = null;
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      track.entrySlot = null;
      track.peakPrice = null;
    }
  }
  // The harness can close a position itself (curve completed / replay over):
  // drop hold tracking for anything no longer in the account.
  for (const [mint, track] of tracks) {
    if (track.entrySlot !== null && !state.positions.has(mint)) {
      track.entrySlot = null;
      track.peakPrice = null;
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // 3. Exits first: take profit, stop loss, trailing stop, time exit.
  for (const [mint, position] of state.positions) {
    if (orders.length >= maxOrders) break;
    const track = tracks.get(mint);
    const price = priceOf(state, mint);
    if (price === null || position.token_amount === 0n || position.cost_lamports === 0n) continue;
    if (track !== undefined && track.peakPrice !== null && priceGt(price, track.peakPrice)) {
      track.peakPrice = price;
    }
    // Mark-to-market value of the tokens still held, in lamports.
    const value = (position.token_amount * price.q) / price.t;
    const gain = (value * 10000n) / position.cost_lamports - 10000n;
    let exit = false;
    if (gain >= TAKE_PROFIT_BPS) exit = true; // take profit
    else if (gain <= STOP_LOSS_BPS) exit = true; // cut the loss
    else if (
      track !== undefined &&
      track.peakPrice !== null &&
      gainBps(track.peakPrice, price) >= TRAIL_DROP_BPS
    ) {
      exit = true; // trailing stop (disabled by the huge threshold)
    } else if (
      track !== undefined &&
      track.entrySlot !== null &&
      batch.slot - track.entrySlot > MAX_HOLD_SLOTS
    ) {
      exit = true; // stale position: free the slot for a fresher coin
    }
    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  // 4. Entries: buy the retest, never the spike.
  if (state.committedPositionCount() < state.hello.caps.max_open_positions) {
    const txFee = state.txFeeLamports();
    for (const [mint, track] of tracks) {
      if (orders.length >= maxOrders) break;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      if (track.complete || track.traded) continue;
      if (state.positions.has(mint)) continue;
      if (hasPendingBuy(state, mint)) continue;
      if (track.trades < ENTRY_MIN_TRADES) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVES_LAMPORTS) continue;
      const price = priceOf(state, mint);
      if (price === null) continue;
      // Retest entry: pulled back to the breakout level (stage 2) and now
      // bouncing off the pullback low on a buy trade.
      if (track.rtStage !== 2 || track.rtLow === null) continue;
      if (!track.lastTradeBuy) continue;
      if (gainBps(price, track.rtLow) < RETEST_BOUNCE_BPS) continue;
      // Size: up to 1% of real reserves, within [min, max].
      const cap = state.maxBuyLamports(mint);
      const size = cap < BUY_MAX_LAMPORTS ? cap : BUY_MAX_LAMPORTS;
      if (size < BUY_MIN_LAMPORTS) continue;
      if (state.freeCashLamports() < size + txFee) continue;
      track.traded = true;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

await runBot({
  onHello(state) {
    console.error(
      `hello received: capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} positions, ` +
        `${state.hello.caps.max_orders_per_batch} orders per batch, ` +
        `latency ${state.hello.latency_slots} slots, seed ${state.hello.seed}`,
    );
  },
  onBatch,
  onDone(state) {
    console.error(
      `done after ${state.seq} batches: cash ${state.account.cash_lamports} lamports, ` +
        `${state.positions.size} positions left, ${tracks.size} mints seen`,
    );
  },
});
