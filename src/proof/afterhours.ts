/**
 * After-hours proof board: what the pool and NAVigator's own Fair Swaps did while US stock markets were closed.
 * Everything comes from data the server already records (no new I/O, no invented numbers):
 *   - fills:   Builder-Code-attributed Fair Swaps (read from chain), with the session at fill time
 *   - history: pool-vs-fair rows, each tagged with the session of its snapshot
 *   - paper:   the paper ledger's closed-session stats (simulated, no real money)
 */
import { usFeedSession, type FeedSession } from "../data/market-hours.js";

export type Phase = "closed" | "off-hours" | "open";
export const phaseOf = (s: FeedSession | string | null | undefined): Phase =>
  s === "weekend" || s === "holiday" ? "closed" : s === "extended" ? "off-hours" : "open";
export const PHASE_LABEL: Record<Phase, string> = { closed: "US markets closed", "off-hours": "US off-hours", open: "US market open" };

/** Session badge for any snapshot: one short line for the UI, plus the reason. */
export function sessionBadge(snap: any, holidays: string[] = []) {
  const ses: FeedSession = snap?.session ?? usFeedSession(new Date(), holidays);
  const phase = phaseOf(ses);
  const why = phase === "open" ? "Fair value = Hyperliquid HIP-3 oracle × share multiplier."
    : phase === "off-hours" ? "Stock exchanges are shut; the pool and Hyperliquid's 24/7 perp keep trading. Fair value = HIP-3 mid × multiplier."
    : "Stock exchanges are shut and the official NAV holds its last print; the pool and Hyperliquid's 24/7 perp keep trading. Fair value = HIP-3 mid × multiplier.";
  return { session: ses, phase, label: PHASE_LABEL[phase], detail: snap?.sessionLabel ?? null, marketOpen: phase === "open", why };
}

const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);

export interface BoardIn {
  fills: { ts: number | null; symbol: string; side: string; usd: number; px: number; fair: number | null; bpsVsFair: number | null; tx: string; wallet: string }[];
  history: Record<string, { t: number; prem: number | null; ses: string | null }[]>;
  snap: any;
  paperClosed?: { trades: number; open: number; wins: number; cumulativePnlUsd: number } | null;
  holidays?: string[];
  days: number;
}

export function afterHoursBoard(i: BoardIn) {
  const fills = i.fills.map((f) => ({ ...f, phase: f.ts ? phaseOf(usFeedSession(new Date(f.ts * 1000), i.holidays ?? [])) : null }))
    .filter((f) => f.phase && f.phase !== "open").sort((a, b) => (b.bpsVsFair ?? -1e9) - (a.bpsVsFair ?? -1e9));
  const scored = fills.filter((f) => f.bpsVsFair != null);
  const pools = Object.entries(i.history).map(([symbol, rows]) => {
    const closed = rows.filter((r) => r.prem != null && phaseOf(r.ses) !== "open");
    const abs = closed.map((r) => Math.abs(r.prem!));
    return { symbol, samples: closed.length, medianAbsGapBps: r1(median(abs)), within25Pct: abs.length ? Math.round((abs.filter((x) => x <= 25).length / abs.length) * 1000) / 10 : null,
      belowFairPct: abs.length ? Math.round((closed.filter((r) => r.prem! < 0).length / closed.length) * 1000) / 10 : null };
  }).filter((p) => p.samples > 0).sort((a, b) => (a.medianAbsGapBps ?? 1e9) - (b.medianAbsGapBps ?? 1e9));
  const badge = sessionBadge(i.snap, i.holidays);
  const now = !badge.marketOpen && i.snap?.names ? i.snap.names.filter((n: any) => n.fair?.dexVsFairBps != null)
    .map((n: any) => ({ symbol: n.symbol, poolPrice: n.dexMid, fair: n.fair.price, gapBps: n.fair.dexVsFairBps, label: n.fair.label ?? null, swapUrl: `/swap?symbol=${encodeURIComponent(n.symbol)}&side=${n.fair.dexVsFairBps > 0 ? "sell" : "buy"}` }))
    .sort((a: any, b: any) => a.gapBps - b.gapBps) : [];
  return {
    label: "After hours: Fair Swap while US stock markets are closed",
    session: badge, days: i.days,
    fills: { count: fills.length, scored: scored.length, betterThanFair: scored.filter((f) => f.bpsVsFair! > 0).length, best: scored[0]?.bpsVsFair ?? null, medianBps: r1(median(scored.map((f) => f.bpsVsFair!))), rows: fills.slice(0, 50) },
    pools, now,
    paper: i.paperClosed ? { ...i.paperClosed, note: "Paper trading, no real money: simulated hedged $1,000 trades opened while markets were closed." } : null,
    method: "Session at each moment from the US exchange calendar (America/New_York): closed = Fri 20:00 → Sun 20:00 ET and US holidays, off-hours = weekday outside 09:30–16:00 ET. Fill vs fair = fill price (from the pool's Swap log) against the recorded HIP-3 × multiplier fair at that block; + means better than fair for the trader. Pool rows = recorded pool-vs-fair snapshots in those sessions.",
  };
}

/** Confidence and staleness summary for the after-hours board. Uses only fields already on the board and snapshot. */
export function afterHoursConfidence(board: ReturnType<typeof afterHoursBoard>, snap: any) {
  const reasons: string[] = [];
  const names: any[] = snap?.names ?? [];
  const withFair = names.filter((n) => n.fair?.price != null).length;
  const held = names.filter((n) => (Array.isArray(n.fair?.flags) && n.fair.flags.includes("NAV_HELD")) || /NAV held/i.test(String(n.fair?.label ?? ""))).length;
  const staleNav = names.filter((n) => n.nav && n.nav.fresh === false).length;
  const samples = (board.pools ?? []).reduce((s: number, row: { samples?: number }) => s + (row.samples ?? 0), 0);
  const liveGaps = board.now?.length ?? 0;
  const marketOpen = !!board.session?.marketOpen;
  let level: "high" | "medium" | "low" = "medium";
  if (withFair === 0) {
    level = "low";
    reasons.push("No 24/7 Hyperliquid fair value is available on any stock right now.");
  } else if (marketOpen) {
    level = "high";
    reasons.push("US cash session is open; official NAV and 24/7 fair should both be live.");
    if (staleNav) {
      level = "medium";
      reasons.push(`${staleNav} official NAV feed(s) look unexpectedly stale during cash hours.`);
    }
  } else if (withFair >= Math.max(1, Math.floor(names.length * 0.5)) && samples >= 20) {
    level = "high";
    reasons.push("HIP-3 mid × multiplier fair is live while official NAV feeds are 24/5.");
    if (held) reasons.push(`${held} stock(s) have the official NAV held at the last close.`);
  } else {
    level = "medium";
    reasons.push("24/7 fair is available after hours, but coverage or sample history is thinner than usual.");
  }
  if (!marketOpen && liveGaps === 0 && withFair > 0) reasons.push("Fair is live, but no current pool-vs-fair gap row was computed.");
  return {
    level,
    marketOpen,
    phase: board.session?.phase ?? null,
    stocks: names.length,
    stocksWithFair: withFair,
    officialNavHeld: held,
    staleOfficialNav: staleNav,
    liveGaps,
    poolSamples: samples,
    days: board.days,
    reasons,
    method: "Confidence is high when a 24/7 HIP-3 mid × multiplier fair is present for most names and (after hours) there is a recorded closed-hours sample history. Official NAV age is reported separately because those feeds are 24/5 and hold the last close when US markets are shut.",
  };
}
