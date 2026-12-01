/**
 * Fair Swap: quotes and UNSIGNED calldata for a user's own wallet to swap USDC <-> tokenized stock
 * on the Aerodrome Slipstream SwapRouter (the router whose factory() is the pools' CLFactory).
 * The server never signs, holds keys or custody, and takes no fee. Every tx it prepares carries the
 * ERC-8021 Builder Code suffix (docs.base.org/specifications/builder-codes); with no BUILDER_CODE set,
 * building is refused, so no swap can go out unattributed.
 */
import { encodeFunctionData, parseAbi, type PublicClient } from "viem";
import type { Config } from "../config.js";
import { dataSuffix } from "../attribution/builderCode.js";

export const ROUTER_ABI = parseAbi([
  "function factory() view returns (address)",
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; int24 tickSpacing; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
]);
export const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingleV3(address pool, address tokenIn, uint256 amountIn, uint160 sqrtPriceLimitX96) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed)",
]);
export const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
]);

export type Side = "buy" | "sell"; // buy = USDC -> token, sell = token -> USDC
export interface SwapName { symbol: string; pool: `0x${string}`; token: `0x${string}`; tickSpacing: number; tokenDecimals: number; paused?: boolean }

export function legs(cfg: Config, n: SwapName, side: Side) {
  const usdc = cfg.swap.usdc;
  return side === "buy"
    ? { tokenIn: usdc, tokenOut: n.token, decIn: 6, decOut: n.tokenDecimals }
    : { tokenIn: n.token, tokenOut: usdc, decIn: n.tokenDecimals, decOut: 6 };
}

export function toRaw(amount: string | number, dec: number): bigint {
  const s = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("amount must be a positive decimal number");
  const [i, f = ""] = s.split(".");
  return BigInt(i) * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0");
}
export const fromRaw = (x: bigint, dec: number) => Number(x) / 10 ** dec;

/** Exact simulation of the swap against live pool liquidity (walks every initialized tick it crosses), via eth_call on the MetaQuoter. */
const SLOT0_ABI = parseAbi(["function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, bool)"]);
/** USDC per token from sqrtPriceX96 (USDC = token0, 6 dp; stock = token1). */
export function midFromSqrt(sqrtX96: bigint, tokenDecimals: number) { const p = (Number(sqrtX96) / 2 ** 96) ** 2; return 1 / (p * 10 ** (6 - tokenDecimals)); }
export async function quote(client: PublicClient, cfg: Config, n: SwapName, side: Side, amountInRaw: bigint) {
  const { tokenIn, decIn, decOut } = legs(cfg, n, side);
  const [{ result }, slot0] = await Promise.all([
    client.simulateContract({ address: cfg.swap.metaQuoter, abi: QUOTER_ABI, functionName: "quoteExactInputSingleV3", args: [n.pool, tokenIn, amountInRaw, 0n] }),
    client.readContract({ address: n.pool, abi: SLOT0_ABI, functionName: "slot0" }),
  ]);
  const [amountOut, sqrtAfter, ticksCrossed] = result as readonly [bigint, bigint, number];
  const inH = fromRaw(amountInRaw, decIn), outH = fromRaw(amountOut, decOut);
  const avgPx = side === "buy" ? inH / outH : outH / inH; // USDC per token
  const midBefore = midFromSqrt(slot0[0], n.tokenDecimals), midAfter = midFromSqrt(sqrtAfter, n.tokenDecimals);
  return { midBefore, midAfter, amountIn: amountInRaw.toString(), amountOut: amountOut.toString(), amountInHuman: inH, amountOutHuman: outH, avgPx, sqrtPriceX96After: sqrtAfter.toString(), ticksCrossed: Number(ticksCrossed) };
}

export function minOut(amountOut: bigint, slippageBps: number): bigint {
  return (amountOut * BigInt(10_000 - Math.round(slippageBps))) / 10_000n;
}

/** Append the ERC-8021 suffix to calldata exactly as the Base docs' EOA example does: data + suffix.slice(2). */
export function withSuffix(data: `0x${string}`, suffix: `0x${string}`): `0x${string}` {
  return (data + suffix.slice(2)) as `0x${string}`;
}

export interface BuildArgs { owner: `0x${string}`; side: Side; amountInRaw: bigint; amountOutMinRaw: bigint; deadline: number; needsApproval: boolean }
/** Explicit gas limits: the Slipstream DynamicSwapFeeHook/CLPoolTape afterSwap reverts "IG" (insufficient gas) under a
 * tight eth_estimateGas result, so wallets must not rely on estimation for the swap. Unused gas is not charged. */
export const GAS = { approve: 120_000n, swap: 750_000n };
export interface PreparedTx { kind: "approve" | "swap"; to: `0x${string}`; data: `0x${string}`; dataNoSuffix: `0x${string}`; value: "0x0"; gas: `0x${string}`; description: string }

/** Unsigned txs for the user's wallet. Throws if no Builder Code is configured (swaps disabled). */
export function buildSwapTxs(cfg: Config, n: SwapName, a: BuildArgs, suffix: `0x${string}` | null = dataSuffix()): PreparedTx[] {
  if (!suffix) throw new Error("swaps disabled: BUILDER_CODE not configured");
  if (n.paused) throw new Error(`${n.symbol} is paused by the issuer`);
  if (a.amountOutMinRaw <= 0n) throw new Error("amountOutMinimum must be > 0 (slippage protection)");
  const { tokenIn, tokenOut } = legs(cfg, n, a.side);
  const txs: PreparedTx[] = [];
  if (a.needsApproval) {
    const d = encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [cfg.swap.router, a.amountInRaw] });
    txs.push({ kind: "approve", to: tokenIn, data: withSuffix(d, suffix), dataNoSuffix: d, value: "0x0", gas: `0x${GAS.approve.toString(16)}`, description: `Approve exactly this amount of ${a.side === "buy" ? "USDC" : n.symbol} for the Aerodrome Slipstream router` });
  }
  const d = encodeFunctionData({
    abi: ROUTER_ABI, functionName: "exactInputSingle",
    args: [{ tokenIn, tokenOut, tickSpacing: n.tickSpacing, recipient: a.owner, deadline: BigInt(a.deadline), amountIn: a.amountInRaw, amountOutMinimum: a.amountOutMinRaw, sqrtPriceLimitX96: 0n }],
  });
  txs.push({ kind: "swap", to: cfg.swap.router, data: withSuffix(d, suffix), dataNoSuffix: d, value: "0x0", gas: `0x${GAS.swap.toString(16)}`, description: `Swap via Aerodrome Slipstream router; output goes straight to your wallet; reverts if you'd receive less than the minimum` });
  return txs;
}

export async function allowanceAndBalance(client: PublicClient, cfg: Config, token: `0x${string}`, owner: `0x${string}`) {
  const [allowance, balance] = await Promise.all([
    client.readContract({ address: token, abi: ERC20_ABI, functionName: "allowance", args: [owner, cfg.swap.router] }) as Promise<bigint>,
    client.readContract({ address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] }) as Promise<bigint>,
  ]);
  return { allowance, balance };
}
