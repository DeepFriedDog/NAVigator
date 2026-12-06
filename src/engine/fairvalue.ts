/**
 * Fair value for a Coinbase tokenized stock (USDC per token).
 *  - Primary: Hyperliquid HIP-3 perp, converted to token units: fair = perShare * multiplier.
 *      market hours  -> HL oraclePx (trade.xyz external stock price), off-hours -> HL midPx (only live price discovery 24/7)
 *  - NAV (Coinbase API nav_price / Chainlink feed) is used ONLY when not stale. The feed runs 24/5 and prints on a 0.5% deviation
 *    (or 24h heartbeat), so its age alone says little. Rules:
 *      regular hours : fresh if age <= navMaxAgeSecMarketHours OR within navDeviationBandBps of the HL fair
 *      weekday nights: fresh if within navDeviationBandBps of the HL fair (if HL is unavailable: age <= navMaxAgeSecMarketHours)
 *      weekend/holiday or token paused (corporate action): stale (feed holds its last print)
 *  - NAV doubles as a unit sanity check (e.g. SNDKc multiplier 8 vs per-share perp). Large mismatch => PAUSE.
 */
import type { Config } from "../config.js";
import type { HlBook, HlCtx } from "../data/hyperliquid.js";
import { bps } from "../util.js";
import type { FeedSession } from "../data/market-hours.js";

export interface NavInput { price: number | null; updatedAt: number | null; source: "chainlink" | "coinbase_api" | "none" }
export const DEFAULT_CLOSED_HOURS_UNIT_MISMATCH_BPS = 3000;
export const DEFAULT_HL_POOL_AGREE_BPS = 200;
export const CLOSED_HOURS_LABEL = "markets closed, NAV held";
export interface FairOpts {
  dexMid?: number | null;
  /** true = keldrin says expected_closed; false = do not loosen (e.g. unexpectedly_stale); omitted = fall back to the calendar session. */
  navHeld?: boolean;
}
export interface FairValue {
  fair: number | null; source: "HL_ORACLE" | "HL_MID" | "NAV" | "NONE";
  hlPerShare: number | null; hlFair: number | null; multiplier: number;
  nav: number | null; navSource: NavInput["source"]; navAgeSec: number | null; navFresh: boolean; navReason: string;
  navVsHlBps: number | null; flags: string[];
  label: string | null; reason: string | null; hlPoolBps: number | null;
}

export function pickNav(chainlink: { answer: number | null; updatedAt: number | null } | undefined, api: { nav_price?: number; nav_price_updated_at?: string } | undefined): NavInput {
  const apiTs = api?.nav_price_updated_at ? Math.floor(Date.parse(api.nav_price_updated_at) / 1000) : null;
  const cl = chainlink && chainlink.answer && chainlink.updatedAt ? chainlink : null;
  if (cl && (!apiTs || cl.updatedAt! >= apiTs)) return { price: cl.answer, updatedAt: cl.updatedAt, source: "chainlink" };
  if (api?.nav_price && apiTs) return { price: api.nav_price, updatedAt: apiTs, source: "coinbase_api" };
  return { price: null, updatedAt: null, source: "none" };
}

export function computeFair(cfg: Config, nowSec: number, session: FeedSession, multiplier: number, hl: HlCtx | undefined, book: HlBook | null, nav: NavInput, paused: boolean, opts?: FairOpts): FairValue {
  const fv = cfg.fairValue;
  const flags: string[] = [];
  const marketOpen = session === "regular";
  let hlPerShare: number | null = null;
  let src: FairValue["source"] = "NONE";
  const hlOk = !!hl && hl.midPx > 0 && hl.oraclePx > 0 && (!book || book.spreadBps <= fv.hlMaxBookSpreadBps);
  if (!hl) flags.push("HL_MISSING");
  else if (!hlOk) flags.push("HL_BOOK_WIDE");
  if (hlOk) {
    if (marketOpen && fv.useHlOracleInMarketHours) { hlPerShare = hl!.oraclePx; src = "HL_ORACLE"; }
    else { hlPerShare = book ? (book.bid + book.ask) / 2 : hl!.midPx; src = "HL_MID"; }
  }
  const hlFair = hlPerShare !== null ? hlPerShare * multiplier : null;

  const navAgeSec = nav.updatedAt ? nowSec - nav.updatedAt : null;
  const navVsHlBps = nav.price && hlFair ? bps(nav.price, hlFair) : null;
  let navFresh = false, navReason = "";
  const band = fv.navDeviationBandBps;
  const inBand = navVsHlBps !== null && Math.abs(navVsHlBps) <= band;
  const young = navAgeSec !== null && navAgeSec <= fv.navMaxAgeSecMarketHours;
  if (!nav.price) navReason = "no NAV";
  else if (paused) navReason = "token paused / corporate action: NAV holds last print";
  else if (session === "weekend") navReason = "weekend: NAV holds last print";
  else if (session === "holiday") navReason = "US holiday: NAV holds last print";
  else if (session === "regular") {
    if (young) { navFresh = true; navReason = `market hours, age ${navAgeSec}s <= ${fv.navMaxAgeSecMarketHours}s`; }
    else if (inBand) { navFresh = true; navReason = `market hours, within ${band}bps of HIP-3 fair`; }
    else navReason = `market hours, stale: age ${navAgeSec}s and ${navVsHlBps?.toFixed(1)}bps from HIP-3 fair`;
  } else {
    if (inBand) { navFresh = true; navReason = `off-hours (feed live 24/5), within ${band}bps of HIP-3 fair`; }
    else if (navVsHlBps === null && young) { navFresh = true; navReason = `off-hours, no HIP-3 check, age ${navAgeSec}s`; }
    else navReason = navVsHlBps === null ? `off-hours, no HIP-3 check and age ${navAgeSec}s` : `off-hours, ${navVsHlBps.toFixed(1)}bps from HIP-3 fair (> ${band}bps band)`;
  }

  if (navFresh && navVsHlBps !== null && Math.abs(navVsHlBps) > fv.navDeviationBandBps) flags.push("NAV_HL_DIVERGE");

  const closedLimit = fv.closedHoursUnitMismatchBps ?? DEFAULT_CLOSED_HOURS_UNIT_MISMATCH_BPS;
  const agreeLimit = fv.hlPoolAgreeBps ?? DEFAULT_HL_POOL_AGREE_BPS;
  const held = opts?.navHeld === true || (opts?.navHeld !== false && (session === "weekend" || session === "holiday"));
  const hlPoolBps = opts?.dexMid && hlFair ? bps(opts.dexMid, hlFair) : null;
  let label: string | null = null, reason: string | null = null;
  const navOff = navVsHlBps !== null && Math.abs(navVsHlBps) > fv.unitMismatchBps;
  if (navOff) {
    if (held && Math.abs(navVsHlBps!) <= closedLimit) {
      if (hlPoolBps !== null && Math.abs(hlPoolBps) <= agreeLimit) {
        flags.push("NAV_HELD");
        label = CLOSED_HOURS_LABEL;
      } else {
        flags.push("HL_POOL_DISAGREE");
        reason = hlPoolBps == null
          ? CLOSED_HOURS_LABEL + ", but Hyperliquid and the pool could not be compared"
          : CLOSED_HOURS_LABEL + ", but Hyperliquid and the pool disagree (" + Math.abs(hlPoolBps).toFixed(1) + " bps)";
      }
    } else {
      flags.push("UNIT_MISMATCH");
      reason = "NAV and Hyperliquid disagree by " + Math.abs(navVsHlBps!).toFixed(1) + " bps";
    }
  }

  let fair = hlFair;
  if (fair === null && navFresh) { fair = nav.price; src = "NAV"; flags.push("FALLBACK_NAV"); }
  if (flags.includes("UNIT_MISMATCH") || flags.includes("HL_POOL_DISAGREE")) { fair = null; src = "NONE"; }
  if (held && fair !== null) { if (!flags.includes("NAV_HELD")) flags.push("NAV_HELD"); label = CLOSED_HOURS_LABEL; }
  return { fair, source: fair === null ? "NONE" : src, hlPerShare, hlFair, multiplier, nav: nav.price, navSource: nav.source, navAgeSec, navFresh, navReason, navVsHlBps, flags, label, reason, hlPoolBps };
}
