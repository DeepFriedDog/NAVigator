/** Builds one block-consistent snapshot across Coinbase, Base (Aerodrome + Chainlink) and Hyperliquid HIP-3. Read-only. */
import type { PublicClient } from "viem";
import type { Config, NameCfg } from "../config.js";
import { listNavFeeds, listTokenizedStocks, type TokenizedStock } from "../data/coinbase.js";
import { HyperliquidClient, type HlBook } from "../data/hyperliquid.js";
import { makeClient, poolMeta, poolState, readFeeds, swapLogs, type SwapLog } from "../data/aerodrome.js";
import { usFeedSession, SESSION_LABEL } from "../data/market-hours.js";
import { rawToHuman, sqrtX96ToRawPrice, simulateSwap, liqRawToHuman, type PoolMeta } from "../engine/clmath.js";
import { computeFair, pickNav } from "../engine/fairvalue.js";
import { proposeRange } from "../engine/quoting.js";
import { planHedge } from "../engine/hedge.js";
import { round } from "../util.js";

/** A covered name served without an Aerodrome pool (none configured, or the pool could not be read): fair value only. */
interface FairOnlyName { symbol: string; hlCoin: string; note: string }

export class Collector {
  client: PublicClient;
  hl: HyperliquidClient;
  tokens: Record<string, TokenizedStock> = {};
  feeds: Record<string, `0x${string}`> = {};
  metas: Record<string, PoolMeta> = {};
  vols: Record<string, number> = {};
  lastCb = 0; lastVol = 0;
  /** names left out of snapshots or served without a pool (ambiguous token, pool mismatch, read failure) and why */
  skip: Record<string, string> = {};
  /** config token verified against the Coinbase list (pooled and fair-only names) */
  tokenOk: Record<string, boolean> = {};
  private active() { return this.cfg.names.filter((n) => this.metas[n.symbol] && this.tokens[n.symbol]); }
  /** fair-only names: cfg.fairOnly (no usable pool) plus pooled names whose pool could not be read; never throws on a missing pool */
  private fairOnlyNames(): FairOnlyName[] {
    const fo = (this.cfg.fairOnly ?? []).filter((n) => this.tokenOk[n.symbol] && this.tokens[n.symbol]).map((n) => ({ symbol: n.symbol, hlCoin: n.hlCoin, note: "no Aerodrome USDC pool with usable depth" }));
    const lost = this.cfg.names.filter((n) => this.tokenOk[n.symbol] && this.tokens[n.symbol] && !this.metas[n.symbol]).map((n) => ({ symbol: n.symbol, hlCoin: n.hlCoin, note: "Aerodrome pool could not be read: " + (this.skip[n.symbol] ?? "unknown error") }));
    return [...fo, ...lost];
  }
  constructor(private cfg: Config, private navHeld?: (token: string) => boolean | null) {
    this.client = makeClient(cfg.rpcUrls);
    this.hl = new HyperliquidClient(cfg.hyperliquid.info, cfg.hyperliquid.dex);
  }

  /** Token check shared by pooled and fair-only names: listed by Coinbase and (when configured) the same contract. */
  private checkToken(n: { symbol: string; token?: string }): TokenizedStock | null {
    const t = this.tokens[n.symbol];
    if (!t) { this.skip[n.symbol] = "not in Coinbase tokenized-stocks list"; this.tokenOk[n.symbol] = false; return null; }
    if (n.token && n.token.toLowerCase() !== t.contract_address.toLowerCase()) { this.skip[n.symbol] = `config token ${n.token} != Coinbase ${t.contract_address}`; this.tokenOk[n.symbol] = false; return null; }
    this.tokenOk[n.symbol] = true;
    return t;
  }

  async refreshStatic(nowMs: number) {
    if (nowMs - this.lastCb > this.cfg.recorder.coinbaseRefreshSeconds * 1000 || !Object.keys(this.tokens).length) {
      const [list, feeds] = await Promise.all([listTokenizedStocks(this.cfg.coinbaseApi), listNavFeeds(this.cfg.coinbaseApi).catch(() => this.feeds)]);
      for (const t of list) this.tokens[t.symbol] = t;
      this.feeds = feeds;
      this.lastCb = nowMs;
    }
    for (const n of this.cfg.names) {
      if (!this.metas[n.symbol]) {
        const t = this.checkToken(n);
        if (!t) continue;
        if (!n.pool) { this.skip[n.symbol] = "no Aerodrome pool configured"; continue; }
        try { this.metas[n.symbol] = await poolMeta(this.client, n.pool, t.contract_address); delete this.skip[n.symbol]; }
        catch (e: any) { this.skip[n.symbol] = String(e?.shortMessage ?? e?.message ?? e).slice(0, 160); }
      }
    }
    for (const n of this.cfg.fairOnly ?? []) this.checkToken(n);
    if (nowMs - this.lastVol > this.cfg.recorder.volRefreshSeconds * 1000) {
      for (const n of this.active()) {
        const v = await this.hl.annualVol(n.hlCoin).catch(() => null);
        if (v) this.vols[n.hlCoin] = v;
      }
      this.lastVol = nowMs;
    }
  }

  /** fromBlock = first block whose swaps we still need (resume point). */
  async snapshot(fromBlock: number | null) {
    const nowMs = Date.now();
    await this.refreshStatic(nowMs);
    const block = await this.client.getBlockNumber();
    const session = usFeedSession(new Date(nowMs), this.cfg.usMarketHolidays);
    const marketOpen = session === "regular";
    const act = this.active();
    const fo = this.fairOnlyNames();
    if (!act.length) throw new Error("no names could be loaded: " + JSON.stringify(this.skip).slice(0, 200));
    const pools = act.map((n) => n.pool!);
    const start = fromBlock === null ? Number(block) - Math.ceil(this.cfg.recorder.pollSeconds / this.cfg.recorder.blockTimeSec) : Math.max(fromBlock, Number(block) - this.cfg.recorder.maxLogBlockRange);
    const gapBlocks = fromBlock !== null && fromBlock < Number(block) - this.cfg.recorder.maxLogBlockRange ? Number(block) - this.cfg.recorder.maxLogBlockRange - fromBlock : 0;

    const feedAddrs = [...act, ...fo].map((n) => this.feeds[this.tokens[n.symbol].contract_address.toLowerCase()]).filter(Boolean) as `0x${string}`[];
    const [ctxs, books, foBooks, states, feedRows, swaps] = await Promise.all([
      this.hl.assetCtxs(),
      Promise.all(act.map((n) => this.hl.book(n.hlCoin))),
      Promise.all(fo.map((n) => this.hl.book(n.hlCoin).catch(() => null))),
      Promise.allSettled(act.map((n) => poolState(this.client, this.cfg.multicall3, n.pool!, this.metas[n.symbol], this.cfg.recorder.tickWordsEachSide, block))),
      readFeeds(this.client, this.cfg.multicall3, feedAddrs, block),
      swapLogs(this.client, pools, BigInt(start), block, this.cfg.recorder.logChunkBlocks),
    ]);
    const feedBy: Record<string, { answer: number | null; updatedAt: number | null }> = {};
    feedRows.forEach((f) => (feedBy[f.feed.toLowerCase()] = f));
    const hlRow = (hl: any, book: HlBook | null) => hl ? { mid: book ? round((book.bid + book.ask) / 2, 4) : hl.midPx, bid: book?.bid ?? null, ask: book?.ask ?? null, bookSpreadBps: book ? round(book.spreadBps, 2) : null, mark: hl.markPx, oracle: hl.oraclePx, funding: hl.funding, fundingAnnPct: round(hl.fundingAnnPct, 2), dayNtlVlm: Math.round(hl.dayNtlVlm), openInterest: hl.openInterest, szDecimals: hl.szDecimals } : null;

    /** Fair value without a pool: same HIP-3 x multiplier rule, no pool price, quote, exec or swap. */
    const fairOnlyRow = (f: FairOnlyName, book: HlBook | null) => {
      const t = this.tokens[f.symbol];
      const hl = ctxs[f.hlCoin];
      const feed = this.feeds[t.contract_address.toLowerCase()];
      const nav = pickNav(feed ? feedBy[feed.toLowerCase()] : undefined, t);
      const paused = (t.paused_features?.length ?? 0) > 0;
      const held = this.navHeld?.(t.contract_address);
      const fv = computeFair(this.cfg, Math.floor(nowMs / 1000), session, t.multiplier, hl, book, nav, paused, { navHeld: held ?? undefined });
      return {
        symbol: f.symbol, lp: false, token: t.contract_address, pool: null, poolNote: f.note, fairOnly: true, hlCoin: f.hlCoin, multiplier: t.multiplier, paused,
        poolMeta: null, pool_state: null, dexMid: null, exec: [],
        hl: hlRow(hl, book),
        sigmaAnn: null,
        nav: { price: fv.nav, source: fv.navSource, ageSec: fv.navAgeSec, fresh: fv.navFresh, reason: fv.navReason, apiPrice: t.nav_price ?? null, apiUpdatedAt: t.nav_price_updated_at ?? null, feed: feed ?? null },
        fair: { price: fv.fair !== null ? round(fv.fair, 4) : null, source: fv.source, hlPerShare: fv.hlPerShare, hlFair: fv.hlFair !== null ? round(fv.hlFair, 4) : null, navVsHlBps: fv.navVsHlBps !== null ? round(fv.navVsHlBps, 2) : null, dexVsFairBps: null, flags: fv.flags, label: fv.label, reason: fv.reason, hlPoolBps: null },
        quote: null, hedgeExample: null,
        swaps: [],
      };
    };
    const lostThisTick: any[] = [];

    const names = act.flatMap((n: NameCfg, i) => {
      const r = states[i];
      if (r.status === "rejected") { lostThisTick.push(fairOnlyRow({ symbol: n.symbol, hlCoin: n.hlCoin, note: "Aerodrome pool read failed this tick: " + String((r.reason as any)?.shortMessage ?? (r.reason as any)?.message ?? r.reason).slice(0, 120) }, books[i])); return []; }
      const st = r.value;
      const t = this.tokens[n.symbol];
      const meta = { ...this.metas[n.symbol], feePips: st.feePips };
      const hl = ctxs[n.hlCoin];
      const book: HlBook | null = books[i];
      const feed = this.feeds[t.contract_address.toLowerCase()];
      const nav = pickNav(feed ? feedBy[feed.toLowerCase()] : undefined, t);
      const paused = (t.paused_features?.length ?? 0) > 0;
      const dexMid = rawToHuman(sqrtX96ToRawPrice(st.sqrtPriceX96), meta);
      const held = this.navHeld?.(t.contract_address);
      const fv = computeFair(this.cfg, Math.floor(nowMs / 1000), session, t.multiplier, hl, book, nav, paused, { dexMid, navHeld: held ?? undefined });
      const exec = this.cfg.recorder.execSizesUsd.flatMap((usd) => (["buy", "sell"] as const).map((side) => {
        const r = simulateSwap(meta, st.sqrtPriceX96, st.liquidity, st.ticks, side, usd);
        return { side, usd, avgPx: round(r.avgPx, 4), impactBps: round(r.impactBps, 2), ticksCrossed: r.ticksCrossed, exhausted: r.exhausted };
      }));
      const quote = proposeRange(this.cfg, meta, fv.fair, dexMid, this.vols[n.hlCoin] ?? null, 0);
      const exampleStock = quote.status === "QUOTE" && fv.fair ? (this.cfg.quoting.capitalUsd * (quote.stockShareAtMid ?? 0)) / dexMid : 0;
      const hedge = hl ? planHedge(this.cfg, exampleStock, t.multiplier, hl.markPx, hl.szDecimals, 0, hl.funding) : null;
      const poolSwaps = swaps.filter((s) => s.pool.toLowerCase() === n.pool!.toLowerCase());
      return [{
        symbol: n.symbol, lp: n.lp !== false, token: t.contract_address, pool: n.pool, hlCoin: n.hlCoin, multiplier: t.multiplier, paused,
        poolMeta: { feePips: meta.feePips, unstakedFeePips: meta.unstakedFeePips ?? null, tickSpacing: meta.tickSpacing, stockIsToken1: meta.stockIsToken1, dec0: meta.dec0, dec1: meta.dec1, token0: meta.token0, token1: meta.token1, factory: meta.factory ?? null },
        pool_state: { sqrtPriceX96: st.sqrtPriceX96.toString(), tick: st.tick, liquidity: st.liquidity.toString(), liquidityHuman: round(liqRawToHuman(Number(st.liquidity), meta), 2), initializedTicksRead: st.ticks.length },
        dexMid: round(dexMid, 4), exec,
        hl: hlRow(hl, book),
        sigmaAnn: this.vols[n.hlCoin] ?? null,
        nav: { price: fv.nav, source: fv.navSource, ageSec: fv.navAgeSec, fresh: fv.navFresh, reason: fv.navReason, apiPrice: t.nav_price ?? null, apiUpdatedAt: t.nav_price_updated_at ?? null, feed: feed ?? null },
        fair: { price: fv.fair !== null ? round(fv.fair, 4) : null, source: fv.source, hlPerShare: fv.hlPerShare, hlFair: fv.hlFair !== null ? round(fv.hlFair, 4) : null, navVsHlBps: fv.navVsHlBps !== null ? round(fv.navVsHlBps, 2) : null, dexVsFairBps: fv.fair ? round(((dexMid - fv.fair) / fv.fair) * 1e4, 2) : null, flags: fv.flags, label: fv.label, reason: fv.reason, hlPoolBps: fv.hlPoolBps !== null ? round(fv.hlPoolBps, 2) : null },
        quote, hedgeExample: hedge,
        swaps: poolSwaps,
      }];
    });
    const fairOnly = [...fo.map((f, i) => fairOnlyRow(f, foBooks[i])), ...lostThisTick];
    return { ts: new Date(nowMs).toISOString(), tsMs: nowMs, block: Number(block), fromBlock: start, toBlock: Number(block), gapBlocks, marketOpen, session, sessionLabel: SESSION_LABEL[session], names, fairOnly };
  }
}
export type Snapshot = Awaited<ReturnType<Collector["snapshot"]>>;
export type { SwapLog };
