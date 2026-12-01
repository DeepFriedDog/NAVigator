/**
 * LP range proposal around fair value.
 *   reservation price r = fair * (1 - q * skewBps/1e4), q = unhedged stock delta / capital in [-1, 1]
 *   half width = clamp(widthSigmas * sigma_ann * sqrt(horizon/8760), min, max)
 *   range snapped outward to the pool tickSpacing.
 * Also flags a DEX-vs-fair gap that exceeds pool fee + buffer (informational; phase 1 places no orders).
 */
import type { Config } from "../config.js";
import { humanToTick, snapTick, tickToHuman, type PoolMeta, amountsForLiquidity, liquidityForCapital } from "./clmath.js";
import { bps } from "../util.js";

export interface Quote {
  status: "QUOTE" | "PAUSE"; reason?: string;
  reservation?: number; halfWidthBps?: number; sigmaAnn?: number;
  lowerTick?: number; upperTick?: number; lowerPx?: number; upperPx?: number;
  stockShareAtMid?: number; dexVsFairBps?: number; gapSignal?: "DEX_RICH" | "DEX_CHEAP" | null;
}

export function proposeRange(cfg: Config, meta: PoolMeta, fair: number | null, dexMid: number, sigmaAnn: number | null, unhedgedDeltaUsd = 0): Quote {
  if (fair === null || !(fair > 0)) return { status: "PAUSE", reason: "no fresh fair value" };
  const q = cfg.quoting;
  const sigma = sigmaAnn ?? 0.45;
  const inv = Math.max(-1, Math.min(1, unhedgedDeltaUsd / q.capitalUsd));
  const reservation = fair * (1 - (inv * q.skewBpsAtFullInventory) / 1e4);
  const hw = Math.min(q.maxHalfWidthBps, Math.max(q.minHalfWidthBps, q.widthSigmas * sigma * Math.sqrt(q.horizonHours / 8760) * 1e4));
  const pLo = reservation * (1 - hw / 1e4), pHi = reservation * (1 + hw / 1e4);
  // tick direction depends on token order: compute both and sort
  const tA = humanToTick(pLo, meta), tB = humanToTick(pHi, meta);
  const lowerTick = snapTick(Math.min(tA, tB), meta.tickSpacing, "floor");
  const upperTick = snapTick(Math.max(tA, tB), meta.tickSpacing, "ceil");
  const px = [tickToHuman(lowerTick, meta), tickToHuman(upperTick, meta)].sort((a, b) => a - b);
  const L = liquidityForCapital(q.capitalUsd, dexMid, px[0], px[1]);
  const a = amountsForLiquidity(L, dexMid, px[0], px[1]);
  const dexVsFairBps = bps(dexMid, fair);
  const thr = meta.feePips / 100 + q.gapSignalExtraBps; // feePips/1e6 -> bps = /100
  const gapSignal = dexVsFairBps > thr ? "DEX_RICH" : dexVsFairBps < -thr ? "DEX_CHEAP" : null;
  return {
    status: "QUOTE", reservation, halfWidthBps: hw, sigmaAnn: sigma, lowerTick, upperTick, lowerPx: px[0], upperPx: px[1],
    stockShareAtMid: (a.stock * dexMid) / Math.max(1e-9, a.stock * dexMid + a.usdc), dexVsFairBps, gapSignal,
  };
}
