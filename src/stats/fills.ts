/**
 * Best-fills leaderboard: every Fair Swap attributed to our Builder Code (from AttributionStats, read from chain),
 * scored by its executed price vs fair value at block time.
 *  fill price  = USDC leg / stock leg of the pool's Swap log in that tx (net of the pool fee)
 *  fair        = nearest pool-vs-fair history row within 3 min of the block (same engine as the live quote), else the
 *                Hyperliquid HIP-3 1-minute candle (open+close)/2 x the token's multiplier
 *  bpsVsFair   = + when the user did better than fair (bought below / sold above), - when worse
 * Results are cached per tx in PERSIST_DIR/stats/fills-<code>.json (a tx's score never changes).
 */
import path from "node:path";
import { parseAbiItem, type PublicClient } from "viem";
import type { Config } from "../config.js";
import { readJson, writeJsonAtomic } from "../util.js";
import type { AttributedTx } from "./attribution.js";

const SWAP = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");
export interface Fill { tx: string; block: number; ts: number | null; symbol: string; side: "buy" | "sell"; wallet: string; usd: number; qty: number; px: number; fair: number | null; fairSource: string; bpsVsFair: number | null }
export interface FairAt { (symbol: string, tMs: number): { fair: number; source: string } | null }

export function score(side: "buy" | "sell", px: number, fair: number) { return Math.round(((side === "buy" ? fair - px : px - fair) / fair) * 1e5) / 10; }
export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export class Fills {
  file: string; cache: Record<string, Fill>; running = false;
  constructor(private cfg: Config, private client: PublicClient, code: string, dir: string, private fairAt: FairAt, private hlInfo: string, private mult: (symbol: string) => number | null, private decimals: (symbol: string) => number) {
    this.file = path.join(dir, "stats", `fills-${code}.json`);
    this.cache = readJson<Record<string, Fill>>(this.file, {});
  }
  private async hlFair(symbol: string, tMs: number) {
    const n = this.cfg.names.find((x) => x.symbol === symbol); const m = this.mult(symbol); if (!n || !m) return null;
    const start = Math.floor(tMs / 60_000) * 60_000;
    const r = await fetch(this.hlInfo, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "candleSnapshot", req: { coin: n.hlCoin, interval: "1m", startTime: start, endTime: start + 60_000 } }), signal: AbortSignal.timeout(15_000) });
    const c = (await r.json().catch(() => []))?.[0]; if (!c) return null;
    return { fair: ((Number(c.o) + Number(c.c)) / 2) * m, source: "HL 1m candle x multiplier" };
  }
  async sync(txs: AttributedTx[]) {
    if (this.running) return; this.running = true;
    try {
      for (const t of txs) {
        if (this.cache[t.tx]?.fair != null || !t.ts) continue;
        const rc = await this.client.getTransactionReceipt({ hash: t.tx as `0x${string}` });
        const lg = rc.logs.find((l) => l.address.toLowerCase() === t.pool.toLowerCase() && l.topics[0] === "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67");
        if (!lg) continue;
        const { decodeEventLog } = await import("viem");
        const ev = decodeEventLog({ abi: [SWAP], data: lg.data, topics: lg.topics as any }).args as any;
        const usd = Math.abs(Number(ev.amount0)) / 1e6, qty = Math.abs(Number(ev.amount1)) / 10 ** this.decimals(t.symbol);
        const px = usd / qty;
        const f = this.fairAt(t.symbol, t.ts * 1000) ?? (await this.hlFair(t.symbol, t.ts * 1000).catch(() => null));
        this.cache[t.tx] = { tx: t.tx, block: t.block, ts: t.ts, symbol: t.symbol, side: t.side, wallet: t.wallet, usd, qty, px, fair: f?.fair ?? null, fairSource: f?.source ?? "none", bpsVsFair: f ? score(t.side, px, f.fair) : null };
        writeJsonAtomic(this.file, this.cache);
      }
    } finally { this.running = false; }
  }
  board(limit = 100) {
    const all = Object.values(this.cache);
    const ranked = all.filter((f) => f.bpsVsFair != null).sort((a, b) => b.bpsVsFair! - a.bpsVsFair! || a.block - b.block);
    return { count: all.length, scored: ranked.length, betterThanFair: ranked.filter((f) => f.bpsVsFair! > 0).length, best: ranked[0]?.bpsVsFair ?? null,
      fills: ranked.slice(0, limit).map((f, i) => ({ rank: i + 1, ...f, wallet: shortAddr(f.wallet) })) };
  }
}
