/**
 * PAPER SIMULATOR (research only - NOT A RESULT until PREREG.md is frozen and a holdout is sealed).
 * Replays data/chunks/** snapshots per pool and simulates one unstaked Slipstream CL position:
 *   - range = engine proposal (fair-centered, vol-scaled) at start; re-centered when price leaves range
 *     or center drifts > recenterBps (min interval minRecenterIntervalSec)
 *   - fees: each observed Swap pays fee * input. Fee per swap = the fee IMPLIED by the swap itself (input vs price move at constant
 *           liquidity, exact for swaps that cross no tick); otherwise the snapshot's live fee() (recorded per snapshot since
 *           2026-11-30 ~23:45 Bucharest) or, for older data, the running median of implied fees. our share = L_ours / (L_active_after_swap + L_ours) if the swap's tick is in range,
 *           minus unstakedFeeHaircut (Slipstream unstaked-LP fee haircut; verify per pool)
 *   - LP mark-to-market at DEX mid (includes impermanent loss); IL reported vs HODL of the initial mix
 *   - hedge: short HIP-3 perp = stock tokens * multiplier shares, re-hedged when |delta| > deltaBandUsd; PnL marked at HL mid,
 *            funding accrued hourly (shorts receive positive funding), taker fee per hedge trade
 *   - costs: gas per rebalance (txPerRebalance * gasUsdPerTx) + rebalance swap (pool fee + slippage) on the ratio change
 *   - sessions: every PnL component is also split by US regular hours ("open") vs everything else ("off")
 *   - stress: all costs x costStressMultiplier; block bootstrap (sim.bootstrapBlockHours) of hourly PnL -> P(total > 0) (placeholder metric)
 * Usage: npm run sim -- [--from 2026-12-01] [--to 2026-12-05] [--symbol NVDAc]
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, loadConfig, lpNames, strategySource } from "../config.js";
import { amountsForLiquidity, liquidityForCapital, liqRawToHuman, tickToHuman, type PoolMeta } from "../engine/clmath.js";
import { proposeRange } from "../engine/quoting.js";
import { writeJsonAtomic, round } from "../util.js";

const cfg = loadConfig();
const S = cfg.sim;
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const from = arg("--from"), to = arg("--to"), only = arg("--symbol");

function* readSnapshots() {
  const root = path.join(DATA_DIR, "chunks");
  if (!fs.existsSync(root)) return;
  for (const day of fs.readdirSync(root).sort()) {
    if ((from && day < from) || (to && day > to)) continue;
    for (const f of fs.readdirSync(path.join(root, day)).filter((x) => x.endsWith(".jsonl")).sort()) {
      for (const line of fs.readFileSync(path.join(root, day, f), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { yield JSON.parse(line); } catch { /* partial line from interruption */ }
      }
    }
  }
}

interface Pos { L: number; Pa: number; Pb: number; openedMs: number }
interface Acc { fees: number; lpMtm: number; hedgePnl: number; funding: number; hedgeFees: number; gas: number; rebalSwap: number; rebalances: number; swapsSeen: number; swapsInRange: number; volumeUsd: number }

const Q96 = 2 ** 96;
/** Fee fraction actually charged by a swap, from (prev swap's post-price, this swap's post-price, constant active L). null if a tick was crossed. */
function impliedFee(prev: any, w: any): number | null {
  if (!prev || w.block - prev.block > 5 || prev.liquidity !== w.liquidity) return null;
  const s0 = Number(prev.sqrtPriceX96) / Q96, s1 = Number(w.sqrtPriceX96) / Q96, L = Number(w.liquidity);
  const a0 = Number(w.amount0), a1 = Number(w.amount1);
  let net = 0, gross = 0;
  if (a0 > 0) { net = L * (1 / s1 - 1 / s0); gross = a0; } else if (a1 > 0) { net = L * (s1 - s0); gross = a1; } else return null;
  if (!(gross > 0 && net > 0)) return null;
  const f = 1 - net / gross;
  return f > -0.0001 && f < 0.05 ? Math.max(0, f) : null;
}

function simulate(symbol: string, costMult: number) {
  let prevSwap: any = null; const implied: number[] = []; let feeSrc = { implied: 0, snapshot: 0, median: 0 };
  let pos: Pos | null = null; let meta: PoolMeta | null = null;
  let perp = 0, lastHl = 0, lastTs = 0, lastMid = 0, mult = 1, startValue = 0, hodl: { stock: number; usdc: number } | null = null;
  const seen = new Set<string>();
  const acc: Acc = { fees: 0, lpMtm: 0, hedgePnl: 0, funding: 0, hedgeFees: 0, gas: 0, rebalSwap: 0, rebalances: 0, swapsSeen: 0, swapsInRange: 0, volumeUsd: 0 };
  const hourly = new Map<number, number>();
  let curOpen = false;
  const sess: Record<string, Record<string, number>> = { open: {}, off: {} };
  const bump = (k: keyof Acc, v: number) => { (acc as any)[k] += v; const t = sess[curOpen ? 'open' : 'off']; t[k] = (t[k] ?? 0) + v; };
  const BLK = S.bootstrapBlockHours * 3600e3;
  const addH = (ts: number, v: number) => { const h = Math.floor(ts / BLK); hourly.set(h, (hourly.get(h) ?? 0) + v); };
  let firstTs = 0;
  for (const s of readSnapshots()) {
    const n = s.names?.find((x: any) => x.symbol === symbol);
    if (!n || !n.dexMid) continue;
    meta = { token0: "", token1: "", dec0: n.poolMeta.dec0, dec1: n.poolMeta.dec1, stockIsToken1: n.poolMeta.stockIsToken1, feePips: n.poolMeta.feePips, tickSpacing: n.poolMeta.tickSpacing };
    mult = n.multiplier;
    curOpen = !!s.marketOpen;
    const P = n.dexMid as number, hlMid = (n.hl?.mid ?? 0) as number, ts = s.tsMs as number;
    if (!firstTs) firstTs = ts;
    // 1) fees from swaps since last snapshot (dedup by tx/logIndex)
    if (pos) {
      for (const w of n.swaps ?? []) {
        const k = `${w.tx}:${w.logIndex}`; if (seen.has(k)) continue; seen.add(k); bump("swapsSeen", 1);
        const fi = impliedFee(prevSwap, w); prevSwap = w;
        let feeFrac: number;
        if (fi !== null) { feeFrac = fi; implied.push(fi); feeSrc.implied++; }
        else if (n.poolMeta.unstakedFeePips !== undefined) { feeFrac = meta.feePips / 1e6; feeSrc.snapshot++; }
        else { const v = [...implied].sort((a, b) => a - b); feeFrac = v.length ? v[Math.floor(v.length / 2)] : 0.00025; feeSrc.median++; }
        const a0 = Number(w.amount0), a1 = Number(w.amount1);
        const usdcIn = meta.stockIsToken1 ? a0 : a1, stockIn = meta.stockIsToken1 ? a1 : a0;
        const usdcDec = meta.stockIsToken1 ? meta.dec0 : meta.dec1, stockDec = meta.stockIsToken1 ? meta.dec1 : meta.dec0;
        const inUsd = usdcIn > 0 ? usdcIn / 10 ** usdcDec : (stockIn / 10 ** stockDec) * P;
        bump("volumeUsd", Math.abs(inUsd));
        const px = tickToHuman(w.tick, meta);
        if (px < pos.Pa || px > pos.Pb) continue;
        bump("swapsInRange", 1);
        const Lpool = liqRawToHuman(Number(w.liquidity), meta);
        const share = pos.L / (Lpool + pos.L);
        const haircut = n.poolMeta.unstakedFeePips != null ? n.poolMeta.unstakedFeePips / 1e6 : S.unstakedFeeHaircut;
        const fee = Math.abs(inUsd) * feeFrac * share * (1 - haircut);
        bump("fees", fee); addH(ts, fee);
      }
    } else for (const w of n.swaps ?? []) { seen.add(`${w.tx}:${w.logIndex}`); prevSwap = w; }
    // 2) mark LP + hedge
    if (pos && lastMid) {
      const dv = amountsForLiquidityValue(pos, P) - amountsForLiquidityValue(pos, lastMid);
      bump("lpMtm", dv); addH(ts, dv);
      if (S.hedge && hlMid && lastHl) { const hp = perp * (hlMid - lastHl); bump("hedgePnl", hp); addH(ts, hp); }
      if (S.hedge && hlMid && lastTs) { const f = -perp * hlMid * (n.hl?.funding ?? 0) * ((ts - lastTs) / 3600e3); bump("funding", f); addH(ts, f); }
    }
    // 3) (re)center
    const q = proposeRange(cfg, meta, n.fair?.price ?? null, P, n.sigmaAnn ?? null, 0);
    const out = pos && (P < pos.Pa || P > pos.Pb);
    const drift = pos && q.status === "QUOTE" && Math.abs(((q.reservation! - Math.sqrt(pos.Pa * pos.Pb)) / P) * 1e4) > cfg.quoting.recenterBps;
    const canMove = !pos || ts - pos.openedMs >= S.minRecenterIntervalSec * 1000;
    if (q.status === "QUOTE" && (!pos || ((out || drift) && canMove))) {
      const capital = pos ? amountsForLiquidityValue(pos, P) : S.capitalUsd;
      const before = pos ? amountsForLiquidity(pos.L, P, pos.Pa, pos.Pb) : { stock: 0, usdc: capital };
      const L = liquidityForCapital(capital, P, q.lowerPx!, q.upperPx!);
      const after = amountsForLiquidity(L, P, q.lowerPx!, q.upperPx!);
      const swapUsd = Math.abs(after.stock - before.stock) * P;
      const fNow = n.poolMeta.unstakedFeePips !== undefined || !implied.length ? meta.feePips / 1e6 : [...implied].sort((a, b) => a - b)[Math.floor(implied.length / 2)];
      const c = (swapUsd * (fNow + S.rebalanceSwapSlippageBps / 1e4) + S.txPerRebalance * S.gasUsdPerTx) * costMult;
      bump("rebalSwap", swapUsd * (fNow + S.rebalanceSwapSlippageBps / 1e4) * costMult); bump("gas", S.txPerRebalance * S.gasUsdPerTx * costMult);
      addH(ts, -c);
      if (!pos) { startValue = capital; hodl = after; }
      pos = { L, Pa: q.lowerPx!, Pb: q.upperPx!, openedMs: ts }; bump("rebalances", 1);
    }
    // 4) hedge rebalance
    if (pos && S.hedge && hlMid) {
      const st = amountsForLiquidity(pos.L, P, pos.Pa, pos.Pb).stock;
      const target = -st * mult;
      if (Math.abs(target - perp) * hlMid > cfg.hedge.deltaBandUsd) {
        const fee = Math.abs(target - perp) * hlMid * cfg.hedge.hlTakerFeeFrac * costMult;
        bump("hedgeFees", fee); addH(ts, -fee); perp = target;
      }
    }
    lastMid = P; lastHl = hlMid; lastTs = ts;
  }
  const total = acc.fees + acc.lpMtm + acc.hedgePnl + acc.funding - acc.hedgeFees - acc.gas - acc.rebalSwap;
  const il = pos && hodl && lastMid ? amountsForLiquidityValue(pos, lastMid) - (hodl.stock * lastMid + hodl.usdc) : null;
  const hours = lastTs && firstTs ? (lastTs - firstTs) / 3600e3 : 0;
  return { symbol, costMult, hours: round(hours, 2), startValue, total: round(total, 2), ...(Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, round(v, 2)])) as unknown as Acc), ilVsHodlApprox: il === null ? null : round(il, 2), medianImpliedFeeBps: implied.length ? round([...implied].sort((a, b) => a - b)[Math.floor(implied.length / 2)] * 1e4, 2) : null, feeSrc, sessions: Object.fromEntries(Object.entries(sess).map(([k, v]) => [k, { ...Object.fromEntries(Object.entries(v).map(([a, b]) => [a, round(b, 2)])), net: round((v.fees ?? 0) + (v.lpMtm ?? 0) + (v.hedgePnl ?? 0) + (v.funding ?? 0) - (v.hedgeFees ?? 0) - (v.gas ?? 0) - (v.rebalSwap ?? 0), 2) }])), hourly: [...hourly.values()] };
}
function amountsForLiquidityValue(p: Pos, P: number) { const a = amountsForLiquidity(p.L, P, p.Pa, p.Pb); return a.stock * P + a.usdc; }

function bootstrapP(hourly: number[], iters: number) {
  if (hourly.length < 24) return null; // need >= 24 blocks
  let pos = 0;
  for (let i = 0; i < iters; i++) { let s = 0; for (let j = 0; j < hourly.length; j++) s += hourly[Math.floor(Math.random() * hourly.length)]; if (s > 0) pos++; }
  return pos / iters;
}

const symbols = lpNames(cfg).map((n) => n.symbol).filter((s) => !only || s === only);
const results = symbols.map((sym) => {
  const base = simulate(sym, 1), stress = simulate(sym, S.costStressMultiplier);
  const r = { ...base, pTotalPos: bootstrapP(base.hourly, S.bootstrapIters), stressTotal: stress.total, stressPTotalPos: bootstrapP(stress.hourly, S.bootstrapIters) };
  delete (r as any).hourly;
  return r;
});
const report = { generatedAt: new Date().toISOString(), status: "EXPLORATORY - NOT A RESULT (PREREG not frozen, no sealed holdout)", window: { from: from ?? "all", to: to ?? "all" }, strategy: strategySource().kind === "example" ? "example placeholders" : "private (not published)", results };
writeJsonAtomic(path.join(DATA_DIR, "sim", "latest-sim.json"), report);
console.log(report.status);
console.table(results.map((r) => ({ symbol: r.symbol, hours: r.hours, swaps: r.swapsSeen, inRange: r.swapsInRange, fees: r.fees, lpMtm: r.lpMtm, hedge: r.hedgePnl, funding: r.funding, costs: round((r.hedgeFees as number) + (r.gas as number) + (r.rebalSwap as number), 2), total: r.total, stress2x: r.stressTotal, "P(tot>0)": r.pTotalPos })));
console.log("US market hours vs off-hours (base costs):");
console.table(results.flatMap((r: any) => ["open", "off"].map((k) => { const v = r.sessions?.[k] ?? {}; return { symbol: r.symbol, session: k, swaps: v.swapsSeen ?? 0, volUsd: Math.round(v.volumeUsd ?? 0), fees: v.fees ?? 0, lpMtm: v.lpMtm ?? 0, hedge: v.hedgePnl ?? 0, funding: v.funding ?? 0, costs: round((v.hedgeFees ?? 0) + (v.gas ?? 0) + (v.rebalSwap ?? 0), 2), rebal: v.rebalances ?? 0, net: v.net ?? 0 }; })));
