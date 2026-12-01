/**
 * DRY-RUN LP position manager: builds the exact Slipstream NonfungiblePositionManager.mint() call the agent WOULD send,
 * with the Base Builder Code (ERC-8021) suffix appended. Never signs, never sends, holds no key.
 * Recipient is a placeholder until phase 2 supplies a fresh wallet address.
 */
import { encodeFunctionData, parseAbi } from "viem";
import type { Config } from "../config.js";
import { amountsForLiquidity, liquidityForCapital } from "../engine/clmath.js";
import { builderCode, dataSuffix } from "../attribution/builderCode.js";

export const NFPM_ABI = parseAbi([
  "struct MintParams { address token0; address token1; int24 tickSpacing; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; uint160 sqrtPriceX96; }",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function factory() view returns (address)",
]);

const toRaw = (x: number, dec: number) => BigInt(Math.floor(x * 10 ** Math.min(dec, 8))) * 10n ** BigInt(Math.max(0, dec - 8));

export function buildMintPlan(cfg: Config, n: any, capitalUsd = cfg.quoting.capitalUsd, nowSec = Math.floor(Date.now() / 1000)) {
  const q = n.quote, m = n.poolMeta;
  if (!q || q.status !== "QUOTE" || !m?.token0) return { status: "PAUSE", reason: q?.reason ?? "no quote / pool meta" };
  const P = n.dexMid as number;
  const L = liquidityForCapital(capitalUsd, P, q.lowerPx, q.upperPx);
  const a = amountsForLiquidity(L, P, q.lowerPx, q.upperPx);
  const usdc = a.usdc, stock = a.stock;
  const [amt0, amt1] = m.stockIsToken1 ? [toRaw(usdc, m.dec0), toRaw(stock, m.dec1)] : [toRaw(stock, m.dec0), toRaw(usdc, m.dec1)];
  const slip = BigInt(10_000 - cfg.exec.slippageBps);
  const params = {
    token0: m.token0, token1: m.token1, tickSpacing: m.tickSpacing, tickLower: q.lowerTick, tickUpper: q.upperTick,
    amount0Desired: amt0, amount1Desired: amt1, amount0Min: (amt0 * slip) / 10_000n, amount1Min: (amt1 * slip) / 10_000n,
    recipient: cfg.exec.placeholderRecipient, deadline: BigInt(nowSec + cfg.exec.deadlineSec), sqrtPriceX96: 0n,
  };
  const data = encodeFunctionData({ abi: NFPM_ABI, functionName: "mint", args: [params as any] });
  const code = builderCode();
  const suffix = dataSuffix(code ?? "bc_example1")!;
  const calldata = (data + suffix.slice(2)) as `0x${string}`;
  return {
    status: "DRY_RUN", signed: false, sent: false, to: cfg.slipstreamNfpm, value: "0",
    builderCode: code ?? "bc_example1 (placeholder)", builderCodeConfigured: !!code, suffix,
    range: { lowerPx: q.lowerPx, upperPx: q.upperPx, lowerTick: q.lowerTick, upperTick: q.upperTick },
    deposit: { usdc: Math.round(usdc * 100) / 100, stock: Math.round(stock * 1e6) / 1e6, capitalUsd },
    hedge: n.hedgeExample ? { action: n.hedgeExample.action, perpShares: n.hedgeExample.tradeShares, coin: n.hlCoin } : null,
    calldataBytes: (calldata.length - 2) / 2, calldataPreview: calldata.slice(0, 74) + "…" + calldata.slice(-40),
    params: JSON.parse(JSON.stringify(params, (_k, v) => (typeof v === "bigint" ? v.toString() : v))),
  };
}
