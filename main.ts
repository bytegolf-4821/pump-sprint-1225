// Dec 25 sprint entrant: two small books sharing one risk envelope.
// Book A harvests breadth: many tiny round trips on newly active curves.
// Book B follows confirmed momentum, but only while breadth slots remain
// scarce enough that total buys stay capped. Every decision derives from
// replay data alone (slots, reserves, trade flow); nothing reads a clock
// and nothing samples randomness, so two runs emit identical orders.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// Parameter rationale (reviewed Dec 25): breadthGoal mirrors the
// 20-coin round-trip guardrail; buyBudget/ticket bound total exposure
// so even a full stop-out sequence stays well inside a 50% drawdown,
// while stop/take-profit/trailing exits aim for net PnL > 0, the
// paid-place condition. Reserve band skips thin and near-graduation
// curves where slippage would dominate the 0.01 SOL ticket.
const CFG = {
  breadthGoal: 20, // distinct coins to round-trip for the guardrail
  buyBudget: 24, // hard ceiling on buy orders across both books
  ticket: LAMPORTS_PER_SOL / 100n, // 0.01 SOL per position, either book
  reserveFloor: 3n * LAMPORTS_PER_SOL, // skip curves thinner than 3 SOL
  reserveCeiling: 120n * LAMPORTS_PER_SOL, // skip near-graduation curves
  stopLossPct: -12,
  takeProfitPct: 60,
  trailGivebackPct: 25, // exit after surrendering this much from peak
  trailArmPct: 15, // trailing only arms once a trade is this far ahead
  breadthMaxAgeSlots: 1800, // roughly six minutes of slot time
  momoMaxAgeSlots: 9000, // roughly one hour of slot time
  slippageBps: 3000,
  quietLimitSlots: 300, // ignore coins with no recent trade
} as const;

// Entry gates, grouped so a reviewer can audit them at a glance.
const GATE = {
  breadth: { minAge: 150, minBuys: 3, minMovePct: -30, maxMovePct: 120 },
  momo: { minAge: 600, maxAge: 27000, minBuys: 8, minMovePct: 15, maxMovePct: 180, minNetFlowSol: 0.5 },
} as const;

type BookName = 'breadth' | 'momo';

interface CoinWatch {
  bornSlot: number;
  openQuote: number;
  latestQuote: number;
  highestQuote: number;
  buyCount: number;
  sellCount: number;
  boughtSol: number;
  soldSol: number;
  touchedSlot: number;
}

interface OpenTicket {
  openedSlot: number;
  paidQuote: number;
  bestQuote: number;
  book: BookName;
}

interface CurveLike {
  virtual_quote_reserves: bigint;
  virtual_token_reserves: bigint;
}

// Spot quote from virtual reserves; zero guards an empty token side.
function quoteOf(curve: CurveLike): number {
  return curve.virtual_token_reserves === 0n
    ? 0
    : Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Percentage move from a reference quote to the current one.
function movePct(reference: number, current: number): number {
  return reference > 0 ? (current / reference - 1) * 100 : 0;
}

const watchlist = new Map<string, CoinWatch>();
const openTickets = new Map<string, OpenTicket>();
const breadthFinished = new Set<string>();
const everBought = new Set<string>();
let buysPlaced = 0;

// Fold one batch of trade events into the per-coin watch records.
function absorbTrades(state: any, batch: any): void {
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const curve = state.curves.get(event.mint);
    if (!curve) continue;
    const quote = quoteOf(curve);
    let watch = watchlist.get(event.mint);
    if (!watch) {
      watch = {
        bornSlot: batch.slot,
        openQuote: quote,
        latestQuote: quote,
        highestQuote: quote,
        buyCount: 0,
        sellCount: 0,
        boughtSol: 0,
        soldSol: 0,
        touchedSlot: batch.slot,
      };
      watchlist.set(event.mint, watch);
    }
    watch.latestQuote = quote;
    watch.highestQuote = Math.max(watch.highestQuote, quote);
    watch.touchedSlot = batch.slot;
    const flowSol = Number(BigInt(event.quote_amount)) / 1e9;
    if (event.is_buy) {
      watch.buyCount += 1;
      watch.boughtSol += flowSol;
    } else {
      watch.sellCount += 1;
      watch.soldSol += flowSol;
    }
  }
}

// Decide whether an open ticket should close at the current quote.
function shouldClose(ticket: OpenTicket, quote: number, slot: number): boolean {
  const gainPct = movePct(ticket.paidQuote, quote);
  const offPeakPct = movePct(ticket.bestQuote, quote);
  const ageSlots = slot - ticket.openedSlot;
  const ageLimit = ticket.book === 'breadth' ? CFG.breadthMaxAgeSlots : CFG.momoMaxAgeSlots;
  return (
    gainPct <= CFG.stopLossPct ||
    gainPct >= CFG.takeProfitPct ||
    (gainPct > CFG.trailArmPct && offPeakPct <= -CFG.trailGivebackPct) ||
    ageSlots >= ageLimit
  );
}

// How many breadth round trips are done or currently in flight.
function breadthProgress(): number {
  let inFlight = 0;
  for (const ticket of openTickets.values()) {
    if (ticket.book === 'breadth') inFlight += 1;
  }
  return breadthFinished.size + inFlight;
}

await runBot({
  onBatch(state, batch) {
    const outgoing: OrderInput[] = [];
    const slotNow = batch.slot;
    const orderCap = state.hello.caps.max_orders_per_batch;
    absorbTrades(state, batch);

    // Exits run before entries so freed slots can be reused same batch.
    for (const [mint, position] of state.positions) {
      const curve = state.curves.get(mint);
      const ticket = openTickets.get(mint);
      if (!curve || curve.complete || !ticket) continue;
      const quote = quoteOf(curve);
      ticket.bestQuote = Math.max(ticket.bestQuote, quote);
      if (!shouldClose(ticket, quote, slotNow)) continue;
      if (outgoing.length >= orderCap) continue;
      outgoing.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: CFG.slippageBps,
      });
      if (ticket.book === 'breadth') breadthFinished.add(mint);
      openTickets.delete(mint);
    }

    // Score every watched coin that could still be bought.
    const wantBreadth = breadthProgress() < CFG.breadthGoal;
    const shortlist: { mint: string; rank: number; book: BookName }[] = [];
    for (const [mint, watch] of watchlist) {
      if (state.positions.has(mint) || openTickets.has(mint) || everBought.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < CFG.reserveFloor) continue;
      if (curve.real_quote_reserves > CFG.reserveCeiling) continue;
      if (slotNow - watch.touchedSlot > CFG.quietLimitSlots) continue;
      const coinAge = slotNow - watch.bornSlot;
      const driftPct = movePct(watch.openQuote, watch.latestQuote);
      const netFlowSol = watch.boughtSol - watch.soldSol;
      const g = GATE.breadth;
      const m = GATE.momo;
      if (wantBreadth && coinAge > g.minAge && watch.buyCount >= g.minBuys && driftPct > g.minMovePct && driftPct < g.maxMovePct) {
        shortlist.push({ mint, rank: netFlowSol, book: 'breadth' });
      } else if (coinAge > m.minAge && coinAge < m.maxAge && watch.buyCount >= m.minBuys && driftPct > m.minMovePct && driftPct < m.maxMovePct && netFlowSol > m.minNetFlowSol) {
        shortlist.push({ mint, rank: netFlowSol + driftPct / 50, book: 'momo' });
      }
    }
    // Highest rank first; mint order breaks ties deterministically.
    // Determinism note: rank derives only from absorbed trade flow and
    // quotes in this replay; no wall clock, RNG, or iteration-order
    // dependence (Map order is insertion order, ties resolved above),
    // so identical input batches always emit identical order lists.
    shortlist.sort((a, b) => b.rank - a.rank || (a.mint < b.mint ? -1 : 1));

    // Spend the remaining buy budget down the shortlist.
    let cashLeft = state.freeCashLamports();
    const feePerTx = state.txFeeLamports();
    let positionRoom = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const pick of shortlist) {
      if (buysPlaced >= CFG.buyBudget) break;
      if (positionRoom <= 0 || outgoing.length >= orderCap) break;
      const allowed = state.maxBuyLamports(pick.mint);
      const spend = allowed < CFG.ticket ? allowed : CFG.ticket;
      if (spend < CFG.ticket) continue; // round trip must reach 0.01 SOL
      if (cashLeft < spend + feePerTx) continue;
      const entryQuote = quoteOf(state.curves.get(pick.mint)!);
      outgoing.push({
        side: 'buy',
        mint: pick.mint,
        quote_lamports: spend,
        max_slippage_bps: CFG.slippageBps,
      });
      openTickets.set(pick.mint, {
        openedSlot: slotNow,
        paidQuote: entryQuote,
        bestQuote: entryQuote,
        book: pick.book,
      });
      everBought.add(pick.mint);
      buysPlaced += 1;
      cashLeft -= spend + feePerTx;
      positionRoom -= 1;
    }
    return outgoing;
  },
});
