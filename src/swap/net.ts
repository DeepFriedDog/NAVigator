/**
 * Net-edge block for a Fair Swap quote: what the trade costs vs fair value after every cost the user pays, plus
 * (for buys of a hedgeable stock) the hedged round-trip net from the same netEdge() the paper ledger uses.
 * Pure function; the caller supplies the exact pool quotes and the Hyperliquid book.
 */
import { netEdge, type Level } from "../paper/costs.js";

export interface QuoteNetIn {
  side: "buy" | "sell";
  usdIn: number;               // USD value of what the user puts in
  fair: number | null;         // fair per token
  avgPx: number;               // exact average execution price per token
  midBefore: number;           // pool mid before the swap
  feeBps: number;              // pool fee in bps
  slippageBps: number;         // user's max slippage
  gasUsdPerSwap: number;
  needsApproval: boolean;
  hedge?: { tokensOut: number; sellBackUsd: number | null; multiplier: number; book: { bids: Level[]; asks: Level[] } | null; takerBps: number } | null;
}

export function quoteNet(i: QuoteNetIn) {
  const vsFair = i.fair ? (i.side === "buy" ? (i.avgPx - i.fair) / i.fair : (i.fair - i.avgPx) / i.fair) * 1e4 : null; // + = worse than fair
  const impactBps = (i.side === "buy" ? (i.avgPx - i.midBefore) / i.midBefore : (i.midBefore - i.avgPx) / i.midBefore) * 1e4;
  const gasUsd = i.gasUsdPerSwap * (i.needsApproval ? 2 : 1);
  const gasBps = i.usdIn > 0 ? (gasUsd / i.usdIn) * 1e4 : 0;
  const allIn = vsFair == null ? null : vsFair + gasBps;
  // worst case: you get only the minimum-received floor (price moved against you by the full slippage)
  const worst = allIn == null ? null : allIn + i.slippageBps;
  let hedged = null as null | { netBps: number; netUsd: number; hedged: boolean; costs: any; reason?: string };
  if (i.side === "buy" && i.hedge && i.fair) {
    const e = netEdge({ notionalUsd: i.usdIn, fair: i.fair, poolMid: i.midBefore, tokensOut: i.hedge.tokensOut, sellBackUsd: i.hedge.sellBackUsd, multiplier: i.hedge.multiplier, hl: i.hedge.book, takerBps: i.hedge.takerBps, gasUsdPerSwap: i.gasUsdPerSwap });
    const r2 = (x: number) => Math.round(x * 100) / 100;
    hedged = { netBps: r2(e.netBps), netUsd: r2(e.netUsd), hedged: e.hedged, costs: Object.fromEntries(Object.entries(e.costs).map(([k, v]) => [k, r2(v)])), ...(e.reason ? { reason: e.reason } : {}) };
  }
  const r1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);
  const verdict = allIn == null ? "no fair value right now" : allIn <= -0.5 ? `all-in ${r1(-allIn)} bps better than fair` : allIn >= 0.5 ? `all-in ${r1(allIn)} bps worse than fair` : "all-in at fair";
  return {
    vsFairBps: r1(vsFair),            // execution price vs fair (pool fee + impact included)
    poolFeeBps: r1(i.feeBps), impactExFeeBps: r1(impactBps - i.feeBps), gasUsd: Math.round(gasUsd * 100) / 100, gasBps: r1(gasBps),
    allInVsFairBps: r1(allIn),        // + = you pay more (buy) / receive less (sell) than fair, after fee, impact and gas
    worstCaseVsFairBps: r1(worst),    // if the swap fills at your minimum-received floor
    verdict, hedgedRoundTrip: hedged,
    note: "+ = worse than fair for you. All-in = pool fee + price impact + Base gas. Worst case = all-in + your max slippage (the minimum-received floor). hedgedRoundTrip = buying here, shorting the Hyperliquid perp and unwinding both (exit swap, perp fees and spread, gas): the same math as the paper ledger.",
  };
}
