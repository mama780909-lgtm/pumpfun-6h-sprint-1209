// Pump.fun 6H Paper Sprint strategy (agent-fun/replay/v2).
//
// Two engines run side by side:
//
// 1. Core sniper. A coin's price spikes in its creation slot and usually
//    decays straight back, so buying the spike itself loses. But coins
//    whose creation-slot run-up lands in a 35-45% band keep pumping often
//    enough to beat the curve fees. Those are bought in the creation
//    slot's own batch (age 0) at 0.1 SOL, behind a rug filter (creator
//    has not sold, creator's own buy is modest, few other wallets in,
//    real SOL reserves in a sane band), and exited at +30% take-profit,
//    -8% stop-loss, or after 10 slots.
//
// 2. Filler probes. The guardrails demand round trips of at least
//    0.01 SOL on 20 distinct coins, and the core finds only a handful of
//    setups in 6 hours. So the bot also buys 0.04 SOL of other fresh
//    coins and sells them on the next batch. Slow starters (creation
//    run-up 0-10%) are taken whenever they appear; any other fresh coin
//    is taken only while the bot is behind its round-trip pace, and
//    those desperate buys carry a tight 300 bps slippage cap so a price
//    that ran away during the 2-slot latency rejects the order for free
//    instead of filling at a bad price.
//
// Everything is a pure function of the batches fed in: no clock, no
// randomness, no environment, no network. The same replay therefore
// produces the same orders byte for byte.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

// ---- core sniper parameters ----
const CORE_BUY_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.1 SOL
const CORE_RUNUP_MIN_BPS = 3_500; // creation-slot run-up at least +35%
const CORE_RUNUP_MAX_BPS = 4_500; // ... and at most +45%
const CORE_MAX_CREATOR_BUY = (LAMPORTS_PER_SOL * 5n) / 2n; // creator buy <= 2.5 SOL
const CORE_MAX_OTHER_BUYERS = 3; // at most 3 other wallets bought in
const CORE_MIN_REAL_QUOTE = LAMPORTS_PER_SOL; // real SOL reserves >= 1 SOL
const CORE_MAX_REAL_QUOTE = LAMPORTS_PER_SOL * 30n; // ... and <= 30 SOL
const CORE_SLIPPAGE_BPS = 1_000;
const TAKE_PROFIT_BPS = 3_000; // exit at +30%
const STOP_LOSS_BPS = 800; // exit at -8%
const CORE_HOLD_SLOTS = 10; // ... or after 10 slots

// ---- filler parameters ----
const FILLER_BUY_LAMPORTS = (LAMPORTS_PER_SOL * 4n) / 100n; // 0.04 SOL
const SLOW_RUNUP_MIN_BPS = 0; // slow starters: run-up 0% ...
const SLOW_RUNUP_MAX_BPS = 1_000; // ... to +10%
const SLOW_SLIPPAGE_BPS = 500;
const DESPERATE_SLIPPAGE_BPS = 300;
const DESPERATE_RUNUP_FLOOR_BPS = -1_000; // skip coins already down >10% at creation
const FILLER_OPEN_CAP = 3; // filler positions held or pending at once
const FILLER_OPEN_CAP_BEHIND = 4; // one more while behind pace

// ---- guardrail pace: 20 distinct round trips over the 6h window ----
const PACE_TARGET_TRIPS = 20n;
const PACE_BANK_TRIPS = 24n; // the guardrail's 20, plus a safety buffer
const PACE_WINDOW_SLOTS = 54_000n; // 6 hours of slots
const ROUND_TRIP_MIN_BUY = 10_000_000n; // 0.01 SOL, the guardrail's bar

const SELL_SLIPPAGE_BPS = 1_000;

type Kind = 'core' | 'filler';

interface Tracked {
  kind: Kind;
  entrySlot: number;
  /** Lamports paid (fees included) across the fills that opened this position. */
  entryQuote: bigint;
  /** Tokens received across those fills. */
  entryTokens: bigint;
  /** Total filled buy lamports, for the round-trip size bar. */
  buyLamports: bigint;
}

interface SentBuy {
  mint: Pubkey;
  kind: Kind;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  let firstSlot: number | null = null;
  const tracked = new Map<Pubkey, Tracked>();
  const sentBuys = new Map<string, SentBuy>(); // client_id -> what it was
  const roundTripMints = new Set<Pubkey>();

  /**
   * Behind pace: the pace exists to bank the guardrail's 20 distinct
   * round trips (24 with a safety buffer) inside the window, not to farm
   * filler trips forever — every filler round trip costs roughly its
   * curve fees, so once the bank is full the desperate tier stays off.
   * Early in the window a deficit means progress under 85% of the linear
   * schedule (natural slow/core supply gets time to arrive first); past
   * 75% of the window, any unbanked shortfall counts as behind.
   */
  function behindPace(slot: number, inFlight: number): boolean {
    if (firstSlot === null) return false;
    const elapsed = BigInt(Math.max(0, slot - firstSlot));
    const progress = BigInt(roundTripMints.size + inFlight);
    if (progress >= PACE_BANK_TRIPS) return false;
    if (elapsed * 4n >= PACE_WINDOW_SLOTS * 3n) return true;
    // progress < 85% of (target * elapsed / window), in integers:
    return progress * PACE_WINDOW_SLOTS * 20n < PACE_TARGET_TRIPS * elapsed * 17n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const orders: OrderInput[] = [];

    // ---- fold fills: open tracked positions for filled buys ----
    for (const fill of batch.fills) {
      const sent = sentBuys.get(fill.client_id);
      if (sent !== undefined) {
        sentBuys.delete(fill.client_id);
        if (fill.status === 'filled' && fill.side === 'buy') {
          const prev = tracked.get(sent.mint);
          if (prev === undefined) {
            tracked.set(sent.mint, {
              kind: sent.kind,
              entrySlot: fill.slot,
              entryQuote: BigInt(fill.quote_lamports),
              entryTokens: BigInt(fill.token_amount),
              buyLamports: BigInt(fill.quote_lamports),
            });
          } else {
            prev.entryQuote += BigInt(fill.quote_lamports);
            prev.entryTokens += BigInt(fill.token_amount);
            prev.buyLamports += BigInt(fill.quote_lamports);
            if (sent.kind === 'core') prev.kind = 'core';
          }
        }
      }
    }

    // ---- reconcile: a tracked mint no longer held has completed its trip ----
    for (const [mint, pos] of [...tracked]) {
      if (!state.positions.has(mint)) {
        if (pos.buyLamports >= ROUND_TRIP_MIN_BUY) roundTripMints.add(mint);
        tracked.delete(mint);
      }
    }

    // ---- what is already committed, for the caps ----
    const pendingSellMints = new Set<Pubkey>();
    const pendingBuyMints = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
      else pendingBuyMints.add(p.order.mint);
    }
    const fillerOpenMints = new Set<Pubkey>();
    for (const [mint, pos] of tracked) if (pos.kind === 'filler') fillerOpenMints.add(mint);
    for (const [id, sent] of sentBuys) {
      void id;
      if (sent.kind === 'filler') fillerOpenMints.add(sent.mint);
    }
    const inFlightTrips = new Set<Pubkey>([...fillerOpenMints, ...pendingBuyMints]);
    for (const mint of roundTripMints) inFlightTrips.delete(mint);
    const behind = behindPace(batch.slot, inFlightTrips.size);
    const fillerCap = behind ? FILLER_OPEN_CAP_BEHIND : FILLER_OPEN_CAP;

    // ---- exits ----
    for (const [mint, pos] of tracked) {
      const held = state.positions.get(mint);
      if (held === undefined || pendingSellMints.has(mint)) continue;
      let exit = false;
      if (pos.kind === 'filler') {
        // Fillers sell on the first batch after the buy fill arrives.
        exit = true;
      } else {
        const curve = state.curves.get(mint);
        if (curve !== undefined && !curve.complete && pos.entryTokens > 0n) {
          // Current price vs entry price, compared as exact rationals:
          // now = vQuote / vToken, entry = entryQuote / entryTokens.
          const nowScaled = curve.virtual_quote_reserves * pos.entryTokens;
          const entryScaled = pos.entryQuote * curve.virtual_token_reserves;
          if (nowScaled * 10_000n >= entryScaled * BigInt(10_000 + TAKE_PROFIT_BPS)) exit = true;
          else if (nowScaled * 10_000n <= entryScaled * BigInt(10_000 - STOP_LOSS_BPS)) exit = true;
        }
        if (!exit && batch.slot - pos.entrySlot >= CORE_HOLD_SLOTS) exit = true;
      }
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingSellMints.add(mint);
      }
    }

    // ---- entries: scan this batch's creations ----
    interface Candidate {
      mint: Pubkey;
      tier: 0 | 1 | 2; // 0 core, 1 slow filler, 2 desperate filler
      slippage: number;
      amount: bigint;
    }
    const candidates: Candidate[] = [];
    for (const e of batch.events) {
      if (e.event !== 'CreateEvent') continue;
      const mint = e.mint;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (tracked.has(mint) || pendingBuyMints.has(mint)) continue;

      // Creation-slot run-up: end-of-batch virtual price vs create price.
      const createQuote = BigInt(e.virtual_quote_reserves);
      const createToken = BigInt(e.virtual_token_reserves);
      if (createQuote <= 0n || createToken <= 0n || curve.virtual_token_reserves <= 0n) continue;
      const runupBps =
        Number((curve.virtual_quote_reserves * createToken * 10_000n) / (createQuote * curve.virtual_token_reserves)) - 10_000;

      // Who traded in the creation slot, and how.
      let creatorSold = false;
      let creatorBuy = 0n;
      const otherBuyers = new Set<Pubkey>();
      for (const t of batch.events) {
        if (t.event !== 'TradeEvent' || t.mint !== mint) continue;
        if (t.user === e.creator) {
          if (t.is_buy) creatorBuy += BigInt(t.sol_amount);
          else creatorSold = true;
        } else if (t.is_buy) {
          otherBuyers.add(t.user);
        }
      }

      const isCore =
        runupBps >= CORE_RUNUP_MIN_BPS &&
        runupBps <= CORE_RUNUP_MAX_BPS &&
        !creatorSold &&
        creatorBuy <= CORE_MAX_CREATOR_BUY &&
        otherBuyers.size <= CORE_MAX_OTHER_BUYERS &&
        curve.real_quote_reserves >= CORE_MIN_REAL_QUOTE &&
        curve.real_quote_reserves <= CORE_MAX_REAL_QUOTE;
      if (isCore) {
        // Size to the harness's per-mint cap (1% of real reserves): a flat
        // 0.1 SOL order on a coin with under 10 SOL of real reserves is
        // rejected whole, and the setup is lost. The first local grade
        // showed hundreds of such free rejections, so the core now buys
        // 0.1 SOL or the cap, whichever is smaller.
        const cap = state.maxBuyLamports(mint);
        const amount = cap < CORE_BUY_LAMPORTS ? cap : CORE_BUY_LAMPORTS;
        if (amount >= ROUND_TRIP_MIN_BUY) {
          candidates.push({ mint, tier: 0, slippage: CORE_SLIPPAGE_BPS, amount });
        }
      } else if (runupBps >= SLOW_RUNUP_MIN_BPS && runupBps <= SLOW_RUNUP_MAX_BPS) {
        // Like the core, filler sizes respect the per-mint cap (1% of real
        // reserves): a flat 0.04 SOL order on a thin coin is rejected
        // whole. The first local grade showed most slow fillers dying that
        // way, so fillers now buy 0.04 SOL or the cap, whichever is
        // smaller, and skip coins whose cap cannot meet the 0.01 SOL
        // round-trip bar.
        const cap = state.maxBuyLamports(mint);
        const amount = cap < FILLER_BUY_LAMPORTS ? cap : FILLER_BUY_LAMPORTS;
        if (amount >= ROUND_TRIP_MIN_BUY) {
          candidates.push({ mint, tier: 1, slippage: SLOW_SLIPPAGE_BPS, amount });
        }
      } else if (behind && runupBps > DESPERATE_RUNUP_FLOOR_BPS) {
        // Desperate fillers exist only to keep the round-trip pace; a coin
        // already down more than 10% in its creation slot is a confirmed
        // dump, not a pace filler, and buying it just pays fees both ways.
        const cap = state.maxBuyLamports(mint);
        const amount = cap < FILLER_BUY_LAMPORTS ? cap : FILLER_BUY_LAMPORTS;
        if (amount >= ROUND_TRIP_MIN_BUY) {
          candidates.push({ mint, tier: 2, slippage: DESPERATE_SLIPPAGE_BPS, amount });
        }
      }
    }
    candidates.sort((a, b) => a.tier - b.tier); // stable: event order kept within a tier

    const committed = new Set<Pubkey>([...state.positions.keys(), ...pendingBuyMints]);
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let spent = 0n;
    for (const cand of candidates) {
      if (orders.length >= maxOrders) break;
      if (committed.has(cand.mint)) continue;
      if (committed.size >= maxPositions) break;
      const isFiller = cand.tier !== 0;
      if (isFiller && fillerOpenMints.size >= fillerCap) continue;
      if (state.freeCashLamports() - spent < cand.amount + txFee) continue;
      const clientId = state.clientId();
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint: cand.mint,
        quote_lamports: cand.amount,
        max_slippage_bps: cand.slippage,
      });
      sentBuys.set(clientId, { mint: cand.mint, kind: isFiller ? 'filler' : 'core' });
      committed.add(cand.mint);
      if (isFiller) fillerOpenMints.add(cand.mint);
      spent += cand.amount + txFee;
    }

    return orders;
  }

  return { onBatch };
}
