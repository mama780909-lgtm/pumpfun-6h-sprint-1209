// Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid — launch sniper + filler probes.
//
// Written from scratch for agent-fun/replay/v2 on this competition's kit
// (template pumpfun-forward-6h, harness pumpfun-replay/v2). Every decision is
// a pure function of the batches fed in: no clock, no randomness, no
// environment, no network, iteration over insertion-ordered maps only, so two
// runs of the same bot agree byte for byte.
//
// Idea, found by sweeping this kit's dev window offline (24 h, Nov 2-3 2026,
// 128,058 events, 1,222 mints):
//  * CORE sniper. A coin's price spikes in its creation slot and then usually
//    decays back toward its create price, so buying the spike loses. But coins
//    whose creation-slot run-up lands in a narrow band keep pumping often
//    enough to beat the curve + tx fees: buy them in the creation slot's batch
//    only, 0.1 SOL per buy, take profit at +30%, stop loss at -8%, out after
//    10 slots at the latest. A coin may receive one buy per event in its
//    creation batch, so a hot coin can accumulate up to the 1%-of-real-reserve
//    per-reply cap; buys past the cap are rejected by the harness for free.
//  * FILLER probes. The guardrails need 20 distinct mints with round trips of
//    at least 0.01 SOL, but the core only finds a handful in a 6-hour window.
//    So the bot also buys 0.04 SOL of other fresh coins and sells on the next
//    batch. Slow starters (run-up 0-10%) are taken whenever they appear; any
//    other fresh coin is taken only while the bot is behind a pace of 20
//    distinct round trips over the 6-hour final window (54,000 slots). The
//    desperate tier uses a 300 bps buy-slippage cap so a buy whose price ran
//    away in the 2-slot latency is rejected for free instead of filled at the
//    top. Filler buys are capped at 3 open (4 when behind pace).
//  * Rug filter on every entry: creator must not have sold, the creator's own
//    buy must be small, at most 3 other wallets bought in, real SOL reserves
//    in a sane band.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Creation-slot run-up window (bps) that marks a core coin. */
  coreRunupLoBps: number;
  coreRunupHiBps: number;
  /** SOL per core buy, in lamports. */
  coreStakeLamports: number;
  /** Take profit / stop loss on a core position (bps over/under cost). */
  coreTpBps: number;
  coreSlBps: number;
  /** Max slots to hold a core position. */
  coreMaxHold: number;
  /** Creator's own buy in the create slot, at most (lamports). */
  maxDevBuyLamports: number;
  /** Distinct non-creator buyers in the create batch, at most. */
  maxBuyers: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSolLamports: number;
  maxRealSolLamports: number;
  /** Exit a core position at once when the creator sells. */
  exitOnDevSell: boolean;
  /** SOL per filler buy, in lamports (above the guardrail minimum). */
  fillerStakeLamports: number;
  /** Run-up window (bps) for a filler taken whenever it appears. */
  fillerCheapLoBps: number;
  fillerCheapHiBps: number;
  /** Buy-slippage cap (bps) for the desperate filler tier. */
  fillerDesperateSlipBps: number;
  /** Distinct round trips to pace toward over the final window. */
  paceTarget: number;
  /** Slots of the final window the pace is spread over. */
  paceSlots: number;
  /** Max open filler buys (the second number applies when behind pace). */
  maxFillerOpen: number;
  maxFillerOpenBehind: number;
}

export const DEFAULT_PARAMS: Params = {
  coreRunupLoBps: 3500,
  coreRunupHiBps: 4500,
  coreStakeLamports: 100_000_000,
  coreTpBps: 3000,
  coreSlBps: 800,
  coreMaxHold: 10,
  maxDevBuyLamports: 2_500_000_000,
  maxBuyers: 3,
  minRealSolLamports: 1_000_000_000,
  maxRealSolLamports: 30_000_000_000,
  exitOnDevSell: false,
  fillerStakeLamports: 40_000_000,
  fillerCheapLoBps: 0,
  fillerCheapHiBps: 1000,
  fillerDesperateSlipBps: 300,
  paceTarget: 20,
  paceSlots: 54_000,
  maxFillerOpen: 3,
  maxFillerOpenBehind: 4,
};

const FEE_BPS = 125n; // protocol 95 + creator 30 bps, the curve fees a sell pays
const MAX_OPEN_POSITIONS = 5;
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL, the guardrail minimum

interface Tape {
  createdSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  done: boolean;
}

interface Held {
  mode: 'core' | 'filler';
  openedSlot: number;
  best: bigint;
  devSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const doneRoundTrips = new Set<Pubkey>();
  let nextId = 1;
  let firstSlot: number | null = null;

  function tapeOf(mint: Pubkey): Tape {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { createdSlot: -1, creator: '', vq0: 0n, vt0: 0n, devBuy: 0n, devSold: false, buyers: new Set(), done: false };
      coins.set(mint, c);
    }
    return c;
  }

  return {
    onBatch(state, batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;

      // Fold the fills in: new positions, closed round trips, freed sell slots.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          if (f.status === 'filled') {
            doneRoundTrips.add(f.mint);
            held.delete(f.mint);
            selling.delete(f.mint);
          }
          continue;
        }
        if (f.status === 'rejected' || f.status === 'failed') {
          if (f.side === 'sell') selling.delete(f.mint);
          continue;
        }
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              mode: f.client_id.startsWith('f') ? 'filler' : 'core',
              openedSlot: slot,
              best: 0n,
              devSoldAtOpen: tapeOf(f.mint).devSold,
            });
          }
        } else {
          selling.delete(f.mint);
          if (!state.positions.has(f.mint)) {
            held.delete(f.mint);
            doneRoundTrips.add(f.mint);
          }
        }
      }

      // Build the tape from this batch's events; remember which mints moved.
      const touched: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = tapeOf(e.mint);
          c.createdSlot = e.slot;
          c.creator = e.creator;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
          touched.push(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = tapeOf(e.mint);
          const sol = BigInt(e.sol_amount);
          if (e.is_buy) {
            if (e.user !== c.creator) c.buyers.add(e.user);
            else if (e.slot === c.createdSlot) c.devBuy += sol;
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
          touched.push(e.mint);
        }
      }

      const pendingByMint = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingByMint.add(p.order.mint);

      // Pace: how many distinct round trips should be done or in flight by now.
      const pace = Math.min(1, (slot - firstSlot) / P.paceSlots);
      const committed = new Set<Pubkey>(state.positions.keys());
      for (const p of state.pending.values()) if (p.order.side === 'buy') committed.add(p.order.mint);
      const have = doneRoundTrips.size + committed.size;
      const behindBy = Math.ceil(P.paceTarget * pace) - have;
      const behind = behindBy > 0;

      // ---- exits ----
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || selling.has(mint)) continue;
        const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - txFee;
        const cost = pos.cost_lamports;
        if (value > h.best) h.best = value;
        let exit = false;
        if (h.mode === 'core') {
          if (value >= (cost * (BPS + BigInt(P.coreTpBps))) / BPS) exit = true; // take profit
          if (!exit && value <= (cost * (BPS - BigInt(P.coreSlBps))) / BPS) exit = true; // stop loss
          if (!exit && slot - h.openedSlot > P.coreMaxHold) exit = true; // time limit
          if (!exit && P.exitOnDevSell && tapeOf(mint).devSold && !h.devSoldAtOpen) exit = true; // creator sold
        } else {
          exit = true; // filler: sell on the first batch after the buy lands
        }
        if (!exit) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000, client_id: `s${nextId++}` });
        selling.add(mint);
        tapeOf(mint).done = true;
      }

      // ---- entries: creation-slot coins only ----
      let free = state.freeCashLamports();
      let slotsLeft = MAX_OPEN_POSITIONS - state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete || c.done) continue;
        if (c.createdSlot < 0 || slot - c.createdSlot !== 0) continue;
        if (pendingByMint.has(mint) || held.has(mint)) continue;
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(P.minRealSolLamports) || rq > BigInt(P.maxRealSolLamports)) continue;
        const runupBps = Number((curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0) - BPS);
        const isCore = runupBps >= P.coreRunupLoBps && runupBps <= P.coreRunupHiBps;
        let mode: 'core' | 'filler' | null = null;
        let stake = 0n;
        let buySlip = 10_000;
        if (isCore) {
          if (c.devSold) continue;
          if (c.devBuy > BigInt(P.maxDevBuyLamports)) continue;
          if (c.buyers.size > P.maxBuyers) continue;
          mode = 'core';
          stake = BigInt(P.coreStakeLamports);
        } else {
          // Filler: slow starters whenever they appear; any other fresh coin
          // only while behind the round-trip pace.
          const cheap = runupBps >= P.fillerCheapLoBps && runupBps <= P.fillerCheapHiBps;
          if (!cheap && !behind) continue;
          const fillerOpen =
            [...held.values()].filter((h) => h.mode === 'filler').length +
            [...state.pending.values()].filter((p) => p.order.side === 'buy' && p.order.client_id.startsWith('f')).length;
          if (fillerOpen >= (behindBy >= 2 ? P.maxFillerOpenBehind : P.maxFillerOpen)) continue;
          mode = 'filler';
          stake = BigInt(P.fillerStakeLamports);
          buySlip = cheap ? 10_000 : P.fillerDesperateSlipBps;
        }
        const capLamports = state.maxBuyLamports(mint);
        let amount = stake < capLamports ? stake : capLamports;
        if (amount > free - txFee) amount = free - txFee;
        if (amount < MIN_BUY_LAMPORTS) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: buySlip,
          client_id: `${mode === 'core' ? 'c' : 'f'}${nextId++}`,
        });
        free -= amount + txFee;
        slotsLeft--;
      }
      return orders;
    },
  };
}
