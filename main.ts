// SURGE — selective burst rider for the pump.fun 6h paper replay.
//
// Idea, in one line: most fresh curves die, so the first ticket is tiny and only
// goes into a coin that is already being bought hard by many different wallets;
// size is added only after the market has paid for the proof (pyramiding into
// strength near the high), and profit is banked in slices on the way up instead
// of being ridden back down. Losers are cut fast, winners are trailed, nothing
// is held into graduation or left to rot, and small pace probes keep the
// round-trip count on schedule for a 6-hour final window.
//
// Deterministic: no clock, no environment, no randomness. Time comes from the
// events themselves (slots for microstructure, event timestamps for the 6h
// segment pace), so two runs of the same data produce identical action logs.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters
const P = {
  // entry: a genuine inflow burst, broadly based, mid-curve, near its high
  burstNetSol: 4.5, // net inflow over the last 60 slots
  burstWindow: 60,
  minBuyers: 12, // distinct buyers inside the burst window
  maxBuyerShare: 0.35, // no single wallet may dominate gross buys
  maxSellShare: 0.45, // gross sells vs gross buys inside the window
  reserveMinSol: 16,
  reserveMaxSol: 56,
  nearHigh: 0.9, // price at least this fraction of the recent high
  highWindow: 300,
  minAgeSlots: 50,
  startSol: 0.055,
  minTicketSol: 0.035,
  capFracOfReserve: 0.01, // the harness caps one reply's buys at 1% of reserve
  // pyramiding: add only into proven strength, still near the high, flow up
  pyr1At: 0.18,
  pyr1Sol: 0.17,
  pyr2At: 0.4,
  pyr2Sol: 0.26,
  pyrDepthFrac: 0.72, // a pyramid ticket may use at most 72% of the 1% cap
  pyrNearHigh: 0.92,
  maxCostPerCoinSol: 0.7,
  maxOpen: 5,
  buyCooldownSlots: 10,
  // banking trims: sell slices early and often; banking beats riding
  trims: [
    { at: 0.15, frac: 0.2 },
    { at: 0.35, frac: 0.3 },
    { at: 0.8, frac: 0.4 },
    { at: 1.6, frac: 0.5 },
  ],
  sellCooldownSlots: 8,
  // exits
  fastFailAt: -0.06,
  fastFailSlots: 35,
  stopAt: -0.16,
  trailPeak1: 0.5, // peak return that arms a tight trail
  trailDrop1: 0.18, // fall from peak price that ends the ride
  trailPeak2: 0.25,
  trailDrop2: 0.24,
  gradTrimReserveSol: 68, // halve before graduation (~85 SOL reserve)
  gradExitReserveSol: 78,
  deadHoldSlots: 900, // no progress + no inflow by then: leave
  deadReturn: 0.05,
  maxHoldSlots: 2600,
  hardHoldSlots: 6000,
  reentryCooldownSlots: 600,
  reentryBurstSol: 6,
  maxEntriesPerCoin: 2,
  // pace probes: tiny tickets on looser bursts so a 6h window still clears
  // 20 round trips of at least 0.01 SOL even when clean bursts are scarce
  probeSol: 0.02,
  probeBurstSol: 1.5,
  probeMinBuyers: 6,
  probeReserveMinSol: 8,
  probeReserveMaxSol: 70,
  probeNearHigh: 0.85,
  probeMinAgeSlots: 30,
  probeMaxConcurrent: 0,
  probeDeadHoldSlots: 450,
  lateProbeBurstSol: 0.8,
  lateProbeMinBuyers: 4,
  lateProbeReserveMinSol: 5,
  lateProbeReserveMaxSol: 80,
  segmentSec: 6 * 3600,
  noEntryAfterSec: 19800, // last 30 min of a 6h segment: no fresh risk
  flattenAfterSec: 20700, // last 15 min: bank everything, end flat
  // slippage tolerance (bps): entries strict-ish, exits must get out
  buySlippageBps: 1200,
  trimSlippageBps: 1500,
  exitSlippageBps: 5000,
};

const SOL = 1e9;

// ------------------------------------------------------------------- state
interface Flow {
  slot: number;
  net: number; // signed SOL: +buy, -sell
  user: string;
  isBuy: boolean;
}
interface Coin {
  firstSlot: number;
  flows: Flow[];
  prices: { slot: number; p: number }[];
  lastSlot: number;
}
interface Pos {
  firstBuySlot: number;
  lastBuySlot: number;
  lastSellSlot: number;
  peakP: number;
  peakR: number;
  trimStage: number;
  pyrStage: number;
  probe: boolean;
  spentSol: number;
  gradTrimmed: boolean;
}
interface OrderMeta {
  mint: string;
  kind: 'start' | 'pyr' | 'probe' | 'trim' | 'exit';
  stage: number;
  sol: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Pos>();
const meta = new Map<string, OrderMeta>();
const exitedAt = new Map<string, number>();
const entryCount = new Map<string, number>();
const boughtBig = new Set<string>(); // filled buys of at least 0.01 SOL
let segmentRt = new Set<string>();
let orderSeq = 0;
let firstTs = 0;
let lastTs = 0;
let segment = 0;

function coinOf(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { firstSlot: slot, flows: [], prices: [], lastSlot: slot };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats {
  net: number;
  grossBuy: number;
  grossSell: number;
  buyers: number;
  maxBuyerShare: number;
}

function windowStats(c: Coin, slot: number, window: number): WindowStats {
  let net = 0;
  let grossBuy = 0;
  let grossSell = 0;
  const byBuyer = new Map<string, number>();
  for (let i = c.flows.length - 1; i >= 0; i--) {
    const f = c.flows[i];
    if (f.slot <= slot - window) break;
    net += f.net;
    if (f.isBuy) {
      grossBuy += f.net;
      byBuyer.set(f.user, (byBuyer.get(f.user) ?? 0) + f.net);
    } else {
      grossSell -= f.net;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net,
    grossBuy,
    grossSell,
    buyers: byBuyer.size,
    maxBuyerShare: grossBuy > 0 ? top / grossBuy : 1,
  };
}

function recentHigh(c: Coin, slot: number): number {
  let hi = 0;
  for (let i = c.prices.length - 1; i >= 0; i--) {
    const q = c.prices[i];
    if (q.slot <= slot - P.highWindow) break;
    if (q.p > hi) hi = q.p;
  }
  return hi;
}

function priceOf(state: { curves: Map<string, { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }> }, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveSol(state: { curves: Map<string, { real_quote_reserves: bigint }> }, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
}

// ----------------------------------------------------------------- strategy
await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // fold this batch's events into per-coin flow/price history
    const touchedBuy = new Set<string>();
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > 0) {
        if (firstTs === 0) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
      }
      const c = coinOf(e.mint, e.slot);
      c.lastSlot = e.slot;
      if (e.event === 'TradeEvent') {
        const sol = Number(e.quote_amount) / SOL;
        c.flows.push({ slot: e.slot, net: e.is_buy ? sol : -sol, user: e.user, isBuy: e.is_buy });
        const vt = Number(e.virtual_token_reserves);
        if (vt > 0) c.prices.push({ slot: e.slot, p: Number(e.virtual_quote_reserves) / vt });
        if (e.is_buy) touchedBuy.add(e.mint);
        // prune history older than the widest window we query
        while (c.flows.length > 0 && c.flows[0].slot <= slot - P.highWindow - 40) c.flows.shift();
        while (c.prices.length > 0 && c.prices[0].slot <= slot - P.highWindow - 40) c.prices.shift();
      }
    }

    // segment clock: the final is one fresh 6h window; the dev data is longer,
    // so pace and end-of-window rules run per 6h segment of event time
    const elapsed = firstTs > 0 ? Math.max(0, lastTs - firstTs) : 0;
    const seg = Math.floor(elapsed / P.segmentSec);
    const segElapsed = elapsed - seg * P.segmentSec;
    if (seg !== segment) {
      segment = seg;
      segmentRt = new Set<string>();
    }

    // learn from fills: round trips completed, stages that must roll back
    for (const f of batch.fills) {
      const m = meta.get(f.client_id);
      if (f.status === 'filled') {
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint)) segmentRt.add(f.mint);
      } else if (m !== undefined) {
        const pos = held.get(m.mint);
        if (pos !== undefined) {
          if (m.kind === 'trim' && pos.trimStage === m.stage + 1) pos.trimStage = m.stage;
          if (m.kind === 'pyr' && pos.pyrStage === m.stage + 1) {
            pos.pyrStage = m.stage;
            pos.spentSol = Math.max(0, pos.spentSol - m.sol);
          }
        }
      }
      meta.delete(f.client_id);
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // drop bookkeeping for positions the account no longer holds
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        held.delete(mint);
        if (!exitedAt.has(mint)) exitedAt.set(mint, slot);
      }
    }

    const send = (o: OrderInput, m: OrderMeta): boolean => {
      if (orders.length >= maxOrders) return false;
      orderSeq += 1;
      const id = `s${orderSeq}`;
      meta.set(id, m);
      orders.push({ ...o, client_id: id });
      if (o.side === 'buy') pendingBuy.add(o.mint);
      else pendingSell.add(o.mint);
      return true;
    };

    const sellFrac = (mint: string, frac: number, kind: 'trim' | 'exit', stage: number): boolean => {
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount === 0n) return false;
      let tokens = (holding.token_amount * BigInt(Math.round(frac * 10000))) / 10000n;
      if (frac >= 1 || tokens === 0n) tokens = holding.token_amount;
      const pos = held.get(mint);
      if (pos !== undefined) pos.lastSellSlot = slot;
      return send(
        {
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: kind === 'exit' ? P.exitSlippageBps : P.trimSlippageBps,
        },
        { mint, kind, stage, sol: 0 },
      );
    };

    // ------------------------------------------------ manage open positions
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let pos = held.get(mint);
      if (pos === undefined) {
        pos = {
          firstBuySlot: slot,
          lastBuySlot: slot,
          lastSellSlot: -100000,
          peakP: 0,
          peakR: -1,
          trimStage: 0,
          pyrStage: 0,
          probe: false,
          spentSol: Number(holding.cost_lamports) / SOL,
          gradTrimmed: false,
        };
        held.set(mint, pos);
      }
      const p = priceOf(state, mint);
      if (p <= 0) continue;
      if (p > pos.peakP) pos.peakP = p;
      const cost = Number(holding.cost_lamports) / SOL;
      const value = (Number(holding.token_amount) * p) / SOL;
      const r = cost > 0 ? value / cost - 1 : 0;
      if (r > pos.peakR) pos.peakR = r;
      const age = slot - pos.firstBuySlot;
      const reserve = reserveSol(state, mint);
      const c = coins.get(mint);
      const flow60 = c === undefined ? null : windowStats(c, slot, P.burstWindow);
      const flow20 = c === undefined ? null : windowStats(c, slot, 20);

      if (!pendingSell.has(mint) && slot - pos.lastSellSlot >= P.sellCooldownSlots) {
        const peakDrop = pos.peakP > 0 ? 1 - p / pos.peakP : 0;
        let exit = false;
        if (segElapsed >= P.flattenAfterSec) exit = true; // end flat (L200)
        else if (age <= P.fastFailSlots && r <= P.fastFailAt) exit = true;
        else if (r <= P.stopAt) exit = true;
        else if (reserve >= P.gradExitReserveSol) exit = true; // bank pre-graduation
        else if (pos.peakR >= P.trailPeak1 && peakDrop >= P.trailDrop1) exit = true;
        else if (pos.peakR >= P.trailPeak2 && peakDrop >= P.trailDrop2) exit = true;
        else if (age >= P.hardHoldSlots) exit = true;
        else if (age >= P.maxHoldSlots && !(r > 0.8 && flow60 !== null && flow60.net > 0)) exit = true;
        else if (
          age >= (pos.probe ? P.probeDeadHoldSlots : P.deadHoldSlots) &&
          r < P.deadReturn &&
          (flow60 === null || flow60.net < 0.5)
        )
          exit = true;
        else if (r >= 0.2 && flow20 !== null && flow20.net < -1.2) exit = true; // flow flipped on a winner

        if (exit) {
          sellFrac(mint, 1, 'exit', 0);
          continue;
        }
        if (reserve >= P.gradTrimReserveSol && !pos.gradTrimmed) {
          if (sellFrac(mint, 0.5, 'trim', pos.trimStage)) pos.gradTrimmed = true;
          continue;
        }
        // banking trims, one slice per cooldown
        const trim = P.trims[pos.trimStage];
        if (trim !== undefined && r >= trim.at) {
          if (sellFrac(mint, trim.frac, 'trim', pos.trimStage)) pos.trimStage += 1;
          continue;
        }
      }

      // pyramid into proven strength: near the high, inflow still positive,
      // ticket capped by curve depth, total cost per coin capped
      if (
        !pos.probe &&
        !pendingBuy.has(mint) &&
        !pendingSell.has(mint) &&
        segElapsed < P.noEntryAfterSec &&
        slot - pos.lastBuySlot >= P.buyCooldownSlots &&
        pos.spentSol < P.maxCostPerCoinSol
      ) {
        const stage = pos.pyrStage;
        const want =
          stage === 0 && r >= P.pyr1At ? P.pyr1Sol : stage === 1 && r >= P.pyr2At ? P.pyr2Sol : 0;
        if (want > 0 && c !== undefined) {
          const hi = recentHigh(c, slot);
          const cap = reserve * P.capFracOfReserve;
          const ticket = Math.min(want, cap * P.pyrDepthFrac, P.maxCostPerCoinSol - pos.spentSol);
          if (
            hi > 0 &&
            p >= hi * P.pyrNearHigh &&
            flow20 !== null &&
            flow20.net > 0 &&
            ticket >= P.minTicketSol &&
            Number(state.freeCashLamports()) / SOL > ticket + 0.01
          ) {
            if (
              send(
                {
                  side: 'buy',
                  mint,
                  quote_lamports: BigInt(Math.floor(ticket * SOL)),
                  max_slippage_bps: P.buySlippageBps,
                },
                { mint, kind: 'pyr', stage, sol: ticket },
              )
            ) {
              pos.pyrStage = stage + 1;
              pos.spentSol += ticket;
              pos.lastBuySlot = slot;
            }
          }
        }
      }
    }

    // ------------------------------------------------------------ new entries
    if (segElapsed >= P.noEntryAfterSec) return orders;
    const openCount = state.committedPositionCount();
    let slotsFree = Math.min(P.maxOpen, state.hello.caps.max_open_positions) - openCount;
    if (slotsFree <= 0) return orders;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // pace: one round trip per 15 minutes of segment keeps 20 in reach by 5h
    const paceNeed = Math.min(22, Math.floor(segElapsed / 900));
    const paceHave = segmentRt.size + state.positions.size;
    const lagging = segElapsed > 900 && paceHave < paceNeed;
    const lateLagging = segElapsed > 14400 && segmentRt.size + state.positions.size < 20;
    let probesOpen = 0;
    for (const pos of held.values()) if (pos.probe) probesOpen += 1;

    interface Cand {
      mint: string;
      score: number;
      ticket: number;
      probe: boolean;
    }
    const cands: Cand[] = [];
    for (const mint of touchedBuy) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const c = coins.get(mint);
      if (c === undefined) continue;
      const reserve = reserveSol(state, mint);
      const p = priceOf(state, mint);
      if (p <= 0) continue;
      const hi = recentHigh(c, slot);
      if (hi <= 0) continue;
      const age = slot - c.firstSlot;
      const stats = windowStats(c, slot, P.burstWindow);
      const cap = reserve * P.capFracOfReserve;
      const entries = entryCount.get(mint) ?? 0;
      const lastExit = exitedAt.get(mint);
      const cooled = lastExit === undefined || slot - lastExit >= P.reentryCooldownSlots;

      const clean =
        stats.net >= (entries > 0 ? P.reentryBurstSol : P.burstNetSol) &&
        stats.buyers >= P.minBuyers &&
        stats.maxBuyerShare <= P.maxBuyerShare &&
        stats.grossBuy > 0 &&
        stats.grossSell <= stats.grossBuy * P.maxSellShare &&
        reserve >= P.reserveMinSol &&
        reserve <= P.reserveMaxSol &&
        p >= hi * P.nearHigh &&
        age >= P.minAgeSlots &&
        entries < P.maxEntriesPerCoin &&
        cooled;
      if (clean) {
        const ticket = Math.min(P.startSol, cap);
        if (ticket >= P.minTicketSol) cands.push({ mint, score: stats.net, ticket, probe: false });
        continue;
      }
      // pace probe: only while behind schedule, never a re-entry, tiny ticket
      if ((lagging || lateLagging) && entries === 0 && probesOpen < P.probeMaxConcurrent) {
        const burst = lateLagging ? P.lateProbeBurstSol : P.probeBurstSol;
        const buyers = lateLagging ? P.lateProbeMinBuyers : P.probeMinBuyers;
        const rMin = lateLagging ? P.lateProbeReserveMinSol : P.probeReserveMinSol;
        const rMax = lateLagging ? P.lateProbeReserveMaxSol : P.probeReserveMaxSol;
        const ok =
          stats.net >= burst &&
          stats.buyers >= buyers &&
          stats.maxBuyerShare <= 0.5 &&
          reserve >= rMin &&
          reserve <= rMax &&
          p >= hi * P.probeNearHigh &&
          age >= P.probeMinAgeSlots;
        if (ok) {
          const ticket = Math.min(P.probeSol, cap);
          if (ticket >= 0.012) cands.push({ mint, score: stats.net - 100, ticket, probe: true });
        }
      }
    }

    cands.sort((a, b) => b.score - a.score);
    let placed = 0;
    for (const cand of cands) {
      if (slotsFree <= 0 || placed >= 2) break;
      if (cand.probe && probesOpen >= P.probeMaxConcurrent) continue;
      if (freeSol < cand.ticket + 0.01) continue;
      const ok = send(
        {
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(cand.ticket * SOL)),
          max_slippage_bps: P.buySlippageBps,
        },
        { mint: cand.mint, kind: cand.probe ? 'probe' : 'start', stage: 0, sol: cand.ticket },
      );
      if (!ok) break;
      held.set(cand.mint, {
        firstBuySlot: slot,
        lastBuySlot: slot,
        lastSellSlot: -100000,
        peakP: priceOf(state, cand.mint),
        peakR: -1,
        trimStage: 0,
        pyrStage: 0,
        probe: cand.probe,
        spentSol: cand.ticket,
        gradTrimmed: false,
      });
      entryCount.set(cand.mint, (entryCount.get(cand.mint) ?? 0) + 1);
      if (cand.probe) probesOpen += 1;
      slotsFree -= 1;
      placed += 1;
      freeSol -= cand.ticket + 0.001;
    }
    return orders;
  },
});
