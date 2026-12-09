// buyflow-breakout: a deterministic paper-trading bot for the make.fun
// pump.fun 6h replay (agent-fun/replay/v2).
//
// Idea, written from scratch for this entry: ride only the coins whose
// tape already proves buyers are in control, then exit mechanically.
//   * Entry: a fresh coin (seen within ~16 min) whose trades are at least
//     60% buys by SOL volume, whose price is already up 10-60% from where
//     we first saw it, and whose curve holds real SOL (traction). One
//     small stake per coin, at most 5 open at once, so the bot cycles
//     through many coins instead of betting the book on one.
//   * Exit: a ladder — sell half at +25%, the rest at +50% — with a hard
//     stop at -12%, a trailing stop once a winner is up 18% (sell if it
//     gives back 8% from its peak), and a time-box that flattens any
//     position still open after ~72 minutes so the slot is freed for a
//     fresher coin.
//   * Every number is a fixed constant, every calculation is integer
//     (bigint) math, and nothing reads the clock, the environment or
//     Math.random, so two runs produce byte-identical action logs.
//
// Strategy state lives in plain Maps keyed by mint; the SDK's BotState
// supplies cash, positions, curves and caps.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 12n) / 100n; // 0.12 SOL per entry
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL (guardrail floor)
const BUY_SLIPPAGE_BPS = 1000; // 10%: buys must land, a rejected buy loses the coin
const SELL_SLIPPAGE_BPS = 1000; // 10%: exits must land too

const MIN_TRADES = 8; // tape needs a minimum sample before we trust it
const MIN_BUY_SHARE_PCT = 60; // buys must be >= 60% of SOL volume
const MIN_GAIN_PCT = 10; // price already up >= 10% from first sight
const MAX_GAIN_PCT = 60; // ... but not more than 60% (no chasing tops)
const MIN_REAL_SOL = 3n * LAMPORTS_PER_SOL; // curve must hold >= 3 real SOL
const MAX_ENTRY_AGE_SLOTS = 2400; // decide within ~16 min of first sight
const MAX_HOLD_SLOTS = 10800; // flatten after ~72 min no matter what

const TP_HALF_PCT = 25; // sell half the position here
const TP_FULL_PCT = 50; // sell the rest here
const STOP_PCT = 12; // hard stop
const TRAIL_ARM_PCT = 18; // trailing stop arms once up this much
const TRAIL_GIVEBACK_PCT = 8; // ... then sell if price falls this far off its peak

/** Price scale: SOL per token, multiplied by PRICE_SCALE (integer math only). */
const PRICE_SCALE = 1_000_000n;

// ------------------------------------------------------------------ per-mint tape
interface Tape {
  firstSlot: number;
  firstPrice: bigint; // scaled price at first sight (0n = unknown yet)
  buyVol: bigint; // lamports of buy-side TradeEvent volume
  sellVol: bigint; // lamports of sell-side TradeEvent volume
  trades: number;
  decided: boolean; // entry sent, or skipped for good
  traded: boolean; // we already completed a round trip here; never re-enter
}

interface Held {
  entryPrice: bigint; // scaled price from cost / tokens at first sight of the position
  peakPrice: bigint; // scaled peak since entry
  buySlot: number; // slot the position first appeared
  stage: number; // 0 = whole, 1 = half sold at TP_HALF
}

/** Scaled price of a curve: virtual SOL per virtual token. 0n when unpriced. */
function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): bigint {
  if (curve.virtual_token_reserves === 0n) return 0n;
  return (curve.virtual_quote_reserves * PRICE_SCALE) / curve.virtual_token_reserves;
}

/** True when a >= b by at least pct percent (integer cross-multiplication). */
function atLeastPct(a: bigint, b: bigint, pct: number): boolean {
  return a * 100n >= b * BigInt(100 + pct);
}

/** True when a <= b by at least pct percent. */
function atMostPct(a: bigint, b: bigint, pct: number): boolean {
  return a * 100n <= b * BigInt(100 - pct);
}

// ------------------------------------------------------------------ strategy
export function createStrategy() {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // --- fold this batch's tape: creates open a tape, trades extend it.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            firstSlot: e.slot,
            firstPrice: 0n,
            buyVol: 0n,
            sellVol: 0n,
            trades: 0,
            decided: false,
            traded: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let tape = tapes.get(e.mint);
        if (tape === undefined) {
          tape = {
            firstSlot: e.slot,
            firstPrice: 0n,
            buyVol: 0n,
            sellVol: 0n,
            trades: 0,
            decided: false,
            traded: false,
          };
          tapes.set(e.mint, tape);
        }
        tape.trades += 1;
        if (e.is_buy) tape.buyVol += BigInt(e.sol_amount);
        else tape.sellVol += BigInt(e.sol_amount);
        const curve = state.curves.get(e.mint);
        if (curve !== undefined && tape.firstPrice === 0n) {
          tape.firstPrice = priceOf(curve);
        }
      } else if (e.event === 'CompleteEvent') {
        // Curve migrated: never enter; any tape here is dead.
        const tape = tapes.get(e.mint);
        if (tape !== undefined) tape.decided = true;
      }
    }

    // --- learn entry prices for positions we hold (first sight of each).
    for (const [mint, pos] of state.positions) {
      if (!held.has(mint)) {
        const cost = pos.cost_lamports;
        const tokens = pos.token_amount;
        const entry = tokens > 0n ? (cost * PRICE_SCALE) / tokens : 0n;
        held.set(mint, { entryPrice: entry, peakPrice: entry, buySlot: state.slot, stage: 0 });
      }
    }
    // Positions the harness flattened (curve complete / end of data) leave our map.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        const tape = tapes.get(mint);
        if (tape !== undefined) tape.traded = true;
      }
    }

    // --- exits first: free slots and cash before deciding new entries.
    let free = state.freeCashLamports();
    for (const [mint, pos] of state.positions) {
      const rec = held.get(mint);
      const curve = state.curves.get(mint);
      if (rec === undefined || curve === undefined || curve.complete) continue;
      const price = priceOf(curve);
      if (price === 0n || rec.entryPrice === 0n) continue;
      if (price > rec.peakPrice) rec.peakPrice = price;

      let sellTokens = 0n;
      if (atMostPct(price, rec.entryPrice, STOP_PCT)) {
        sellTokens = pos.token_amount; // hard stop: out entirely
      } else if (rec.stage === 0 && atLeastPct(price, rec.entryPrice, TP_HALF_PCT)) {
        sellTokens = pos.token_amount / 2n; // first rung: bank half
        rec.stage = 1;
      } else if (rec.stage === 1 && atLeastPct(price, rec.entryPrice, TP_FULL_PCT)) {
        sellTokens = pos.token_amount; // second rung: out entirely
      } else if (
        atLeastPct(rec.peakPrice, rec.entryPrice, TRAIL_ARM_PCT) &&
        atMostPct(price, rec.peakPrice, TRAIL_GIVEBACK_PCT)
      ) {
        sellTokens = pos.token_amount; // trailing stop: winner gave back 8% off peak
      } else if (state.slot - rec.buySlot > MAX_HOLD_SLOTS) {
        sellTokens = pos.token_amount; // time-box: flatten stale positions
      }
      if (sellTokens > 0n) {
        const sell: SellInput = {
          side: 'sell',
          mint,
          token_amount: sellTokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(sell);
        free -= txFee;
        if (sellTokens === pos.token_amount) {
          const tape = tapes.get(mint);
          if (tape !== undefined) tape.traded = true;
          held.delete(mint);
        }
      }
    }

    // --- entries: fresh coins whose tape already proves buyers in control.
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const [mint, tape] of tapes) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (tape.decided || tape.traded) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        tape.decided = true;
        continue;
      }
      const age = state.slot - tape.firstSlot;
      if (age > MAX_ENTRY_AGE_SLOTS) {
        tape.decided = true; // too old: momentum window passed, skip for good
        continue;
      }
      if (tape.trades < MIN_TRADES) continue;
      const volume = tape.buyVol + tape.sellVol;
      if (volume === 0n) continue;
      if ((tape.buyVol * 100n) / volume < BigInt(MIN_BUY_SHARE_PCT)) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      const price = priceOf(curve);
      if (price === 0n || tape.firstPrice === 0n) continue;
      if (!atLeastPct(price, tape.firstPrice, MIN_GAIN_PCT)) continue;
      if (atLeastPct(price, tape.firstPrice, MAX_GAIN_PCT)) {
        tape.decided = true; // already ran too far: chasing the top, skip
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (slots <= 0 || free < amount + txFee) continue;
      const buy: BuyInput = {
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(buy);
      tape.decided = true;
      free -= amount + txFee;
      slots -= 1;
    }

    return orders;
  }

  return { onBatch };
}
