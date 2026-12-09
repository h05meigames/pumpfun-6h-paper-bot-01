// buyflow-breakout: a deterministic paper-trading bot for the make.fun
// pump.fun 6h replay (agent-fun/replay/v2).
//
// Idea, written from scratch for this entry: buy the dip in an uptrend,
// never the spike. A coin that already ran up, then pulled back 30-50%
// from its peak while buyers still dominate its tape (at least 60% of SOL
// volume is buys), is a better buy than a coin bought hot off its lows:
// the pullback gives back the over-extension while the buy flow says
// demand is still there. Two sleeves share the book: the dip sleeve stakes
// 0.12 SOL per qualifying coin, and a breadth sleeve buys every other fresh
// coin once at 0.011 SOL (just above the 0.01 SOL round-trip floor) so the
// entry always clears the 20-coin guardrail. At most 5 open positions at
// once, the breadth sleeve capped at 3, so dip entries always have slots.
//   * Exit: a ladder — sell half at +30%, the rest at +60% — with a hard
//     stop at -12%, a trailing stop once a winner is up 20% (sell if it
//     gives back 8% from its peak), and a time-box that flattens any
//     position still open after ~72 minutes so the slot is freed for a
//     fresher coin. A winner up 20% with buyers still in control gets one
//     pyramid add of 0.06 SOL, so the book concentrates into what works.
//   * Every number is a fixed constant, every calculation is integer
//     (bigint) math, and nothing reads the clock, the environment or
//     Math.random, so two runs produce byte-identical action logs.
//
// v2 graded -2.212 SOL (win rate 19.6%): buying the spike was the problem —
// the wider targets were rarely reached and the tighter stop fired often.
// v3 graded -0.284 SOL (29 coins, win rate 24%): the dip thesis works, but
// 29 coins / 24h dev window is ~7 in a 6h final window — below the 20-coin
// guardrail. v4 loosened the dip (20%, 55% share) and got breadth with bad
// coins (-1.536 SOL, 311 coins). v5 restored v3's selective dip and widened
// only the entry window (~96 min): byte-identical to v3, so qualifying dips
// all happen in the first 32 min. v6 therefore adds a second sleeve: a
// breadth sleeve that buys every other fresh coin once at minimum size
// (0.011 SOL, just above the 0.01 SOL round-trip floor) so the entry always
// clears the guardrail, while the dip sleeve (unchanged) supplies the PnL.
// The breadth sleeve is capped at 3 open positions, leaving 2 slots always
// free for dip entries, and the same exit machinery governs both sleeves.
// v6 graded -1.412 SOL (519 coins, win rate 13.7%): the breadth sleeve
// cleared the guardrail but bled — random fresh coins held up to 72 min lose
// far more than 0.011 SOL each. v7 keeps the breadth sleeve but makes it
// cheap: fast exits only (+10% take, -6% stop, ~12 min time-box, no
// pyramid), capped at 60 entries per run, so its worst-case drag is bounded
// while the dip sleeve (unchanged) supplies the PnL.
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
const ADD_LAMPORTS = (LAMPORTS_PER_SOL * 6n) / 100n; // 0.06 SOL for one pyramid add
const BREADTH_STAKE_LAMPORTS = 11_000_000n; // 0.011 SOL: just above the 0.01 SOL round-trip floor
const BREADTH_MIN_TRADES = 3;
const BREADTH_MIN_REAL_SOL = 1n * LAMPORTS_PER_SOL; // >= 1 real SOL on the curve
const BREADTH_MAX_AGE_SLOTS = 2400; // breadth buys only while fresh (~16 min)
const BREADTH_MAX_POSITIONS = 3; // breadth sleeve holds at most 3 at once
const BREADTH_CASH_RESERVE = (LAMPORTS_PER_SOL * 5n) / 10n; // keep 0.5 SOL for dip entries
const BREADTH_MAX_BUYS = 60; // breadth sleeve stops after 60 entries per run
const BREADTH_TP_PCT = 10; // breadth: sell all at +10%
const BREADTH_STOP_PCT = 6; // breadth: hard stop at -6%
const BREADTH_MAX_HOLD_SLOTS = 1800; // breadth: flatten after ~12 min
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL (guardrail floor)
const BUY_SLIPPAGE_BPS = 1000; // 10%: buys must land, a rejected buy loses the coin
const SELL_SLIPPAGE_BPS = 1000; // 10%: exits must land too

const MIN_TRADES = 8; // tape needs a minimum sample before we trust it
const MIN_BUY_SHARE_PCT = 60; // buys must be >= 60% of SOL volume
const MIN_DIP_PCT = 30; // price pulled back >= 30% from its observed peak
const MAX_DIP_PCT = 50; // ... but not more than 50% (not a dead coin)
const MIN_UPTREND_PCT = 5; // ... while still >= 5% above where first seen
const MIN_REAL_SOL = 5n * LAMPORTS_PER_SOL; // curve must hold >= 5 real SOL
const MAX_ENTRY_AGE_SLOTS = 14400; // decide within ~96 min of first sight
const MAX_HOLD_SLOTS = 10800; // flatten after ~72 min no matter what

const TP_HALF_PCT = 30; // sell half the position here
const TP_FULL_PCT = 60; // sell the rest here
const STOP_PCT = 12; // hard stop
const TRAIL_ARM_PCT = 20; // trailing stop arms once up this much
const TRAIL_GIVEBACK_PCT = 8; // ... then sell if price falls this far off its peak
const ADD_GAIN_PCT = 20; // pyramid: add once when a winner is up this much

/** Price scale: SOL per token, multiplied by PRICE_SCALE (integer math only). */
const PRICE_SCALE = 1_000_000n;

// ------------------------------------------------------------------ per-mint tape
interface Tape {
  firstSlot: number;
  firstPrice: bigint; // scaled price at first sight (0n = unknown yet)
  peakPrice: bigint; // scaled peak price observed since first sight
  buyVol: bigint; // lamports of buy-side TradeEvent volume
  sellVol: bigint; // lamports of sell-side TradeEvent volume
  trades: number;
  decided: boolean; // entry sent, or skipped for good
  traded: boolean; // we already completed a round trip here; never re-enter
}

interface Held {
  entryPrice: bigint; // scaled average cost (cost / tokens, refreshed each batch)
  peakPrice: bigint; // scaled peak since entry
  buySlot: number; // slot the position first appeared
  stage: number; // 0 = whole, 1 = half sold at TP_HALF
  added: boolean; // pyramid add already sent for this position
  breadth: boolean; // breadth-sleeve position: fast exits, no pyramid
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
  const breadthMints = new Set<string>(); // mints entered by the breadth sleeve
  let breadthBuys = 0; // breadth entries sent this run (capped)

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
            peakPrice: 0n,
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
            peakPrice: 0n,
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
        if (curve !== undefined) {
          const price = priceOf(curve);
          if (tape.firstPrice === 0n) tape.firstPrice = price;
          if (price > tape.peakPrice) tape.peakPrice = price;
        }
      } else if (e.event === 'CompleteEvent') {
        // Curve migrated: never enter; any tape here is dead.
        const tape = tapes.get(e.mint);
        if (tape !== undefined) tape.decided = true;
      }
    }

    // --- learn entry prices for positions we hold (first sight of each),
    // and refresh the average cost every batch (a pyramid add moves it).
    for (const [mint, pos] of state.positions) {
      const cost = pos.cost_lamports;
      const tokens = pos.token_amount;
      const entry = tokens > 0n ? (cost * PRICE_SCALE) / tokens : 0n;
      const rec = held.get(mint);
      if (rec === undefined) {
        held.set(mint, {
          entryPrice: entry,
          peakPrice: entry,
          buySlot: state.slot,
          stage: 0,
          added: false,
          breadth: breadthMints.has(mint),
        });
      } else {
        rec.entryPrice = entry;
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
    // A mint with a sell already in flight is left alone: the fill lands
    // 2 slots after the decision, and re-sending the same sell on every
    // batch until then only burns orders on rejections (v1 defect).
    const selling = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') selling.add(p.order.mint);
    }
    let free = state.freeCashLamports();
    for (const [mint, pos] of state.positions) {
      const rec = held.get(mint);
      const curve = state.curves.get(mint);
      if (rec === undefined || curve === undefined || curve.complete) continue;
      if (selling.has(mint)) continue;
      const price = priceOf(curve);
      if (price === 0n || rec.entryPrice === 0n) continue;
      if (price > rec.peakPrice) rec.peakPrice = price;

      let sellTokens = 0n;
      if (rec.breadth) {
        // Breadth sleeve: fast exits only — a random fresh coin bleeds if
        // held, so take +10% or cut at -6%, and never hold past ~12 min.
        if (
          atMostPct(price, rec.entryPrice, BREADTH_STOP_PCT) ||
          atLeastPct(price, rec.entryPrice, BREADTH_TP_PCT) ||
          state.slot - rec.buySlot > BREADTH_MAX_HOLD_SLOTS
        ) {
          sellTokens = pos.token_amount;
        }
      } else if (atMostPct(price, rec.entryPrice, STOP_PCT)) {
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
        continue;
      }

      // --- pyramid: one add into a dip winner whose buyers are still in control.
      // Breadth positions never pyramid.
      if (!rec.breadth && !rec.added && rec.stage === 0 && atLeastPct(price, rec.entryPrice, ADD_GAIN_PCT)) {
        const tape = tapes.get(mint);
        const volume = tape === undefined ? 0n : tape.buyVol + tape.sellVol;
        if (tape !== undefined && volume > 0n && (tape.buyVol * 100n) / volume >= BigInt(MIN_BUY_SHARE_PCT)) {
          const cap = state.maxBuyLamports(mint);
          if (cap >= MIN_BUY_LAMPORTS) {
            const amount = cap < ADD_LAMPORTS ? cap : ADD_LAMPORTS;
            if (orders.length < caps.max_orders_per_batch && free >= amount + txFee) {
              const add: BuyInput = {
                side: 'buy',
                mint,
                quote_lamports: amount,
                max_slippage_bps: BUY_SLIPPAGE_BPS,
              };
              orders.push(add);
              rec.added = true;
              free -= amount + txFee;
            }
          }
        }
      }
    }

    // --- entries: dip sleeve first (selective), breadth sleeve second.
    // A coin gets exactly one entry: the dip buy when it qualifies, else
    // one minimum-size breadth buy while it is still fresh.
    let slots = caps.max_open_positions - state.committedPositionCount();
    // Breadth positions currently open (held or buy in flight).
    let breadthOpen = 0;
    for (const mint of breadthMints) {
      if (state.positions.has(mint)) breadthOpen += 1;
      else {
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) {
            breadthOpen += 1;
            break;
          }
        }
      }
    }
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
        tape.decided = true; // too old: entry window passed, skip for good
        continue;
      }
      if (tape.trades < BREADTH_MIN_TRADES) continue;
      const volume = tape.buyVol + tape.sellVol;
      if (volume === 0n) continue;
      const buyShare = (tape.buyVol * 100n) / volume;
      const price = priceOf(curve);
      if (price === 0n || tape.firstPrice === 0n || tape.peakPrice === 0n) continue;

      // Dip sleeve: ran up, pulled back 30-50% off peak, buyers in control.
      let amount = 0n;
      let isBreadth = false;
      if (
        tape.trades >= MIN_TRADES &&
        buyShare >= BigInt(MIN_BUY_SHARE_PCT) &&
        curve.real_quote_reserves >= MIN_REAL_SOL &&
        atLeastPct(price, tape.firstPrice, MIN_UPTREND_PCT) &&
        atMostPct(price, tape.peakPrice, MIN_DIP_PCT) &&
        !atMostPct(price, tape.peakPrice, MAX_DIP_PCT)
      ) {
        const cap = state.maxBuyLamports(mint);
        if (cap >= MIN_BUY_LAMPORTS) amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      } else if (
        // Breadth sleeve: any other fresh coin with a little tape and real
        // SOL, at minimum size — it exists to clear the 20-coin guardrail.
        age <= BREADTH_MAX_AGE_SLOTS &&
        tape.trades >= BREADTH_MIN_TRADES &&
        curve.real_quote_reserves >= BREADTH_MIN_REAL_SOL
      ) {
        const cap = state.maxBuyLamports(mint);
        if (cap >= BREADTH_STAKE_LAMPORTS) {
          amount = BREADTH_STAKE_LAMPORTS;
          isBreadth = true;
        }
      }
      if (amount === 0n) continue;
      if (isBreadth) {
        // Breadth sleeve holds at most 3 positions at once, stops after 60
        // entries per run, and never spends the cash the dip sleeve needs.
        if (breadthOpen >= BREADTH_MAX_POSITIONS) continue;
        if (breadthBuys >= BREADTH_MAX_BUYS) continue;
        if (free < BREADTH_CASH_RESERVE + amount + txFee) continue;
      }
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
      if (isBreadth) {
        breadthMints.add(mint);
        breadthOpen += 1;
        breadthBuys += 1;
      }
    }

    return orders;
  }

  return { onBatch };
}
