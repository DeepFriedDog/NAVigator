/**
 * x402 v2 (https://github.com/x402-foundation/x402, specs/x402-specification-v2.md + transports-v2/http.md),
 * "exact" scheme, USDC (EIP-3009) on Base, implemented directly from the spec with no SDK dependency:
 *   402 + base64 PAYMENT-REQUIRED header  ->  client retries with base64 PAYMENT-SIGNATURE  ->  facilitator POST /verify
 *   -> resource runs -> facilitator POST /settle -> 200 + base64 PAYMENT-RESPONSE header.
 * The server never holds a key: the payer signs an EIP-3009 authorization to `payTo`, and the facilitator submits it.
 *
 * Config (env, all optional):
 *   X402_PAY_TO           treasury address that receives USDC. UNSET => payments off ("coming soon"): free, rate-limited tier only.
 *   X402_NETWORK          CAIP-2 network, default eip155:8453 (Base). Use eip155:84532 (Base Sepolia) for tests.
 *   X402_PRICE_ATOMIC     price per call in USDC atomic units (6 dp), default 1000 = $0.001.
 *   CDP_API_KEY_ID + CDP_API_KEY_SECRET  Coinbase CDP API key => the official CDP facilitator
 *                         (https://api.cdp.coinbase.com/platform/v2/x402, Base mainnet), with a fresh 120 s JWT per request (cdp-auth.ts).
 *   X402_FACILITATOR_URL  override; default is CDP when a CDP key is set, else https://x402.org/facilitator (testnet only).
 *   X402_FACILITATOR_HEADERS  JSON object of extra static headers for another facilitator. Never logged.
 *   X402_FREE_PER_MIN     free calls per IP per minute before payment is asked (default 10 when paid, 30 when payments are off).
 */
export const USDC: Record<string, { asset: `0x${string}`; name: string; version: string }> = {
  "eip155:8453": { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", name: "USD Coin", version: "2" },
  "eip155:84532": { asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", name: "USDC", version: "2" },
};
import { COVERAGE_TEXT } from "./coverage.js";
import { cdpJwt, cdpKey, type CdpKey } from "./cdp-auth.js";
export const CDP_FACILITATOR = "https://api.cdp.coinbase.com/platform/v2/x402";
export interface X402Cfg { payTo: `0x${string}` | null; pending?: string; network: string; amount: string; facilitator: string; headers: Record<string, string>; cdp: CdpKey | null; freePerMin: number; maxTimeoutSeconds: number }

export function x402Config(env: Record<string, string | undefined> = process.env): X402Cfg {
  const p = (env.X402_PAY_TO ?? "").trim();
  const payTo = /^0x[0-9a-fA-F]{40}$/.test(p) ? (p as `0x${string}`) : null;
  const network = USDC[env.X402_NETWORK ?? ""] ? env.X402_NETWORK! : "eip155:8453";
  let headers: Record<string, string> = {};
  try { headers = env.X402_FACILITATOR_HEADERS ? JSON.parse(env.X402_FACILITATOR_HEADERS) : {}; } catch { headers = {}; }
  const amount = /^\d+$/.test(env.X402_PRICE_ATOMIC ?? "") ? env.X402_PRICE_ATOMIC! : "1000";
  const cdp = cdpKey(env.CDP_API_KEY_ID?.trim(), env.CDP_API_KEY_SECRET);
  const facilitator = (env.X402_FACILITATOR_URL || (cdp ? CDP_FACILITATOR : "https://x402.org/facilitator")).replace(/\/$/, "");
  // safety: the default x402.org facilitator is testnet-only, so on Base mainnet payments stay off until a CDP key
  // (or an explicit facilitator URL) is configured, instead of advertising a 402 nobody could settle
  if (payTo && network === "eip155:8453" && !cdp && !env.X402_FACILITATOR_URL) {
    const pending = env.CDP_API_KEY_ID || env.CDP_API_KEY_SECRET ? "CDP API key is incomplete or not in a supported format" : "waiting for facilitator credentials (CDP API key)";
    return { payTo: null, pending, network, amount, facilitator, headers, cdp, freePerMin: Number(env.X402_FREE_PER_MIN || 30), maxTimeoutSeconds: 60 };
  }
  return { payTo, network, amount, facilitator, headers, cdp, freePerMin: Number(env.X402_FREE_PER_MIN || (payTo ? 10 : 30)), maxTimeoutSeconds: 60 };
}

export function requirements(c: X402Cfg, amount?: string) {
  if (!c.payTo) return null;
  const u = USDC[c.network];
  return { scheme: "exact", network: c.network, amount: amount ?? c.amount, asset: u.asset, payTo: c.payTo, maxTimeoutSeconds: c.maxTimeoutSeconds, extra: { name: u.name, version: u.version } };
}
/** Prices (USDC atomic, 6 decimals) for paid shovel routes. Fair keeps the server default (X402_PRICE_ATOMIC / 1000 = $0.001). */
export const X402_ROUTE_AMOUNT = { check: "5000", snapshot: "10000", afterhours: "5000", guard: "2000", guardBatch: "10000", exitCurve: "5000" } as const;

export type PaidKind = "fair-list" | "fair-symbol" | "check" | "snapshot" | "afterhours" | "guard" | "guard-batch" | "exit-curve";
export interface PaidRoute { kind: PaidKind; amount: string; symbol?: string }

function pathnameOf(resourceUrl: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(resourceUrl) ? new URL(resourceUrl).pathname : resourceUrl;
}

/** Which paid route a resource URL maps to, if any, and the amount that 402 must advertise. */
export function paidRoute(resourceUrl: string, fairAmount = "1000"): PaidRoute | null {
  try {
    const path = pathnameOf(resourceUrl);
    if (path === "/api/x402/fair" || path === "/api/x402/fair/") return { kind: "fair-list", amount: fairAmount };
    const fair = path.match(/^\/api\/x402\/fair\/([^/]+)\/?$/);
    if (fair) return { kind: "fair-symbol", amount: fairAmount, symbol: decodeURIComponent(fair[1]) };
    if (path === "/api/x402/check" || path === "/api/x402/check/") return { kind: "check", amount: X402_ROUTE_AMOUNT.check };
    const check = path.match(/^\/api\/x402\/check\/([^/]+)\/?$/);
    if (check) return { kind: "check", amount: X402_ROUTE_AMOUNT.check, symbol: decodeURIComponent(check[1]) };
    if (path === "/api/x402/snapshot" || path === "/api/x402/snapshot/") return { kind: "snapshot", amount: X402_ROUTE_AMOUNT.snapshot };
    if (path === "/api/x402/afterhours" || path === "/api/x402/afterhours/") return { kind: "afterhours", amount: X402_ROUTE_AMOUNT.afterhours };
    if (path === "/api/x402/guard" || path === "/api/x402/guard/") return { kind: "guard", amount: X402_ROUTE_AMOUNT.guard };
    if (path === "/api/x402/guard/batch" || path === "/api/x402/guard/batch/") return { kind: "guard-batch", amount: X402_ROUTE_AMOUNT.guardBatch };
    if (path === "/api/x402/guard/exit-curve" || path === "/api/x402/guard/exit-curve/") return { kind: "exit-curve", amount: X402_ROUTE_AMOUNT.exitCurve };
  } catch { /* ignore malformed URLs */ }
  return null;
}

/** Which paid fair-value route a resource URL maps to, if any. */
export function paidFairRoute(resourceUrl: string): { kind: "list" } | { kind: "symbol"; symbol: string } | null {
  const r = paidRoute(resourceUrl);
  if (r?.kind === "fair-list") return { kind: "list" };
  if (r?.kind === "fair-symbol") return { kind: "symbol", symbol: r.symbol! };
  return null;
}

const BAZAAR_DESC_LIST = "NAVigator fair values for Coinbase tokenized stocks on Base. One row per stock: Aerodrome pool vs 24/7 Hyperliquid fair value, gap in bps, and a Fair Swap link. No path parameters. Not available to US persons.";
const BAZAAR_DESC_SYMBOL = "NAVigator fair value for a Coinbase tokenized stock on Base. Compares the Aerodrome pool to 24/7 Hyperliquid fair value, with NAV, dividend and identity checks and a net quote after costs. Path parameter: symbol, as a token symbol (NVDAc), plain ticker (NVDA) or token address. Use before swapping, especially when US markets are closed. Not available to US persons.";
const BAZAAR_DESC_CHECK = "Pre-trade check for a Coinbase tokenized stock on Base. Is this Aerodrome swap above or below 24/7 Hyperliquid fair value after pool fee, price impact and gas? Returns go, caution, no-go or block, plus the all-in edge in bps, session, NAV staleness and dividend flags. Query: side (buy|sell), amount. Path: symbol (NVDAc, NVDA or the token address). Not available to US persons.";
const BAZAAR_DESC_SNAPSHOT = `Batch snapshot of all ${COVERAGE_TEXT}. Each row: 24/7 Hyperliquid fair vs the Aerodrome pool, all-in net edge at $1,000, a go/no-go for a default buy, session and dividend flags. One paid call instead of polling each symbol. Not available to US persons.`;
const BAZAAR_DESC_AFTERHOURS = "Weekend and after-hours board for Coinbase tokenized stocks on Base. Official NAV feeds are 24/5 and hold the last close; Aerodrome still trades. Returns a confidence and staleness summary, live 24/7 fair vs pool gaps, and historical closed-hours sample counts. Query: days (1-14). Not available to US persons.";
const BAZAAR_DESC_GUARD = "Swap guard for a Coinbase tokenized stock on Base: one call before an Aerodrome swap that answers ok, warn or block with reasons. Compares the executable price at your USD size with 24/7 Hyperliquid fair value, flags thin pools, closed-market stale references, perp-feed issues, pools that cannot fill and fair-value-only tokens, and suggests a limit price. Defaults: ok up to 50 bps worse than fair, warn up to 150, block above (override with okBps, warnBps). Query: token, side, sizeUsd, optional expectedPrice, maxSlippageBps. Price-quality check only, not investment advice. Not available to US persons.";
const BAZAAR_DESC_GUARD_BATCH = "Batch swap guard for an agent's tokenized-stock basket on Base: up to 10 items (TOKEN[:buy|sell][:usd]) in one call, each answered ok, warn or block with reasons, the executable Aerodrome price at that size vs 24/7 fair value, a suggested limit and the Proof of Stock issuer / look-alike check. Query: tokens, optional side, sizeUsd, okBps, warnBps. Price-quality check only, not investment advice. Not available to US persons.";
const BAZAAR_DESC_EXIT = "Exit curve for a Coinbase tokenized stock on Base: executable Aerodrome price vs 24/7 fair value at $100, $1k, $10k and $50k (sell by default) and the largest size that stays within the ok threshold. Query: token, optional side, okBps, warnBps. Price-quality check only, not investment advice. Not available to US persons.";

const BAZAAR_EXAMPLE_ROW = {
  symbol: "NVDAc",
  fair: 157.1495,
  poolPrice: 157.0862,
  gapBps: -4.0,
  fairSource: "HL_MID",
  label: "markets closed, NAV held",
  closedHours: true,
  swapUrl: "https://navigator-stocks.up.railway.app/swap?symbol=NVDAc&side=buy",
};
const BAZAAR_EXAMPLE_LIST = {
  timestamp: "2026-12-01T10:38:30.000Z",
  block: 64655674,
  session: "closed",
  count: 1,
  stocks: [BAZAAR_EXAMPLE_ROW],
};
const BAZAAR_EXAMPLE_SYMBOL = {
  symbol: "NVDAc",
  token: "0xb20000000000000000000078ee7ce2fE4908108C",
  chainId: 8453,
  fair: 157.1495,
  fairSource: "HL_MID",
  perShare: 157.08,
  multiplier: 1,
  poolPrice: 157.0862,
  gapBps: -4.0,
  verdict: "pool below fair (cheap to buy)",
  pool: { address: "0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC", venue: "Aerodrome Slipstream", feeBps: 2.78 },
  nav: { price: 156.9, source: "chainlink", ageSec: 120, fresh: true, vsFairBps: -16 },
  hyperliquid: { coin: "xyz:NVDA", mid: 157.08, oracle: null, bookSpreadBps: 1.2, dayVolumeUsd: 0 },
  corporateAction: { type: "dividend", perShare: 0.25, recordDate: "2026-12-02", expectedAdjustmentDate: "2026-12-23", status: "declared", source: "keldrin", url: null, pendingBps: 17.9, pendingNow: true, dividendAdjustedFair: 157.3995 },
  flags: ["NAV_HELD"],
  paused: false,
  session: "closed",
  closedHours: true,
  label: "markets closed, NAV held",
  reason: null,
  block: 64655674,
  timestamp: "2026-12-01T10:38:30.000Z",
  swapUrl: "https://navigator-stocks.up.railway.app/swap?symbol=NVDAc&side=buy",
  netEdge: { netBps: -8.3, netUsd: -0.83, notionalUsd: 1000, hedged: true, execGapBps: -4.0, at: "2026-12-01T10:38:30.000Z" },
};
const BAZAAR_EXAMPLE_CHECK = {
  decision: "go",
  reason: "all-in is 4.2 bps cheaper than 24/7 fair after costs",
  thresholdBps: 0.5,
  symbol: "NVDAc",
  side: "buy",
  amountUsd: 1000,
  fair: 157.1495,
  fairSource: "HL_MID",
  allInVsFairBps: -4.2,
  midVsFairBps: -4.0,
  pendingCorporate: false,
  session: { marketOpen: false, phase: "closed", label: "markets closed, NAV held" },
  checks: { verdict: "ok", blockReason: null },
  swapUrl: "https://navigator-stocks.up.railway.app/swap?symbol=NVDAc&side=buy",
};
const BAZAAR_EXAMPLE_SNAPSHOT = {
  timestamp: "2026-12-01T10:38:30.000Z",
  block: 64655674,
  session: { marketOpen: false, phase: "closed" },
  count: 1,
  notionalUsd: 1000,
  counts: { go: 1, caution: 0, "no-go": 0, block: 0 },
  stocks: [{ symbol: "NVDAc", fair: 157.1495, fairSource: "HL_MID", poolPrice: 157.0862, gapBps: -4.0, netBps: -4.2, notionalUsd: 1000, decision: "go", reason: "all-in is 4.2 bps cheaper than 24/7 fair after costs", paused: false, pendingDividend: false, pendingBps: null, flags: ["NAV_HELD"], swapUrl: "https://navigator-stocks.up.railway.app/swap?symbol=NVDAc&side=buy" }],
};
const BAZAAR_EXAMPLE_AFTERHOURS = {
  label: "After hours: Fair Swap while US stock markets are closed",
  session: { marketOpen: false, phase: "closed" },
  days: 7,
  confidence: { level: "high", marketOpen: false, phase: "closed", stocks: 30, stocksWithFair: 30, officialNavHeld: 30, staleOfficialNav: 0, liveGaps: 12, poolSamples: 840, days: 7, reasons: ["HIP-3 mid × multiplier fair is live while official NAV feeds are 24/5."] },
  now: [BAZAAR_EXAMPLE_ROW],
};
const BAZAAR_EXAMPLE_GUARD = {
  verdict: "ok",
  reasons: [{ code: "OFF_HOURS", level: "info", text: "US off-hours: fair value is the 24/7 Hyperliquid perp mid x multiplier." }, { code: "PRICE_VS_FAIR", level: "info", text: "Executable buy price at this size is 4.9 bps worse than fair value (ok up to 50 bps)." }],
  symbol: "NVDAc", side: "buy", sizeUsd: 1000,
  fairValue: { price: 157.1495, source: "HL_MID", label: null, flags: [] },
  executable: { avgPx: 157.2265, costVsFairBps: 4.9, vsExpectedBps: null, canFill: true, poolMid: 157.1862, priceImpactBps: 2.6, amountOut: 6.3603 },
  pool: { address: "0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC", venue: "Aerodrome Slipstream", feeBps: 2.8, thinPool: false, note: "pool liquidity normal at $1k" },
  session: { phase: "off-hours", label: "US off-hours", marketOpen: false },
  thresholds: { okBps: 50, warnBps: 150, expectedPrice: null, maxSlippageBps: null },
  suggestedLimitPrice: 157.93525, suggestedLimitBasis: "highest price within 50 bps of fair value",
  timestamp: "2026-12-08T21:40:00.000Z",
  disclaimer: "Price-quality check only: compares the executable price with fair value. Not investment advice.",
};

function httpGetSchema(opts?: { pathParamsSchema?: Record<string, unknown>; queryParamsSchema?: Record<string, unknown> }) {
  const inputProps: Record<string, unknown> = {
    type: { type: "string", const: "http" },
    method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
  };
  if (opts?.pathParamsSchema) inputProps.pathParams = { type: "object", ...opts.pathParamsSchema };
  if (opts?.queryParamsSchema) inputProps.queryParams = { type: "object", ...opts.queryParamsSchema };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      input: {
        type: "object",
        properties: inputProps,
        required: ["type", "method"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          type: { type: "string" },
          example: { type: "object" },
        },
        required: ["type"],
      },
    },
    required: ["input"],
  };
}

const SYMBOL_PARAM = {
  properties: { symbol: { type: "string", description: "Coinbase tokenized stock symbol, for example NVDAc" } },
  required: ["symbol"],
};
const CHECK_QUERY = {
  properties: {
    side: { type: "string", enum: ["buy", "sell"], description: "Swap direction. Defaults to buy." },
    amount: { type: "string", description: "Human-unit input size (USDC for a buy, tokens for a sell). Defaults to 1000." },
  },
};
const GUARD_QUERY = {
  properties: {
    token: { type: "string", description: "Tokenized stock: token symbol (NVDAc), plain ticker (NVDA or $NVDA) or token address." },
    side: { type: "string", enum: ["buy", "sell"], description: "Swap direction. Defaults to buy." },
    sizeUsd: { type: "string", description: "Swap size in USD. Defaults to 1000, max 100000." },
    expectedPrice: { type: "string", description: "Optional price you expect per token (USDC); the executable price is also checked against it." },
    maxSlippageBps: { type: "string", description: "Optional tolerance in bps: vs expectedPrice when given, otherwise replaces the ok band vs fair." },
    okBps: { type: "string", description: "Override the ok threshold (bps worse than fair). Default 50." },
    warnBps: { type: "string", description: "Override the warn threshold (bps worse than fair); above it is block. Default 150." },
    amount: { type: "string", description: "Alias of sizeUsd (USD). Agents that pass amount (as on get_net_quote) are accepted." },
  },
  required: ["token"],
};
const EXIT_QUERY = {
  properties: {
    token: { type: "string", description: "Tokenized stock: token symbol (NVDAc), plain ticker (NVDA or $NVDA) or token address." },
    side: { type: "string", enum: ["buy", "sell"], description: "sell (default) = exit cost; buy = entry cost." },
    okBps: { type: "string", description: "Override the ok threshold (bps worse than fair). Default 50." },
    warnBps: { type: "string", description: "Override the warn threshold (bps worse than fair). Default 150." },
  },
  required: ["token"],
};
const GUARD_BATCH_QUERY = {
  properties: {
    tokens: { type: "string", description: "Comma-separated items, up to 10: TOKEN[:buy|sell][:usd], e.g. NVDAc,AAPLc:sell,TSLAc:buy:2500. TOKEN = symbol (NVDAc), ticker (NVDA) or token address." },
    side: { type: "string", enum: ["buy", "sell"], description: "Default side for items without one. Defaults to buy." },
    sizeUsd: { type: "string", description: "Default USD size for items without one. Defaults to 1000, max 100000." },
    okBps: { type: "string", description: "ok threshold, bps worse than fair. Default 50." },
    warnBps: { type: "string", description: "warn threshold, bps worse than fair; above is block. Default 150." },
  },
  required: ["tokens"],
};
const AFTERHOURS_QUERY = {
  properties: { days: { type: "string", description: "Lookback in days for closed-hours pool samples, 1-14. Defaults to 7." } },
};
/** Declared for routes that take no query parameters, so discovery sees an (empty) input schema: x402scan only counts body or queryParams. */
const NO_QUERY = {
  properties: {},
  additionalProperties: false,
  description: "This route takes no query parameters.",
};
/** Example symbol advertised when a discovery probe hits the literal path template (e.g. /api/x402/fair/{symbol}). */
const TEMPLATE_SYMBOL = /^(\{[^{}]+\}|:[A-Za-z_]\w*|\[[^\[\]]+\])$/;
function discoverySymbol(symbol: string | undefined): string {
  if (!symbol || TEMPLATE_SYMBOL.test(symbol)) return "NVDAc";
  return symbol;
}

function routeDescription(route: PaidRoute | null): string {
  if (!route) return BAZAAR_DESC_SYMBOL;
  if (route.kind === "fair-list") return BAZAAR_DESC_LIST;
  if (route.kind === "fair-symbol") return BAZAAR_DESC_SYMBOL;
  if (route.kind === "check") return BAZAAR_DESC_CHECK;
  if (route.kind === "snapshot") return BAZAAR_DESC_SNAPSHOT;
  if (route.kind === "guard") return BAZAAR_DESC_GUARD;
  if (route.kind === "guard-batch") return BAZAAR_DESC_GUARD_BATCH;
  if (route.kind === "exit-curve") return BAZAAR_DESC_EXIT;
  return BAZAAR_DESC_AFTERHOURS;
}

function routeTags(route: PaidRoute | null): string[] {
  if (route?.kind === "check") return ["stocks", "fair-value", "base", "pre-trade"];
  if (route?.kind === "snapshot") return ["stocks", "fair-value", "base", "batch"];
  if (route?.kind === "afterhours") return ["stocks", "fair-value", "base", "after-hours"];
  if (route?.kind === "guard") return ["stocks", "fair-value", "base", "pre-trade", "swap-guard"];
  if (route?.kind === "guard-batch") return ["stocks", "fair-value", "base", "pre-trade", "swap-guard", "batch"];
  if (route?.kind === "exit-curve") return ["stocks", "fair-value", "base", "pre-trade", "swap-guard", "exit-curve"];
  return ["stocks", "fair-value", "base"];
}

/** Payment request headers: x402 v2 PAYMENT-SIGNATURE and the legacy X-PAYMENT. Node lowercases header names. */
export const PAYMENT_REQUEST_HEADERS = ["payment-signature", "x-payment"] as const;

/** Geo decision for a blocked region. "challenge" = serve the unpaid 402 (price and requirements only); "block" = 451; "none" = not a paid route. */
export function blockedRegionPaidAction(pathname: string, hasPaymentHeader: boolean, paymentsOn: boolean, fairAmount = "1000"): "challenge" | "block" | "none" {
  if (!paymentsOn || !pathname.startsWith("/api/x402/") || !paidRoute(pathname, fairAmount)) return "none";
  return hasPaymentHeader ? "block" : "challenge";
}

/** x402 v2 bazaar discovery metadata for Agentic Market indexing (no SDK). Empty object when the URL is not a paid route. */
export function bazaarExtensions(resourceUrl: string): Record<string, unknown> {
  const route = paidRoute(resourceUrl);
  if (!route) return {};
  if (route.kind === "fair-list") {
    return { bazaar: { info: { input: { type: "http", method: "GET", queryParams: {} }, output: { type: "json", example: BAZAAR_EXAMPLE_LIST } }, schema: httpGetSchema({ queryParamsSchema: NO_QUERY }) } };
  }
  if (route.kind === "fair-symbol") {
    const symbol = discoverySymbol(route.symbol);
    return {
      bazaar: {
        info: {
          input: { type: "http", method: "GET", pathParams: { symbol }, queryParams: {} },
          output: { type: "json", example: { ...BAZAAR_EXAMPLE_SYMBOL, symbol, swapUrl: `https://navigator-stocks.up.railway.app/swap?symbol=${encodeURIComponent(symbol)}&side=buy` } },
        },
        schema: httpGetSchema({ pathParamsSchema: SYMBOL_PARAM, queryParamsSchema: NO_QUERY }),
        routeTemplate: "/api/x402/fair/:symbol",
      },
    };
  }
  if (route.kind === "check") {
    const symbol = discoverySymbol(route.symbol);
    return {
      bazaar: {
        info: {
          input: { type: "http", method: "GET", pathParams: { symbol }, queryParams: { side: "buy", amount: "1000" } },
          output: { type: "json", example: { ...BAZAAR_EXAMPLE_CHECK, symbol, swapUrl: `https://navigator-stocks.up.railway.app/swap?symbol=${encodeURIComponent(symbol)}&side=buy` } },
        },
        schema: httpGetSchema({ pathParamsSchema: SYMBOL_PARAM, queryParamsSchema: CHECK_QUERY }),
        routeTemplate: "/api/x402/check/:symbol",
      },
    };
  }
  if (route.kind === "guard") {
    return { bazaar: { info: { input: { type: "http", method: "GET", queryParams: { token: "NVDAc", side: "buy", sizeUsd: "1000" } }, output: { type: "json", example: BAZAAR_EXAMPLE_GUARD } }, schema: httpGetSchema({ queryParamsSchema: GUARD_QUERY }) } };
  }
  if (route.kind === "guard-batch") {
    return { bazaar: { info: { input: { type: "http", method: "GET", queryParams: { tokens: "NVDAc,AAPLc:sell", sizeUsd: "1000" } }, output: { type: "json", example: { count: 1, counts: { ok: 1, warn: 0, block: 0, error: 0 }, results: [BAZAAR_EXAMPLE_GUARD], maxItems: 10 } } }, schema: httpGetSchema({ queryParamsSchema: GUARD_BATCH_QUERY }) } };
  }
  if (route.kind === "exit-curve") {
    return { bazaar: { info: { input: { type: "http", method: "GET", queryParams: { token: "NVDAc", side: "sell" } }, output: { type: "json", example: { symbol: "NVDAc", side: "sell", curve: [{ usd: 100, level: "ok" }, { usd: 1000, level: "ok" }, { usd: 10000, level: "warn" }, { usd: 50000, level: "block" }], maxSizeWithinOk: { usd: 3200, basis: "bracketed", summary: "about $3,200 stays within 50 bps of fair" } } } }, schema: httpGetSchema({ queryParamsSchema: EXIT_QUERY }) } };
  }
  if (route.kind === "snapshot") {
    return { bazaar: { info: { input: { type: "http", method: "GET", queryParams: {} }, output: { type: "json", example: BAZAAR_EXAMPLE_SNAPSHOT } }, schema: httpGetSchema({ queryParamsSchema: NO_QUERY }) } };
  }
  return {
    bazaar: {
      info: {
        input: { type: "http", method: "GET", queryParams: { days: "7" } },
        output: { type: "json", example: BAZAAR_EXAMPLE_AFTERHOURS },
      },
      schema: httpGetSchema({ queryParamsSchema: AFTERHOURS_QUERY }),
    },
  };
}

export function paymentRequired(c: X402Cfg, resourceUrl: string, error: string, description?: string) {
  const route = paidRoute(resourceUrl, c.amount);
  const desc = description ?? routeDescription(route);
  return { x402Version: 2, error, resource: { url: resourceUrl, description: desc, mimeType: "application/json", serviceName: "NAVigator", tags: routeTags(route) }, accepts: [requirements(c, route?.amount)!], extensions: bazaarExtensions(resourceUrl) };
}
export const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
export const unb64 = <T = any>(s: string): T => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

/** Public description of the payment state for docs / response bodies. */
export function paymentInfo(c: X402Cfg) {
  if (!c.payTo) return { status: "coming soon", x402: false, freeTier: `${c.freePerMin} calls per minute per IP`, note: c.pending ? `Pay-per-call over x402 (USDC on Base): treasury is set, ${c.pending}.` : "Pay-per-call over x402 (USDC on Base) switches on once the treasury address is configured." };
  const usd = (a: string) => Number(a) / 1e6;
  return {
    status: "live", x402: true, version: 2, scheme: "exact", network: c.network, asset: USDC[c.network].asset,
    priceAtomic: c.amount, priceUsd: usd(c.amount), payTo: c.payTo,
    paidEndpoints: ["/api/x402/fair", "/api/x402/fair/{symbol}", "/api/x402/check/{symbol}", "/api/x402/guard", "/api/x402/guard/batch", "/api/x402/guard/exit-curve", "/api/x402/snapshot", "/api/x402/afterhours"],
    pricesUsd: {
      "/api/x402/fair": usd(c.amount), "/api/x402/fair/{symbol}": usd(c.amount),
      "/api/x402/check/{symbol}": usd(X402_ROUTE_AMOUNT.check),
      "/api/x402/guard": usd(X402_ROUTE_AMOUNT.guard),
      "/api/x402/guard/batch": usd(X402_ROUTE_AMOUNT.guardBatch),
      "/api/x402/guard/exit-curve": usd(X402_ROUTE_AMOUNT.exitCurve),
      "/api/x402/snapshot": usd(X402_ROUTE_AMOUNT.snapshot),
      "/api/x402/afterhours": usd(X402_ROUTE_AMOUNT.afterhours),
    },
    freePerMin: c.freePerMin,
    freeTier: `/api/fair: ${c.freePerMin} calls per minute per IP, then 402; /api/check/{symbol}: 2/min then 402; MCP basic tools: see MCP_FREE_PER_DAY. Guard HTTP + all MCP tools are free while FREE_MODE is on (default until 2027-01-31).`,
  };
}

function sameReq(a: any, r: any) {
  return a && a.scheme === r.scheme && a.network === r.network && String(a.amount) === r.amount && String(a.asset).toLowerCase() === r.asset.toLowerCase() && String(a.payTo).toLowerCase() === r.payTo.toLowerCase();
}

/** Headers for one facilitator call: static headers, plus a fresh CDP JWT when the facilitator is CDP. */
export function facilitatorHeaders(c: X402Cfg, method: string, url: string): Record<string, string> {
  const h = { ...c.headers };
  if (c.cdp && url.startsWith("https://api.cdp.coinbase.com/")) h.Authorization = `Bearer ${cdpJwt(c.cdp, method, url)}`;
  return h;
}
export interface FacilitatorStatus { ok: boolean; status: number | null; supportsNetwork: boolean; auth: "cdp-jwt" | "headers" | "none"; checkedAt: string; error?: string }
/** GET {facilitator}/supported (authenticated) and confirm it lists x402 v2 "exact" on our network. */
export async function checkFacilitator(c: X402Cfg, f: typeof fetch = fetch): Promise<FacilitatorStatus> {
  const url = `${c.facilitator}/supported`;
  const auth = c.cdp && url.startsWith("https://api.cdp.coinbase.com/") ? "cdp-jwt" : Object.keys(c.headers).length ? "headers" : "none";
  try {
    const r = await f(url, { headers: facilitatorHeaders(c, "GET", url), signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json().catch(() => ({}));
    const supportsNetwork = Array.isArray(j?.kinds) && j.kinds.some((k: any) => k.x402Version === 2 && k.scheme === "exact" && k.network === c.network);
    return { ok: r.ok && supportsNetwork, status: r.status, supportsNetwork, auth, checkedAt: new Date().toISOString(), ...(r.ok ? {} : { error: `HTTP ${r.status}` }) };
  } catch (e: any) { return { ok: false, status: null, supportsNetwork: false, auth, checkedAt: new Date().toISOString(), error: String(e?.message ?? e).slice(0, 80) }; }
}

type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
async function facil(c: X402Cfg, path: "verify" | "settle", paymentPayload: any, paymentRequirements: any, f: FetchLike) {
  const url = `${c.facilitator}/${path}`;
  const r = await f(url, { method: "POST", headers: { "Content-Type": "application/json", ...facilitatorHeaders(c, "POST", url) }, body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }), signal: AbortSignal.timeout(20_000) });
  const j = await r.json().catch(() => ({}));
  return j;
}

export type GateResult =
  | { kind: "free" }
  | { kind: "paid"; settle: () => Promise<{ ok: boolean; header?: string; error?: string; response: any }> }
  | { kind: "deny"; status: number; headers: Record<string, string>; body: any };

/**
 * Decide one request. `overFree` = the caller already used its free quota this minute.
 * A request that carries PAYMENT-SIGNATURE is always processed as a payment.
 */
export async function gate(c: X402Cfg, headers: Record<string, string | string[] | undefined>, resourceUrl: string, overFree: boolean, f: FetchLike = fetch as any): Promise<GateResult> {
  const sig = headers["payment-signature"];
  const sigStr = Array.isArray(sig) ? sig[0] : sig;
  if (!c.payTo) {
    if (overFree) return { kind: "deny", status: 429, headers: { "Retry-After": "60" }, body: { error: "free tier: rate limited, try again in a minute", payments: paymentInfo(c) } };
    return { kind: "free" };
  }
  const route = paidRoute(resourceUrl, c.amount);
  const req = requirements(c, route?.amount)!;
  if (!sigStr) {
    if (!overFree) return { kind: "free" };
    const pr = paymentRequired(c, resourceUrl, "PAYMENT-SIGNATURE header is required");
    return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr };
  }
  let payload: any;
  try { payload = unb64(sigStr); } catch { const pr = paymentRequired(c, resourceUrl, "PAYMENT-SIGNATURE is not base64 JSON"); return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr }; }
  if (payload?.x402Version !== 2 || !sameReq(payload.accepted, req)) {
    const pr = paymentRequired(c, resourceUrl, "payment does not match the advertised requirements (x402Version 2, scheme, network, amount, asset, payTo)");
    return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr };
  }
  let v: any;
  try { v = await facil(c, "verify", payload, req, f); } catch (e: any) { return { kind: "deny", status: 502, headers: {}, body: { error: "payment facilitator unreachable", detail: String(e?.message ?? e).slice(0, 120) } }; }
  if (!v?.isValid) {
    const pr = paymentRequired(c, resourceUrl, `payment invalid: ${v?.invalidReason ?? "unknown"}${v?.invalidMessage ? ` (${String(v.invalidMessage).slice(0, 160)})` : ""}`);
    return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr };
  }
  return {
    kind: "paid",
    settle: async () => {
      let s: any;
      try { s = await facil(c, "settle", payload, req, f); } catch (e: any) { return { ok: false, error: "facilitator unreachable at settle", response: null }; }
      return s?.success ? { ok: true, header: b64(s), response: s } : { ok: false, error: s?.errorReason ?? "settlement failed", response: s };
    },
  };
}
