/**
 * Net edge of a $N buy of a Coinbase tokenized stock on its Aerodrome pool, after every cost of a real fill.
 * Pure functions (no I/O) so the formulas are unit-tested.
 *
 * Inputs are executable prices, not mids:
 *   - buy:      exact pool quote for N USDC in (MetaQuoter eth_call: pool fee + price impact, every tick it crosses)
 *   - sellBack: exact pool quote for selling those same tokens back now (the exit leg's fee + impact at today's depth)
 *   - hedge:    Hyperliquid HIP-3 L2 book walked for the hedge size: short at the bids now, buy back at the asks later,
 *               taker fee on both legs (1 token = `multiplier` shares of the perp)
 *   - gas:      per swap on Base, two swaps (in and out)
 * Hedged trade (the perp exists and its book is two-sided):
 *   net = hedgeQty * avgBid - N              (locked-in value: what the hedge sells the stock exposure for, minus what we paid)
 *       - exitPoolCost                       (selling the tokens back costs the same fraction as a sell-back quote now)
 *       - hedgeQty * (avgAsk - mid)          (closing the hedge pays the other half of the spread / depth)
 *       - takerFee * (open + close notional) - 2 * gas
 * Not hedgeable: net = sellBack - N - 2 * gas (an immediate round trip; it is never positive, by design).
 */
export interface Level { px: number; sz: number }
export interface Walk { avgPx: number; filled: number; complete: boolean }

/** Walk a book side for `qty` units (bids for a sell, asks for a buy). */
export function walk(levels: Level[], qty: number): Walk {
  let rem = qty, cost = 0;
  for (const l of levels) { if (rem <= 0) break; const take = Math.min(rem, l.sz); cost += take * l.px; rem -= take; }
  const filled = qty - Math.max(rem, 0);
  return { avgPx: filled > 0 ? cost / filled : NaN, filled, complete: rem <= 1e-12 };
}

/** HIP-3 taker fee in bps: base tier 4.5 bps x (1 + deployerFeeScale), cut 90% in growth mode (Hyperliquid docs, HIP-3 fees). */
export function hip3TakerBps(deployerFeeScale = 1, growthMode = true, baseBps = 4.5) {
  return baseBps * (1 + deployerFeeScale) * (growthMode ? 0.1 : 1);
}

export interface EdgeIn {
  notionalUsd: number;
  fair: number | null;        // fair value per token (HL x multiplier)
  poolMid: number;            // pool mid per token
  tokensOut: number;          // exact quote: tokens for notionalUsd
  sellBackUsd: number | null; // exact quote: USDC for selling tokensOut back now
  multiplier: number;         // shares per token
  hl: { bids: Level[]; asks: Level[] } | null;
  takerBps: number;
  gasUsdPerSwap: number;
}
export interface Edge {
  hedged: boolean;
  rawGapBps: number | null;     // pool MID vs fair (what the old table showed; before any cost)
  execGapBps: number | null;    // executable $N buy price vs fair (after pool fee + impact on the way in)
  buyPx: number;
  netUsd: number; netBps: number;
  costs: { entryPoolUsd: number; exitPoolUsd: number; hedgeSpreadUsd: number; hedgeFeesUsd: number; gasUsd: number };
  hedge: { qty: number; avgBid: number; avgAsk: number; mid: number } | null;
  reason?: string;
}

export function netEdge(e: EdgeIn): Edge {
  const N = e.notionalUsd, buyPx = N / e.tokensOut;
  const rawGapBps = e.fair ? ((e.poolMid - e.fair) / e.fair) * 1e4 : null;
  const execGapBps = e.fair ? ((buyPx - e.fair) / e.fair) * 1e4 : null;
  const gasUsd = 2 * e.gasUsdPerSwap;
  const entryPoolUsd = N - e.tokensOut * e.poolMid; // fee + impact on the way in, vs pool mid
  const exitFrac = e.sellBackUsd != null && e.poolMid > 0 ? 1 - e.sellBackUsd / (e.tokensOut * e.poolMid) : null;
  const qty = e.tokensOut * e.multiplier;
  const b = e.hl ? walk(e.hl.bids, qty) : null, a = e.hl ? walk(e.hl.asks, qty) : null;
  if (e.hl && b?.complete && a?.complete && exitFrac != null && e.hl.bids.length && e.hl.asks.length) {
    const mid = (e.hl.bids[0].px + e.hl.asks[0].px) / 2;
    const locked = qty * b.avgPx;                       // USD value the short locks in for our tokens
    const exitPoolUsd = locked * exitFrac;              // selling the tokens back when the pool has converged
    const hedgeSpreadUsd = qty * (mid - b.avgPx) + qty * (a.avgPx - mid);
    const hedgeFeesUsd = (qty * b.avgPx + qty * a.avgPx) * e.takerBps / 1e4;
    const netUsd = locked - N - exitPoolUsd - qty * (a.avgPx - mid) - hedgeFeesUsd - gasUsd;
    return { hedged: true, rawGapBps, execGapBps, buyPx, netUsd, netBps: (netUsd / N) * 1e4, costs: { entryPoolUsd, exitPoolUsd, hedgeSpreadUsd, hedgeFeesUsd, gasUsd }, hedge: { qty, avgBid: b.avgPx, avgAsk: a.avgPx, mid } };
  }
  const back = e.sellBackUsd ?? 0;
  const netUsd = back - N - gasUsd;
  return { hedged: false, rawGapBps, execGapBps, buyPx, netUsd, netBps: (netUsd / N) * 1e4, costs: { entryPoolUsd, exitPoolUsd: e.tokensOut * e.poolMid - back, hedgeSpreadUsd: 0, hedgeFeesUsd: 0, gasUsd }, hedge: null,
    reason: !e.hl ? "no Hyperliquid book: round trip on the pool" : exitFrac == null ? "no sell-back quote" : "Hyperliquid book too thin for the hedge: round trip on the pool" };
}

/** Mark an open paper position to its executable exit now. */
export interface Pos { notionalUsd: number; tokens: number; hedgeQty: number; entryPerpPx: number | null; entryFeesUsd: number; entryGasUsd: number; fundingUsd: number }
export function exitPnl(p: Pos, sellBackUsd: number, asks: Level[] | null, takerBps: number, gasUsdPerSwap: number) {
  let hedgePnl = 0, closeFees = 0, closePx: number | null = null, complete = true;
  if (p.entryPerpPx != null && p.hedgeQty > 0) {
    const a = asks ? walk(asks, p.hedgeQty) : null;
    if (!a?.complete) complete = false;
    closePx = a && a.filled > 0 ? a.avgPx : null;
    if (closePx != null) { hedgePnl = (p.entryPerpPx - closePx) * p.hedgeQty; closeFees = p.hedgeQty * closePx * takerBps / 1e4; }
  }
  const spotPnl = sellBackUsd - p.notionalUsd;
  const pnl = spotPnl + hedgePnl + p.fundingUsd - p.entryFeesUsd - closeFees - p.entryGasUsd - gasUsdPerSwap;
  return { pnl, spotPnl, hedgePnl, closeFees, closePx, complete, feesUsd: p.entryFeesUsd + closeFees, gasUsd: p.entryGasUsd + gasUsdPerSwap };
}
