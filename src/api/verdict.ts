/**
 * Post-swap verdict: given a Base tx hash, find Aerodrome Swap logs on covered tokenized-stock pools
 * and grade the executed price vs NAVigator fair value at that block time.
 *
 * Fair value lookup: pool-vs-fair history nearest the block (same store as live scoring), else a
 * Hyperliquid HIP-3 1-minute candle (open+close)/2 × share multiplier. Method and confidence are stated.
 * Grade uses the same ok/warn/block thresholds as the pre-trade guard (default 50 / 150 bps worse than fair).
 */
import { decodeEventLog, type PublicClient } from "viem";
import { SWAP_EVENT } from "../data/aerodrome.js";
import { usFeedSession } from "../data/market-hours.js";
import { phaseOf, PHASE_LABEL } from "../proof/afterhours.js";
import { GUARD_DEFAULTS, guardThresholds } from "./guard.js";
import { score as betterVsFairBps } from "../stats/fills.js";

export const SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

export interface CoveredPool {
  symbol: string;
  pool: `0x${string}`;
  token?: `0x${string}`;
  hlCoin: string;
  stockIsToken1?: boolean;
  dec0?: number;
  dec1?: number;
  multiplier?: number | null;
}

export interface FairLookup { fair: number; source: string; ageSec: number | null; confidence: "high" | "medium" | "low" | "none" }

const r1 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const r6 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : Number(x.toPrecision(8)));

export function poolIndex(names: CoveredPool[]): Map<string, CoveredPool> {
  const m = new Map<string, CoveredPool>();
  for (const n of names) if (n.pool) m.set(n.pool.toLowerCase(), n);
  return m;
}

/** Decode Swap logs that hit a covered pool. Pure (no I/O). */
export function swapsFromLogs(
  logs: { address: string; topics: readonly string[]; data: `0x${string}` | string }[],
  pools: Map<string, CoveredPool>,
): { symbol: string; pool: string; token: string | null; hlCoin: string; side: "buy" | "sell"; usd: number; qty: number; px: number; recipient: string; sender: string; stockIsToken1: boolean }[] {
  const out: ReturnType<typeof swapsFromLogs> = [];
  for (const lg of logs) {
    if ((lg.topics?.[0] ?? "").toLowerCase() !== SWAP_TOPIC) continue;
    const n = pools.get(lg.address.toLowerCase());
    if (!n) continue;
    let ev: any;
    try { ev = decodeEventLog({ abi: [SWAP_EVENT], data: lg.data as `0x${string}`, topics: lg.topics as [`0x${string}`, ...`0x${string}`[]] }).args; }
    catch { continue; }
    const stockIsToken1 = n.stockIsToken1 !== false;
    const decUsdc = stockIsToken1 ? (n.dec0 ?? 6) : (n.dec1 ?? 6);
    const decStock = stockIsToken1 ? (n.dec1 ?? 8) : (n.dec0 ?? 8);
    const a0 = BigInt(ev.amount0), a1 = BigInt(ev.amount1);
    const usdcRaw = stockIsToken1 ? a0 : a1;
    const stockRaw = stockIsToken1 ? a1 : a0;
    const usd = Number(usdcRaw < 0n ? -usdcRaw : usdcRaw) / 10 ** decUsdc;
    const qty = Number(stockRaw < 0n ? -stockRaw : stockRaw) / 10 ** decStock;
    if (!(usd > 0) || !(qty > 0)) continue;
    // Pool received USDC => user bought the stock.
    const poolGotUsdc = usdcRaw > 0n;
    const side: "buy" | "sell" = poolGotUsdc ? "buy" : "sell";
    out.push({
      symbol: n.symbol, pool: n.pool, token: n.token ?? null, hlCoin: n.hlCoin, side,
      usd, qty, px: usd / qty, recipient: String(ev.recipient ?? ""), sender: String(ev.sender ?? ""), stockIsToken1,
    });
  }
  return out;
}

/** Guard-style price grade: +cost = worse than fair (buy paid more / sell received less). usdDiff is qty × signed price gap, not sizeUsd × bps/fair. */
export function gradeVsFair(side: "buy" | "sell", px: number, fair: number, sizeUsd: number, okBps = GUARD_DEFAULTS.okBps, warnBps = GUARD_DEFAULTS.warnBps) {
  const costVsFairBps = r1((side === "buy" ? px / fair - 1 : 1 - px / fair) * 1e4)!;
  const qty = px > 0 ? sizeUsd / px : 0;
  const usdDiff = r6((side === "buy" ? px - fair : fair - px) * qty);
  const t = guardThresholds({ okBps, warnBps });
  const priceVerdict = costVsFairBps > t.warnBps ? "block" as const : costVsFairBps > t.okBps ? "warn" as const : "ok" as const;
  return { costVsFairBps, betterVsFairBps: betterVsFairBps(side, px, fair), usdDiff, priceVerdict, okBps: t.okBps, warnBps: t.warnBps };
}

export function pickFair(history: FairLookup | null, hl: FairLookup | null): FairLookup | null {
  if (history && history.confidence === "high") return history;
  if (history && history.fair > 0 && (!hl || (history.ageSec != null && history.ageSec <= 900))) return history;
  if (hl && hl.fair > 0) return hl;
  return history ?? hl;
}

export async function hlCandleFair(infoUrl: string, coin: string, multiplier: number, tMs: number): Promise<FairLookup | null> {
  const start = Math.floor(tMs / 60_000) * 60_000;
  const r = await fetch(infoUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval: "1m", startTime: start, endTime: start + 60_000 } }),
    signal: AbortSignal.timeout(15_000),
  });
  const rows = await r.json().catch(() => []);
  const c = Array.isArray(rows) ? rows[0] : null;
  if (!c) return null;
  const o = Number(c.o), cl = Number(c.c);
  if (!(o > 0) && !(cl > 0)) return null;
  const mid = (o > 0 && cl > 0) ? (o + cl) / 2 : (cl || o);
  return { fair: mid * multiplier, source: "HL 1m candle (open+close)/2 × share multiplier", ageSec: 30, confidence: "medium" };
}

export interface VerdictDeps {
  client: PublicClient;
  names: CoveredPool[];
  holidays?: string[];
  /** Live snapshot names (decimals, multiplier, stockIsToken1). */
  enrich?: (symbol: string) => Partial<CoveredPool> | null;
  fairAt: (symbol: string, tMs: number, tolMs?: number) => { fair: number; source: string } | null;
  hlInfo: string;
}

export async function verdictForTx(hash: string, d: VerdictDeps) {
  const tx = hash.toLowerCase() as `0x${string}`;
  if (!/^0x[0-9a-f]{64}$/.test(tx)) throw Object.assign(new Error("tx must be a 0x-prefixed 32-byte hash"), { status: 400 });
  let rc: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
  try { rc = await d.client.getTransactionReceipt({ hash: tx }); }
  catch (e: any) {
    const msg = String(e?.shortMessage ?? e?.message ?? e);
    if (/not found|could not be found|does not exist/i.test(msg)) throw Object.assign(new Error("transaction not found on Base"), { status: 404 });
    throw Object.assign(new Error("could not read the transaction receipt; try again"), { status: 503 });
  }
  const block = await d.client.getBlock({ blockNumber: rc.blockNumber });
  const tsSec = Number(block.timestamp);
  const tMs = tsSec * 1000;
  const ses = usFeedSession(new Date(tMs), d.holidays ?? []);
  const phase = phaseOf(ses);
  const session = { session: ses, phase, label: PHASE_LABEL[phase], marketOpen: phase === "open" };

  const pools = poolIndex(d.names.map((n) => {
    const extra = d.enrich?.(n.symbol) ?? {};
    return { ...n, ...extra, pool: n.pool };
  }));
  const decoded = swapsFromLogs(rc.logs as any, pools);

  const swaps = [];
  for (const s of decoded) {
    const hist = (() => {
      const near = d.fairAt(s.symbol, tMs, 180_000);
      if (near) return { fair: near.fair, source: near.source, ageSec: null as number | null, confidence: "high" as const };
      const wide = d.fairAt(s.symbol, tMs, 900_000);
      if (wide) {
        const m = /([0-9]+) s from/.exec(wide.source);
        return { fair: wide.fair, source: wide.source, ageSec: m ? Number(m[1]) : 600, confidence: "medium" as const };
      }
      return null;
    })();
    const n = pools.get(s.pool.toLowerCase());
    const mult = n?.multiplier;
    let hl: FairLookup | null = null;
    if (!(hist && hist.confidence === "high") && n?.hlCoin && mult && mult > 0) {
      hl = await hlCandleFair(d.hlInfo, n.hlCoin, mult, tMs).catch(() => null);
    }
    const fair = pickFair(hist, hl);
    const g = fair ? gradeVsFair(s.side, s.px, fair.fair, s.usd) : null;
    // Closed session is a warn in the live guard even when the price is inside the ok band.
    let verdict: "ok" | "warn" | "block" | "unknown" = g ? g.priceVerdict : "unknown";
    if (verdict === "ok" && !session.marketOpen) verdict = "warn";
    const where = g == null ? "no fair value at this block, so the fill cannot be graded"
      : g.costVsFairBps >= 0 ? `${g.costVsFairBps} bps worse than fair` : `${Math.abs(g.costVsFairBps)} bps better than fair`;
    swaps.push({
      symbol: s.symbol, token: s.token, pool: s.pool, side: s.side,
      sizeUsd: r6(s.usd), qty: r6(s.qty), executedPx: r6(s.px),
      fairValue: fair ? { price: r6(fair.fair), source: fair.source, confidence: fair.confidence } : null,
      costVsFairBps: g?.costVsFairBps ?? null,
      betterVsFairBps: g?.betterVsFairBps ?? null,
      usdDiff: g?.usdDiff ?? null,
      verdict,
      priceVerdict: g?.priceVerdict ?? null,
      summary: `${s.side === "buy" ? "Bought" : "Sold"} ${s.symbol} at $${r6(s.px)} (${where}).`,
      recipient: s.recipient,
    });
  }

  const overall = swaps.some((x) => x.verdict === "block") ? "block"
    : swaps.some((x) => x.verdict === "warn") ? "warn"
    : swaps.some((x) => x.verdict === "ok") ? "ok"
    : swaps.length ? "unknown" : "none";

  return {
    tx,
    url: `https://basescan.org/tx/${tx}`,
    block: Number(rc.blockNumber),
    timestamp: new Date(tMs).toISOString(),
    status: rc.status,
    session,
    count: swaps.length,
    verdict: overall,
    thresholds: { okBps: GUARD_DEFAULTS.okBps, warnBps: GUARD_DEFAULTS.warnBps },
    swaps,
    note: swaps.length
      ? "Compares the executed Aerodrome fill with NAVigator fair value at that block. +costVsFairBps = worse than fair (buy paid more / sell received less). Closed/off-hours sessions warn even when the price is inside the ok band, same as the live guard. Not investment advice."
      : "No Swap logs on a covered Coinbase tokenized-stock Aerodrome pool in this transaction.",
    method: "Receipt logs on Base → Aerodrome Swap(amount0, amount1) on configured pools → fill price = USDC leg / stock leg. Fair = nearest pool-vs-fair history row within 3 min, else a Hyperliquid HIP-3 1m candle × multiplier.",
    disclaimer: "Price-quality check only. Not investment advice. A Bankr (or any) agent fill is graded the same way as a Fair Swap.",
  };
}
