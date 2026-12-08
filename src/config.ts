import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(ROOT, "data");
/** Writable state that should survive redeploys (Railway volume mount via PERSIST_DIR); defaults to data/. */
export const PERSIST_DIR = process.env.PERSIST_DIR || DATA_DIR;

/** Minimal .env loader (no dependency, never prints values). */
function loadDotEnv() {
  const p = path.join(ROOT, ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadDotEnv();

/** lp = part of the LP strategy / paper sim (the original three); every name is quoted by Fair Swap, the fair-value API and alerts. token = Coinbase contract (checked against the Coinbase list and the pool at startup). */
export interface NameCfg { symbol: string; pool: `0x${string}`; hlCoin: string; token?: `0x${string}`; lp?: boolean }
/** Covered without a usable Aerodrome pool: fair value only (no pool price, quote or swap). token is checked against the Coinbase list. */
export interface FairOnlyCfg { symbol: string; token: `0x${string}`; hlCoin: string }
export const lpNames = (cfg: Config) => cfg.names.filter((n) => n.lp !== false);
export interface Config {
  chainId: number;
  rpcUrls: string[];
  multicall3: `0x${string}`;
  slipstreamNfpm: `0x${string}`;
  exec: { dryRun: boolean; slippageBps: number; deadlineSec: number; placeholderRecipient: `0x${string}` };
  coinbaseApi: string;
  hyperliquid: { info: string; dex: string };
  names: NameCfg[];
  fairOnly?: FairOnlyCfg[];
  recorder: { pollSeconds: number; coinbaseRefreshSeconds: number; volRefreshSeconds: number; maxLogBlockRange: number; logChunkBlocks: number; blockTimeSec: number; execSizesUsd: number[]; tickWordsEachSide: number };
  fairValue: { navMaxAgeSecMarketHours: number; navDeviationBandBps: number; unitMismatchBps: number; hlMaxBookSpreadBps: number; useHlOracleInMarketHours: boolean;
    /** Optional override (default 3000). Used only when the market is closed (keldrin expected_closed). */
    closedHoursUnitMismatchBps?: number;
    /** Optional override (default 200). Closed-hours fair is served only if HL mid and the pool agree within this. */
    hlPoolAgreeBps?: number };
  quoting: { capitalUsd: number; horizonHours: number; widthSigmas: number; minHalfWidthBps: number; maxHalfWidthBps: number; skewBpsAtFullInventory: number; recenterBps: number; gapSignalExtraBps: number };
  hedge: { minHedgeUsd: number; deltaBandUsd: number; hlTakerFeeFrac: number; hlMakerFeeFrac: number };
  sim: { capitalUsd: number; gasUsdPerTx: number; txPerRebalance: number; rebalanceSwapSlippageBps: number; unstakedFeeHaircut: number; minRecenterIntervalSec: number; hedge: boolean; costStressMultiplier: number; bootstrapBlockHours: number; bootstrapIters: number };
  geo: { blockedCountries: string[]; countryHeaders: string[] };
  usMarketHolidays: string[];
  swap: { router: `0x${string}`; metaQuoter: `0x${string}`; usdc: `0x${string}`; defaultSlippageBps: number; maxSlippageBps: number; deadlineSec: number; maxUsd: number; quoteCacheMs: number };
  stats: { startBlock: number; chunkBlocks: number; pollSeconds: number; maxTxsShown: number };
  history: { everySec: number; maxPoints: number };
}

/**
 * Strategy parameters (quoting / hedge / sim) live OUTSIDE git: SM_STRATEGY, else config/strategy.local.json (gitignored),
 * else the neutral placeholders in config/strategy.example.json. Values are never logged.
 */
export function strategySource(): { file: string; kind: "env" | "local" | "example" } {
  if (process.env.SM_STRATEGY) return { file: path.resolve(ROOT, process.env.SM_STRATEGY), kind: "env" };
  const local = path.join(ROOT, "config", "strategy.local.json");
  return fs.existsSync(local) ? { file: local, kind: "local" } : { file: path.join(ROOT, "config", "strategy.example.json"), kind: "example" };
}
export function loadConfig(): Config {
  const p = process.env.SM_CONFIG || path.join(ROOT, "config", "config.json");
  const cfg = JSON.parse(fs.readFileSync(p, "utf8")) as Config;
  const strat = JSON.parse(fs.readFileSync(strategySource().file, "utf8"));
  for (const k of ["quoting", "hedge", "sim"] as const) if (strat[k]) (cfg as any)[k] = { ...((cfg as any)[k] ?? {}), ...strat[k] };
  for (const k of ["quoting", "hedge", "sim"] as const) if (!(cfg as any)[k]) throw new Error(`strategy config missing "${k}" (see config/strategy.example.json)`);
  if (strat.fairValue && typeof strat.fairValue === "object") {
    const over: Record<string, unknown> = {};
    for (const k of ["closedHoursUnitMismatchBps", "hlPoolAgreeBps", "unitMismatchBps", "navDeviationBandBps", "navMaxAgeSecMarketHours", "hlMaxBookSpreadBps"] as const) {
      const v = strat.fairValue[k]; if (typeof v === "number" && Number.isFinite(v)) over[k] = v;
    }
    if (typeof strat.fairValue.useHlOracleInMarketHours === "boolean") over.useHlOracleInMarketHours = strat.fairValue.useHlOracleInMarketHours;
    cfg.fairValue = { ...cfg.fairValue, ...over };
  }
  cfg.fairValue.closedHoursUnitMismatchBps ??= 3000;
  cfg.fairValue.hlPoolAgreeBps ??= 200;
  if (process.env.BASE_RPC_URL) cfg.rpcUrls = [process.env.BASE_RPC_URL, ...cfg.rpcUrls];
  return cfg;
}
