/**
 * Size-aware executable gap: what a real buy and a real sell of a stated USD size cost vs fair value,
 * using the collector's exact Aerodrome pool walk (pool fee + price impact), in both directions.
 * The headline `gapBps` is the pool MID vs fair. On a one-sided (thin) pool the mid can sit far from any
 * price you can actually trade at (CRWVc/AAOIc: mid +6..15% above fair, but a $1k sell executes near fair).
 * `thinPool` flags that case so callers can label it "thin pool" instead of showing the mid gap as a premium.
 * Pure function of a collector name row (no I/O).
 */
export const EXEC_SIZES_USD = [100, 1000];
/** Thin when the worse $1k side (buy or sell) moves the execution price this far from the pool mid (fee included). */
export const THIN_IMPACT_BPS = 50;

const r1 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);

export interface ExecSide { avgPx: number | null; vsFairBps: number | null; impactBps: number | null; exhausted: boolean }
export interface ExecSize { usd: number; buy: ExecSide | null; sell: ExecSide | null }

export function executableGap(n: any) {
  if (!n || n.fairOnly || !Array.isArray(n.exec) || n.exec.length === 0) return null;
  const fair: number | null = n.fair?.price ?? null;
  const pick = (side: string, usd: number) => n.exec.find((e: any) => e.side === side && e.usd === usd) ?? null;
  const mk = (e: any): ExecSide | null => e ? {
    avgPx: e.avgPx ?? null,
    vsFairBps: fair && e.avgPx ? r1((e.avgPx / fair - 1) * 1e4) : null,
    impactBps: r1(e.impactBps),
    exhausted: !!e.exhausted,
  } : null;
  const sizes: ExecSize[] = EXEC_SIZES_USD.map((usd) => ({ usd, buy: mk(pick("buy", usd)), sell: mk(pick("sell", usd)) }));
  const ref = sizes.find((s) => s.usd === 1000) ?? sizes[sizes.length - 1];
  const imps = [ref?.buy?.impactBps, ref?.sell?.impactBps].filter((x): x is number => x != null);
  const worst = imps.length ? Math.max(...imps) : null;
  const exhausted = !!(ref?.buy?.exhausted || ref?.sell?.exhausted);
  const thin = (worst != null && worst >= THIN_IMPACT_BPS) || exhausted;
  const worseSide = ref?.buy?.impactBps != null && ref?.sell?.impactBps != null ? (ref.sell.impactBps > ref.buy.impactBps ? "sell" : "buy") : null;
  return {
    referenceUsd: 1000,
    thinImpactBps: THIN_IMPACT_BPS,
    thinPool: thin,
    thinPoolLabel: thin ? "thin pool" : null,
    thinReason: thin ? (exhausted ? "pool liquidity exhausted at $1k" : `the $1k${worseSide ? " " + worseSide : ""} side moves the price ${worst} bps from the pool mid (fee included), so the pool-mid gap is not a tradable premium`) : null,
    worstImpactBps: worst,
    sizes,
    note: "Executable prices walk the Aerodrome pool at the stated USD size, both directions, pool fee and price impact included. vsFairBps = executable price vs fair value: for a buy, + means you pay more than fair; for a sell, + means you receive more than fair. gapBps stays the pool MID vs fair. thinPool = the worse $1k side is >= 50 bps from the pool mid, so read the executable numbers, not the mid gap.",
  };
}

/** Verdict text that never calls a thin pool cheap/expensive on the strength of the mid. */
export function thinVerdict(x: ReturnType<typeof executableGap>): string | null {
  if (!x?.thinPool) return null;
  const ref = x.sizes.find((s) => s.usd === 1000);
  const f = (v: number | null | undefined) => (v == null ? "n/a" : `${v > 0 ? "+" : ""}${v.toFixed(1)}`);
  return `thin pool: pool mid is not executable (at $1k: buy ${f(ref?.buy?.vsFairBps)} bps vs fair, sell ${f(ref?.sell?.vsFairBps)} bps vs fair)`;
}
