// Selective early-breakout paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea: most new pump.fun curves die within minutes, but the ones that live show a
// recognisable signature in their first seconds — several unrelated wallets buying,
// the creator holding instead of dumping, and fresh buy flow that keeps arriving.
// This bot only buys coins that show that signature, bets a small fixed stake on
// each, and gets out fast: a quick take-profit on strength, a tight stop on
// weakness, a trailing stop once a position has run up, and a hard time limit so
// no position is left to bleed out on a dying curve. One entry per coin, no
// pyramiding: a second chance on the same curve is almost never worth the fee.
//
// Guardrail insurance: the run must finish with round trips of at least 0.01 SOL
// on at least 20 coins. The main strategy normally trades far more than that, but
// if its filled coins ever fall behind the pace of the window, the bot opens tiny
// probe round trips (0.012 SOL, sold as soon as the buy lands) on the most liquid
// curves until it is back on pace.
//
// Deterministic by construction: no clock, no randomness, no I/O; every decision
// is a pure function of the batches the harness hands the bot, iterated in the
// order the batches arrive.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after a CreateEvent during which a first buy may still be decided. */
  maxAgeSlots: number;
  /** Slots after a CreateEvent before a first buy may be decided. */
  minAgeSlots: number;
  /** Fixed stake per coin, in SOL (the 1%-of-real-reserve cap still applies). */
  stakeSol: number;
  /** Smallest buy worth paying the transaction fee for, in SOL. */
  minBuySol: number;
  /** Real SOL reserve window a coin must sit in at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, in SOL: more than this smells bundled. */
  maxDevBuySol: number;
  /** Creator's own buys in the create slot, in SOL, at least: skin in the game. */
  minDevBuySol: number;
  /** Distinct non-creator buyers that must have bought before entry. */
  minBuyers: number;
  /** Distinct non-creator buyers, at most: a launch crowded by many wallets is a dump in waiting. */
  maxBuyers: number;
  /** Buy trades that must have happened before entry. */
  minBuys: number;
  /** Buys in SOL must be at least this multiple of sells in SOL over the tape. */
  minBuySellRatio: number;
  /** Largest single non-creator buy's share of all buy SOL: above this, one wallet owns it. */
  maxTopBuyerShare: number;
  /** Price now over the create price, as a ratio window: skip dumped and mooned coins. */
  minRunup: number;
  maxRunup: number;
  /** Recent-flow window (slots) and the net SOL it must show, plus fresh buyers in it. */
  flowWindow: number;
  minFlowSol: number;
  /** Recent net flow, at most: a tape that already ran white-hot is bought at the top. */
  maxFlowSol: number;
  minFlowBuyers: number;
  /** Sell everything once the position is worth this much over its cost. */
  takeProfit: number;
  /** Sell everything once the position is worth this much under its cost. */
  stopLoss: number;
  /** Once the best value reaches cost * (1 + trailArm), sell on a fall of trail from it. */
  trailArm: number;
  trail: number;
  /** Sell after holding this many slots, whatever the price. */
  maxHoldSlots: number;
  /** Sell when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit at once when the creator sells while a position is held. */
  exitOnDevSell: boolean;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Guardrail pacing: target coins and fills over paceSeconds of block time. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  /** Probe round-trip size, in SOL. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** Most entries per coin over the run (1 = one shot only). */
  maxEntriesPerCoin: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldownSlots: number;
  /** Add to a winning position: buy more while it is up at least addTrigger. */
  pyramid: boolean;
  /** Position value over cost at which an add is allowed. */
  addTrigger: number;
  /** SOL per add-on buy (the 1%-of-reserve cap still applies). */
  addStakeSol: number;
  /** Most SOL invested in one coin in total. */
  maxInvestedSol: number;
  /** Most add-on buys per position. */
  maxAdds: number;
  /** Slots between buys on the same coin. */
  addMinSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 10,
  minAgeSlots: 1,
  stakeSol: 0.06,
  minBuySol: 0.01,
  minRealSol: 2,
  maxRealSol: 40,
  maxDevBuySol: 2,
  minDevBuySol: 0,
  minBuyers: 4,
  maxBuyers: 7,
  minBuys: 6,
  minBuySellRatio: 3,
  maxTopBuyerShare: 0.5,
  minRunup: 1.15,
  maxRunup: 1.45,
  flowWindow: 8,
  minFlowSol: 0.02,
  maxFlowSol: 1e9,
  minFlowBuyers: 2,
  takeProfit: 0.2,
  stopLoss: 0.2,
  trailArm: 0.12,
  trail: 0.1,
  maxHoldSlots: 45,
  staleSlots: 400,
  exitOnDevSell: true,
  buySlipBps: 10_000,
  targetCoins: 30,
  targetFills: 0,
  paceSeconds: 21_600,
  probeSol: 0.012,
  maxProbes: 1,
  maxEntriesPerCoin: 1,
  cooldownSlots: 150,
  pyramid: false,
  addTrigger: 1.1,
  addStakeSol: 0.06,
  maxInvestedSol: 0.18,
  maxAdds: 2,
  addMinSlots: 2,
};

const LAMPORTS = 1e9;
/** Curve fee on every fill: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;
const BPS = 10_000;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
}

interface CoinBook {
  createdSlot: number;
  creator: Pubkey;
  /** Create-time reserves, for the run-up ratio. */
  vq0: bigint;
  vt0: bigint;
  devBuySol: number;
  devSold: boolean;
  trades: number;
  buyTrades: number;
  buySol: number;
  sellSol: number;
  buyers: Set<Pubkey>;
  topBuySol: number;
  lastTradeSlot: number;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
  done: boolean;
}

interface OpenPosition {
  openedSlot: number;
  /** Best close value seen (SOL), for the trailing stop. */
  bestValue: number;
  /** A sell is already in flight for this coin. */
  selling: boolean;
}

interface SentBuy {
  /** SOL sent in buys for this coin so far (decision-time amounts). */
  invested: number;
  /** Add-on buys sent. */
  adds: number;
  /** Slot of the last buy sent. */
  lastBuySlot: number;
}

/** What selling `tokens` against (vq, vt) would pay, after curve fees. */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const quote = (tokens * vq) / (vt + tokens);
  return Number(quote) / LAMPORTS * (1 - CURVE_FEE);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Buys sent per coin, for pyramid sizing (cleared when the position closes). */
  const sent = new Map<Pubkey, SentBuy>();
  /** Probe mints currently in a buy-then-sell round trip. */
  const probes = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime = 0;

  const bookOf = (mint: Pubkey, slot: number, creator: Pubkey, vq0: bigint, vt0: bigint): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdSlot: slot,
        creator,
        vq0,
        vt0,
        devBuySol: 0,
        devSold: false,
        trades: 0,
        buyTrades: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set(),
        topBuySol: 0,
        lastTradeSlot: slot,
        ticks: [],
        entries: 0,
        lastExitSlot: -1e12,
        done: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  /** Net SOL (buys minus sells) and distinct buyers over the last `w` slots. */
  const recentFlow = (b: CoinBook, now: number, w: number): { net: number; buyers: number } => {
    let net = 0;
    const buyers = new Set<Pubkey>();
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const t = b.ticks[i]!;
      if (t.slot <= now - w) break;
      net += t.isBuy ? t.sol : -t.sol;
      if (t.isBuy && t.user !== b.creator) buyers.add(t.user);
    }
    return { net, buyers: buyers.size };
  };

  /** The entry signature: fresh demand, several unrelated buyers, creator holding. */
  const qualifies = (b: CoinBook, now: number, rqSol: number, price: number): boolean => {
    const age = now - b.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (rqSol < p.minRealSol || rqSol > p.maxRealSol) return false;
    if (b.devSold || b.devBuySol > p.maxDevBuySol || b.devBuySol < p.minDevBuySol) return false;
    if (b.buyers.size < p.minBuyers || b.buyers.size > p.maxBuyers || b.buyTrades < p.minBuys) return false;
    if (b.sellSol > 0 && b.buySol < p.minBuySellRatio * b.sellSol) return false;
    if (b.buySol > 0 && b.topBuySol > p.maxTopBuyerShare * b.buySol) return false;
    const createPrice = Number(b.vq0) / Number(b.vt0);
    if (createPrice <= 0) return false;
    const runup = price / createPrice;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    const flow = recentFlow(b, now, p.flowWindow);
    if (flow.net < p.minFlowSol || flow.net > p.maxFlowSol || flow.buyers < p.minFlowBuyers) return false;
    if (b.entries >= p.maxEntriesPerCoin) return false;
    if (now - b.lastExitSlot < p.cooldownSlots) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          bookOf(e.mint, e.slot, e.creator, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const b = books.get(e.mint);
          if (b === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          b.trades += 1;
          b.lastTradeSlot = e.slot;
          b.ticks.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          if (b.ticks.length > 64) b.ticks.splice(0, b.ticks.length - 64);
          const isDev = e.user === b.creator;
          if (e.is_buy) {
            b.buyTrades += 1;
            b.buySol += sol;
            if (isDev) {
              if (e.slot === b.createdSlot) b.devBuySol += sol;
            } else {
              b.buyers.add(e.user);
              // Track the biggest single non-creator buy for the dominance check.
              if (sol > b.topBuySol) b.topBuySol = sol;
            }
          } else if (isDev) {
            b.devSold = true;
          } else {
            b.sellSol += sol;
          }
        } else {
          const b = books.get(e.mint);
          if (b !== undefined) b.done = true;
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills += 1;
          myCoins.add(f.mint);
          if (f.side === 'sell') {
            // A probe's round trip is done once its sell lands; a main position's
            // exit bookkeeping is done the same way.
            probes.delete(f.mint);
            open.delete(f.mint);
            sent.delete(f.mint);
          }
        }
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          probes.delete(f.mint);
          sent.delete(f.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
        else pendingBuy.add(po.order.mint);
      }
      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const c = state.curves.get(mint);
        if (c === undefined) return null;
        return { vq: c.virtual_quote_reserves, vt: c.virtual_token_reserves };
      };

      // Exits first: take profit, stop loss, trailing stop, time limit, stale, dev sell.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (pendingSell.has(mint)) continue;
        const b = books.get(mint);
        const res = reservesOf(mint);
        if (res === null) continue;
        let op = open.get(mint);
        if (op === undefined) {
          op = { openedSlot: now, bestValue: 0, selling: false };
          open.set(mint, op);
        }
        const value = sellValueSol(pos.token_amount, res.vq, res.vt) - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS + txSol;
        if (value > op.bestValue) op.bestValue = value;
        let exit = false;
        if (cost > 0) {
          if (value >= cost * (1 + p.takeProfit)) exit = true;
          else if (value <= cost * (1 - p.stopLoss)) exit = true;
          else if (op.bestValue >= cost * (1 + p.trailArm) && value <= op.bestValue * (1 - p.trail)) exit = true;
        }
        if (!exit && now - op.openedSlot >= p.maxHoldSlots) exit = true;
        if (!exit && b !== undefined) {
          if (p.exitOnDevSell && b.devSold) exit = true;
          else if (now - b.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
        op.selling = true;
        if (b !== undefined) {
          b.lastExitSlot = now;
          b.done = true;
        }
      }

      // A probe whose buy was rejected or failed never lands a position: drop it
      // so pacing can try another coin instead of waiting on it forever.
      for (const mint of [...probes]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) probes.delete(mint);
      }

      // Probe exits: sell the whole probe as soon as its buy has landed.
      for (const mint of [...probes]) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingSell.has(mint) || pendingBuy.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      }

      // Entries: one small stake per qualifying coin, in batch order.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const e of batch.events) {
        if (orders.length >= cap || openSlots <= 0) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        if (state.positions.has(mint) || pendingBuy.has(mint) || probes.has(mint)) continue;
        const b = books.get(mint);
        if (b === undefined || b.done) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!qualifies(b, now, rqSol, price)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + txSol;
        openSlots -= 1;
        b.entries += 1;
        b.done = true;
        sent.set(mint, { invested: amount, adds: 0, lastBuySlot: now });
      }

      // Pyramid into winners only: a held position that is already up, with fresh
      // buy flow still arriving and room under the per-coin investment cap, gets
      // another tranche. Losers never get more capital.
      if (p.pyramid) {
        for (const [mint, pos] of state.positions) {
          if (orders.length >= cap) break;
          if (pendingBuy.has(mint) || pendingSell.has(mint) || probes.has(mint)) continue;
          const b = books.get(mint);
          const res = reservesOf(mint);
          const s = sent.get(mint);
          if (b === undefined || res === null || s === undefined) continue;
          if (s.adds >= p.maxAdds || s.invested >= p.maxInvestedSol) continue;
          if (now - s.lastBuySlot < p.addMinSlots) continue;
          const value = sellValueSol(pos.token_amount, res.vq, res.vt) - txSol;
          const cost = Number(pos.cost_lamports) / LAMPORTS + txSol;
          if (cost <= 0 || value < cost * p.addTrigger) continue;
          const flow = recentFlow(b, now, p.flowWindow);
          if (flow.net < p.minFlowSol) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.addStakeSol, p.maxInvestedSol - s.invested);
          if (amount > free - txSol) amount = free - txSol;
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + txSol;
          s.invested += amount;
          s.adds += 1;
          s.lastBuySlot = now;
        }
      }

      // Guardrail pacing: if filled coins or fills lag the window's pace, open a
      // tiny probe round trip on a liquid curve the bot holds nothing in.
      if (probes.size < p.maxProbes && openSlots > 0 && firstBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const e of batch.events) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (e.event !== 'TradeEvent') continue;
            const mint = e.mint;
            if (state.positions.has(mint) || pendingBuy.has(mint) || probes.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + txSol;
            openSlots -= 1;
          }
        }
      }
      return orders;
    },
  };
}
