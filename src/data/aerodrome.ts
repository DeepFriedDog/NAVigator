/**
 * Aerodrome Slipstream (concentrated liquidity) pool reader over a public Base RPC.
 * Reads slot0 / liquidity / fee / tickSpacing / tokens, the tick bitmap around the current tick,
 * liquidityNet for initialized ticks, Chainlink NAV feeds, and Swap logs (for fee/volume accounting).
 */
import { createPublicClient, fallback, http, parseAbi, parseAbiItem, encodeFunctionData, decodeAbiParameters, type PublicClient } from "viem";
import { base } from "viem/chains";
import type { PoolMeta, TickLiq } from "../engine/clmath.js";

const POOL_ABI = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function liquidity() view returns (uint128)",
  "function factory() view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)",
  "function tickBitmap(int16) view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet)",
]);
const FACTORY_ABI = parseAbi(["function getUnstakedFee(address) view returns (uint24)"]);
const ERC20_ABI = parseAbi(["function decimals() view returns (uint8)"]);
const FEED_ABI = parseAbi(["function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"]);
const MC3_ABI = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
export const SWAP_EVENT = parseAbiItem("event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)");

export interface PoolState { pool: string; block: number; sqrtPriceX96: bigint; tick: number; liquidity: bigint; feePips: number; ticks: TickLiq[] }
export interface SwapLog { pool: string; block: number; tx: string; logIndex: number; amount0: string; amount1: string; sqrtPriceX96: string; liquidity: string; tick: number }

export function makeClient(rpcUrls: string[]): PublicClient {
  return createPublicClient({ chain: base, transport: fallback(rpcUrls.map((u) => http(u, { timeout: 20_000, retryCount: 1 }))), batch: { multicall: true } }) as PublicClient;
}

type Call = { target: `0x${string}`; allowFailure: boolean; callData: `0x${string}` };
async function aggregate(client: PublicClient, mc3: `0x${string}`, calls: Call[], blockNumber?: bigint) {
  const res = await client.readContract({ address: mc3, abi: MC3_ABI, functionName: "aggregate3", args: [calls], blockNumber });
  return res as readonly { success: boolean; returnData: `0x${string}` }[];
}

export async function poolMeta(client: PublicClient, pool: `0x${string}`, stockToken: string): Promise<PoolMeta> {
  const [t0, t1, fee, ts] = await Promise.all([
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "token0" }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "token1" }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "fee" }),
    client.readContract({ address: pool, abi: POOL_ABI, functionName: "tickSpacing" }),
  ]);
  const [d0, d1] = await Promise.all([
    client.readContract({ address: t0, abi: ERC20_ABI, functionName: "decimals" }),
    client.readContract({ address: t1, abi: ERC20_ABI, functionName: "decimals" }),
  ]);
  const stockIsToken1 = t1.toLowerCase() === stockToken.toLowerCase();
  if (!stockIsToken1 && t0.toLowerCase() !== stockToken.toLowerCase()) throw new Error(`pool ${pool} does not contain ${stockToken}`);
  const factory = await client.readContract({ address: pool, abi: POOL_ABI, functionName: "factory" });
  const unstaked = await client.readContract({ address: factory, abi: FACTORY_ABI, functionName: "getUnstakedFee", args: [pool] }).catch(() => null);
  return { token0: t0, token1: t1, dec0: Number(d0), dec1: Number(d1), stockIsToken1, feePips: Number(fee), tickSpacing: Number(ts), factory, unstakedFeePips: unstaked === null ? undefined : Number(unstaked) };
}

/** Pool state + initialized ticks within +-wordsEachSide bitmap words (each word = 256*tickSpacing ticks). One block-consistent snapshot. */
export async function poolState(client: PublicClient, mc3: `0x${string}`, pool: `0x${string}`, meta: PoolMeta, wordsEachSide: number, blockNumber: bigint): Promise<PoolState> {
  const enc = (functionName: any, args?: any[]) => encodeFunctionData({ abi: POOL_ABI, functionName, args } as any);
  const head = await aggregate(client, mc3, [
    { target: pool, allowFailure: false, callData: enc("slot0") },
    { target: pool, allowFailure: false, callData: enc("liquidity") },
    { target: pool, allowFailure: false, callData: enc("fee") },
  ], blockNumber);
  // Aerodrome dynamic fee: re-read every snapshot (it moves minute to minute)
  const [feeNow] = decodeAbiParameters([{ type: "uint24" }], head[2].returnData) as [number];
  const [sqrtPriceX96, tick] = decodeAbiParameters([{ type: "uint160" }, { type: "int24" }], head[0].returnData) as [bigint, number];
  const [liquidity] = decodeAbiParameters([{ type: "uint128" }], head[1].returnData) as [bigint];
  const compressed = Math.floor(tick / meta.tickSpacing);
  const word = compressed >> 8;
  const words: number[] = [];
  for (let w = word - wordsEachSide; w <= word + wordsEachSide; w++) words.push(w);
  const bm = await aggregate(client, mc3, words.map((w) => ({ target: pool, allowFailure: true, callData: enc("tickBitmap", [w]) })), blockNumber);
  const initTicks: number[] = [];
  bm.forEach((r, i) => {
    if (!r.success) return;
    let bits = BigInt(r.returnData);
    for (let b = 0; bits > 0n; b++, bits >>= 1n) if (bits & 1n) initTicks.push(((words[i] << 8) + b) * meta.tickSpacing);
  });
  const tr = initTicks.length
    ? await aggregate(client, mc3, initTicks.map((t) => ({ target: pool, allowFailure: true, callData: enc("ticks", [t]) })), blockNumber)
    : [];
  const ticks: TickLiq[] = [];
  tr.forEach((r, i) => {
    if (!r.success || r.returnData.length < 2 + 128) return;
    // first two words of ticks(): liquidityGross (uint128), liquidityNet (int128) -- same in Uniswap v3 and Slipstream layouts
    const [, net] = decodeAbiParameters([{ type: "uint128" }, { type: "int128" }], ("0x" + r.returnData.slice(2, 2 + 128)) as `0x${string}`) as [bigint, bigint];
    ticks.push({ tick: initTicks[i], liquidityNet: Number(net) });
  });
  return { pool, block: Number(blockNumber), sqrtPriceX96, tick: Number(tick), liquidity, feePips: Number(feeNow), ticks };
}

export async function readFeeds(client: PublicClient, mc3: `0x${string}`, feeds: `0x${string}`[], blockNumber: bigint) {
  if (!feeds.length) return [];
  const r = await aggregate(client, mc3, feeds.map((f) => ({ target: f, allowFailure: true, callData: encodeFunctionData({ abi: FEED_ABI, functionName: "latestRoundData" }) })), blockNumber);
  return r.map((x, i) => {
    if (!x.success) return { feed: feeds[i], answer: null as number | null, updatedAt: null as number | null };
    const d = decodeAbiParameters([{ type: "uint80" }, { type: "int256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint80" }], x.returnData);
    return { feed: feeds[i], answer: Number(d[1]) / 1e8, updatedAt: Number(d[3]) };
  });
}

/** Public Base RPCs cap eth_getLogs at 10 addresses per call (publicnode): query pools in groups of 10. */
export const LOG_ADDR_MAX = 10;
export function addrGroups<T>(xs: T[], n = LOG_ADDR_MAX): T[][] { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; }

export async function swapLogs(client: PublicClient, pools: `0x${string}`[], fromBlock: bigint, toBlock: bigint, chunk = 5000): Promise<SwapLog[]> {
  if (toBlock < fromBlock) return [];
  const logs = [];
  for (let a = fromBlock; a <= toBlock; a += BigInt(chunk)) {
    const b = a + BigInt(chunk) - 1n < toBlock ? a + BigInt(chunk) - 1n : toBlock;
    for (const g of addrGroups(pools)) logs.push(...(await client.getLogs({ address: g, event: SWAP_EVENT, fromBlock: a, toBlock: b })));
  }
  return logs.map((l) => ({
    pool: l.address, block: Number(l.blockNumber), tx: l.transactionHash!, logIndex: Number(l.logIndex),
    amount0: String(l.args.amount0), amount1: String(l.args.amount1), sqrtPriceX96: String(l.args.sqrtPriceX96),
    liquidity: String(l.args.liquidity), tick: Number(l.args.tick),
  }));
}
