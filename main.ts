// Pump.fun 6H Paper Sprint (Dec 25) paper bot.
// Breadth round trips plus a small momentum book, reusing the Dec 24
// tuned parameters unchanged: breadth 20, max buys 24, 0.01 SOL stakes,
// stop -12%, take +60%, trail 25% after +15%.
// Deterministic: decisions use only batch slots, reserves and trade flow.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const BREADTH_TARGET = 20;
const MAX_BUYS = 24;
const BREADTH_STAKE = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
const MOMO_STAKE = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
const MIN_REAL_SOL = 3n * LAMPORTS_PER_SOL;
const MAX_REAL_SOL = 120n * LAMPORTS_PER_SOL;
const STOP_PCT = -12;
const TAKE_PCT = 60;
const TRAIL_PCT = 25;
const BREADTH_HOLD_SLOTS = 1800; // ~6 min
const MOMO_HOLD_SLOTS = 9000; // ~1 h
const SLIPPAGE_BPS = 3000;
// Named entry gates (values unchanged from Dec 24 tuning) so the breadth
// and momentum filters below read as one auditable parameter block.
const STALE_SLOTS = 300;
const BREADTH_MIN_AGE = 150;
const BREADTH_MIN_BUYS = 3;
const MOMO_MIN_AGE = 600;
const MOMO_MAX_AGE = 27000;
const MOMO_MIN_BUYS = 8;
const MOMO_MIN_FLOW_SOL = 0.5;
const TRAIL_ARM_PCT = 15;

interface Track {
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  buys: number;
  sells: number;
  buyVol: number;
  sellVol: number;
  lastTradeSlot: number;
}
interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  kind: 'breadth' | 'momo';
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const breadthDone = new Set<string>();
const tried = new Set<string>();
let buysSent = 0;

function priceOf(c: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  if (c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    // Update tracks from trades.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (!curve) continue;
      const p = priceOf(curve);
      let t = tracks.get(e.mint);
      if (!t) {
        t = { firstSlot: slot, firstPrice: p, lastPrice: p, peakPrice: p, buys: 0, sells: 0, buyVol: 0, sellVol: 0, lastTradeSlot: slot };
        tracks.set(e.mint, t);
      }
      t.lastPrice = p;
      if (p > t.peakPrice) t.peakPrice = p;
      t.lastTradeSlot = slot;
      const vol = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.is_buy) { t.buys++; t.buyVol += vol; } else { t.sells++; t.sellVol += vol; }
    }
    // Exits first.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (!curve || curve.complete || !h) continue;
      const p = priceOf(curve);
      if (p > h.peakPrice) h.peakPrice = p;
      const changePct = h.entryPrice > 0 ? (p / h.entryPrice - 1) * 100 : 0;
      const fromPeakPct = h.peakPrice > 0 ? (p / h.peakPrice - 1) * 100 : 0;
      const age = slot - h.entrySlot;
      const holdLimit = h.kind === 'breadth' ? BREADTH_HOLD_SLOTS : MOMO_HOLD_SLOTS;
      const exit =
        changePct <= STOP_PCT ||
        changePct >= TAKE_PCT ||
        (changePct > TRAIL_ARM_PCT && fromPeakPct <= -TRAIL_PCT) ||
        age >= holdLimit;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        if (h.kind === 'breadth') breadthDone.add(mint);
        held.delete(mint);
      }
    }
    // Entries.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const candidates: { mint: string; score: number; kind: 'breadth' | 'momo' }[] = [];
    for (const [mint, t] of tracks) {
      if (state.positions.has(mint) || held.has(mint) || tried.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL || curve.real_quote_reserves > MAX_REAL_SOL) continue;
      if (slot - t.lastTradeSlot > STALE_SLOTS) continue;
      const age = slot - t.firstSlot;
      const changePct = t.firstPrice > 0 ? (t.lastPrice / t.firstPrice - 1) * 100 : 0;
      const flow = t.buyVol - t.sellVol;
      const needBreadth = breadthDone.size + [...held.values()].filter((h) => h.kind === 'breadth').length < BREADTH_TARGET;
      if (needBreadth && age > BREADTH_MIN_AGE && t.buys >= BREADTH_MIN_BUYS && changePct > -30 && changePct < 120) {
        candidates.push({ mint, score: flow, kind: 'breadth' });
      } else if (age > MOMO_MIN_AGE && age < MOMO_MAX_AGE && t.buys >= MOMO_MIN_BUYS && changePct > 15 && changePct < 180 && flow > MOMO_MIN_FLOW_SOL) {
        candidates.push({ mint, score: flow + changePct / 50, kind: 'momo' });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (buysSent >= MAX_BUYS) break;
      if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      const stake = c.kind === 'breadth' ? BREADTH_STAKE : MOMO_STAKE;
      const cap = state.maxBuyLamports(c.mint);
      const amount = cap < stake ? cap : stake;
      if (amount < LAMPORTS_PER_SOL / 100n) continue; // at least 0.01 SOL round trip
      if (free < amount + tx) continue;
      const curve = state.curves.get(c.mint)!;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      held.set(c.mint, { entrySlot: slot, entryPrice: priceOf(curve), peakPrice: priceOf(curve), kind: c.kind });
      tried.add(c.mint);
      buysSent++;
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
