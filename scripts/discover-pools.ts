/**
 * `npm run discover:pools`: find every Coinbase tokenized stock (xxxc, Coinbase API) that has BOTH a live Hyperliquid HIP-3
 * perp on the xyz dex AND a USDC pool on Aerodrome Slipstream (CLFactory.getPool over every tick spacing), then print
 * two-sided pool depth (USDC balance and stock balance x HIP-3 price) so only pools with real liquidity go into config.
 * Read-only. Selection used for config/config.json (1 Dec 2026): both sides >= $50k, HIP-3 24h volume >= $1M.
 */
import { parseAbi } from "viem";
import { loadConfig } from "../src/config.js";
import { makeClient } from "../src/data/aerodrome.js";
import { listTokenizedStocks } from "../src/data/coinbase.js";

const cfg = loadConfig(); const c = makeClient(cfg.rpcUrls);
const P = parseAbi(["function factory() view returns (address)", "function liquidity() view returns (uint128)"]);
const F = parseAbi(["function getPool(address,address,int24) view returns (address)", "function tickSpacings() view returns (int24[])"]);
const E = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"]);
const USDC = cfg.swap.usdc; const MIN = Number(process.env.MIN_SIDE_USD ?? 50_000), MINVOL = Number(process.env.MIN_HL_VOL ?? 1e6);
const fac = await c.readContract({ address: cfg.names[0].pool, abi: P, functionName: "factory" });
const spacings = (await c.readContract({ address: fac, abi: F, functionName: "tickSpacings" })).map(Number);
const [meta, ctx] = await (await fetch(cfg.hyperliquid.info, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs", dex: cfg.hyperliquid.dex }) })).json();
const hl: Record<string, { px: number; vol: number }> = {};
meta.universe.forEach((u: any, i: number) => { if (!u.isDelisted) hl[u.name] = { px: Number(ctx[i].midPx || ctx[i].markPx), vol: Number(ctx[i].dayNtlVlm) }; });
const stocks = (await listTokenizedStocks(cfg.coinbaseApi)).filter((t) => t.symbol.endsWith("c") && hl[`${cfg.hyperliquid.dex}:${t.symbol.slice(0, -1)}`]);
console.log(`factory ${fac}, tick spacings ${spacings.join(",")}; ${stocks.length} Coinbase stocks with a HIP-3 perp`);
for (const t of stocks) {
  const coin = `${cfg.hyperliquid.dex}:${t.symbol.slice(0, -1)}`;
  for (const s of spacings) {
    const pool = await c.readContract({ address: fac, abi: F, functionName: "getPool", args: [t.contract_address, USDC, s] });
    if (/^0x0+$/.test(pool)) continue;
    const [u, b, d, sym, liq] = await Promise.all([c.readContract({ address: USDC, abi: E, functionName: "balanceOf", args: [pool] }), c.readContract({ address: t.contract_address, abi: E, functionName: "balanceOf", args: [pool] }), c.readContract({ address: t.contract_address, abi: E, functionName: "decimals" }), c.readContract({ address: t.contract_address, abi: E, functionName: "symbol" }), c.readContract({ address: pool, abi: P, functionName: "liquidity" })]);
    const usdc = Number(u) / 1e6, stockUsd = (Number(b) / 10 ** Number(d)) * hl[coin].px * t.multiplier;
    const keep = usdc >= MIN && stockUsd >= MIN && hl[coin].vol >= MINVOL && liq > 0n && sym === t.symbol;
    console.log(JSON.stringify({ keep, symbol: t.symbol, onchainSymbol: sym, token: t.contract_address, pool, tickSpacing: s, usdc: Math.round(usdc), stockUsd: Math.round(stockUsd), hlCoin: coin, hlVol24h: Math.round(hl[coin].vol) }));
  }
}
