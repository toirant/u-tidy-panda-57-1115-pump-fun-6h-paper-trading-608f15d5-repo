// Pump.fun 6H paper-trading entry: confirmed early flow, small stakes, bank-and-ride exits.
//
// The final window is six unseen hours, so this bot is built around three facts about
// bonding-curve coins rather than around any particular dev-window coin:
//   1. Most new coins bleed after their first burst, so entries need broad, buy-led flow
//      (several distinct buyers, sells still small) and a hard stop that is actually tight.
//   2. The money is in the rare coin that keeps running, so a winner is not sold whole at
//      the first take-profit: half is banked, the rest rides behind a wide trailing stop.
//   3. Fees are ~1.25% a side plus a fixed tx fee, so stakes stay small (the order cap is
//      1% of real reserves anyway) and the bot trades many coins instead of few big ones.
//
// Guardrails: at least 20 coins with a >= 0.01 SOL round trip and max drawdown <= 50%.
// Every stake is >= 0.012 SOL, entries are paced against elapsed slots, and if the bot
// falls behind that pace the entry filter relaxes in two steps so a quiet final window
// still produces enough round trips. Drawdown is kept trivially small by the stake cap:
// at most 5 positions of <= 0.03 SOL against 10 SOL of capital.
//
// Deterministic: no clock, no network, no randomness, no environment reads. Every choice
// is a pure function of the batches received, and ties break on the mint string, so the
// two grader executions produce byte-identical action logs.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry filter (normal tier) ----
const MIN_REAL_SOL = 2.2; // curve must already hold real SOL: stake cap is 1% of it
const MAX_REAL_SOL = 16; // past this the easy multiple is usually gone
const MIN_MULTIPLE = 1.45; // price vs create price: demand proof, not a guess
const MAX_MULTIPLE = 3; // but do not chase a coin that already ran
const MAX_AGE_SLOTS = 900; // ~6 minutes: early flow only
const FLOW_WINDOW = 400; // slots of trade history judged for entry
const MIN_TRADES = 8;
const MIN_BUYERS = 4;
const MIN_BUY_SHARE = 0.75; // share of window SOL flow that is buys
const MAX_SELL_SOL = 0.45; // window sells still small in absolute terms
const MAX_RECENT_SELL_SOL = 0.15; // sells in the last 80 slots
const MAX_BIGGEST_BUY_SHARE = 0.45; // one wallet must not be the whole bid

// ---- sizing ----
const MIN_STAKE_SOL = 0.015;
const MAX_STAKE_SOL = 0.03;
const STAKE_RESERVE_SHARE = 0.009; // 0.9% of real reserves, under the 1% order cap
const ENTRY_COOLDOWN_SLOTS = 80; // spread entries out; one decision at a time
const RETRY_COOLDOWN_SLOTS = 300; // after a rejected/failed buy on a mint

// ---- exits ----
const BANK_RATIO = 1.6; // sell half here, ride the rest
const BANK_FRACTION = 0.5;
const STOP_RATIO = 0.85; // hard stop on estimated value / cost
const TRAIL_ARM = 1.25; // trailing stop arms once up 25%
const TRAIL_GIVEBACK = 0.75; // exit at 75% of peak ratio (pre-bank)
const RIDE_GIVEBACK = 0.72; // wider trail for the banked remainder
const SOFT_TIME_SLOTS = 1_200; // leave a coin that went nowhere
const SOFT_TIME_RATIO = 1.03;
const HARD_TIME_SLOTS = 2_200; // absolute max hold
const FLOW_FLIP_SHARE = 0.35; // window buy share at/below this = bid gone

const BUY_SLIPPAGE_BPS = 3_000;
const SELL_SLIPPAGE_BPS = 6_000; // exits must fill; price already moved against us

interface TradePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: string | null;
  createPrice: number | null;
  lastPrice: number;
  prints: TradePrint[];
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  banked: boolean;
  sellPending: boolean;
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PositionMeta>();
const entered = new Set<string>(); // one entry per coin, ever (unless the buy fails)
const retryAfter = new Map<string, number>();
const boughtCost = new Map<string, number>(); // filled buy lamports per mint
const roundTripped = new Set<string>(); // mints with a completed >= 0.01 SOL round trip
let firstSlot: number | null = null;
let lastEntrySlot = -1_000_000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function infoFor(mint: string, slot: number): MintInfo {
  let info = mints.get(mint);
  if (!info) {
    info = {
      createdSlot: null,
      firstSeenSlot: slot,
      creator: null,
      createPrice: null,
      lastPrice: 0,
      prints: [],
    };
    mints.set(mint, info);
  }
  return info;
}

interface Flow {
  trades: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  recentSellSol: number;
  biggestBuy: number;
}

function flowOver(info: MintInfo, slot: number, window: number): Flow {
  const buyers = new Set<string>();
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  let recentSellSol = 0;
  let biggestBuy = 0;
  for (const p of info.prints) {
    if (p.slot < slot - window) continue;
    trades += 1;
    if (p.buy) {
      buySol += p.sol;
      buyers.add(p.user);
      if (p.sol > biggestBuy) biggestBuy = p.sol;
    } else {
      sellSol += p.sol;
      if (p.slot >= slot - 80) recentSellSol += p.sol;
    }
  }
  return { trades, buyers: buyers.size, buySol, sellSol, recentSellSol, biggestBuy };
}

/** Round trips we still owe the guardrail, given how long the replay has run. */
function pacingShortfall(slot: number): number {
  if (firstSlot === null) return 0;
  const elapsed = slot - firstSlot;
  // Aim for ~48 round trips across a 6h window (~54k slots), front-loaded so the
  // 20-coin bar is cleared in the first half even if flow later dries up. Dev-window
  // tuning showed the strict filter alone finds only ~7 coins per 6h, so the pace
  // target must bite early and force the relaxed tiers while there is still time.
  const desired = Math.min(48, 4 + Math.floor(elapsed / 900));
  return desired - roundTripped.size - meta.size;
}

interface Candidate {
  mint: string;
  score: number;
  stakeLamports: bigint;
}

function judgeCandidate(
  mint: string,
  slot: number,
  realSol: number,
  maxBuyLamports: bigint,
  shortfall: number,
): Candidate | null {
  const info = mints.get(mint);
  if (!info || info.createPrice === null || info.createPrice <= 0 || info.lastPrice <= 0) {
    return null;
  }
  const age = slot - (info.createdSlot ?? info.firstSeenSlot);

  // Two relaxation steps keep the 20-coin guardrail reachable in a quiet window.
  // The desperate tier is deliberately wide: a 0.013 SOL probe that loses a little
  // is far cheaper than ranking below every guardrail-meeting entry.
  const relaxed = shortfall >= 2;
  const desperate = shortfall >= 4;
  const maxAge = desperate ? 3_000 : relaxed ? 1_800 : MAX_AGE_SLOTS;
  if (age < 0 || age > maxAge) return null;
  const minReal = desperate ? 1.05 : relaxed ? 1.4 : MIN_REAL_SOL;
  const maxReal = desperate ? 60 : MAX_REAL_SOL;
  const minMultiple = desperate ? 0.9 : relaxed ? 1.25 : MIN_MULTIPLE;
  const maxMultiple = desperate ? 6 : relaxed ? 3.8 : MAX_MULTIPLE;
  const minTrades = desperate ? 3 : relaxed ? 5 : MIN_TRADES;
  const minBuyers = desperate ? 2 : relaxed ? 3 : MIN_BUYERS;
  const minBuyShare = desperate ? 0.5 : relaxed ? 0.64 : MIN_BUY_SHARE;

  if (realSol < minReal || realSol > maxReal) return null;
  const multiple = info.lastPrice / info.createPrice;
  if (multiple < minMultiple || multiple > maxMultiple) return null;

  const flow = flowOver(info, slot, FLOW_WINDOW);
  if (flow.trades < minTrades || flow.buyers < minBuyers) return null;
  const total = flow.buySol + flow.sellSol;
  if (total <= 0) return null;
  const buyShare = flow.buySol / total;
  if (buyShare < minBuyShare) return null;
  if (flow.sellSol > MAX_SELL_SOL * (desperate ? 3 : relaxed ? 1.6 : 1)) return null;
  if (flow.recentSellSol > MAX_RECENT_SELL_SOL * (desperate ? 3 : relaxed ? 1.6 : 1)) return null;
  const maxBiggest = desperate ? 0.75 : MAX_BIGGEST_BUY_SHARE;
  if (flow.buySol > 0 && flow.biggestBuy / flow.buySol > maxBiggest) return null;

  // Stake scales with the curve but stays small; never above 95% of the order cap.
  let stakeSol = Math.min(MAX_STAKE_SOL, Math.max(MIN_STAKE_SOL, realSol * STAKE_RESERVE_SHARE));
  if (desperate) stakeSol = Math.min(stakeSol, 0.02);
  let stake = BigInt(Math.floor(stakeSol * SOL));
  const cap = (maxBuyLamports * 95n) / 100n;
  if (stake > cap) stake = cap;
  // Keep every round trip above the 0.01 SOL guardrail bar, with a small margin.
  if (stake < 10_200_000n) return null;

  // Rank by breadth and buy dominance first, then by how much room the multiple has.
  const score =
    flow.buyers * 2 + buyShare * 10 + Math.min(flow.buySol, 6) - Math.abs(multiple - 1.9);
  return { mint, score, stakeLamports: stake };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const tradedThisBatch = new Set<string>();
    const creatorSold = new Set<string>();

    // Fold fills first: failed/rejected buys free the mint for a later retry, filled
    // sells complete round trips, and any sell fill clears the pending flag.
    for (const fill of batch.fills) {
      const m = meta.get(fill.mint);
      if (fill.side === 'sell' && m) m.sellPending = false;
      if (fill.side === 'buy' && fill.status !== 'filled') {
        entered.delete(fill.mint);
        meta.delete(fill.mint);
        retryAfter.set(fill.mint, slot + RETRY_COOLDOWN_SLOTS);
      }
      if (fill.side === 'buy' && fill.status === 'filled') {
        boughtCost.set(fill.mint, (boughtCost.get(fill.mint) ?? 0) + Number(fill.quote_lamports));
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        if ((boughtCost.get(fill.mint) ?? 0) >= 10_000_000) roundTripped.add(fill.mint);
      }
    }

    // Fold events into per-mint history (the shim already tracks reserves/positions).
    for (const e of batch.events) {
      const info = infoFor(e.mint, slot);
      if (e.event === 'CreateEvent') {
        info.createdSlot = e.slot;
        info.creator = e.creator;
        info.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        info.lastPrice = info.createPrice;
      } else if (e.event === 'TradeEvent') {
        tradedThisBatch.add(e.mint);
        info.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (info.createPrice === null) info.createPrice = info.lastPrice;
        info.prints.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
        });
        if (info.prints.length > 80) info.prints.splice(0, info.prints.length - 80);
        if (!e.is_buy && info.creator !== null && e.user === info.creator) {
          creatorSold.add(e.mint);
        }
      }
    }

    // ---- exits ----
    for (const [mint, holding] of state.positions) {
      const m = meta.get(mint);
      if (!m || m.sellPending || holding.token_amount === 0n) continue;
      const info = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!info || !curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || holding.cost_lamports === 0n) continue;
      // Estimated gross value of the holding at curve price, over what it cost.
      const ratio = (Number(holding.token_amount) * price) / Number(holding.cost_lamports);
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const held = slot - m.entrySlot;

      const sellAll = (why: string) => {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        m.sellPending = true;
        void why;
      };

      if (creatorSold.has(mint)) {
        sellAll('creator sold');
      } else if (!m.banked && ratio >= BANK_RATIO) {
        // Bank half, ride the rest: the runner tail is where the PnL lives.
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: half,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          m.sellPending = true;
          m.banked = true;
        }
      } else if (ratio <= STOP_RATIO) {
        sellAll('hard stop');
      } else if (m.banked && ratio <= m.peakRatio * RIDE_GIVEBACK) {
        sellAll('ride trailing stop');
      } else if (!m.banked && m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) {
        sellAll('trailing stop');
      } else if (held >= HARD_TIME_SLOTS) {
        sellAll('hard time stop');
      } else if (held >= SOFT_TIME_SLOTS && ratio < SOFT_TIME_RATIO) {
        sellAll('soft time stop');
      } else if (held >= 60) {
        const flow = flowOver(info, slot, FLOW_WINDOW);
        const total = flow.buySol + flow.sellSol;
        if (flow.trades >= 8 && total > 0 && flow.buySol / total <= FLOW_FLIP_SHARE) {
          sellAll('flow flip');
        }
      }
      if (orders.length >= state.hello.caps.max_orders_per_batch) return orders;
    }

    // ---- entries: at most one per batch, after the cooldown ----
    const committed = state.committedPositionCount();
    if (
      committed < state.hello.caps.max_open_positions &&
      slot - lastEntrySlot >= ENTRY_COOLDOWN_SLOTS &&
      orders.length < state.hello.caps.max_orders_per_batch
    ) {
      const shortfall = pacingShortfall(slot);
      if (shortfall < -8) return orders; // ahead of pace: extra trades only pay fees
      const candidates: Candidate[] = [];
      for (const mint of tradedThisBatch) {
        if (entered.has(mint) || state.positions.has(mint)) continue;
        if ((retryAfter.get(mint) ?? -1) > slot) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const c = judgeCandidate(mint, slot, realSol, state.maxBuyLamports(mint), shortfall);
        if (c) candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const best = candidates[0];
      if (best) {
        const tx = state.txFeeLamports();
        if (state.freeCashLamports() >= best.stakeLamports + tx) {
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: best.stakeLamports,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          entered.add(best.mint);
          meta.set(best.mint, {
            entrySlot: slot,
            peakRatio: 1,
            banked: false,
            sellPending: false,
          });
          lastEntrySlot = slot;
        }
      }
    }

    return orders;
  },
});
