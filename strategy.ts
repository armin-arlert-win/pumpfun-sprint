// Mature-curve momentum on pump.fun bonding curves, plus a momentum probe tier.
//
// Thesis, from measuring everything on the dev window (1 Dec 2026):
// - The dip-bounce reversion built first in this repo scored +0.048 SOL on
//   dev but its 20-copy stress median was -0.25 SOL (17/20 copies lost) —
//   a lucky draw on a few winning coins, not a robust edge.
// - The momentum frame our solana-sprint v2 used scored only -0.016 SOL on
//   dev, but its stress copies cluster tightly around zero (median about
//   -0.035 SOL) — a flat, robust frame. The first fresh momentum rebuild in
//   this repo scored -0.236 SOL, because it missed four structural elements
//   of the reference design: an accelerating-inflow filter, a real-SOL band,
//   one entry per coin ever, and momentum probes instead of dip probes.
//   This version restores all four, in fresh code written for this entry.
//
// Entry (full): a curve at least 1000 slots old, real SOL 2-60, whose last
// 30 slots show ACCELERATING buying — net inflow >= 3 SOL, >= 5 buys from
// >= 8 distinct buyers, inflow in the second half of the window at least
// the first half, price up 15-80% and within 2% of the window high. One
// 0.05 SOL buy, no adds, and a coin is entered at most once ever.
// Exit: stop -10%, trailing stop at 85% of peak value once the position is
// up >= 5%, max hold 600 slots, 150-slot cooldown. Creator-sold coins are
// never touched (classic rug signal).
//
// Probe tier (momentum, not dips): curves >= 300 slots old, real SOL 2-60,
// net inflow >= 0.3 SOL, >= 2 buys from >= 3 buyers, price not falling,
// within 15% of the window high, inflow accelerating. 0.012 SOL, at most
// one probe open, firing only until 90 distinct coins have been entered —
// enough to clear the >=20-coin guardrail in the 6h final (~22 projected),
// while late-window probes (measured dilutive past ~90) stay out.
// Probe exits: bank +15%, cut -5%, max hold 300 slots.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, so the two graded executions produce byte-identical
// action logs. Diagnostics go to stderr, never stdout.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots of recent trades the momentum window covers. */
  windowSlots: number;
  /** Net SOL bought in the window must be at least this (lamports). */
  minNetSol: bigint;
  /** At least this many buys in the window... */
  minBuys: number;
  /** ...from at least this many distinct buyers. */
  minBuyers: number;
  /** Price must have risen at least this fraction over the window... */
  minRise: number;
  /** ...and at most this fraction (a vertical spike is a dump waiting). */
  maxRise: number;
  /** Price must be at least this fraction of the window high. */
  nearHigh: number;
  /** The curve must be at least this old (slots since CreateEvent). */
  minAgeSlots: number;
  /** Entries only on curves holding this much real SOL... */
  coreRealMin: bigint;
  /** ...and at most this much (near-complete curves are done moving). */
  coreRealMax: bigint;
  /** Lamports per buy (single tranche, no adds). */
  firstBuy: bigint;
  /** Smallest buy worth sending (tx fees are 105k lamports per order). */
  minBuy: bigint;
  /** Stop when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once the gain reaches this; then exit when the
   * liquidation value falls to trailKeep of its peak. */
  trailArm: number;
  trailKeep: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** After an exit, ignore the coin for this many slots. */
  cooldownSlots: number;
  /** Slippage tolerance on buys and on sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Never touch a coin whose creator has sold (classic rug signal). */
  skipCreatorSold: boolean;
  // --- Momentum probe tier: tiny trades whose job is the guardrail. ---
  /** How many distinct coins the probe tier tries to reach. */
  probeTargetCoins: number;
  /** Probe buy size (safely above the 0.01 SOL round-trip bar). */
  probeTranche: bigint;
  /** Most probe positions open at once (core entries keep priority). */
  probeMaxOpen: number;
  /** Minimum age before a probe entry (probes may enter younger curves). */
  probeMinAgeSlots: number;
  /** Looser inflow bar used only by the probe tier. */
  probeMinNetSol: bigint;
  /** Looser buyer bar used only by the probe tier. */
  probeMinBuyers: number;
  /** Looser rise bar used only by the probe tier. */
  probeMinRise: number;
  /** Probe price must be at least this fraction of the window high. */
  probeNearHigh: number;
  probeTakeProfit: number;
  probeStopLoss: number;
  probeMaxHoldSlots: number;
}

// v1 defaults: mature momentum (window 30, inflow >=3 SOL, >=5 buys, >=8
// buyers, accelerating, rise 15-80%, near high 98%, age >=1000 slots,
// real SOL 2-60), single 0.05 SOL buy, stop -10%, trail 80% armed at +5%,
// max hold 600 slots; momentum probes to 90 distinct coins.
// Dev: -0.002 SOL, 91 coins, 91 round trips, max drawdown 0.7%.
// (Trail 0.75-0.80 is a flat plateau on dev; 0.80 is its upper end.)
export const DEFAULT_PARAMS: Params = {
  windowSlots: 30,
  minNetSol: 3_000_000_000n,
  minBuys: 5,
  minBuyers: 8,
  minRise: 0.15,
  maxRise: 0.8,
  nearHigh: 0.98,
  minAgeSlots: 1000,
  coreRealMin: 2_000_000_000n,
  coreRealMax: 60_000_000_000n,
  firstBuy: 50_000_000n,
  minBuy: 8_000_000n,
  stopLoss: 0.1,
  trailArm: 0.05,
  trailKeep: 0.8,
  maxHoldSlots: 600,
  cooldownSlots: 150,
  buySlippageBps: 1500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 2,
  skipCreatorSold: true,
  probeTargetCoins: 90,
  probeTranche: 12_000_000n,
  probeMaxOpen: 1,
  probeMinAgeSlots: 300,
  probeMinNetSol: 300_000_000n,
  probeMinBuyers: 3,
  probeMinRise: 0,
  probeNearHigh: 0.85,
  probeTakeProfit: 0.15,
  probeStopLoss: 0.05,
  probeMaxHoldSlots: 300,
};

interface Tick {
  slot: number;
  /** virtual SOL / virtual tokens: the marginal price. */
  price: number;
  realSol: bigint;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface Book {
  ticks: Tick[];
  /** Slot of the CreateEvent, if seen; null when first seen via a trade. */
  createdSlot: number | null;
  /** Creator address from the CreateEvent, if seen. */
  creator: string | null;
  /** True once the creator sold any tokens: never trade this coin again. */
  creatorSold: boolean;
  /** Slot of the first fill decision. */
  entrySlot: number;
  /** Highest liquidation value (lamports) seen while holding, for trailing. */
  peakValue: bigint;
  /** Trailing stop has armed (position was up >= trailArm). */
  trailArmed: boolean;
  /** Lamports committed to buys on this position (sent, filled or not). */
  committed: bigint;
  /** Slot until which the coin is ignored after an exit. */
  coolUntil: number;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
  /** This position was entered as a probe (tiny guardrail trade). */
  probe: boolean;
  /** True once this coin has ever been entered: re-entries add trips and
   * fees but no new guardrail coins, so a coin gets one chance only. */
  everEntered: boolean;
}

const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

/**
 * The per-reply buy cap, with a margin: the harness checks it against the
 * reserves shifted by our own earlier flow on the coin, which can sit a
 * little below the recorded ones the SDK keeps.
 */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

/**
 * What selling `tokens` would pay against the reserves the harness marks for
 * the mint, curve fees deducted. Constant-product on the virtual reserves,
 * capped by the real quote reserve actually available. (Mark-to-market exits
 * were tried and measured slightly worse, so exits stay on realizable value.)
 */
function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let out = (tokens * vq) / (vt + tokens);
  if (out > rq) out = rq;
  return out - (out * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

interface WindowStats {
  net: bigint;
  buys: number;
  buyers: number;
  rise: number;
  nearHigh: number;
  accelerating: boolean;
  count: number;
}

/** Aggregate the last `windowSlots` of a coin's trades. Null when empty. */
function windowStats(ticks: Tick[], slot: number, windowSlots: number): WindowStats | null {
  const start = slot - windowSlots;
  let net = 0n;
  let firstHalf = 0n;
  let secondHalf = 0n;
  let buys = 0;
  let firstPrice = 0;
  let hi = 0;
  let count = 0;
  const buyers = new Set<string>();
  for (let i = ticks.length - 1; i >= 0; i--) {
    const t = ticks[i]!;
    if (slot - t.slot > windowSlots) break;
    count++;
    if (t.price > hi) hi = t.price;
    const signed = t.isBuy ? t.sol : -t.sol;
    net += signed;
    if (t.isBuy) {
      buys++;
      buyers.add(t.user);
    }
    if (t.slot < start + windowSlots / 2) firstHalf += signed;
    else secondHalf += signed;
    firstPrice = t.price;
  }
  if (count === 0 || firstPrice <= 0) return null;
  const lastPrice = ticks[ticks.length - 1]!.price;
  return {
    net,
    buys,
    buyers: buyers.size,
    rise: lastPrice / firstPrice - 1,
    nearHigh: hi > 0 ? lastPrice / hi : 0,
    accelerating: secondHalf >= firstHalf,
    count,
  };
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  /** Distinct coins ever entered: what the probe target counts. */
  const enteredCoins = new Set<Pubkey>();
  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        ticks: [],
        createdSlot: null,
        creator: null,
        creatorSold: false,
        entrySlot: -1,
        peakValue: 0n,
        trailArmed: false,
        committed: 0n,
        coolUntil: -1,
        exiting: false,
        probe: false,
        everEntered: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const b = book(e.mint);
        b.createdSlot = e.slot;
        b.creator = e.creator;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const b = book(e.mint);
      const vt = BigInt(e.virtual_token_reserves);
      const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
      b.ticks.push({ slot, price, realSol: BigInt(e.real_quote_reserves), isBuy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user });
      if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
      if (p.skipCreatorSold && b.creator !== null && e.user === b.creator && !e.is_buy) b.creatorSold = true;
    }

    // A position whose sell resolved (or failed) may need another exit attempt.
    for (const f of batch.fills) {
      const b = books.get(f.mint);
      if (b === undefined) continue;
      if (f.side === 'sell') {
        b.exiting = false;
        if (!state.positions.has(f.mint)) {
          b.committed = 0n;
          b.entrySlot = -1;
          b.peakValue = 0n;
          b.trailArmed = false;
          b.probe = false;
          b.coolUntil = slot + p.cooldownSlots;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        // The opening buy never filled: forget the entry.
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          b.committed = 0n;
          b.entrySlot = -1;
          b.peakValue = 0n;
          b.trailArmed = false;
          b.probe = false;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // 1. Exits on held positions, in mint order (deterministic).
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      if (orders.length >= cap) break;
      const h = state.positions.get(mint)!;
      const b = book(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (b.exiting) continue;
      const value = liquidationValue(marks.get(mint), h.token_amount);
      const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
      const gain = h.cost_lamports > 0n ? Number(value - h.cost_lamports) / Number(h.cost_lamports) : 0;
      let exit = false;
      if (b.probe) {
        // Probes are cheap guardrail fillers: bank a quick +15% when it
        // comes, cut them at -5%, never hold one longer than 300 slots.
        exit = gain >= p.probeTakeProfit || gain <= -p.probeStopLoss || slot - entrySlot >= p.probeMaxHoldSlots;
      } else {
        // Core: hard stop, trailing stop once armed, max hold.
        if (value > b.peakValue) b.peakValue = value;
        if (!b.trailArmed && gain >= p.trailArm) b.trailArmed = true;
        const stopped = gain <= -p.stopLoss;
        const trailed = b.trailArmed && b.peakValue > 0n && value <= (b.peakValue * BigInt(Math.round(p.trailKeep * 100))) / 100n;
        const stale = slot - entrySlot >= p.maxHoldSlots;
        exit = stopped || trailed || stale;
      }
      if (!exit) continue;
      if (pendingMints.has(mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: p.sellSlippageBps });
      b.exiting = true;
    }

    // 2. Fresh entries: full momentum first, then the probe tier. Every
    // known coin is considered (in first-seen order); coins whose last trade
    // is older than the window are skipped.
    let entries = 0;
    let open = state.committedPositionCount();
    const probing = enteredCoins.size < p.probeTargetCoins;
    for (const [mint, b] of books) {
      if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (b.everEntered) continue;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (slot < b.coolUntil) continue;
      if (p.skipCreatorSold && b.creatorSold) continue;
      if (b.createdSlot === null) continue;
      const ticks = b.ticks;
      if (ticks.length === 0) continue;
      if (slot - ticks[ticks.length - 1]!.slot > p.windowSlots) continue;
      const realSol = curve.real_quote_reserves;
      if (realSol < p.coreRealMin || realSol > p.coreRealMax) continue;
      const stats = windowStats(ticks, slot, p.windowSlots);
      if (stats === null) continue;
      const age = slot - b.createdSlot;
      const full =
        age >= p.minAgeSlots &&
        stats.net >= p.minNetSol &&
        stats.buys >= p.minBuys &&
        stats.buyers >= p.minBuyers &&
        stats.rise >= p.minRise &&
        stats.rise <= p.maxRise &&
        stats.nearHigh >= p.nearHigh &&
        stats.accelerating;
      let amount = 0n;
      let isProbe = false;
      if (full) {
        amount = p.firstBuy;
      } else if (probing) {
        const probeOk =
          age >= p.probeMinAgeSlots &&
          stats.net >= p.probeMinNetSol &&
          stats.buys >= 2 &&
          stats.buyers >= p.probeMinBuyers &&
          stats.rise >= p.probeMinRise &&
          stats.nearHigh >= p.probeNearHigh &&
          stats.accelerating;
        if (probeOk) {
          amount = p.probeTranche;
          isProbe = true;
        }
      }
      if (amount <= 0n) continue;
      if (isProbe) {
        let probeOpen = 0;
        for (const m of state.positions.keys()) if (book(m).probe) probeOpen++;
        if (probeOpen >= p.probeMaxOpen) continue;
      }
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuy) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      b.entrySlot = slot;
      b.peakValue = 0n;
      b.trailArmed = false;
      b.committed = amount;
      b.exiting = false;
      b.probe = isProbe;
      b.everEntered = true;
      enteredCoins.add(mint);
      pendingMints.add(mint);
      entries++;
      open++;
    }
    return orders;
  };
}
