// Pump.fun 6H Paper Sprint (Dec 25) entrant.
//
// Design in one paragraph: run two small books inside a single risk
// envelope. The "breadth" book makes many tiny round trips on newly
// active bonding curves until it has touched twenty distinct coins;
// the "momo" book only takes confirmed momentum (older coin, many
// buys, price already up, net SOL inflow) and shares the same hard
// buy budget, so momentum can never crowd out the breadth goal or
// blow up total exposure. Everything is a pure function of replay
// data -- slots, reserves and trade flow. No wall clock, no RNG --
// so replaying the same batches always emits the same orders.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------
// Parameters. The numbers are chosen so the worst case stays boring:
// 24 buys x 0.01 SOL is the entire spend, and a -12% stop on every
// ticket still leaves the book far from a 50% drawdown, while the
// +60% take-profit / trailing exit give winners room to pay for the
// losers (net PnL > 0 is what a paid place needs).
// ------------------------------------------------------------------
const CFG = {
  // Breadth guardrail: distinct coins to round-trip.
  breadthGoal: 20,
  // Hard ceiling on buy orders across BOTH books combined.
  buyBudget: 24,
  // 0.01 SOL per position, whichever book opens it.
  ticket: LAMPORTS_PER_SOL / 100n,
  // Reserve band: below 3 SOL the curve is too thin for even a
  // 0.01 SOL ticket (slippage eats the trade); above 120 SOL the
  // coin is near graduation, where the remaining upside is poor.
  reserveFloor: 3n * LAMPORTS_PER_SOL,
  reserveCeiling: 120n * LAMPORTS_PER_SOL,
  // Exit rules, in percent from the entry quote.
  stopLossPct: -12,
  takeProfitPct: 60,
  // Trailing exit: once a ticket is more than +15% ahead, sell if it
  // gives back 25% from its best quote. Arming late avoids shaking
  // out of ordinary early noise.
  trailArmPct: 15,
  trailGivebackPct: 25,
  // Maximum holding time in slots (~0.4s each): breadth tickets are
  // quick flips (~6 min), momo tickets get ~1 hour to develop.
  breadthMaxAgeSlots: 1800,
  momoMaxAgeSlots: 9000,
  // A coin nobody has traded for 300 slots is stale; skip it.
  quietLimitSlots: 300,
  slippageBps: 3000,
} as const;

// Entry gates, kept in one table so they can be audited at a glance.
// Breadth wants young-but-proven activity without a blow-off top:
// at least ~1 minute old, at least 3 buys, and the move so far
// inside -30%..+120%. Momo wants confirmation instead: older coin
// (600..27000 slots), at least 8 buys, already up +15%..+180%, and
// more than 0.5 SOL of net buy flow behind it.
const GATE = {
  breadth: { minAge: 150, minBuys: 3, minMovePct: -30, maxMovePct: 120 },
  momo: {
    minAge: 600,
    maxAge: 27000,
    minBuys: 8,
    minMovePct: 15,
    maxMovePct: 180,
    minNetFlowSol: 0.5,
  },
} as const;

type BookName = 'breadth' | 'momo';

// What we remember about a coin we have merely watched trading.
interface CoinWatch {
  bornSlot: number; // first slot we saw it trade
  openQuote: number; // quote at first sight (drift reference)
  latestQuote: number;
  highestQuote: number;
  buyCount: number;
  sellCount: number;
  boughtSol: number; // cumulative buy flow, in SOL
  soldSol: number; // cumulative sell flow, in SOL
  touchedSlot: number; // last slot it traded (quiet check)
}

// What we remember about a coin we actually bought.
interface OpenTicket {
  openedSlot: number;
  paidQuote: number; // quote when the buy was placed
  bestQuote: number; // best quote seen since entry (trailing ref)
  book: BookName;
}

interface CurveLike {
  virtual_quote_reserves: bigint;
  virtual_token_reserves: bigint;
}

// Spot quote implied by the virtual reserves. An empty token side
// yields 0 rather than dividing by zero.
function quoteOf(curve: CurveLike): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Percentage move from a reference quote to the current quote.
function movePct(reference: number, current: number): number {
  return reference > 0 ? (current / reference - 1) * 100 : 0;
}

// ------------------------------------------------------------------
// Mutable replay state. watchlist tracks every coin seen trading;
// openTickets tracks our live positions; breadthFinished counts
// completed breadth round trips; everBought guarantees we never
// re-enter a coin (each breadth coin must be a distinct coin, and
// re-entering a loser is how small books die).
// ------------------------------------------------------------------
const watchlist = new Map<string, CoinWatch>();
const openTickets = new Map<string, OpenTicket>();
const breadthFinished = new Set<string>();
const everBought = new Set<string>();
let buysPlaced = 0;

// Fold one batch of events into the watchlist. Only TradeEvents on
// curves we know about matter; the quote is read from the curve as
// it stands in this batch, so open/latest/highest quotes and the
// buy/sell flow tallies all advance together.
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
    if (quote > watch.highestQuote) watch.highestQuote = quote;
    watch.touchedSlot = batch.slot;

    // quote_amount arrives in lamports; convert to SOL so the flow
    // tallies compare directly against the 0.5 SOL momo gate.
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

// Exit decision for one open ticket at the current quote. Any one
// of these closes the position: stop-loss hit, take-profit hit,
// trailing giveback after arming, or the book's time limit expired.
function shouldClose(ticket: OpenTicket, quote: number, slot: number): boolean {
  const gainPct = movePct(ticket.paidQuote, quote);
  const offPeakPct = movePct(ticket.bestQuote, quote);
  const ageSlots = slot - ticket.openedSlot;
  const ageLimit =
    ticket.book === 'breadth' ? CFG.breadthMaxAgeSlots : CFG.momoMaxAgeSlots;

  if (gainPct <= CFG.stopLossPct) return true;
  if (gainPct >= CFG.takeProfitPct) return true;
  if (gainPct > CFG.trailArmPct && offPeakPct <= -CFG.trailGivebackPct) return true;
  if (ageSlots >= ageLimit) return true;
  return false;
}

// Breadth progress = finished round trips + breadth tickets still
// in flight, so we stop opening breadth trades once the twenty-coin
// goal is covered even before those positions close.
function breadthProgress(): number {
  let inFlight = 0;
  for (const ticket of openTickets.values()) {
    if (ticket.book === 'breadth') inFlight += 1;
  }
  return breadthFinished.size + inFlight;
}

// ------------------------------------------------------------------
// Main loop: one callback per replay batch.
// Order of operations matters: absorb the new trades, run exits
// first (freeing position slots for reuse in the same batch), then
// score candidates into a shortlist and spend the buy budget down
// that list.
// ------------------------------------------------------------------
await runBot({
  onBatch(state, batch) {
    const outgoing: OrderInput[] = [];
    const slotNow = batch.slot;
    const orderCap = state.hello.caps.max_orders_per_batch;

    absorbTrades(state, batch);

    // --- Exits ---------------------------------------------------
    for (const [mint, position] of state.positions) {
      const curve = state.curves.get(mint);
      const ticket = openTickets.get(mint);
      if (!curve || curve.complete || !ticket) continue;

      const quote = quoteOf(curve);
      if (quote > ticket.bestQuote) ticket.bestQuote = quote;
      if (!shouldClose(ticket, quote, slotNow)) continue;
      // Order cap reached: leave the ticket open and retry next
      // batch rather than forgetting the position.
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

    // --- Candidate scoring ---------------------------------------
    // Breadth is preferred while the goal is unmet; a coin that
    // fails the breadth gate can still qualify as momo (else-if),
    // but a coin is never entered twice and never while held.
    const wantBreadth = breadthProgress() < CFG.breadthGoal;
    const shortlist: { mint: string; rank: number; book: BookName }[] = [];

    for (const [mint, watch] of watchlist) {
      if (state.positions.has(mint)) continue;
      if (openTickets.has(mint)) continue;
      if (everBought.has(mint)) continue;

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

      const breadthOk =
        wantBreadth &&
        coinAge > g.minAge &&
        watch.buyCount >= g.minBuys &&
        driftPct > g.minMovePct &&
        driftPct < g.maxMovePct;
      const momoOk =
        coinAge > m.minAge &&
        coinAge < m.maxAge &&
        watch.buyCount >= m.minBuys &&
        driftPct > m.minMovePct &&
        driftPct < m.maxMovePct &&
        netFlowSol > m.minNetFlowSol;

      if (breadthOk) {
        // Rank breadth picks by net buy flow: follow the money.
        shortlist.push({ mint, rank: netFlowSol, book: 'breadth' });
      } else if (momoOk) {
        // Momo rank adds a drift term so stronger confirmed moves
        // outrank merely well-bought ones.
        shortlist.push({ mint, rank: netFlowSol + driftPct / 50, book: 'momo' });
      }
    }

    // Highest rank first. Ties break on mint string order, which is
    // what makes the output fully deterministic: rank derives only
    // from absorbed flow/quotes, and no clock, RNG or Map iteration
    // order can leak into the final order list.
    shortlist.sort((a, b) => b.rank - a.rank || (a.mint < b.mint ? -1 : 1));

    // --- Entries --------------------------------------------------
    // Walk the shortlist spending the remaining budget, respecting
    // the per-batch order cap, the open-position cap, free cash
    // (ticket + tx fee), and the per-mint maximum buy. A buy that
    // cannot reach the full 0.01 SOL ticket is skipped, because a
    // smaller round trip would not count toward the guardrail.
    // cashLeft / positionRoom are local shadow ledgers: state does
    // not reflect orders queued earlier in this same batch, so we
    // decrement both by hand after every buy we queue.
    let cashLeft = state.freeCashLamports();
    const feePerTx = state.txFeeLamports();
    let positionRoom =
      state.hello.caps.max_open_positions - state.committedPositionCount();

    for (const pick of shortlist) {
      if (buysPlaced >= CFG.buyBudget) break;
      if (positionRoom <= 0 || outgoing.length >= orderCap) break;

      const allowed = state.maxBuyLamports(pick.mint);
      const spend = allowed < CFG.ticket ? allowed : CFG.ticket;
      if (spend < CFG.ticket) continue;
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
