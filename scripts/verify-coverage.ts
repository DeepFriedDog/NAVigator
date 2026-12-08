/**
 * `npx tsx scripts/verify-coverage.ts [out.json]`: read-only coverage audit for every Coinbase tokenized stock on Base.
 * For each token: Coinbase API row (contract, multiplier, decimals, NAV), onchain ERC-20 symbol/decimals, the Coinbase-listed
 * Chainlink NAV feed (onchain description + latest answer vs API NAV), the trade.xyz HIP-3 perp (24h volume, open interest,
 * L2 spread), price agreement (HL mid x multiplier vs NAV), and every Aerodrome Slipstream USDC pool (both sides' depth).
 * Writes one JSON row per token; selection rules are applied by the caller. No keys, no writes.
 */
import fs from "node:fs";
import { parseAbi } from "viem";
import { loadConfig } from "../src/config.js";
import { makeClient } from "../src/data/aerodrome.js";
import { listNavFeeds, listTokenizedStocks } from "../src/data/coinbase.js";

const out = process.argv[2] ?? "coverage.json";
const cfg = loadConfig(); const c = makeClient(cfg.rpcUrls);
const P = parseAbi(["function factory() view returns (address)", "function liquidity() view returns (uint128)", "function token0() view returns (address)", "function token1() view returns (address)"]);
const F = parseAbi(["function getPool(address,address,int24) view returns (address)", "function tickSpacings() view returns (int24[])"]);
const E = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)", "function name() view returns (string)"]);
const A = parseAbi(["function description() view returns (string)", "function decimals() view returns (uint8)", "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"]);
const USDC = cfg.swap.usdc;
const post = async (body: any) => (await fetch(cfg.hyperliquid.info, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const fac = await c.readContract({ address: cfg.names[0].pool, abi: P, functionName: "factory" });
const spacings = (await c.readContract({ address: fac, abi: F, functionName: "tickSpacings" })).map(Number);
const [meta, ctx] = await post({ type: "metaAndAssetCtxs", dex: cfg.hyperliquid.dex });
const hl: Record<string, any> = {};
meta.universe.forEach((u: any, i: number) => { hl[u.name] = { delisted: !!u.isDelisted, mid: Number(ctx[i].midPx || 0), mark: Number(ctx[i].markPx), oracle: Number(ctx[i].oraclePx), vol: Number(ctx[i].dayNtlVlm), oi: Number(ctx[i].openInterest) * Number(ctx[i].markPx) }; });
const [tokens, feeds] = await Promise.all([listTokenizedStocks(cfg.coinbaseApi), listNavFeeds(cfg.coinbaseApi)]);
const rows: any[] = [];
const safe = async <T>(p: Promise<T>): Promise<T | null> => { try { return await p; } catch { return null; } };
for (const t of tokens) {
  const r: any = { symbol: t.symbol, name: t.name, token: t.contract_address, multiplier: t.multiplier, apiDecimals: t.decimals, apiNav: t.nav_price ?? null, apiNavAt: t.nav_price_updated_at ?? null, paused: t.paused_features ?? [] };
  r.underlying = t.symbol.endsWith("c") ? t.symbol.slice(0, -1) : null;
  const [sym, dec, nm] = await Promise.all([safe(c.readContract({ address: t.contract_address, abi: E, functionName: "symbol" })), safe(c.readContract({ address: t.contract_address, abi: E, functionName: "decimals" })), safe(c.readContract({ address: t.contract_address, abi: E, functionName: "name" }))]);
  r.onchain = { symbol: sym, decimals: dec !== null ? Number(dec) : null, name: nm };
  const feed = feeds[t.contract_address.toLowerCase()] ?? null;
  r.feed = feed;
  if (feed) {
    const [desc, fd, lr] = await Promise.all([safe(c.readContract({ address: feed, abi: A, functionName: "description" })), safe(c.readContract({ address: feed, abi: A, functionName: "decimals" })), safe(c.readContract({ address: feed, abi: A, functionName: "latestRoundData" }))]);
    r.feedOnchain = { description: desc, answer: lr && fd !== null ? Number(lr[1]) / 10 ** Number(fd) : null, updatedAt: lr ? Number(lr[3]) : null };
  }
  const coin = r.underlying ? `${cfg.hyperliquid.dex}:${r.underlying}` : null;
  r.hlCoin = coin && hl[coin] ? coin : null;
  if (r.hlCoin) {
    const h = hl[r.hlCoin]; r.hl = { ...h };
    const book: any = await safe(post({ type: "l2Book", coin: r.hlCoin }));
    const bid = Number(book?.levels?.[0]?.[0]?.px ?? 0), ask = Number(book?.levels?.[1]?.[0]?.px ?? 0);
    r.hl.spreadBps = bid && ask ? ((ask - bid) / ((ask + bid) / 2)) * 1e4 : null;
    const ref = r.feedOnchain?.answer ?? r.apiNav;
    const hlFair = (h.mid || h.mark) * t.multiplier;
    r.hlFair = hlFair; r.navRef = ref ?? null;
    r.navVsHlBps = ref ? ((ref - hlFair) / hlFair) * 1e4 : null;
  }
  r.pools = [];
  for (const s of spacings) {
    const pool = await safe(c.readContract({ address: fac, abi: F, functionName: "getPool", args: [t.contract_address, USDC, s] }));
    if (!pool || /^0x0+$/.test(pool)) continue;
    const [u, b, liq] = await Promise.all([safe(c.readContract({ address: USDC, abi: E, functionName: "balanceOf", args: [pool] })), safe(c.readContract({ address: t.contract_address, abi: E, functionName: "balanceOf", args: [pool] })), safe(c.readContract({ address: pool, abi: P, functionName: "liquidity" }))]);
    const px = r.hlFair ? r.hlFair : (r.navRef ?? 0);
    r.pools.push({ pool, tickSpacing: s, usdc: u !== null ? Number(u) / 1e6 : null, stockUsd: b !== null && r.onchain.decimals !== null ? (Number(b) / 10 ** r.onchain.decimals) * px : null, liquidity: liq !== null ? liq.toString() : null });
  }
  rows.push(r);
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), factory: fac, spacings, rows }, null, 1));
  console.log(t.symbol, r.hlCoin ?? "-", r.pools.length);
}
console.log("done", rows.length);
