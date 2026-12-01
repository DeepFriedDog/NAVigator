/**
 * HIP-3 hedge sizing. A token = `multiplier` underlying shares; the xyz perp is per share.
 * Target perp position = -(stockTokens * multiplier) shares (short to neutralize LP stock inventory).
 * Trade only when |delta| > deltaBandUsd and notional >= minHedgeUsd (HL min order ~$10).
 */
import type { Config } from "../config.js";

export interface HedgePlan { targetPerpShares: number; currentPerpShares: number; tradeShares: number; tradeNotionalUsd: number; estFeeUsd: number; fundingHourlyUsd: number; action: "HOLD" | "SELL" | "BUY" }

export function planHedge(cfg: Config, stockTokens: number, multiplier: number, perpPx: number, szDecimals: number, currentPerpShares: number, fundingHourly: number): HedgePlan {
  const h = cfg.hedge;
  const target = -stockTokens * multiplier;
  const step = 10 ** -szDecimals;
  const rawTrade = target - currentPerpShares;
  const deltaUsd = Math.abs(rawTrade) * perpPx;
  let trade = 0;
  if (deltaUsd > h.deltaBandUsd && deltaUsd >= h.minHedgeUsd) trade = Number((Math.round(rawTrade / step) * step).toFixed(szDecimals));
  const notional = Math.abs(trade) * perpPx;
  const pos = currentPerpShares + trade;
  return {
    targetPerpShares: target, currentPerpShares, tradeShares: trade, tradeNotionalUsd: notional, estFeeUsd: notional * h.hlTakerFeeFrac,
    fundingHourlyUsd: -pos * perpPx * fundingHourly, // shorts receive when funding > 0
    action: trade < 0 ? "SELL" : trade > 0 ? "BUY" : "HOLD",
  };
}
