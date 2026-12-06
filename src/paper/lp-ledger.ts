/**
 * Public PAPER-LP ledger (no real money, no orders, no keys). Steps the same accounting as src/sim/paper-sim.ts on every
 * live snapshot: one simulated Slipstream CL position per LP pool, centred on fair value by the engine's proposeRange,
 * earning its liquidity share of the pool fee on every observed in-range Swap (minus the unstaked-LP haircut), marked at
 * the pool mid (impermanent loss included), hedged with a simulated HIP-3 short (marked at HL mid, hourly funding, taker
 * fee per re-hedge), and charged gas + the rebalance swap on every recentre. State persists in PERSIST_DIR/paper-lp.
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import { amountsForLiquidity, liquidityForCapital, liqRawToHuman, tickToHuman, type PoolMeta } from "../engine/clmath.js";
import { proposeRange } from "../engine/quoting.js";

interface Pos { L: number; Pa: number; Pb: number; openedMs: number }
const ACC0 = { fees: 0, lpMtm: 0, hedgePnl: 0, funding: 0, hedgeFees: 0, gas: 0, rebalSwap: 0, rebalances: 0, swapsSeen: 0, swapsInRange: 0, volumeUsd: 0 };
type Acc = typeof ACC0;
interface Book { symbol: string; pos: Pos | null; perp: number; lastMid: number; lastHl: number; lastTs: number; startedAt: number; startValue: number; hodl: { stock: number; usdc: number } | null; acc: Acc; sess: { open: Acc; off: Acc }; seen: string[] }
export interface LpEvent { t: number; symbol: string; kind: "open" | "recentre"; px: number; fair: number | null; lower: number; upper: number; capitalUsd: number; costUsd: number; why: string }
interface State { startedAt: number; books: Record<string, Book>; events: LpEvent[]; daily: Record<string, Record<string, number>> }

const r2 = (x: number) => Math.round(x * 100) / 100;
const val = (p: Pos, P: number) => { const a = amountsForLiquidity(p.L, P, p.Pa, p.Pb); return a.stock * P + a.usdc; };
const net = (a: Acc) => a.fees + a.lpMtm + a.hedgePnl + a.funding - a.hedgeFees - a.gas - a.rebalSwap;

export class PaperLp {
  st: State; file: string; lastSnapTs = 0;
  constructor(private cfg: Config, dir: string, private symbols: string[]) {
    this.file = path.join(dir, "paper-lp", "state.json");
    let s: State | null = null; try { s = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { }
    this.st = s ?? { startedAt: Date.now(), books: {}, events: [], daily: {} };
  }
  private save() { fs.mkdirSync(path.dirname(this.file), { recursive: true }); const tmp = this.file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(this.st)); fs.renameSync(tmp, this.file); }

  /** Feed one live snapshot (idempotent per snapshot timestamp). */
  step(snap: any) {
    if (!snap?.names || snap.tsMs <= this.lastSnapTs) return; this.lastSnapTs = snap.tsMs;
    const S = this.cfg.sim, ts = snap.tsMs as number, open = !!snap.marketOpen, day = new Date(ts).toISOString().slice(0, 10);
    for (const sym of this.symbols) {
      const n = snap.names.find((x: any) => x.symbol === sym); if (!n?.dexMid || !n.poolMeta) continue;
      const b = (this.st.books[sym] ??= { symbol: sym, pos: null, perp: 0, lastMid: 0, lastHl: 0, lastTs: 0, startedAt: ts, startValue: 0, hodl: null, acc: { ...ACC0 }, sess: { open: { ...ACC0 }, off: { ...ACC0 } }, seen: [] });
      const meta: PoolMeta = { token0: "", token1: "", dec0: n.poolMeta.dec0, dec1: n.poolMeta.dec1, stockIsToken1: n.poolMeta.stockIsToken1, feePips: n.poolMeta.feePips, tickSpacing: n.poolMeta.tickSpacing } as any;
      const bump = (k: keyof Acc, v: number) => { b.acc[k] += v; b.sess[open ? "open" : "off"][k] += v; if (k !== "rebalances" && k !== "swapsSeen" && k !== "swapsInRange" && k !== "volumeUsd") { const sign = ["hedgeFees", "gas", "rebalSwap"].includes(k) ? -1 : 1; const d = (this.st.daily[day] ??= {}); d[sym] = (d[sym] ?? 0) + sign * v; } };
      const P = n.dexMid as number, hlMid = (n.hl?.mid ?? 0) as number, mult = n.multiplier ?? 1;
      const seen = new Set(b.seen);
      // 1) fees from swaps in this snapshot
      for (const w of n.swaps ?? []) {
        const k = `${w.tx}:${w.logIndex}`; if (seen.has(k)) continue; seen.add(k); b.seen.push(k);
        if (!b.pos) continue;
        bump("swapsSeen", 1);
        const a0 = Number(w.amount0), a1 = Number(w.amount1);
        const usdcIn = meta.stockIsToken1 ? a0 : a1, stockIn = meta.stockIsToken1 ? a1 : a0;
        const usdcDec = meta.stockIsToken1 ? meta.dec0 : meta.dec1, stockDec = meta.stockIsToken1 ? meta.dec1 : meta.dec0;
        const inUsd = Math.abs(usdcIn > 0 ? usdcIn / 10 ** usdcDec : (stockIn / 10 ** stockDec) * P);
        bump("volumeUsd", inUsd);
        const px = tickToHuman(w.tick, meta); if (px < b.pos.Pa || px > b.pos.Pb) continue;
        bump("swapsInRange", 1);
        const share = b.pos.L / (liqRawToHuman(Number(w.liquidity), meta) + b.pos.L);
        const haircut = n.poolMeta.unstakedFeePips != null ? n.poolMeta.unstakedFeePips / 1e6 : S.unstakedFeeHaircut;
        bump("fees", inUsd * (meta.feePips / 1e6) * share * (1 - haircut));
      }
      if (b.seen.length > 4000) b.seen = b.seen.slice(-2000);
      // 2) mark LP + hedge + funding
      if (b.pos && b.lastMid) {
        bump("lpMtm", val(b.pos, P) - val(b.pos, b.lastMid));
        if (S.hedge && hlMid && b.lastHl) bump("hedgePnl", b.perp * (hlMid - b.lastHl));
        if (S.hedge && hlMid && b.lastTs) bump("funding", -b.perp * hlMid * (n.hl?.funding ?? 0) * ((ts - b.lastTs) / 3600e3));
      }
      // 3) open / recentre on fair
      const fair = n.fair?.price ?? null;
      const q = proposeRange(this.cfg, meta, fair, P, n.sigmaAnn ?? null, 0);
      const out = !!b.pos && (P < b.pos.Pa || P > b.pos.Pb);
      const drift = !!b.pos && q.status === "QUOTE" && Math.abs(((q.reservation! - Math.sqrt(b.pos.Pa * b.pos.Pb)) / P) * 1e4) > this.cfg.quoting.recenterBps;
      const canMove = !b.pos || ts - b.pos.openedMs >= S.minRecenterIntervalSec * 1000;
      if (q.status === "QUOTE" && (!b.pos || ((out || drift) && canMove))) {
        const capital = b.pos ? val(b.pos, P) : S.capitalUsd;
        const before = b.pos ? amountsForLiquidity(b.pos.L, P, b.pos.Pa, b.pos.Pb) : { stock: 0, usdc: capital };
        const L = liquidityForCapital(capital, P, q.lowerPx!, q.upperPx!);
        const after = amountsForLiquidity(L, P, q.lowerPx!, q.upperPx!);
        const swapCost = Math.abs(after.stock - before.stock) * P * (meta.feePips / 1e6 + S.rebalanceSwapSlippageBps / 1e4), gas = S.txPerRebalance * S.gasUsdPerTx;
        bump("rebalSwap", swapCost); bump("gas", gas); bump("rebalances", 1);
        if (!b.pos) { b.startValue = capital; b.hodl = after; }
        this.st.events.push({ t: ts, symbol: sym, kind: b.pos ? "recentre" : "open", px: r2(P), fair, lower: q.lowerPx!, upper: q.upperPx!, capitalUsd: r2(capital), costUsd: r2(swapCost + gas), why: !b.pos ? "first quote" : out ? "price left the range" : "fair value moved" });
        if (this.st.events.length > 500) this.st.events = this.st.events.slice(-400);
        b.pos = { L, Pa: q.lowerPx!, Pb: q.upperPx!, openedMs: ts };
      }
      // 4) re-hedge
      if (b.pos && S.hedge && hlMid) {
        const target = -amountsForLiquidity(b.pos.L, P, b.pos.Pa, b.pos.Pb).stock * mult;
        if (Math.abs(target - b.perp) * hlMid > this.cfg.hedge.deltaBandUsd) { bump("hedgeFees", Math.abs(target - b.perp) * hlMid * this.cfg.hedge.hlTakerFeeFrac); b.perp = target; }
      }
      b.lastMid = P; b.lastHl = hlMid; b.lastTs = ts;
    }
    this.save();
  }

  summary(publicParams: boolean) {
    const books = Object.values(this.st.books).map((b) => {
      const value = b.pos && b.lastMid ? val(b.pos, b.lastMid) : null;
      const hodlNow = b.hodl && b.lastMid ? b.hodl.stock * b.lastMid + b.hodl.usdc : null;
      const sess = (a: Acc) => ({ fees: r2(a.fees), lpMtm: r2(a.lpMtm), hedge: r2(a.hedgePnl + a.funding), costs: r2(a.hedgeFees + a.gas + a.rebalSwap), net: r2(net(a)), swapsInRange: a.swapsInRange, volumeUsd: Math.round(a.volumeUsd) });
      return { symbol: b.symbol, since: new Date(b.startedAt).toISOString(), hours: r2((b.lastTs - b.startedAt) / 3600e3), capitalUsd: r2(b.startValue), positionValueUsd: value == null ? null : r2(value), inRangeNow: !!b.pos && b.lastMid >= b.pos.Pa && b.lastMid <= b.pos.Pb,
        range: b.pos ? { lower: b.pos.Pa, upper: b.pos.Pb, widthBps: Math.round(((b.pos.Pb - b.pos.Pa) / Math.sqrt(b.pos.Pa * b.pos.Pb)) * 1e4) } : null,
        fees: r2(b.acc.fees), lpMtm: r2(b.acc.lpMtm), hedgePnl: r2(b.acc.hedgePnl), funding: r2(b.acc.funding), costs: { hedgeFees: r2(b.acc.hedgeFees), gas: r2(b.acc.gas), rebalanceSwap: r2(b.acc.rebalSwap) }, rebalances: b.acc.rebalances,
        swapsSeen: b.acc.swapsSeen, swapsInRange: b.acc.swapsInRange, volumeUsd: Math.round(b.acc.volumeUsd), netUsd: r2(net(b.acc)), ilVsHodlUsd: value != null && hodlNow != null ? r2(value - hodlNow) : null, sessions: { open: sess(b.sess.open), off: sess(b.sess.off) } };
    });
    const tot = books.reduce((s, b) => s + b.netUsd, 0), cap = books.reduce((s, b) => s + b.capitalUsd, 0);
    const daily = Object.entries(this.st.daily).sort(([a], [b]) => a.localeCompare(b)).map(([d, v]) => ({ day: d, netUsd: r2(Object.values(v).reduce((s, x) => s + x, 0)), bySymbol: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, r2(x)])) }));
    return { label: "Paper LP, no real money", startedAt: new Date(this.st.startedAt).toISOString(), strategy: publicParams ? "public example parameters (config/strategy.example.json)" : "private parameters (not published)",
      totals: { capitalUsd: r2(cap), netUsd: r2(tot), netPct: cap ? Math.round((tot / cap) * 1e4) / 100 : null }, books, daily, events: this.st.events.slice(-60).reverse(),
      method: "Each live snapshot (~30 s): fees = our liquidity share × pool fee × every observed in-range Swap, minus the unstaked-LP haircut; LP marked at the pool mid (impermanent loss included); simulated HIP-3 short re-hedged when the delta passes the band, marked at HL mid, hourly funding, taker fee per re-hedge; every recentre pays gas and the rebalance swap (pool fee + slippage). No orders are ever sent." };
  }
}
