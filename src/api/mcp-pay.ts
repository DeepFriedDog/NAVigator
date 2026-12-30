/**
 * MCP freemium: handshake stays free and unmetered; basic single-ticker reads are a per-IP daily free quota;
 * batch guard, exit curve and Ed25519-signed verdicts convert the caller to the matching paid x402 HTTP route.
 */
import { paymentInfo, requirements, USDC, X402_ROUTE_AMOUNT, type X402Cfg } from "./x402.js";

/** JSON-RPC methods that directories (Glama, mcpbeat, …) use for liveness / discovery. Never rate-limited. */
export const MCP_HANDSHAKE = new Set([
  "initialize", "notifications/initialized", "ping", "tools/list", "resources/list", "prompts/list",
]);

/** Single-ticker (or listing) read-only tools that stay free until the daily cap. */
export const MCP_FREE_TOOLS = new Set([
  "get_fair_value", "get_gap", "get_swap_link", "get_net_quote", "check_swap",
  "get_trade_checks", "get_market_session", "get_after_hours", "list_stocks",
]);

/** Always free and unmetered: proofs keep `tx` and are meant to be shared, so they never convert to a paid twin. Post-swap verdict is a small free lookup. */
export const MCP_UNMETERED_TOOLS = new Set(["get_proof", "check_executed_swap"]);

export type McpProKind = "batch_guard" | "exit_curve" | "signed_verdict";

export function mcpFreePerDay(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.MCP_FREE_PER_DAY);
  if (Number.isFinite(n) && n >= 0) return Math.min(10_000, Math.floor(n));
  return 30;
}

export function mcpProKind(name: string, args: any): McpProKind | null {
  if (name === "check_swaps") return "batch_guard";
  if (name === "get_exit_curve") return "exit_curve";
  if (name === "check_swap" && isSigned(args?.signed)) return "signed_verdict";
  return null;
}

function isSigned(v: unknown): boolean {
  return v === true || v === 1 || /^(1|true|yes)$/i.test(String(v ?? ""));
}

export interface McpPaywall {
  cfg: X402Cfg;
  origin: string;
  /** True when this IP has already used its free daily quota (peek, not increment). */
  overFree: boolean;
  /** Consume one free-tier call. Invoked only when a free tool actually runs. */
  takeFree?: () => void;
  /** Already-consumed count, for the conversion payload. */
  used?: number;
  limit?: number;
  /** Distribution test: every MCP tool runs (rate-limited); no conversion to paid HTTP. */
  freeMode?: boolean;
}

export interface McpPaidHint {
  paymentRequired: true;
  reason: "pro_capability" | "free_quota_exceeded";
  capability: McpProKind | "free_tier";
  tool: string;
  message: string;
  freeTier: { used: number; limit: number; remaining: number; window: "utc-day"; note: string };
  x402: {
    version: 2;
    scheme: "exact";
    method: "GET";
    path: string;
    url: string;
    priceUsd: number;
    priceAtomic: string;
    network: string;
    asset: string | null;
    payTo: string | null;
    accepts: ReturnType<typeof requirements>[] | [];
    header: "PAYMENT-SIGNATURE";
    spec: string;
    hint: string;
    payments: ReturnType<typeof paymentInfo>;
  };
}

function q(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === "") continue;
    if (Array.isArray(v)) { if (!v.length) continue; sp.set(k, v.map(String).join(",")); }
    else sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function tokenOf(args: any): string {
  const t = args?.token ?? args?.symbol;
  return typeof t === "string" && t.trim() ? t.trim() : "NVDAc";
}
function sizeOf(args: any): unknown {
  return args?.sizeUsd ?? args?.size ?? args?.amountUsd ?? args?.amount;
}

/** Paid HTTP twin for a gated MCP tool (or the free-tier overflow of a basic tool). */
export function mcpPaidTarget(name: string, args: any, cfg: X402Cfg): { path: string; query: string; amount: string; capability: McpProKind | "free_tier" } {
  const pro = mcpProKind(name, args);
  if (pro === "batch_guard") {
    const tokens = Array.isArray(args?.tokens) ? args.tokens : (typeof args?.tokens === "string" ? args.tokens.split(",") : ["NVDAc"]);
    return { path: "/api/x402/guard/batch", query: q({ tokens, side: args?.side, sizeUsd: args?.sizeUsd, okBps: args?.okBps, warnBps: args?.warnBps, signed: isSigned(args?.signed) ? "1" : undefined }), amount: X402_ROUTE_AMOUNT.guardBatch, capability: pro };
  }
  if (pro === "exit_curve") {
    return { path: "/api/x402/guard/exit-curve", query: q({ token: tokenOf(args), side: args?.side ?? "sell", okBps: args?.okBps, warnBps: args?.warnBps }), amount: X402_ROUTE_AMOUNT.exitCurve, capability: pro };
  }
  if (pro === "signed_verdict") {
    return { path: "/api/x402/guard", query: q({ token: tokenOf(args), side: args?.side, sizeUsd: sizeOf(args), expectedPrice: args?.expectedPrice, maxSlippageBps: args?.maxSlippageBps, okBps: args?.okBps, warnBps: args?.warnBps, signed: "1" }), amount: X402_ROUTE_AMOUNT.guard, capability: pro };
  }
  if (name === "check_swap") {
    return { path: "/api/x402/guard", query: q({ token: tokenOf(args), side: args?.side, sizeUsd: sizeOf(args), expectedPrice: args?.expectedPrice, maxSlippageBps: args?.maxSlippageBps, okBps: args?.okBps, warnBps: args?.warnBps }), amount: X402_ROUTE_AMOUNT.guard, capability: "free_tier" };
  }
  if (name === "get_net_quote") {
    return { path: `/api/x402/check/${encodeURIComponent(tokenOf(args))}`, query: q({ side: args?.side ?? "buy", amount: args?.amount ?? 1000 }), amount: X402_ROUTE_AMOUNT.check, capability: "free_tier" };
  }
  if (name === "get_after_hours" || name === "get_market_session") {
    return { path: "/api/x402/afterhours", query: q({ days: args?.days ?? 7 }), amount: X402_ROUTE_AMOUNT.afterhours, capability: "free_tier" };
  }
  if (name === "get_gap" && !args?.symbol) {
    return { path: "/api/x402/fair", query: "", amount: cfg.amount, capability: "free_tier" };
  }
  if (name === "list_stocks") {
    return { path: "/api/x402/fair", query: "", amount: cfg.amount, capability: "free_tier" };
  }
  return { path: `/api/x402/fair/${encodeURIComponent(tokenOf(args))}`, query: "", amount: cfg.amount, capability: "free_tier" };
}

const MSG: Record<McpProKind | "free_tier", string> = {
  batch_guard: "check_swaps (batch swap guard) is a paid x402 capability. Call the HTTP endpoint below with PAYMENT-SIGNATURE.",
  exit_curve: "get_exit_curve (cost vs size at $100–$50k) is a paid x402 capability. Call the HTTP endpoint below with PAYMENT-SIGNATURE.",
  signed_verdict: "Ed25519-signed guard verdicts are a paid x402 capability. Call the HTTP endpoint below with signed=1 and PAYMENT-SIGNATURE.",
  free_tier: "This IP has used its free daily MCP quota for basic single-ticker checks. Call the matching paid HTTP endpoint below with PAYMENT-SIGNATURE, or wait until 00:00 UTC.",
};

export function mcpPaidConversion(name: string, args: any, wall: McpPaywall, reason: "pro_capability" | "free_quota_exceeded"): McpPaidHint {
  const t = mcpPaidTarget(name, args, wall.cfg);
  const origin = wall.origin.replace(/\/$/, "");
  const url = origin + t.path + t.query;
  const asset = USDC[wall.cfg.network]?.asset ?? null;
  const accepts = wall.cfg.payTo ? [requirements(wall.cfg, t.amount)!] : [];
  const used = wall.used ?? (reason === "free_quota_exceeded" ? (wall.limit ?? mcpFreePerDay()) : 0);
  const limit = wall.limit ?? mcpFreePerDay();
  return {
    paymentRequired: true,
    reason,
    capability: t.capability,
    tool: name,
    message: MSG[t.capability],
    freeTier: {
      used, limit, remaining: Math.max(0, limit - used), window: "utc-day",
      note: "MCP handshake (initialize, ping, tools/list, resources/list, prompts/list) and get_proof are unlimited and never counted.",
    },
    x402: {
      version: 2,
      scheme: "exact",
      method: "GET",
      path: t.path,
      url,
      priceUsd: Number(t.amount) / 1e6,
      priceAtomic: t.amount,
      network: wall.cfg.network,
      asset,
      payTo: wall.cfg.payTo,
      accepts,
      header: "PAYMENT-SIGNATURE",
      spec: "https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md",
      hint: "MCP does not accept payment headers. GET this url over HTTP with x402 v2 PAYMENT-SIGNATURE (exact scheme, USDC on Base).",
      payments: paymentInfo(wall.cfg),
    },
  };
}

/** If this tools/call is gated, return the conversion payload; otherwise consume one free slot when it is a free tool. */
export function mcpPaywallPayload(name: string, args: any, wall: McpPaywall | undefined): McpPaidHint | null {
  if (!wall) return null;
  if (MCP_UNMETERED_TOOLS.has(name)) return null;
  if (wall.freeMode) return null;
  const pro = mcpProKind(name, args);
  if (pro) return mcpPaidConversion(name, args, wall, "pro_capability");
  if (MCP_FREE_TOOLS.has(name) && wall.overFree) return mcpPaidConversion(name, args, wall, "free_quota_exceeded");
  if (MCP_FREE_TOOLS.has(name)) wall.takeFree?.();
  return null;
}
