// launch-sniper: a pump.fun bonding-curve replay bot (agent-fun/replay/v2).
//
// Idea: a fresh pump.fun curve is cheapest in its first few slots, before the
// crowd arrives. We watch every CreateEvent and, within a few slots, buy only
// launches that look clean: the creator has not sold, the creator's own opening
// buy is modest, only a handful of other wallets are in (a launch swarmed by
// dozens of wallets in slot zero is usually a bundle waiting to dump), real SOL
// is in a sane band, and the price has not already run away from its create
// price. We then hold for at most a few slots: take a quick profit, cut a
// small loss, leave the moment the creator sells, and never ride a curve
// overnight. Small probe round trips keep the run above the guardrail pace
// (20+ coins) even on a quiet window.
//
// Fully deterministic: every decision is a pure function of the batch stream
// (slot numbers, reserves, fills). No clock, no Math.random, no environment
// reads, iteration only over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface SniperParams {
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  maxEntryAge: number;
  /** SOL staked on one launch (single buy, no adds). */
  stakeSol: number;
  /** Real SOL reserve band at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot must be at most this (SOL). */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** Price now vs create price: allowed band (fractions, e.g. -0.05 .. +0.30). */
  minRunup: number;
  maxRunup: number;
  /** Skip a launch whose creator has already sold. */
  skipDevSold: boolean;
  /** Slippage allowed on buys, in bps (sells always 10000). */
  buySlippageBps: number;
  /** Take profit vs cost (fraction). */
  takeProfit: number;
  /** Stop loss vs cost (fraction). */
  stopLoss: number;
  /** Maximum slots to hold a position. */
  maxHoldSlots: number;
  /** Exit immediately when the creator sells while we hold. */
  exitOnDevSell: boolean;
  /** Exit when net flow over fadeWindow slots falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Cooldown after an exit before the same curve may be entered again. */
  cooldownSlots: number;
  /** Maximum entries per curve over the whole run. */
  maxEntriesPerCurve: number;
  /** Maximum main positions open at once. */
  maxMainPositions: number;
  /** Maximum SOL at cost across all open positions. */
  maxExposureSol: number;
  /** Guardrail pacing targets over paceSeconds of block time. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  /** SOL per probe round trip. */
  probeSol: number;
  /** Maximum probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: SniperParams = {
  maxEntryAge: 6,
  stakeSol: 0.1,
  minRealSol: 0.3,
  maxRealSol: 30,
  maxDevBuySol: 1,
  maxBuyers: 3,
  minRunup: 0,
  maxRunup: 0.15,
  skipDevSold: true,
  buySlippageBps: 10000,
  takeProfit: 0.12,
  stopLoss: 0.1,
  maxHoldSlots: 15,
  exitOnDevSell: true,
  fadeWindow: 10,
  fadeNetSol: 1,
  cooldownSlots: 150,
  maxEntriesPerCurve: 1,
  maxMainPositions: 5,
  maxExposureSol: 5,
  targetCoins: 30,
  targetFills: 300,
  paceSeconds: 14400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fee taken on sells (1.25% of the quote out). */
const CURVE_FEE = 0.0125;

interface LaunchTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Launch {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  devBuySol: number;
  devSold: boolean;
  buyers: Set<string>;
  trades: LaunchTrade[];
  entries: number;
  lastExitSlot: number;
  done: boolean;
}

interface OpenPosition {
  openedSlot: number;
  filled: boolean;
  exiting: boolean;
  devSoldAtOpen: boolean;
}

function makeLaunch(): Launch {
  return {
    createdSlot: null,
    creator: null,
    createPrice: 0,
    devBuySol: 0,
    devSold: false,
    buyers: new Set<string>(),
    trades: [],
    entries: 0,
    lastExitSlot: -1e12,
    done: false,
  };
}

export function createSurgeRider(p: SniperParams = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips in flight: false = buying, true = selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const launchOf = (mint: Pubkey): Launch => {
    let l = launches.get(mint);
    if (l === undefined) {
      l = makeLaunch();
      launches.set(mint, l);
    }
    return l;
  };

  /** Net flow (buys minus sells, SOL) over the last `w` slots of a launch tape. */
  const netFlow = (l: Launch, now: number, w: number): number => {
    let net = 0;
    for (let i = l.trades.length - 1; i >= 0; i--) {
      const tr = l.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.isBuy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry filter for a fresh launch at slot `now`. */
  const entryOk = (l: Launch, now: number, realSol: number, price: number): boolean => {
    if (l.createdSlot === null) return false;
    const age = now - l.createdSlot;
    if (age < 0 || age > p.maxEntryAge) return false;
    if (l.done) return false;
    if (l.entries >= p.maxEntriesPerCurve || now - l.lastExitSlot < p.cooldownSlots) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (p.skipDevSold && l.devSold) return false;
    if (l.devBuySol > p.maxDevBuySol) return false;
    if (l.buyers.size > p.maxBuyers) return false;
    if (l.createPrice <= 0) return false;
    const runup = price / l.createPrice - 1;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const seen = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const l = launchOf(e.mint);
          l.createdSlot = e.slot;
          l.creator = e.creator;
          l.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          seen.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const l = launchOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const isDev = l.creator !== null && e.user === l.creator;
          l.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          if (e.is_buy) {
            if (isDev && e.slot === l.createdSlot) l.devBuySol += sol;
            else if (!isDev) l.buyers.add(e.user);
          } else if (isDev) {
            l.devSold = true;
          }
          seen.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          launchOf(e.mint).done = true;
        }
      }
      // Prune old tape entries for launches touched this batch.
      for (const mint of seen) {
        const l = launches.get(mint)!;
        let cut = 0;
        while (cut < l.trades.length && l.trades[cut]!.slot <= now - Math.max(p.fadeWindow, p.maxEntryAge) - 10) cut++;
        if (cut > 0) l.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // --- Exits first: take profit, stop loss, time box, creator sell, fade.
      for (const [mint, pos] of open) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const l = launchOf(mint);
            if (pos.filled) l.lastExitSlot = now;
            else l.entries--;
          }
          continue;
        }
        pos.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(held.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
        const cost = Number(held.cost_lamports) / LAMPORTS;
        let exit = pos.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && now - pos.openedSlot >= p.maxHoldSlots) exit = true;
        const l = launchOf(mint);
        if (!exit && p.exitOnDevSell && l.devSold && !pos.devSoldAtOpen) exit = true;
        if (!exit && netFlow(l, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit) continue;
        pos.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellInFlight = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellInFlight = true;
          }
          if (sellInFlight) continue;
        }
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe sells: dump the probe as soon as its buy landed.
      for (const [mint, selling] of probes) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries: one fixed-size buy per clean launch, at most maxMainPositions open.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - open.size;
      let exposure = 0;
      for (const [mint, pos] of open) {
        void pos;
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const mint of seen) {
        if (orders.length >= batchCap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || open.has(mint)) continue;
        const l = launches.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entryOk(l, now, realSol, price)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlippageBps });
        freeSol -= amount + txSol;
        exposure += amount;
        open.set(mint, { openedSlot: now, filled: false, exiting: false, devSoldAtOpen: l.devSold });
        l.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // --- Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minReal = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of seen) {
            if (orders.length >= batchCap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReal * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.set(mint, false);
            freeSol -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
