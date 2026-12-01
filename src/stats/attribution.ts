/**
 * Public attribution stats: counts transactions that (a) swapped in our Aerodrome pools through the
 * Slipstream SwapRouter (Swap.sender == router, read from chain logs) and (b) carry our ERC-8021 Builder Code
 * in calldata (ox Attribution.fromData on the tx input, or the suffix bytes inside it for smart-wallet bundles).
 * Incremental: a block cursor + found txs are saved after every chunk to PERSIST_DIR/stats/<code>.json.
 */
import path from "node:path";
import { Attribution } from "ox/erc8021";
import type { PublicClient } from "viem";
import type { Config } from "../config.js";
import { SWAP_EVENT, addrGroups } from "../data/aerodrome.js";
import { readJson, writeJsonAtomic } from "../util.js";

export interface AttributedTx { tx: string; block: number; ts: number | null; symbol: string; pool: string; wallet: string; side: "buy" | "sell"; usd: number; from: string; via: "suffix" | "embedded" }
export interface StatsCache { code: string; suffix: string; startBlock: number; lastBlock: number; scannedSwaps: number; txs: AttributedTx[]; updatedAt: string | null; lastError: string | null }

export function hasCode(input: string, code: string, suffix: string): "suffix" | "embedded" | null {
  try { const a = Attribution.fromData(input as `0x${string}`); if (a?.codes?.includes(code)) return "suffix"; } catch {}
  return input.toLowerCase().includes(suffix.slice(2).toLowerCase()) ? "embedded" : null;
}

export class AttributionStats {
  file: string; cache: StatsCache; running = false;
  constructor(private cfg: Config, private client: PublicClient, private code: string, private suffix: string, dir: string, startBlock = cfg.stats.startBlock) {
    this.file = path.join(dir, "stats", `${code}.json`);
    this.cache = readJson<StatsCache>(this.file, { code, suffix, startBlock, lastBlock: startBlock - 1, scannedSwaps: 0, txs: [], updatedAt: null, lastError: null });
  }
  /** Scan forward to head (or toBlock), saving after each chunk. Safe to call repeatedly. */
  async sync(toBlock?: bigint) {
    if (this.running) return; this.running = true;
    try {
      const head = toBlock ?? (await this.client.getBlockNumber());
      const pools = this.cfg.names.map((n) => n.pool);
      const symOf = Object.fromEntries(this.cfg.names.map((n) => [n.pool.toLowerCase(), n.symbol]));
    
      while (BigInt(this.cache.lastBlock) < head) {
        const a = BigInt(this.cache.lastBlock + 1);
        const b = a + BigInt(this.cfg.stats.chunkBlocks) - 1n < head ? a + BigInt(this.cfg.stats.chunkBlocks) - 1n : head;
        const logs = [];
        for (const g of addrGroups(pools)) logs.push(...(await this.client.getLogs({ address: g, event: SWAP_EVENT, args: { sender: this.cfg.swap.router }, fromBlock: a, toBlock: b })));
        const seen = new Set(this.cache.txs.map((t) => t.tx));
        for (const l of logs) {
          const h = l.transactionHash!; if (seen.has(h)) continue;
          const tx = await this.client.getTransaction({ hash: h });
          const via = hasCode(tx.input, this.code, this.suffix);
          if (!via) continue;
          const blk = await this.client.getBlock({ blockNumber: l.blockNumber! }).catch(() => null);
          const a0 = l.args.amount0!; // USDC is token0 in all three pools (checked at startup via poolMeta)
          this.cache.txs.push({ tx: h, block: Number(l.blockNumber), ts: blk ? Number(blk.timestamp) : null, symbol: symOf[l.address.toLowerCase()] ?? l.address, pool: l.address, wallet: l.args.recipient!, side: a0 > 0n ? "buy" : "sell", usd: Math.abs(Number(a0)) / 1e6, from: tx.from, via });
          seen.add(h);
        }
        this.cache.scannedSwaps += logs.length; this.cache.lastBlock = Number(b); this.cache.updatedAt = new Date().toISOString(); this.cache.lastError = null;
        writeJsonAtomic(this.file, this.cache);
      }
    } catch (e: any) { this.cache.lastError = String(e?.shortMessage ?? e?.message ?? e).slice(0, 200); }
    finally { this.running = false; }
  }
  summary() {
    const t = this.cache.txs;
    const by = (k: string) => t.filter((x) => x.symbol === k);
    return {
      code: this.code, suffix: this.suffix, startBlock: this.cache.startBlock, scannedThrough: this.cache.lastBlock, routerSwapsScanned: this.cache.scannedSwaps, updatedAt: this.cache.updatedAt, lastError: this.cache.lastError,
      txCount: t.length, uniqueWallets: new Set(t.map((x) => x.wallet.toLowerCase())).size, volumeUsd: t.reduce((s, x) => s + x.usd, 0),
      perPool: this.cfg.names.map((n) => ({ symbol: n.symbol, txCount: by(n.symbol).length, volumeUsd: by(n.symbol).reduce((s, x) => s + x.usd, 0), wallets: new Set(by(n.symbol).map((x) => x.wallet.toLowerCase())).size })),
      txs: [...t].sort((a, b) => b.block - a.block).slice(0, this.cfg.stats.maxTxsShown),
    };
  }
}
