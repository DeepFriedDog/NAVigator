/**
 * Swap guard: one call before a tokenized-stock swap on Base (Aerodrome) that answers ok / warn / block with reasons.
 * A price-quality check only: it says how the executable price at a stated size compares with NAVigator's fair value
 * and flags data-quality issues. It is not investment advice and never says whether to trade.
 *
 * Default thresholds (all overridable per call):
 *   ok    executable price at most 50 bps worse than fair value (okBps)
 *   warn  50 < cost <= 150 bps worse than fair (warnBps), or a soft data flag (thin pool, US market closed so fair value
 *         comes from the 24/7 perp with the official reference held, perp book wide, dividend pending, no pool)
 *   block cost > 150 bps, the pool cannot fill the size, no fair value, stale fair-value feed, paused or failed token checks
 * Cost sign: + = worse than fair (a buy pays more / a sell receives less than fair value), - = better than fair.
 * Pure function over a prepared input (no I/O) so it is easy to test; the server supplies the live quote.
 */
export const GUARD_DEFAULTS = { okBps: 50, warnBps: 150, staleSec: 180, maxSizeUsd: 100_000, cannotFillImpactBps: 5000 } as const;

import type { PosGate } from "../partners/pos-gate.js";

export type GuardLevel = "info" | "warn" | "block";
export type GuardVerdict = "ok" | "warn" | "block";
export interface GuardReason { code: string; level: GuardLevel; text: string }

export interface GuardExec { avgPx: number | null; midBefore: number | null; impactBps: number | null; amountOut: number | null; error?: string | null }
export interface GuardInput {
  symbol: string; token: string | null; side: "buy" | "sell"; sizeUsd: number;
  hasPool: boolean; pool?: string | null; feeBps?: number | null;
  fair: number | null; fairSource: string | null; fairFlags: string[]; fairLabel?: string | null;
  snapAgeSec: number | null;
  session: { phase: string; label: string; marketOpen: boolean } | null;
  perpSpreadBps?: number | null;
  exec: GuardExec | null;
  thinPool?: boolean; thinReason?: string | null;
  checks?: { verdict: string; blockReason: string | null } | null;
  paused?: boolean;
  dividendPendingBps?: number | null;
  expectedPrice?: number | null; maxSlippageBps?: number | null;
  okBps?: number | null; warnBps?: number | null;
  timestamp?: string | null;
  pos?: PosGate | null;
  /** Official NAV (Chainlink via the collector) as read now. Omit to skip the cross-check; null = NAV unavailable. */
  nav?: GuardNav | null;
}

export interface GuardNav { price: number | null; source?: string | null; ageSec: number | null; fresh: boolean }

/** How old an official NAV may be before a closed-market hold stops looking expected (heuristic bounds, shown in the output). */
export const NAV_EXPECTED_HOLD_MAX_SEC = { closed: 5 * 86400, "off-hours": 20 * 3600 } as const;
export type NavStatus = "ok" | "held_expected" | "stale_unexpected" | "diverged" | "unknown";

const fmtAge = (sec: number) => sec < 5400 ? `${Math.round(sec / 60)} min` : sec < 172800 ? `${(sec / 3600).toFixed(1)} h` : `${(sec / 86400).toFixed(1)} days`;

/** Cross-check of fair value and the executable price against the official NAV, and whether a NAV hold is expected or a stale feed. */
export function navCrossCheck(i: { nav: GuardNav | null; fair: number | null; avgPx: number | null; session: GuardInput["session"]; flags: string[] }) {
  const nav = i.nav;
  const px = nav?.price != null && nav.price > 0 ? nav.price : null;
  const base = { navPrice: r6(px), source: nav?.source ?? null, ageSec: nav?.ageSec != null ? Math.round(nav.ageSec) : null, fresh: nav ? !!nav.fresh : null,
    fairVsNavBps: px && i.fair ? r1((i.fair / px - 1) * 1e4) : null, executableVsNavBps: px && i.avgPx ? r1((i.avgPx / px - 1) * 1e4) : null,
    navHeld: i.flags.includes("NAV_HELD"), expectedHold: null as boolean | null, expectedMaxHoldSec: null as number | null };
  const src = nav?.source === "chainlink" ? "Chainlink NAV" : "Official NAV";
  const unknown = (explanation: string) => ({ status: "unknown" as NavStatus, ...base, explanation, convention: NAV_CONVENTION });
  if (!px) return unknown(`${src} is not available right now. Not verified.`);
  const ses = i.session;
  if (i.flags.includes("NAV_HL_DIVERGE")) return { status: "diverged" as NavStatus, ...base, explanation: `${src} is current but disagrees with the perp-based fair value beyond the usual band (${base.fairVsNavBps} bps).`, convention: NAV_CONVENTION };
  if (!ses) return unknown(`${src} read, but the US market session is unknown, so a hold cannot be judged. Not verified.`);
  const age = base.ageSec;
  if (ses.marketOpen) {
    if (nav!.fresh) return { status: "ok" as NavStatus, ...base, expectedHold: false, explanation: `US market open and ${src} is current${age != null ? ` (${fmtAge(age)} old)` : ""}.`, convention: NAV_CONVENTION };
    return { status: "stale_unexpected" as NavStatus, ...base, expectedHold: false, explanation: `US market is open but ${src} is not current${age != null ? ` (last update ${fmtAge(age)} ago)` : ""} and is not within the usual band of the perp: the NAV feed looks stale. Fair value comes from the perp, so the price check is not affected.`, convention: NAV_CONVENTION };
  }
  const maxHold = ses.phase === "closed" ? NAV_EXPECTED_HOLD_MAX_SEC.closed : NAV_EXPECTED_HOLD_MAX_SEC["off-hours"];
  if (age == null) return unknown(`${src} read, but its age is not reported, so a hold cannot be judged. Not verified.`);
  if (age > maxHold) return { status: "stale_unexpected" as NavStatus, ...base, expectedHold: false, expectedMaxHoldSec: maxHold, explanation: `${src} was last updated ${fmtAge(age)} ago, longer than a normal ${ses.phase === "closed" ? "weekend or holiday" : "overnight"} hold (about ${fmtAge(maxHold)}): the NAV feed may be stale. Fair value comes from the perp, so the price check is not affected.`, convention: NAV_CONVENTION };
  if (nav!.fresh && !base.navHeld) return { status: "ok" as NavStatus, ...base, expectedHold: false, expectedMaxHoldSec: maxHold, explanation: `${ses.label}; ${src} is still updating (${fmtAge(age)} old).`, convention: NAV_CONVENTION };
  return { status: "held_expected" as NavStatus, ...base, expectedHold: true, expectedMaxHoldSec: maxHold, explanation: `${ses.label}: ${src} holds its last print (${fmtAge(age)} old), which is the expected behaviour while the US market is closed. It is not a stale feed.`, convention: NAV_CONVENTION };
}
const NAV_CONVENTION = "fairVsNavBps = fair value vs NAV; executableVsNavBps = executable price vs NAV (both: + = above NAV).";

const r1 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r6 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Number(x.toPrecision(8)));
const bps = (x: number) => `${Math.abs(x).toFixed(1)} bps`;

/** Thresholds after overrides. maxSlippageBps without an expected price tightens or loosens the ok band vs fair. */
export function guardThresholds(i: Pick<GuardInput, "okBps" | "warnBps" | "maxSlippageBps" | "expectedPrice">) {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  let ok = num(i.okBps) ?? GUARD_DEFAULTS.okBps;
  if (num(i.maxSlippageBps) != null && !(num(i.expectedPrice) && i.expectedPrice! > 0) && num(i.okBps) == null) ok = num(i.maxSlippageBps)!;
  const warn = Math.max(ok, num(i.warnBps) ?? Math.max(GUARD_DEFAULTS.warnBps, ok));
  return { okBps: ok, warnBps: warn };
}

export function evaluateGuard(i: GuardInput) {
  const reasons: GuardReason[] = [];
  const add = (code: string, level: GuardLevel, text: string) => reasons.push({ code, level, text });
  const t = guardThresholds(i);
  const fair = i.fair != null && i.fair > 0 ? i.fair : null;
  const flags = i.fairFlags ?? [];

  // data quality: fair value
  if (!fair) add("NO_FAIR_VALUE", "block", "No fair value available for this token right now, so the swap price cannot be checked.");
  if (i.snapAgeSec != null && i.snapAgeSec > GUARD_DEFAULTS.staleSec) add("FEED_STALE", "block", `Fair-value feed is stale (last update ${Math.round(i.snapAgeSec)} s ago).`);
  if (flags.includes("UNIT_MISMATCH")) add("UNIT_MISMATCH", "block", "Fair value and pool disagree on units (share multiplier); price check unreliable.");
  if (flags.includes("HL_MISSING")) add("PERP_FEED_STALE", "warn", fair ? "Hyperliquid perp feed unavailable; fair value falls back to the official NAV." : "Hyperliquid perp feed unavailable.");
  if (flags.includes("HL_BOOK_WIDE") || (i.perpSpreadBps != null && i.perpSpreadBps > 50)) add("PERP_BOOK_WIDE", "warn", `Hyperliquid perp book is wide${i.perpSpreadBps != null ? ` (${i.perpSpreadBps.toFixed(1)} bps)` : ""}, so fair value is less precise.`);
  if (flags.includes("NAV_HL_DIVERGE")) add("NAV_PERP_DIVERGE", "warn", "Official NAV and the perp-based fair value disagree beyond the usual band.");
  if (i.session && !i.session.marketOpen) {
    const closed = i.session.phase === "closed";
    add(closed ? "MARKET_CLOSED" : "OFF_HOURS", closed ? "warn" : "info",
      `${i.session.label}: fair value is the 24/7 Hyperliquid perp mid x multiplier${flags.includes("NAV_HELD") ? "; the official NAV holds its last print (stale reference)" : ""}.`);
  }
  if (i.paused) add("PAUSED", "block", "Token is paused by the issuer.");
  if (i.checks?.verdict === "block" && !i.paused) add("TOKEN_CHECK", "block", i.checks.blockReason ?? "An independent token check failed.");
  if (i.dividendPendingBps != null && i.dividendPendingBps > 0) add("DIVIDEND_PENDING", "warn", `Dividend pending: fair value may read low by about ${i.dividendPendingBps.toFixed(1)} bps until the multiplier updates.`);

  // official NAV cross-check (informational: fair value comes from the perp, so a held or stale NAV does not change the price verdict)
  let navCheck: ReturnType<typeof navCrossCheck> | null = null;
  if (i.nav !== undefined) {
    navCheck = navCrossCheck({ nav: i.nav, fair, avgPx: i.exec?.avgPx ?? null, session: i.session, flags });
    if (navCheck.status === "stale_unexpected") add("NAV_STALE", "info", navCheck.explanation);
    else if (navCheck.status === "unknown") add("NAV_UNKNOWN", "info", navCheck.explanation);
  }

  // Proof of Stock issuer / look-alike check: shown as returned; unknown stays unknown and is never treated as verified
  const pg = i.pos ?? null;
  if (pg) {
    const ic = pg.issuerCheck;
    const cov = ic.coverage ? ` Coverage note from Proof of Stock: ${ic.coverage}` : "";
    if (ic.status === "look_alike") add("POS_LOOK_ALIKE", "block", `Proof of Stock look-alike warning: ${ic.detail}.${cov}`);
    else if (ic.status === "not_listed") add("POS_NOT_LISTED", "block", `${ic.detail}.${cov}`);
    else if (ic.status === "listed") add("POS_LISTED", "info", `Proof of Stock: this address is ${ic.detail}.${cov}`);
    else add("POS_UNKNOWN", "info", `Proof of Stock issuer check: unknown (${ic.detail ?? "could not be read"}). Not verified.${cov}`);
    const pb = pg.preBuy;
    if (pb?.decision === "deny") add("POS_PREBUY_DENY", "warn", `Proof of Stock pre-buy check: deny${pb.failed.length ? ` (failed: ${pb.failed.join(", ")})` : ""}.`);
    else if (pb?.decision === "allow") add("POS_PREBUY_ALLOW", "info", `Proof of Stock pre-buy check at this size: allow${pb.allowBasis === "partly_unverified" ? " (some rules rest on data the issuer does not publish)" : ""}.`);
    else if (pb) add("POS_PREBUY_UNKNOWN", "info", `Proof of Stock pre-buy check at this size: unknown${pb.unchecked.length ? ` (could not check: ${pb.unchecked.join(", ")})` : ""}.`);
  }

  // executable price at size
  let costVsFairBps: number | null = null, vsExpectedBps: number | null = null, canFill: boolean | null = null;
  if (!i.hasPool) {
    add("NO_POOL", "warn", "No Aerodrome pool on Base: fair value only, no executable quote to check.");
  } else if (!i.exec || i.exec.avgPx == null || !(i.exec.avgPx > 0)) {
    canFill = false;
    add("CANNOT_FILL", "block", `The pool cannot fill $${i.sizeUsd.toLocaleString("en-US")} ${i.side === "buy" ? "buy" : "sell"}${i.exec?.error ? ` (${i.exec.error})` : ""}.`);
  } else {
    const px = i.exec.avgPx;
    canFill = !(i.exec.impactBps != null && i.exec.impactBps >= GUARD_DEFAULTS.cannotFillImpactBps);
    if (!canFill) add("CANNOT_FILL", "block", `The pool runs out of liquidity at this size (price moves ${bps(i.exec.impactBps!)} from the pool mid).`);
    if (fair) {
      costVsFairBps = r1((i.side === "buy" ? px / fair - 1 : 1 - px / fair) * 1e4);
      const c = costVsFairBps!;
      const where = c >= 0 ? `${bps(c)} worse than fair value` : `${bps(c)} better than fair value`;
      if (c > t.warnBps) add("PRICE_VS_FAIR", "block", `Executable ${i.side} price at this size is ${where} (block above ${t.warnBps} bps).`);
      else if (c > t.okBps) add("PRICE_VS_FAIR", "warn", `Executable ${i.side} price at this size is ${where} (ok up to ${t.okBps} bps).`);
      else add("PRICE_VS_FAIR", "info", `Executable ${i.side} price at this size is ${where} (ok up to ${t.okBps} bps).`);
    }
    if (i.thinPool) add("THIN_POOL", "warn", `Thin pool: ${i.thinReason ?? "the pool mid is far from executable prices"}.`);
    if (i.expectedPrice != null && i.expectedPrice > 0) {
      vsExpectedBps = r1((i.side === "buy" ? px / i.expectedPrice - 1 : 1 - px / i.expectedPrice) * 1e4);
      const tol = i.maxSlippageBps != null && i.maxSlippageBps >= 0 ? i.maxSlippageBps : t.okBps;
      const v = vsExpectedBps!;
      if (v > Math.max(tol, t.warnBps)) add("PRICE_VS_EXPECTED", "block", `Executable price is ${bps(v)} worse than your expected price (tolerance ${tol} bps).`);
      else if (v > tol) add("PRICE_VS_EXPECTED", "warn", `Executable price is ${bps(v)} worse than your expected price (tolerance ${tol} bps).`);
      else add("PRICE_VS_EXPECTED", "info", `Executable price is within ${tol} bps of your expected price (${v >= 0 ? bps(v) + " worse" : bps(v) + " better"}).`);
    }
  }

  const verdict: GuardVerdict = reasons.some((r) => r.level === "block") ? "block" : reasons.some((r) => r.level === "warn") ? "warn" : "ok";
  // suggested limit: the worst price that still counts as ok (vs your expected price if given, else vs fair value)
  const base = i.expectedPrice != null && i.expectedPrice > 0 ? i.expectedPrice : fair;
  const tol = i.expectedPrice != null && i.expectedPrice > 0 && i.maxSlippageBps != null && i.maxSlippageBps >= 0 ? i.maxSlippageBps : t.okBps;
  const limit = base ? (i.side === "buy" ? base * (1 + tol / 1e4) : base * (1 - tol / 1e4)) : null;
  const order = { block: 0, warn: 1, info: 2 } as const;
  reasons.sort((a, b) => order[a.level] - order[b.level]);
  return {
    verdict,
    reasons,
    symbol: i.symbol, token: i.token, side: i.side, sizeUsd: i.sizeUsd,
    fairValue: { price: r6(fair), source: i.fairSource ?? "NONE", label: i.fairLabel ?? null, flags },
    executable: i.hasPool ? {
      avgPx: r6(i.exec?.avgPx ?? null), costVsFairBps, vsExpectedBps, canFill,
      poolMid: r6(i.exec?.midBefore ?? null), priceImpactBps: r1(i.exec?.impactBps ?? null), amountOut: r6(i.exec?.amountOut ?? null),
    } : null,
    pool: i.hasPool ? { address: i.pool ?? null, venue: "Aerodrome Slipstream", feeBps: r1(i.feeBps ?? null), thinPool: !!i.thinPool, note: i.thinPool ? (i.thinReason ?? "thin pool") : "pool liquidity normal at $1k" } : { address: null, venue: null, feeBps: null, thinPool: false, note: "no Aerodrome pool on Base (fair value only)" },
    proofOfStock: pg ? { source: pg.source, issuerCheck: { status: pg.issuerCheck.status, issuer: pg.issuerCheck.issuer, symbol: pg.issuerCheck.symbol, detail: pg.issuerCheck.detail, passport: pg.issuerCheck.passport, checkedAt: pg.issuerCheck.checkedAt, validUntil: pg.issuerCheck.validUntil }, preBuy: pg.preBuy ? { decision: pg.preBuy.decision, failed: pg.preBuy.failed, unchecked: pg.preBuy.unchecked, validUntil: pg.preBuy.validUntil } : null, preBuyNote: pg.preBuyNote, note: "Reported as returned by proofofstock.com. unknown means it could not be read or decided, not that the token is verified. Not an endorsement." } : null,
    navCheck,
    session: i.session ? { phase: i.session.phase, label: i.session.label, marketOpen: i.session.marketOpen } : null,
    thresholds: { okBps: t.okBps, warnBps: t.warnBps, expectedPrice: i.expectedPrice ?? null, maxSlippageBps: i.maxSlippageBps ?? null },
    suggestedLimitPrice: r6(limit),
    suggestedLimitBasis: limit == null ? null : `${i.side === "buy" ? "highest" : "lowest"} price within ${tol} bps of ${i.expectedPrice ? "your expected price" : "fair value"}`,
    timestamp: i.timestamp ?? new Date().toISOString(),
    disclaimer: "Price-quality check only: compares the executable price with fair value. Not investment advice.",
  };
}
export type GuardResult = ReturnType<typeof evaluateGuard>;

/** Parse query / tool arguments. Accepts token|symbol, side, sizeUsd|size|amountUsd|amount, expectedPrice, maxSlippageBps, okBps, warnBps. */
export function parseGuardArgs(get: (k: string) => string | number | null | undefined) {
  const s = (k: string) => { const v = get(k); return v == null || v === "" ? null : String(v); };
  const n = (k: string) => { const v = s(k); if (v == null) return null; const x = Number(v); return Number.isFinite(x) ? x : NaN; };
  const token = s("token") ?? s("symbol");
  const side = (s("side") ?? "buy").toLowerCase();
  // amount is the name get_net_quote (and many agents) use; without it, check_swap(amount=10000) silently stayed at the $1000 default.
  const sizeUsd = n("sizeUsd") ?? n("size") ?? n("amountUsd") ?? n("amount") ?? 1000;
  const out = { token, side: side === "sell" ? "sell" as const : "buy" as const, sizeUsd, expectedPrice: n("expectedPrice"), maxSlippageBps: n("maxSlippageBps"), okBps: n("okBps"), warnBps: n("warnBps") };
  let error: string | null = null;
  if (!token) error = "token is required (ticker, $TICKER, token symbol such as NVDAc, or token address)";
  else if (side !== "buy" && side !== "sell") error = "side must be buy or sell";
  else if (!(Number.isFinite(sizeUsd) && sizeUsd > 0)) error = "sizeUsd must be a positive number";
  else if (sizeUsd > GUARD_DEFAULTS.maxSizeUsd) error = `sizeUsd above $${GUARD_DEFAULTS.maxSizeUsd.toLocaleString("en-US")} is not supported`;
  else for (const k of ["expectedPrice", "maxSlippageBps", "okBps", "warnBps"] as const) { const v = out[k]; if (v != null && !(Number.isFinite(v) && v >= 0)) { error = `${k} must be a non-negative number`; break; } }
  return { ...out, error };
}

/** Batch guard: up to GUARD_BATCH_MAX items "TOKEN[:buy|sell][:usd]" in `tokens` (comma-separated); side / sizeUsd are defaults. */
export const GUARD_BATCH_MAX = 10;
export function parseGuardBatch(get: (k: string) => string | number | null | undefined) {
  const base = parseGuardArgs((k) => (k === "token" || k === "symbol" ? "x" : get(k)));
  const raw = String(get("tokens") ?? get("token") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  let error: string | null = base.error;
  if (!raw.length) error = "tokens is required: comma-separated, e.g. NVDAc,AAPLc:sell,TSLAc:buy:2500";
  else if (raw.length > GUARD_BATCH_MAX) error = `at most ${GUARD_BATCH_MAX} tokens per batch call`;
  const items = raw.slice(0, GUARD_BATCH_MAX).map((r) => {
    const [token, a, b] = r.split(":").map((x) => x.trim());
    let side = base.side, sizeUsd = base.sizeUsd, err: string | null = null;
    for (const part of [a, b]) {
      if (!part) continue;
      if (/^(buy|sell)$/i.test(part)) side = part.toLowerCase() as "buy" | "sell";
      else if (Number.isFinite(Number(part)) && Number(part) > 0 && Number(part) <= GUARD_DEFAULTS.maxSizeUsd) sizeUsd = Number(part);
      else err = `bad item "${r.slice(0, 40)}": use TOKEN[:buy|sell][:usd], usd up to ${GUARD_DEFAULTS.maxSizeUsd}`;
    }
    return { ...base, token, side, sizeUsd, error: err };
  });
  return { items, error };
}
export function summarizeBatch(results: ({ verdict?: GuardVerdict; error?: string })[]) {
  const counts = { ok: 0, warn: 0, block: 0, error: 0 };
  for (const r of results) { if (r.verdict) counts[r.verdict]++; else counts.error++; }
  return counts;
}
