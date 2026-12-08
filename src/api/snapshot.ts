/**
 * Batch snapshot of every covered Coinbase tokenized stock: mid vs 24/7 fair, paper all-in net at the
 * configured notional, and a pre-trade decision for a default buy. Names without an Aerodrome pool are
 * included with fair value only (poolPrice null, decision no-go: nothing to swap on Base). Pure over a live snapshot + paper edges.
 */
import { tradeChecks } from "../partners/checks.js";
import { allNames } from "./fair.js";
import { executableGap } from "./executable.js";
import { pretradeDecision, type PretradeDecision } from "./pretrade.js";

export interface SnapshotRow {
  symbol: string;
  fair: number | null;
  fairSource: string | null;
  poolPrice: number | null;
  gapBps: number | null;
  netBps: number | null;
  notionalUsd: number;
  decision: PretradeDecision;
  reason: string;
  paused: boolean;
  pendingDividend: boolean;
  pendingBps: number | null;
  flags: string[];
  swapUrl: string | null;
  fairValueOnly?: boolean;
  thinPool?: boolean;
  executable?: ReturnType<typeof executableGap>;
}

export function marketSnapshot(opts: {
  snap: any;
  origin: string;
  edges: Record<string, { netBps?: number; execGapBps?: number; skip?: string } | undefined>;
  notionalUsd: number;
  corporate: (n: any) => any;
  badges: (n: any) => any;
  session?: { marketOpen?: boolean; phase?: string; label?: string } | null;
}) {
  const rows: SnapshotRow[] = allNames(opts.snap).map((n: any) => {
    const corp = opts.corporate(n);
    const checks = tradeChecks(opts.badges(n), { paused: !!n.paused });
    const fair = n.fair?.price ?? null;
    const mid = n.dexMid ?? null;
    const hasPool = !n.fairOnly;
    const gapBps = fair != null && mid != null ? Math.round(((mid - fair) / fair) * 1e5) / 10 : null;
    const netBps = hasPool ? opts.edges[n.symbol]?.netBps ?? null : null;
    const d = hasPool
      ? pretradeDecision({ symbol: n.symbol, side: "buy", fair, allInVsFairBps: netBps, session: opts.session, checks, corporate: corp })
      : { decision: "no-go" as PretradeDecision, reason: "fair value only: no Aerodrome pool on Base to swap against" };
    return {
      symbol: n.symbol,
      fair,
      fairSource: n.fair?.source ?? null,
      poolPrice: mid,
      gapBps,
      netBps,
      notionalUsd: opts.notionalUsd,
      decision: d.decision,
      reason: d.reason,
      paused: !!n.paused,
      pendingDividend: !!corp?.pendingNow,
      pendingBps: corp?.pendingBps ?? null,
      flags: Array.isArray(n.fair?.flags) ? n.fair.flags : [],
      swapUrl: hasPool ? `${opts.origin}/swap?symbol=${encodeURIComponent(n.symbol)}&side=buy` : null,
      ...(hasPool ? { thinPool: !!executableGap(n)?.thinPool, executable: executableGap(n) } : { fairValueOnly: true }),
    };
  });
  const counts = { go: 0, caution: 0, "no-go": 0, block: 0 };
  for (const r of rows) counts[r.decision]++;
  return {
    timestamp: opts.snap.ts ?? null,
    block: opts.snap.block ?? null,
    session: opts.session ?? null,
    count: rows.length,
    withPool: rows.filter((r) => !r.fairValueOnly).length,
    notionalUsd: opts.notionalUsd,
    counts,
    stocks: rows,
    method: "Each netBps is the paper all-in edge for a $notionalUsd buy (pool fee + impact + gas, and a hedged round trip when available) versus 24/7 HIP-3 mid × share multiplier. gapBps is the mid versus fair before those costs. Decision uses the same pre-trade rule as /api/x402/check. Rows with fairValueOnly have no Aerodrome pool: fair value only, decision no-go.",
  };
}
