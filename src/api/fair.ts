/**
 * Fair-value API payload: one tokenized stock's fair value (Hyperliquid HIP-3 perp x Coinbase share multiplier),
 * the Aerodrome pool price, the gap in bps, the issuer NAV, and every source, all from one block-consistent snapshot.
 * Names without a usable Aerodrome pool (snap.fairOnly) get the same fair value with pool fields set to null.
 * Pure function of a collector snapshot (no I/O), shared by GET /api/fair/:symbol, the MCP tools and alerts.
 */
import { executableGap, thinVerdict } from "./executable.js";

export interface FairOpts { origin: string; corporate?: CorporateHint | null }
export interface CorporateHint { type: string; perShare: number | null; recordDate: string | null; expectedAdjustmentDate: string | null; status: string; source: string; url: string | null; pendingBps: number | null; pendingNow: boolean }

export const swapLink = (origin: string, symbol: string, side: "buy" | "sell" = "buy", amount?: number | string) =>
  `${origin}/swap?symbol=${encodeURIComponent(symbol)}&side=${side}${amount ? `&amount=${encodeURIComponent(String(amount))}` : ""}`;

/** Every covered name in a snapshot: pooled names first, then fair-value-only names (no Aerodrome pool). */
export function allNames(snap: any): any[] {
  return [...(snap?.names ?? []), ...(snap?.fairOnly ?? [])];
}

/** Resolve a token symbol (NVDAc), a plain ticker (NVDA, $NVDA) or the token contract address, case-insensitive. */
export function findName(snap: any, symbol: string | null | undefined) {
  if (!snap?.names || !symbol) return null;
  const s = String(symbol).trim().toLowerCase().replace(/^\$/, "");
  if (!s) return null;
  return allNames(snap).find((n: any) => n.symbol.toLowerCase() === s || n.symbol.toLowerCase() === s + "c" || n.token?.toLowerCase() === s) ?? null;
}

export function fairPayload(snap: any, n: any, o: FairOpts) {
  const gap = n.fair?.dexVsFairBps ?? null;
  const hasPool = !n.fairOnly;
  const verdict = !hasPool ? (n.fair?.price != null ? "fair value only (no Aerodrome pool)" : "no fair value") : gap == null ? "no fair value" : Math.abs(gap) < 1 ? "at fair" : gap < 0 ? "pool below fair (cheap to buy)" : "pool above fair (cheap to sell)";
  const xg = hasPool ? executableGap(n) : null;
  const verdictOut = thinVerdict(xg) ?? verdict;
  const c = o.corporate ?? null;
  const adjFair = c?.pendingNow && c.perShare && n.fair?.price ? n.fair.price + c.perShare * n.multiplier : null;
  return {
    symbol: n.symbol, token: n.token, chainId: 8453,
    fair: n.fair?.price ?? null, fairSource: n.fair?.source ?? "NONE",
    perShare: n.fair?.hlPerShare ?? null, multiplier: n.multiplier,
    poolPrice: n.dexMid ?? null, gapBps: gap, verdict: verdictOut,
    ...(hasPool ? { thinPool: !!xg?.thinPool, executable: xg } : {}),
    pool: hasPool ? { address: n.pool, venue: "Aerodrome Slipstream", feeBps: n.poolMeta?.feePips != null ? n.poolMeta.feePips / 100 : null } : null,
    ...(hasPool ? {} : { fairValueOnly: true, poolNote: n.poolNote ?? "no Aerodrome USDC pool with usable depth" }),
    nav: { price: n.nav?.price ?? null, source: n.nav?.source ?? "none", ageSec: n.nav?.ageSec ?? null, fresh: !!n.nav?.fresh, vsFairBps: n.fair?.navVsHlBps ?? null },
    hyperliquid: n.hl ? { coin: n.hlCoin, mid: n.hl.mid, oracle: n.hl.oracle, bookSpreadBps: n.hl.bookSpreadBps, dayVolumeUsd: n.hl.dayNtlVlm } : null,
    corporateAction: c ? { ...c, dividendAdjustedFair: adjFair } : null,
    flags: n.fair?.flags ?? [], paused: !!n.paused,
    session: snap.session, closedHours: !!(n.fair?.label) || (n.fair?.flags ?? []).includes("NAV_HELD"),
    label: n.fair?.label ?? null, reason: n.fair?.reason ?? null,
    block: snap.block, timestamp: snap.ts,
    swapUrl: hasPool ? swapLink(o.origin, n.symbol, gap != null && gap > 0 ? "sell" : "buy") : null,
    sources: [
      { name: "Hyperliquid HIP-3 (trade.xyz)", what: n.fair?.source === "HL_ORACLE" ? "oracle price (US market hours)" : "order-book mid (24/7)", url: "https://app.hyperliquid.xyz/trade/" + encodeURIComponent(n.hlCoin) },
      { name: "Coinbase tokenized stocks API", what: "share multiplier, NAV", url: "https://api.coinbase.com/v1/tokenized-stocks" },
      ...(hasPool ? [{ name: "Aerodrome pool (Base)", what: "pool price at block " + snap.block, url: "https://basescan.org/address/" + n.pool }] : []),
      ...(n.nav?.feed ? [{ name: "Chainlink NAV feed", what: "issuer NAV", url: "https://basescan.org/address/" + n.nav.feed }] : []),
    ],
  };
}

/** Compact row for lists (GET /api/fair, MCP get_gap). */
export function gapRow(n: any, origin: string) {
  const gap = n.fair?.dexVsFairBps ?? null;
  const hasPool = !n.fairOnly;
  const xg = hasPool ? executableGap(n) : null;
  return { symbol: n.symbol, fair: n.fair?.price ?? null, poolPrice: n.dexMid ?? null, gapBps: gap, ...(hasPool ? { thinPool: !!xg?.thinPool, executable: xg } : {}), fairSource: n.fair?.source ?? "NONE", label: n.fair?.label ?? null, closedHours: !!(n.fair?.label) || (n.fair?.flags ?? []).includes("NAV_HELD"), swapUrl: hasPool ? swapLink(origin, n.symbol, gap != null && gap > 0 ? "sell" : "buy") : null, ...(hasPool ? {} : { fairValueOnly: true }) };
}
