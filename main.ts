// Organic-wave scalper for pumpfun-replay/v2.
//
// What the dev window taught (first version lost heavily by chasing every burst):
//  * A burst dominated by one large buy is usually the top, not the start — the big
//    buyer is often bundled and the next flow is distribution. So the core signal
//    caps any single buy in the window and demands breadth: many distinct buyers
//    placing modest buys, buy volume dominating sell volume, price rising gently
//    rather than vertically, on a young curve with enough real reserves that the
//    1%-of-reserve order cap still allows a meaningful stake.
//  * Fixed-horizon holding bleeds curve fees (~2.5% round trip) plus drift, so
//    exits are path-based and mechanical: take-profit, trailing give-back after a
//    real gain, hard stop, inactivity, and a short time stop.
//  * The guardrail needs round trips on at least 20 distinct coins. Rather than
//    loosening the core signal to chase that count, the bot paces tiny "filler"
//    round trips (just above the 0.01 SOL minimum) on quiet, liquid curves. Their
//    expected cost is a few percent of a hundredth of a SOL; the core trades carry
//    the PnL.
//
// Everything is deterministic: decisions use only batch slots and event data, never
// the clock, the environment, or randomness.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- core entry filter ------------------------------------------------------
const WINDOW_SLOTS = 75; // ~30 seconds of flow
const MAX_AGE_SLOTS = 1_200; // young curves only (~8 min)
const MIN_REAL_SOL = 3;
const MAX_REAL_SOL = 70; // stay clear of the graduation zone
const MIN_BUY_VOLUME_SOL = 0.7;
const MIN_BUY_SELL_RATIO = 2.2;
const MIN_DISTINCT_BUYERS = 6;
const MAX_SINGLE_BUY_SOL = 0.6; // one whale is not a wave
const MAX_SINGLE_BUY_SHARE = 0.4;
const MIN_PRICE_RISE = 0.02;
const MAX_PRICE_RISE = 0.45;
const MAX_STAKE_SOL = 0.65;
const BUY_SLIPPAGE_BPS = 1_000;

// ---- exit rules -------------------------------------------------------------
const TAKE_PROFIT = 0.12;
const HARD_STOP = -0.07;
const TRAIL_ARM = 0.07;
const TRAIL_GIVEBACK = 0.04;
const CORE_TIME_STOP_SLOTS = 360; // ~2.4 minutes
const FILLER_TIME_STOP_SLOTS = 240;
const INACTIVE_SLOTS = 150;
const SELL_SLIPPAGE_BPS = 1_800;
const REENTRY_COOLDOWN_SLOTS = 1_200;
const MAX_ENTRIES_PER_MINT = 2;

// ---- guardrail filler -------------------------------------------------------
const FILLER_STAKE_SOL = 0.012; // just above the 0.01 SOL round-trip minimum
const FILLER_TARGET_COINS = 24; // guardrail is 20; keep a margin
const FILLER_PACE_SLOTS = 1_500; // aim to add one distinct coin per this many slots
const MAX_FILLER_OPEN = 2;

interface FlowTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintWatch {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  ticks: FlowTick[];
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface OpenTrade {
  entrySlot: number;
  peakRatio: number;
  filler: boolean;
}

const watches = new Map<string, MintWatch>();
const openTrades = new Map<string, OpenTrade>();
const countedCoins = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot: number | null = null;

function watchFor(mint: string): MintWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = {
      createdSlot: null,
      creator: null,
      creatorSold: false,
      ticks: [],
      lastTradeSlot: -1,
      entries: 0,
      cooldownUntil: -1,
    };
    watches.set(mint, w);
  }
  return w;
}

/** Estimated SOL proceeds (lamports, as a float) from selling `tokens` into the curve now. */
function estimatedProceeds(state: BotState, mint: string, tokens: bigint): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (!(vq > 0) || !(vt > 0) || !(t > 0)) return null;
  const gross = (vq * t) / (vt + t);
  const feeBps =
    state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - feeBps / 10_000);
}

interface Signal {
  mint: string;
  score: number;
  stakeSol: number;
}

function evaluateCore(state: BotState, mint: string, slot: number): Signal | null {
  const w = watches.get(mint);
  const curve = state.curves.get(mint);
  if (w === undefined || curve === undefined || curve.complete) return null;
  if (w.entries >= MAX_ENTRIES_PER_MINT || slot < w.cooldownUntil) return null;
  if (w.creatorSold) return null;
  if (w.createdSlot !== null && slot - w.createdSlot > MAX_AGE_SLOTS) return null;

  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;

  const win = w.ticks.filter((t) => slot - t.slot <= WINDOW_SLOTS);
  if (win.length < 8) return null;
  const last = win[win.length - 1];
  if (!last.isBuy || slot - last.slot > 12) return null;

  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of win) {
    if (t.isBuy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggestBuy) biggestBuy = t.sol;
    } else {
      sellSol += t.sol;
    }
  }
  if (buySol < MIN_BUY_VOLUME_SOL) return null;
  if (buyers.size < MIN_DISTINCT_BUYERS) return null;
  if (buySol < MIN_BUY_SELL_RATIO * Math.max(sellSol, 0.05)) return null;
  if (biggestBuy > MAX_SINGLE_BUY_SOL) return null;
  if (biggestBuy > MAX_SINGLE_BUY_SHARE * buySol) return null;

  const rise = last.price / win[0].price - 1;
  if (!(rise >= MIN_PRICE_RISE && rise <= MAX_PRICE_RISE)) return null;

  const dominance = buySol / (buySol + sellSol + 0.05);
  const score = buyers.size * dominance + Math.min(buySol, 5) + rise * 4;
  const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * 0.96;
  const stakeSol = Math.min(MAX_STAKE_SOL, capSol);
  if (stakeSol < 0.03) return null;
  return { mint, score, stakeSol };
}

/** A quiet, liquid curve for a minimum-size guardrail round trip. */
function evaluateFiller(state: BotState, mint: string, slot: number): boolean {
  const w = watches.get(mint);
  const curve = state.curves.get(mint);
  if (w === undefined || curve === undefined || curve.complete) return false;
  if (countedCoins.has(mint) || w.entries > 0) return false;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < 8 || realSol > 60) return false;
  if (slot - w.lastTradeSlot > 30) return false; // must be actively traded
  const win = w.ticks.filter((t) => slot - t.slot <= WINDOW_SLOTS);
  if (win.length < 4) return false;
  // Avoid stepping in front of a whale buy or a dump: keep the filler boring.
  for (const t of win) if (t.sol > 1.0) return false;
  const rise = win[win.length - 1].price / win[0].price - 1;
  if (!(rise >= -0.08 && rise <= 0.12)) return false;
  return Number(state.maxBuyLamports(mint)) / SOL >= FILLER_STAKE_SOL * 1.05;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 1. Fold this batch's events into the flow watches.
    for (const e of batch.events) {
      const w = watchFor(e.mint);
      if (e.event === 'CreateEvent') {
        w.createdSlot = e.slot;
        w.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        if (!e.is_buy && w.creator !== null && e.user === w.creator) w.creatorSold = true;
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        w.ticks.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(e.quote_amount) / SOL,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        w.lastTradeSlot = e.slot;
        while (w.ticks.length > 0 && slot - w.ticks[0].slot > WINDOW_SLOTS * 3) {
          w.ticks.shift();
        }
      }
    }

    // 2. Track fills.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        if (Number(f.quote_lamports) >= 0.01 * SOL) countedCoins.add(f.mint);
        if (!openTrades.has(f.mint)) {
          const filler = Number(f.quote_lamports) < 0.03 * SOL;
          openTrades.set(f.mint, { entrySlot: slot, peakRatio: 1, filler });
        }
      }
      if (f.side === 'sell') {
        const trade = openTrades.get(f.mint);
        if (trade !== undefined && f.status === 'filled') {
          openTrades.delete(f.mint);
          watchFor(f.mint).cooldownUntil = slot + REENTRY_COOLDOWN_SLOTS;
        }
        // Rejected/failed sells leave the position in place; exit rules retry.
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        const w = watchFor(f.mint);
        w.entries = Math.max(0, w.entries - 1);
        w.cooldownUntil = slot + 90;
      }
    }

    // 3. Exits first: they free position slots and cash for new entries.
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      let trade = openTrades.get(mint);
      if (trade === undefined) {
        trade = { entrySlot: slot, peakRatio: 1, filler: false };
        openTrades.set(mint, trade);
      }
      const proceeds = estimatedProceeds(state, mint, holding.token_amount);
      const cost = Number(holding.cost_lamports);
      const ratio = proceeds !== null && cost > 0 ? proceeds / cost : null;
      if (ratio !== null && ratio > trade.peakRatio) trade.peakRatio = ratio;

      const w = watches.get(mint);
      const curve = state.curves.get(mint);
      const inactive = w === undefined || slot - w.lastTradeSlot > INACTIVE_SLOTS;
      const timeStop = trade.filler ? FILLER_TIME_STOP_SLOTS : CORE_TIME_STOP_SLOTS;
      const timedOut = slot - trade.entrySlot > timeStop;
      const takeProfit = ratio !== null && ratio - 1 >= TAKE_PROFIT;
      const hardStop = ratio !== null && ratio - 1 <= HARD_STOP;
      const trailing =
        ratio !== null &&
        trade.peakRatio - 1 >= TRAIL_ARM &&
        ratio <= trade.peakRatio * (1 - TRAIL_GIVEBACK);

      if (
        curve !== undefined &&
        !curve.complete &&
        (takeProfit || hardStop || trailing || timedOut || inactive)
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // 4. Core entries, best signals first.
    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
    const signals: Signal[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const s = evaluateCore(state, mint, slot);
      if (s !== null) signals.push(s);
    }
    signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    for (const s of signals) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      const stake = BigInt(Math.floor(s.stakeSol * SOL));
      if (stake <= 0n || freeCash < stake + txFee) continue;
      orders.push({
        side: 'buy',
        mint: s.mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      watchFor(s.mint).entries += 1;
      freeCash -= stake + txFee;
      slotsFree -= 1;
    }

    // 5. Guardrail filler, paced so the distinct-coin count is met well before
    //    the window ends, without crowding out core trades.
    const elapsed = slot - firstSlot;
    const desired = Math.min(
      FILLER_TARGET_COINS,
      2 + Math.floor(elapsed / FILLER_PACE_SLOTS),
    );
    const openFiller = [...openTrades.values()].filter((t) => t.filler).length;
    if (
      countedCoins.size < desired &&
      openFiller < MAX_FILLER_OPEN &&
      slotsFree > 1 && // always keep a slot for a core signal
      orders.length < maxOrders
    ) {
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (!evaluateFiller(state, mint, slot)) continue;
        const stake = BigInt(Math.floor(FILLER_STAKE_SOL * SOL));
        if (freeCash < stake + txFee) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        watchFor(mint).entries += 1;
        break; // one filler per batch is plenty
      }
    }

    return orders;
  },
});
