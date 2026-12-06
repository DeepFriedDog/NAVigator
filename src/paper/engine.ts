/**
 * Paper trading, no real money: NAVigator never sends an order, signs anything or holds a key for this.
 *
 * Every ~60 s per stock (round-robin, one stock every PAPER_STEP_MS) the engine
 *   1. quotes a real $N buy on the stock's Aerodrome pool and the sell-back of those tokens (MetaQuoter eth_call), and
 *      walks the Hyperliquid HIP-3 book for the hedge, then computes the net edge (costs.ts);
 *   2. records { t, rawGapBps, netBps } (net-edge history for alerts, 8 days, /data/paper/net/YYYY-MM-DD.jsonl);
 *   3. opens a simulated, hedged position when net > PAPER_MIN_NET_BPS (one per stock, PAPER_MAX_OPEN overall, cooldown
 *      after a close), at those executable prices;
 *   4. marks every open position to its executable exit (sell-back quote + hedge buy-back at the asks + fees + gas +
 *      funding) and closes it when that exit is profitable, when the pool is back at fair, or after PAPER_MAX_HOLD_HOURS.
 * State lives in PERSIST_DIR/paper/state.json (a Railway volume), so it survives redeploys.
 */
import fs from "node:fs";
import path from "node:path";
import { readJson, round, writeJsonAtomic } from "../util.js";
import { exitPnl, hip3TakerBps, netEdge, type Edge, type Level } from "./costs.js";

export interface PaperParams { enabled: boolean; notionalUsd: number; maxOpen: number; maxHoldHours: number; minNetBps: number; cooldownMin: number; gasUsdPerSwap: number; takerBps: number | null; stepMs: number }
export function paperParams(env: Record<string, string | undefined> = process.env): PaperParams {
  const num = (k: string, d: number, lo: number, hi: number) => { const v = Number(env[k]); return Number.isFinite(v) && env[k] !== "" && env[k] != null ? Math.min(hi, Math.max(lo, v)) : d; };
  return {
    enabled: env.PAPER_ENABLED !== "0",
    notionalUsd: num("PAPER_NOTIONAL_USD", 1000, 10, 100_000),
    maxOpen: Math.round(num("PAPER_MAX_OPEN", 5, 1, 30)),
    maxHoldHours: num("PAPER_MAX_HOLD_HOURS", 24, 0.1, 24 * 14),
    minNetBps: num("PAPER_MIN_NET_BPS", 0, 0, 10_000),
    cooldownMin: num("PAPER_COOLDOWN_MIN", 30, 0, 24 * 60),
    gasUsdPerSwap: num("PAPER_GAS_USD_PER_SWAP", 0.03, 0, 10),
    takerBps: env.PAPER_HL_TAKER_BPS ? num("PAPER_HL_TAKER_BPS", 0.9, 0, 100) : null,
    stepMs: Math.round(num("PAPER_STEP_MS", 2000, 200, 60_000)),
  };
}

export interface Book { bids: Level[]; asks: Level[] }
export interface Deps {
  snap: () => any | null;                                            // latest live snapshot (or null when stale)
  quoteBuy: (n: any, usd: number) => Promise<{ tokensOut: number; poolMid: number; block?: number }>;
  quoteSell: (n: any, tokens: number) => Promise<number>;            // USDC for selling `tokens` now
  book: (coin: string) => Promise<Book | null>;
  hlMeta: () => Promise<Record<string, { deployerFeeScale: number; growthMode: boolean }>>;
  now?: () => number;
}
export interface Open { id: string; symbol: string; hlCoin: string; openedAt: number; session: PaperSession; notionalUsd: number; tokens: number; buyPx: number; fairAtEntry: number; poolMidAtEntry: number;
  rawGapBpsAtEntry: number | null; netBpsAtEntry: number; hedgeQty: number; entryPerpPx: number | null; multiplier: number; entryFeesUsd: number; entryGasUsd: number; fundingUsd: number;
  lastMarkAt: number; mark: { t: number; pnl: number; sellBackUsd: number; closePx: number | null } | null }
export interface Closed extends Open { closedAt: number; reason: "profitable" | "gap closed" | "max hold"; sellBackUsd: number; exitPerpPx: number | null; spotPnl: number; hedgePnl: number; feesUsd: number; gasUsd: number; pnl: number; holdMin: number }
export interface EdgeRow { symbol: string; t: number; session: PaperSession; hedged: boolean; rawGapBps: number | null; execGapBps: number | null; netBps: number; netUsd: number; buyPx: number; fair: number | null; poolMid: number; costs: Edge["costs"]; reason?: string; skip?: string }
export interface NetPt { t: number; s: string; raw: number | null; net: number | null }

const SKIP_FLAGS = new Set(["HL_MISSING", "HL_BOOK_WIDE", "UNIT_MISMATCH", "HL_POOL_DISAGREE", "FALLBACK_NAV"]);
export type PaperSession = "closed" | "regular" | "extended";
function paperSession(snap: any, n: any): PaperSession {
  if ((n.fair?.flags ?? []).includes("NAV_HELD") || n.fair?.label || snap?.session === "weekend" || snap?.session === "holiday") return "closed";
  if (snap?.session === "regular") return "regular";
  return "extended";
}
const DAY = 86400_000;

export class PaperEngine {
  file: string; netDir: string;
  st: { startedAt: number; open: Open[]; closed: Closed[]; lastClose: Record<string, number>; seq: number };
  edges: Record<string, EdgeRow> = {};
  series: NetPt[] = [];
  private i = 0; private timer: NodeJS.Timeout | null = null; private meta: Record<string, { deployerFeeScale: number; growthMode: boolean }> = {}; private metaAt = 0;
  constructor(dir: string, public p: PaperParams, private d: Deps) {
    this.file = path.join(dir, "paper", "state.json"); this.netDir = path.join(dir, "paper", "net");
    this.st = readJson(this.file, { startedAt: this.now(), open: [], closed: [], lastClose: {}, seq: 0 });
    if (!fs.existsSync(this.file)) { try { this.save(); } catch {} } // pin the ledger start date before the first trade
    this.loadSeries();
  }
  private now() { return this.d.now ? this.d.now() : Date.now(); }
  start() { if (!this.p.enabled) return; const tick = async () => { await this.step().catch(() => {}); this.timer = setTimeout(tick, this.p.stepMs); }; this.timer = setTimeout(tick, 5000); }
  stop() { if (this.timer) clearTimeout(this.timer); }
  private save() { writeJsonAtomic(this.file, this.st); }

  private loadSeries() {
    try {
      const cut = this.now() - 8 * DAY;
      for (const f of fs.readdirSync(this.netDir).filter((x) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort()) {
        if (Date.parse(f.slice(0, 10)) < cut - DAY) { try { fs.unlinkSync(path.join(this.netDir, f)); } catch {} continue; }
        for (const line of fs.readFileSync(path.join(this.netDir, f), "utf8").split("\n")) { if (!line) continue; try { const r = JSON.parse(line); if (r.t >= cut) this.series.push(r); } catch {} }
      }
    } catch {}
  }
  private record(pt: NetPt) {
    this.series.push(pt);
    const cut = this.now() - 8 * DAY; if (this.series.length > 400_000 || (this.series[0] && this.series[0].t < cut)) this.series = this.series.filter((r) => r.t >= cut);
    try { fs.mkdirSync(this.netDir, { recursive: true }); fs.appendFileSync(path.join(this.netDir, new Date(pt.t).toISOString().slice(0, 10) + ".jsonl"), JSON.stringify(pt) + "\n"); } catch {}
  }

  async takerBps(coin: string) {
    if (this.p.takerBps != null) return this.p.takerBps;
    if (this.now() - this.metaAt > 3600_000) { try { this.meta = await this.d.hlMeta(); this.metaAt = this.now(); } catch {} }
    const m = this.meta[coin]; return m ? hip3TakerBps(m.deployerFeeScale, m.growthMode) : hip3TakerBps(1, false); // unknown => no growth-mode discount (conservative)
  }

  /** One stock: quote, edge, record, mark/close its position, maybe open one. */
  async step() {
    const snap = this.d.snap(); if (!snap?.names?.length) return;
    const n = snap.names[this.i++ % snap.names.length];
    await this.evaluate(snap, n);
  }

  async evaluate(snap: any, n: any) {
    const t = this.now(), N = this.p.notionalUsd;
    const fair: number | null = n.fair?.price ?? null;
    const skip = n.paused ? "token paused" : !fair ? "no fair value" : (n.fair?.flags ?? []).find((f: string) => SKIP_FLAGS.has(f)) ?? (snap.gapBlocks > 50 ? "snapshot gap" : undefined);
    const taker = await this.takerBps(n.hlCoin);
    const [q, book] = await Promise.all([this.d.quoteBuy(n, N), this.d.book(n.hlCoin).catch(() => null)]);
    if (!(q.tokensOut > 0)) return;
    const back = await this.d.quoteSell(n, q.tokensOut).catch(() => null);
    const e = netEdge({ notionalUsd: N, fair, poolMid: q.poolMid, tokensOut: q.tokensOut, sellBackUsd: back, multiplier: n.multiplier, hl: book, takerBps: taker, gasUsdPerSwap: this.p.gasUsdPerSwap });
    const session = paperSession(snap, n);
    const row: EdgeRow = { symbol: n.symbol, t, session, hedged: e.hedged, rawGapBps: e.rawGapBps == null ? null : round(e.rawGapBps, 2), execGapBps: e.execGapBps == null ? null : round(e.execGapBps, 2), netBps: round(e.netBps, 2), netUsd: round(e.netUsd, 2), buyPx: round(e.buyPx, 4), fair, poolMid: round(q.poolMid, 4),
      costs: { entryPoolUsd: round(e.costs.entryPoolUsd, 2), exitPoolUsd: round(e.costs.exitPoolUsd, 2), hedgeSpreadUsd: round(e.costs.hedgeSpreadUsd, 2), hedgeFeesUsd: round(e.costs.hedgeFeesUsd, 2), gasUsd: round(e.costs.gasUsd, 2) }, ...(e.reason ? { reason: e.reason } : {}), ...(skip ? { skip } : {}) };
    this.edges[n.symbol] = row;
    this.record({ t, s: n.symbol, raw: row.rawGapBps, net: skip ? null : row.netBps });

    // mark / close an open position on this stock
    const pos = this.st.open.find((o) => o.symbol === n.symbol);
    if (pos && back != null) {
      const tokensBack = pos.tokens === q.tokensOut ? back : await this.d.quoteSell(n, pos.tokens).catch(() => null);
      if (tokensBack != null) {
        pos.fundingUsd += pos.hedgeQty > 0 && book ? pos.hedgeQty * ((book.bids[0].px + book.asks[0].px) / 2) * Number(n.hl?.funding ?? 0) * ((t - pos.lastMarkAt) / 3600_000) : 0;
        pos.lastMarkAt = t;
        const x = exitPnl(pos, tokensBack, book?.asks ?? null, taker, this.p.gasUsdPerSwap);
        pos.mark = { t, pnl: round(x.pnl, 2), sellBackUsd: round(tokensBack, 2), closePx: x.closePx };
        const gapClosed = e.rawGapBps != null && e.rawGapBps >= 0;
        const reason = x.pnl > 0 && x.complete ? "profitable" : gapClosed && x.complete ? "gap closed" : t - pos.openedAt >= this.p.maxHoldHours * 3600_000 ? "max hold" : null;
        if (reason) {
          const c: Closed = { ...pos, closedAt: t, reason, sellBackUsd: round(tokensBack, 2), exitPerpPx: x.closePx, spotPnl: round(x.spotPnl, 2), hedgePnl: round(x.hedgePnl, 2), feesUsd: round(x.feesUsd, 2), gasUsd: round(x.gasUsd, 2), pnl: round(x.pnl, 2), holdMin: round((t - pos.openedAt) / 60_000, 1) };
          this.st.closed.push(c); this.st.open = this.st.open.filter((o) => o.id !== pos.id); this.st.lastClose[n.symbol] = t;
          if (this.st.closed.length > 5000) this.st.closed = this.st.closed.slice(-5000);
        }
        this.save();
      }
    }
    // open a new one
    const cooling = t - (this.st.lastClose[n.symbol] ?? 0) < this.p.cooldownMin * 60_000;
    if (!skip && e.hedged && e.netBps > this.p.minNetBps && !this.st.open.some((o) => o.symbol === n.symbol) && this.st.open.length < this.p.maxOpen && !cooling && e.hedge && fair) {
      const id = `P${++this.st.seq}`;
      this.st.open.push({ id, symbol: n.symbol, hlCoin: n.hlCoin, openedAt: t, session, notionalUsd: N, tokens: q.tokensOut, buyPx: round(e.buyPx, 6), fairAtEntry: fair, poolMidAtEntry: q.poolMid, rawGapBpsAtEntry: row.rawGapBps, netBpsAtEntry: row.netBps,
        hedgeQty: e.hedge.qty, entryPerpPx: e.hedge.avgBid, multiplier: n.multiplier, entryFeesUsd: e.hedge.qty * e.hedge.avgBid * taker / 1e4, entryGasUsd: this.p.gasUsdPerSwap, fundingUsd: 0, lastMarkAt: t, mark: null });
      this.save();
    }
  }

  summary() {
    const c = this.st.closed, wins = c.filter((x) => x.pnl > 0).length;
    const cum = c.reduce((s, x) => s + x.pnl, 0), openMark = this.st.open.reduce((s, x) => s + (x.mark?.pnl ?? 0), 0);
    const edges = Object.values(this.edges).sort((a, b) => b.netBps - a.netBps);
    return {
      label: "Paper trading, no real money",
      startedAt: new Date(this.st.startedAt).toISOString(),
      params: { notionalUsd: this.p.notionalUsd, maxOpen: this.p.maxOpen, maxHoldHours: this.p.maxHoldHours, minNetBps: this.p.minNetBps, cooldownMin: this.p.cooldownMin, gasUsdPerSwap: this.p.gasUsdPerSwap, enabled: this.p.enabled },
      stats: { trades: c.length, open: this.st.open.length, wins, winRate: c.length ? round(wins / c.length, 4) : null, cumulativePnlUsd: round(cum, 2), openMarkUsd: round(openMark, 2) },
      bySession: (['closed', 'regular', 'extended'] as PaperSession[]).reduce((acc, s) => {
        const rows = c.filter((x) => (x.session ?? 'regular') === s);
        const winsS = rows.filter((x) => x.pnl > 0).length;
        acc[s] = { trades: rows.length, open: this.st.open.filter((x) => (x.session ?? 'regular') === s).length, wins: winsS, cumulativePnlUsd: round(rows.reduce((a, x) => a + x.pnl, 0), 2) };
        return acc;
      }, {} as Record<PaperSession, { trades: number; open: number; wins: number; cumulativePnlUsd: number }>),
      open: this.st.open, closed: [...c].reverse().slice(0, 200),
      edges: { updated: edges.length ? new Date(Math.max(...edges.map((e) => e.t))).toISOString() : null, positive: edges.filter((e) => !e.skip && e.netBps > 0).length, count: edges.length, rows: edges },
    };
  }
}

/** Net-edge alerts: fire when net > max(0, bps) after being at/below it; re-arm once net is back below half the threshold (or <= 0). */
export function netEvents(series: NetPt[], symbol: string, bps: number, sinceMs = Date.now() - 7 * DAY, max = 50) {
  const thr = Math.max(0, bps), out: { symbol: string; t: number; netBps: number; rawGapBps: number | null }[] = [];
  const by: Record<string, NetPt[]> = {};
  for (const r of series) if ((symbol === "*" || r.s === symbol) && r.t >= sinceMs - 3600_000) (by[r.s] ??= []).push(r);
  for (const [s, rows] of Object.entries(by)) {
    let armed = true, lastT = 0;
    for (const r of rows) {
      if (r.t - lastT > 30 * 60_000) armed = true; lastT = r.t;
      if (r.net == null) continue;
      if (armed && r.net > thr) { if (r.t >= sinceMs) out.push({ symbol: s, t: r.t, netBps: r.net, rawGapBps: r.raw }); armed = false; }
      else if (!armed && r.net <= thr / 2) armed = true;
    }
  }
  return out.sort((a, b) => b.t - a.t).slice(0, max);
}
