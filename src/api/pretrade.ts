/**
 * Pure go / caution / no-go / block decision for one Aerodrome swap vs 24/7 fair value after costs.
 * allInVsFairBps uses the same sign as quoteNet: + means you pay more (buy) or receive less (sell) than fair.
 */
export const GO_BPS = 0.5;

export interface PretradeIn {
  symbol: string;
  side: "buy" | "sell";
  fair: number | null;
  allInVsFairBps: number | null;
  session?: { marketOpen?: boolean; phase?: string; label?: string } | null;
  checks?: { verdict?: string; blockReason?: string | null; items?: { id?: string; state?: string; text?: string }[] } | null;
  corporate?: { pendingNow?: boolean; type?: string; pendingBps?: number | null } | null;
}

export type PretradeDecision = "go" | "caution" | "no-go" | "block";

export interface PretradeOut {
  decision: PretradeDecision;
  reason: string;
  thresholdBps: number;
  allInVsFairBps: number | null;
  pendingCorporate: boolean;
}

const METHOD = "all-in vs 24/7 HIP-3 mid × share multiplier after Aerodrome fee, price impact, gas and (buys) a hedged round trip. Sign: + means worse than fair. go = at least 0.5 bps cheaper than fair and not blocked; caution = at fair, cheaper but a corporate action is pending, or a partner check warned; no-go = more expensive than fair, or no live fair; block = issuer pause or look-alike.";

export function pretradeDecision(i: PretradeIn): PretradeOut {
  const pendingCorporate = !!i.corporate?.pendingNow;
  const allIn = i.allInVsFairBps ?? null;
  if (i.checks?.verdict === "block") {
    return { decision: "block", reason: i.checks.blockReason || "blocked by token checks", thresholdBps: GO_BPS, allInVsFairBps: allIn, pendingCorporate };
  }
  if (i.fair == null || allIn == null) {
    return { decision: "no-go", reason: "no 24/7 fair value right now, so this swap cannot be scored against HIP-3", thresholdBps: GO_BPS, allInVsFairBps: allIn, pendingCorporate };
  }
  const warned = i.checks?.verdict === "warn";
  const closed = i.session?.marketOpen === false;
  const fmt = `${Math.abs(allIn).toFixed(1)} bps`;
  if (allIn <= -GO_BPS) {
    if (pendingCorporate) {
      const kind = i.corporate?.type ?? "corporate action";
      const extra = i.corporate?.pendingBps != null ? ` (~${i.corporate.pendingBps} bps until the multiplier adjusts)` : "";
      return { decision: "caution", reason: `all-in is ${fmt} cheaper than fair, but a ${kind} is pending${extra}`, thresholdBps: GO_BPS, allInVsFairBps: allIn, pendingCorporate };
    }
    if (warned) {
      return { decision: "caution", reason: `all-in is ${fmt} cheaper than fair, but a partner check warned`, thresholdBps: GO_BPS, allInVsFairBps: allIn, pendingCorporate };
    }
    return { decision: "go", reason: `all-in is ${fmt} cheaper than 24/7 fair after costs`, thresholdBps: GO_BPS, allInVsFairBps: allIn, pendingCorporate };
  }
  if (allIn < GO_BPS) {
    const sess = closed ? " US cash markets are closed; official NAV may be held." : "";
    return { decision: "caution", reason: `all-in is within ${GO_BPS} bps of fair (costs can flip this).${sess}`, thresholdBps: GO_BPS, allInVsFairBps: allIn, pendingCorporate };
  }
  return { decision: "no-go", reason: `all-in is ${fmt} more expensive than 24/7 fair after costs`, thresholdBps: GO_BPS, allInVsFairBps: allIn, pendingCorporate };
}

export function pretradeMethod(): string { return METHOD; }
