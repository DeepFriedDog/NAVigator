/**
 * Exit curve: what a swap of growing size costs vs 24/7 fair value on the Aerodrome pool, default sell side
 * (the question "how much can I get out for?"), at $100 / $1k / $10k / $50k, plus the largest size that still counts as ok.
 * Pure over an injected quoter (the server supplies the cached on-chain quote), so it is testable without I/O.
 * Price-quality check only; not investment advice.
 * Cost sign: + = worse than fair (a sell receives less / a buy pays more than fair value), - = better than fair.
 */
import { GUARD_DEFAULTS, guardThresholds, type GuardExec } from "./guard.js";

export const EXIT_SIZES_USD = [100, 1000, 10_000, 50_000] as const;
/** Extra quotes used to narrow the bracket between the last ok size and the first size outside ok. */
export const EXIT_REFINE_STEPS = 3;

export type ExitLevel = "ok" | "warn" | "block";
export interface ExitPoint { usd: number; avgPx: number | null; costVsFairBps: number | null; priceImpactBps: number | null; canFill: boolean; level: ExitLevel }

const r1 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r6 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Number(x.toPrecision(8)));

export interface ExitCurveIn {
  symbol: string; token: string | null; side: "buy" | "sell";
  fair: number; fairSource: string | null;
  okBps?: number | null; warnBps?: number | null;
  quoteAt: (usd: number) => Promise<GuardExec>;
  sizes?: readonly number[];
  session?: { phase: string; label: string; marketOpen: boolean } | null;
}

export async function buildExitCurve(i: ExitCurveIn) {
  const t = guardThresholds({ okBps: i.okBps, warnBps: i.warnBps, maxSlippageBps: null, expectedPrice: null });
  const sizes = [...(i.sizes ?? EXIT_SIZES_USD)].sort((a, b) => a - b);
  const point = async (usd: number): Promise<ExitPoint> => {
    const e = await i.quoteAt(usd);
    const px = e.avgPx != null && e.avgPx > 0 ? e.avgPx : null;
    const canFill = px != null && !(e.impactBps != null && e.impactBps >= GUARD_DEFAULTS.cannotFillImpactBps);
    const cost = px != null ? r1((i.side === "buy" ? px / i.fair - 1 : 1 - px / i.fair) * 1e4) : null;
    const level: ExitLevel = !canFill || cost == null || cost > t.warnBps ? "block" : cost > t.okBps ? "warn" : "ok";
    return { usd, avgPx: r6(px), costVsFairBps: cost, priceImpactBps: r1(e.impactBps), canFill, level };
  };
  const curve = await Promise.all(sizes.map(point));
  const firstBad = curve.findIndex((p) => p.level !== "ok");
  let maxOk: { usd: number | null; basis: "at_least_tested_max" | "bracketed" | "below_smallest_tested"; firstOutsideOkUsd: number | null };
  const refinement: ExitPoint[] = [];
  if (firstBad === -1) maxOk = { usd: sizes[sizes.length - 1], basis: "at_least_tested_max", firstOutsideOkUsd: null };
  else if (firstBad === 0) maxOk = { usd: null, basis: "below_smallest_tested", firstOutsideOkUsd: sizes[0] };
  else {
    let lo = sizes[firstBad - 1], hi = sizes[firstBad];
    for (let k = 0; k < EXIT_REFINE_STEPS; k++) {
      const mid = Number(Math.sqrt(lo * hi).toPrecision(2));
      if (!(mid > lo && mid < hi)) break;
      const p = await point(mid); refinement.push(p);
      if (p.level === "ok") lo = mid; else hi = mid;
    }
    maxOk = { usd: lo, basis: "bracketed", firstOutsideOkUsd: hi };
  }
  const what = maxOk.basis === "at_least_tested_max" ? `at least $${maxOk.usd!.toLocaleString("en-US")} (largest size tested) stays within ${t.okBps} bps of fair`
    : maxOk.basis === "below_smallest_tested" ? `even $${maxOk.firstOutsideOkUsd!.toLocaleString("en-US")} is already outside ${t.okBps} bps of fair`
    : `about $${maxOk.usd!.toLocaleString("en-US")} stays within ${t.okBps} bps of fair; $${maxOk.firstOutsideOkUsd!.toLocaleString("en-US")} does not`;
  return {
    symbol: i.symbol, token: i.token, side: i.side,
    fairValue: { price: r6(i.fair), source: i.fairSource ?? "NONE" },
    thresholds: { okBps: t.okBps, warnBps: t.warnBps },
    curve,
    maxSizeWithinOk: { ...maxOk, thresholdBps: t.okBps, summary: what },
    refinement,
    session: i.session ?? null,
    sizing: "USD sizes are valued at fair value; a sell converts that to tokens at fair, a buy spends that many USDC. Each point is an on-chain Aerodrome quote (pool fee and price impact included, gas not).",
    note: "costVsFairBps: + = worse than fair (a sell receives less than fair), - = better. Quotes are cached for a few seconds. The largest-ok size is bracketed by the tested sizes, not an exact figure.",
    disclaimer: "Price-quality check only: compares executable prices with fair value. Not investment advice.",
    timestamp: new Date().toISOString(),
  };
}
export type ExitCurve = Awaited<ReturnType<typeof buildExitCurve>>;