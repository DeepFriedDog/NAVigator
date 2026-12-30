/**
 * Minimal MCP server (Streamable HTTP transport, stateless, JSON responses) at POST /mcp.
 * Spec: modelcontextprotocol.io/specification (protocol 2025-06-18; also answers 2025-03-26 / 2024-11-05 clients).
 * Read-only tools: nothing here signs, sends or holds funds. A swap link opens Fair Swap, where the user signs in their own wallet.
 */
import { allNames, fairPayload, findName, gapRow, swapLink, type CorporateHint } from "./fair.js";
import { COVERAGE, COVERAGE_TEXT, SYMBOL_FORMS } from "./coverage.js";
import { thinVerdict } from "./executable.js";
import { mcpPaywallPayload, type McpPaywall } from "./mcp-pay.js";
import { VERSION } from "../version.js";
import { FREE_UNTIL_DEFAULT } from "./free-mode.js";
export { MCP_HANDSHAKE, MCP_FREE_TOOLS, MCP_UNMETERED_TOOLS, mcpFreePerDay } from "./mcp-pay.js";

export const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SYM = { type: "string", description: `Coinbase tokenized stock on Base: ${SYMBOL_FORMS}. ${COVERAGE.total} names covered; call list_stocks.` };
const RO = (openWorld: boolean) => ({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: openWorld });
const SIDE = { type: "string", enum: ["buy", "sell"], description: "buy = spend USDC to receive the token; sell = sell the token for USDC" };
const NUM = { type: ["number", "null"] };
const STR = { type: ["string", "null"] };
const REPORT = { type: ["object", "null"], description: "present when signed is true: Ed25519 signature block; null with reportNote if the server has no signing key", properties: { sha256: { type: "string" }, sig: { type: "string" }, keyId: { type: "string" }, signedAt: { type: "string" }, alg: { type: "string" } } };
const REASONS = { type: "array", description: "why the verdict is what it is, blocking and warning reasons first", items: { type: "object", properties: { code: { type: "string" }, level: { type: "string", enum: ["info", "warn", "block"] }, text: { type: "string" } }, required: ["code", "level", "text"] } };
const NAVCHECK = { type: ["object", "null"], description: "official NAV cross-check; status is ok, held_expected (closed-market hold), stale_unexpected, diverged or unknown", properties: { status: { type: "string", enum: ["ok", "held_expected", "stale_unexpected", "diverged", "unknown"] }, navPrice: NUM, ageSec: NUM, fairVsNavBps: NUM, executableVsNavBps: NUM, expectedHold: { type: ["boolean", "null"] }, explanation: { type: "string" } }, required: ["status", "explanation"] };
const GUARD_OUT = { type: "object", properties: { verdict: { type: "string", enum: ["ok", "warn", "block"] }, reasons: REASONS, symbol: { type: "string" }, token: STR, side: { type: "string" }, sizeUsd: { type: "number" }, fairValue: { type: "object", properties: { price: NUM, source: { type: "string" } } }, executable: { type: ["object", "null"], properties: { avgPx: NUM, costVsFairBps: NUM, priceImpactBps: NUM, canFill: { type: ["boolean", "null"] } } }, navCheck: NAVCHECK, session: { type: ["object", "null"] }, thresholds: { type: "object", properties: { okBps: { type: "number" }, warnBps: { type: "number" } } }, suggestedLimitPrice: NUM, report: REPORT, disclaimer: { type: "string" } }, required: ["verdict", "reasons"] };
const ERR_NOTE = "On failure the result has isError true and an error message instead.";
export const TOOLS = [
  { name: "get_fair_value", title: "Fair value of a tokenized stock", description: `Use for the full fair-value record of one Coinbase tokenized stock on Base: fair price and its source (Hyperliquid HIP-3 perp x share multiplier), Aerodrome pool price, gap in bps, issuer NAV, upcoming corporate action and partner checks. For a quick cheap-or-not answer use get_gap; before a swap use check_swap. Covers ${COVERAGE_TEXT}; pool fields are null for fair-value-only names. Read-only.`, inputSchema: { type: "object", properties: { symbol: SYM }, required: ["symbol"] }, outputSchema: { type: "object", properties: { symbol: { type: "string" }, token: STR, fair: NUM, fairSource: { type: "string" }, poolPrice: NUM, gapBps: NUM, nav: { type: "object", properties: { price: NUM, source: { type: "string" }, ageSec: NUM, fresh: { type: "boolean" } } }, partners: { type: "object" } }, required: ["symbol"] }, annotations: RO(true) },

  { name: "get_gap", title: "Is it cheap right now?", description: "Use to see whether a pool trades below or above fair value, in bps (negative = pool below fair = cheap to buy), for one symbol, or for every supported stock ranked from cheapest when symbol is omitted. This is the pool mid, not an executable price: for a swap at your size use check_swap, for the full record use get_fair_value. Read-only.", inputSchema: { type: "object", properties: { symbol: SYM, limit: { type: "number", description: "max rows when listing all stocks (default 10, max 50)" } } }, outputSchema: { type: "object", properties: { symbol: { type: "string" }, fair: NUM, poolPrice: NUM, gapBps: NUM, cheapNow: { type: ["boolean", "null"] }, thinPool: { type: "boolean" }, answer: { type: "string" }, rows: { type: "array", items: { type: "object" } }, timestamp: { type: "string" } } }, annotations: RO(true) },

  { name: "get_swap_link", title: "Fair Swap link", description: "Use to give the user a prefilled one-click NAVigator Fair Swap link (Aerodrome, Base) for a symbol, side and amount; they review the live quote against fair value and sign in their own wallet. This tool only builds a link: it checks no price and executes nothing. For a verdict first, call check_swap.", inputSchema: { type: "object", properties: { symbol: SYM, side: SIDE, amount: { type: "number", description: "USDC to spend when buying, tokens when selling (optional, prefilled in the link)" } }, required: ["symbol"] }, outputSchema: { type: "object", properties: { symbol: { type: "string" }, side: { type: "string" }, url: { type: "string" }, note: { type: "string" } }, required: ["symbol", "side", "url"] }, annotations: RO(false) },

  { name: "get_net_quote", title: "Net quote for a size", description: "Use when you need the exact all-in cost of one swap size: the Aerodrome quote, what it costs vs fair value after pool fee, price impact and Base gas, the worst case at the slippage floor, and for buys the hedged round trip (Hyperliquid perp short + unwind), plus market session and token checks. For a quick ok / warn / block use check_swap; for the cost across sizes use get_exit_curve. Read-only; nothing is executed.", inputSchema: { type: "object", properties: { symbol: SYM, side: SIDE, amount: { type: "number", description: "USDC to spend when buying, tokens when selling; must be greater than 0" } }, required: ["symbol", "amount"] }, outputSchema: { type: "object", properties: { symbol: { type: "string" }, side: { type: "string" } } }, annotations: RO(true) },

  { name: "check_swap", title: "Swap guard: ok / warn / block", description: `Use before a tokenized-stock swap on Base (Aerodrome): compares the executable price at your USD size (sizeUsd or amount) with 24/7 fair value and answers ok, warn or block with reasons, cost in bps, a suggested limit, NAV and issuer checks. For several swaps use check_swaps; for cost by size use get_exit_curve; for a cost breakdown use get_net_quote; after a fill use check_executed_swap. Free during the test (rate-limited). Price-quality check, not investment advice. Read-only.`, inputSchema: { type: "object", properties: { token: { type: "string", description: "Token symbol (NVDAc), plain ticker (NVDA, $NVDA) or token address" }, side: SIDE, sizeUsd: { type: "number", description: "swap size in USD (default 1000, max 100000)" }, amount: { type: "number", description: "alias of sizeUsd: swap size in USD (same meaning as get_net_quote amount)" }, expectedPrice: { type: "number", description: "optional expected price per token in USDC" }, maxSlippageBps: { type: "number", description: "optional tolerance in bps (vs expectedPrice if given, else replaces the ok band vs fair)" }, okBps: { type: "number", description: "ok threshold in bps worse than fair (default 50)" }, warnBps: { type: "number", description: "warn threshold in bps worse than fair; above it is block (default 150)" }, signed: { type: "boolean", description: "set true to sign the result (Ed25519 report { sha256, sig, keyId, signedAt, alg }). Free during the distribution test; otherwise paid x402. Unsigned with a note if the server has no key." } }, required: ["token"] }, outputSchema: GUARD_OUT, annotations: RO(true) },

  { name: "check_swaps", title: "Batch swap guard (up to 10)", description: `Use to check a basket of up to 10 swaps in one call; each item gets the same ok / warn / block answer as check_swap, with its executable price vs fair value at its size, a suggested limit and the issuer / look-alike check. Free during the distribution test (until ${FREE_UNTIL_DEFAULT}, rate-limited); after that converts to paid GET /api/x402/guard/batch. The x402 HTTP twin always accepts payment. For one swap use check_swap. Items: TOKEN[:buy|sell][:usd]. Price-quality check, not investment advice. Read-only.`, inputSchema: { type: "object", properties: { tokens: { type: "array", items: { type: "string" }, maxItems: 10, description: "items like NVDAc, AAPLc:sell, TSLAc:buy:2500" }, side: { ...SIDE, description: "default side for items that do not set one (buy)" }, sizeUsd: { type: "number", description: "default size in USD for items that do not set one (1000)" }, okBps: { type: "number", description: "ok threshold in bps worse than fair (default 50)" }, warnBps: { type: "number", description: "warn threshold in bps worse than fair; above it is block (default 150)" }, signed: { type: "boolean", description: "set true to sign the result: adds report { sha256, sig, keyId, signedAt, alg } (Ed25519 over the SHA-256 of the canonical JSON; public key at /.well-known/navigator-report-key.json). Unsigned with a note if the server has no key." } }, required: ["tokens"] }, outputSchema: { type: "object", properties: { count: { type: "number" }, counts: { type: "object", properties: { ok: { type: "number" }, warn: { type: "number" }, block: { type: "number" }, error: { type: "number" } } }, report: REPORT, results: { type: "array", description: "one check_swap-shaped result per item, or { token, error } for a bad item", items: { type: "object" } } }, required: ["count", "results"] }, annotations: RO(true) },

  { name: "get_exit_curve", title: "Exit curve: cost vs size", description: `Use to see how the executable price compares with fair value as size grows ($100, $1k, $10k, $50k; sell side by default) and the largest size that still counts as ok. Free during the distribution test (until ${FREE_UNTIL_DEFAULT}, rate-limited); after that converts to paid GET /api/x402/guard/exit-curve. The x402 HTTP twin always accepts payment. For one specific size use check_swap; for an all-in cost with gas use get_net_quote. Price-quality check, not investment advice. Read-only.`, inputSchema: { type: "object", properties: { token: { type: "string", description: "Token symbol (NVDAc), plain ticker (NVDA, $NVDA) or token address" }, side: { ...SIDE, description: "sell (default) = exit cost; buy = entry cost" }, okBps: { type: "number", description: "ok threshold in bps worse than fair (default 50)" }, warnBps: { type: "number", description: "warn threshold in bps worse than fair (default 150)" } }, required: ["token"] }, outputSchema: { type: "object", properties: { symbol: { type: "string" }, side: { type: "string" }, fairValue: { type: "object", properties: { price: NUM, source: { type: "string" } } }, curve: { type: "array", items: { type: "object", properties: { usd: { type: "number" }, avgPx: NUM, costVsFairBps: NUM, priceImpactBps: NUM, canFill: { type: "boolean" }, level: { type: "string", enum: ["ok", "warn", "block"] } }, required: ["usd", "level"] } }, maxSizeWithinOk: { type: "object", properties: { usd: NUM, basis: { type: "string", enum: ["at_least_tested_max", "bracketed", "below_smallest_tested"] }, firstOutsideOkUsd: NUM, summary: { type: "string" } } } }, required: ["symbol", "curve", "maxSizeWithinOk"] }, annotations: RO(true) },

  { name: "check_executed_swap", title: "Post-swap verdict for a Base tx", description: "Use after a tokenized-stock swap on Base to grade the price an agent actually got. Pass the transaction hash; NAVigator finds Aerodrome Swap logs on covered Coinbase stock pools in that tx and compares the executed price with fair value at that block (history, else a Hyperliquid 1m candle × multiplier). Returns bps vs fair, USD difference for the size, ok/warn/block using the same thresholds as check_swap, session, sources and confidence. Always free. Price-quality check, not investment advice. Read-only.", inputSchema: { type: "object", properties: { tx: { type: "string", description: "Base transaction hash (0x… 32 bytes)" }, hash: { type: "string", description: "alias of tx" } }, required: ["tx"] }, outputSchema: { type: "object", properties: { tx: { type: "string" }, verdict: { type: "string" }, swaps: { type: "array", items: { type: "object" } } }, required: ["tx", "verdict"] }, annotations: RO(true) },

  { name: "get_trade_checks", title: "Is this token safe to trade?", description: "Use only for token identity and safety, not price: the issuer list and look-alike check (Proof of Stock), keldrin identity / issuance / NAV-feed checks, pause state and corporate actions, with a verdict of ok, warn or block (block = Fair Swap refuses to build the swap). For price quality use check_swap. Read-only.", inputSchema: { type: "object", properties: { symbol: SYM }, required: ["symbol"] }, outputSchema: { type: "object", properties: { symbol: { type: "string" }, verdict: { type: "string", enum: ["ok", "warn", "block"] }, blockReason: STR }, required: ["symbol", "verdict"] }, annotations: RO(true) },

  { name: "get_market_session", title: "Are US markets open?", description: "Use to learn whether the US equity session is open, off-hours or closed, and what fair value is based on right now. The pools trade 24/7; when markets are closed fair = Hyperliquid HIP-3 mid x multiplier and the official NAV holds its last print (expected, not a fault). Read-only.", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", properties: { phase: { type: "string", enum: ["open", "off-hours", "closed"] }, label: { type: "string" }, marketOpen: { type: "boolean" }, why: { type: "string" } }, required: ["phase", "marketOpen"] }, annotations: RO(false) },

  { name: "get_after_hours", title: "After-hours proof board", description: "Use to review what happened while US markets were closed: Fair Swaps made after hours scored vs fair (from chain), how tightly each pool tracked fair, the live closed-hours gaps and paper-ledger closed-session stats. For a live price check use check_swap. Read-only.", inputSchema: { type: "object", properties: { days: { type: "number", description: "look-back in days, 1-14 (default 7)" } } }, outputSchema: { type: "object" }, annotations: RO(true) },

  { name: "get_proof", title: "Proof card for a Fair Swap", description: "Use to fetch onchain-scored Fair Swap fills with a shareable proof line ('Bought NVDAc 12.4 bps below fair, markets closed'), a PNG card URL and a proof page URL; pass tx for one fill, omit it for the latest. Always free (not counted against the daily MCP cap). Read-only.", inputSchema: { type: "object", properties: { tx: { type: "string", description: "transaction hash of one Fair Swap fill (optional)" } } }, outputSchema: { type: "object" }, annotations: RO(true) },

  { name: "list_stocks", title: "Supported stocks", description: `Use first to discover which tokenized stocks NAVigator covers (${COVERAGE_TEXT}) and their token and pool addresses (pool null = fair value only, no quote or swap). Read-only.`, inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", properties: { count: { type: "number" }, withPool: { type: "number" }, stocks: { type: "array", items: { type: "object", properties: { symbol: { type: "string" }, ticker: { type: "string" }, token: STR, pool: STR } } } }, required: ["count", "stocks"] }, annotations: RO(false) },

];

export interface McpExt { quote: (a: { symbol: string; side: string; amount: number }) => Promise<any>; guard?: (a: any) => Promise<any>; guardBatch?: (a: any) => Promise<any>; exitCurve?: (a: any) => Promise<any>; verdict?: (tx: string) => Promise<any>; checks: (n: any) => any; session: () => any; afterHours: (days: number) => any; proof: (tx?: string) => any }
export interface McpCtx { snap: () => any; origin: string; corporate: (n: any) => CorporateHint | null; badges: (n: any) => any; ext?: McpExt; paywall?: McpPaywall; freeMode?: boolean }
type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };
const ok = (id: any, result: any) => ({ jsonrpc: "2.0", id, result });
const err = (id: any, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (o: any, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(o, null, 1) }], structuredContent: o, isError });
/** Paywall / over-quota: MCP tool error so strict clients keep the hint (text) instead of rejecting a schema-mismatching structuredContent. */
const paywallText = (o: any) => ({ content: [{ type: "text", text: JSON.stringify(o, null, 1) }], isError: true });

function call(name: string, a: any, c: McpCtx) {
  const snap = c.snap();
  if (!snap) return text({ error: "live data not ready yet, retry in a few seconds" }, true);
  if (name === "list_stocks") { const all = allNames(snap); return text({ count: all.length, withPool: (snap.names ?? []).length, stocks: all.map((n: any) => ({ symbol: n.symbol, ticker: n.symbol.replace(/c$/, ""), token: n.token, pool: n.pool ?? null, hyperliquid: n.hlCoin, ...(n.fairOnly ? { fairValueOnly: true } : {}) })) }); }
  if (name === "get_gap" && !a?.symbol) {
    const rows = allNames(snap).map((n: any) => gapRow(n, c.origin)).filter((r: any) => r.gapBps != null).sort((x: any, y: any) => x.gapBps - y.gapBps);
    return text({ timestamp: snap.ts, block: snap.block, note: "gapBps < 0: pool below fair (cheap to buy); > 0: above fair (cheap to sell). Pool fee not included. gapBps is the pool MID: on a thin (one-sided) pool it is not a tradable premium, so check thinPool and executable.sizes (executable buy/sell vs fair at $100 and $1k, fee + price impact included).", rows: rows.slice(0, Math.min(50, Math.max(1, Number(a?.limit) || 10))) });
  }
  const n = findName(snap, a?.symbol);
  if (!n) return text({ error: `unknown symbol ${String(a?.symbol ?? "").slice(0, 20)}; call list_stocks` }, true);
  if (name === "get_fair_value") return text({ ...fairPayload(snap, n, { origin: c.origin, corporate: c.corporate(n) }), partners: c.badges(n) });
  if (name === "get_gap" && n.fairOnly) { const r = gapRow(n, c.origin); return text({ ...r, cheapNow: null, answer: r.fair == null ? `No fair value for ${n.symbol} right now.` : `${n.symbol} fair value is $${r.fair}. It has no Aerodrome pool on Base, so there is no pool price to compare.`, timestamp: snap.ts }); }
  if (name === "get_gap") { const r = gapRow(n, c.origin); const g = r.gapBps; const tv = thinVerdict((r as any).executable ?? null); if (tv) return text({ ...r, cheapNow: null, answer: `${n.symbol}: ${tv}. The pool-mid gap (${g} bps) is not a tradable premium; use the executable buy/sell numbers.`, timestamp: snap.ts }); return text({ ...r, cheapNow: g != null && g < 0, answer: g == null ? `No fair value for ${n.symbol} right now.` : Math.abs(g) < 1 ? `${n.symbol} is at fair value.` : g < 0 ? `${n.symbol} pool is ${(-g).toFixed(1)} bps below fair value: cheap to buy (before the pool fee).` : `${n.symbol} pool is ${g.toFixed(1)} bps above fair value: expensive to buy, good to sell.`, timestamp: snap.ts }); }
  if (name === "get_swap_link" && n.fairOnly) return text({ error: `${n.symbol} has no Aerodrome pool on Base: fair value only, no Fair Swap link` }, true);
  if (name === "get_swap_link") { const side = a?.side === "sell" ? "sell" : "buy"; const amt = Number(a?.amount); return text({ symbol: n.symbol, side, url: swapLink(c.origin, n.symbol, side, amt > 0 ? amt : undefined), note: "Opens NAVigator Fair Swap: live quote vs fair value, signed in the user's own wallet. Not available to US persons." }); }
  return null;
}

function paywallReply(body: any, c: McpCtx): { status: number; json?: any } | null {
  const m = body as Rpc;
  if (!m || m.method !== "tools/call" || m.id === undefined || Array.isArray(body)) return null;
  const paid = mcpPaywallPayload(String(m.params?.name ?? ""), m.params?.arguments ?? {}, c.paywall);
  return paid ? { status: 200, json: ok(m.id, paywallText(paid)) } : null;
}

export function handleMcp(body: any, c: McpCtx): { status: number; json?: any } {
  if (Array.isArray(body)) return { status: 400, json: err(null, -32600, "batching is not supported") };
  const m = body as Rpc;
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return { status: 400, json: err(m?.id, -32600, "invalid JSON-RPC request") };
  if (m.id === undefined) return { status: 202 }; // notification (e.g. notifications/initialized)
  const gated = paywallReply(body, c); if (gated) return gated;
  switch (m.method) {
    case "initialize": {
      const want = m.params?.protocolVersion; const v = PROTOCOLS.includes(want) ? want : PROTOCOLS[0];
      const free = c.freeMode || c.paywall?.freeMode;
      const instr = free
        ? `Ask whether a Coinbase tokenized stock on Base is cheap vs its 24/7 fair value (get_gap), get the full fair-value record (get_fair_value), a Fair Swap link (get_swap_link), an ok / warn / block check before a swap (check_swap), a basket check (check_swaps), an exit curve (get_exit_curve), or grade a filled swap by tx hash (check_executed_swap). All tools are free during the distribution test until ${FREE_UNTIL_DEFAULT} (rate-limited per IP). x402 HTTP twins still accept payment. Read-only.`
        : "Ask whether a Coinbase tokenized stock on Base is cheap vs its 24/7 fair value (get_gap), get the full fair-value record (get_fair_value), a Fair Swap link (get_swap_link), or an ok / warn / block price-quality check before a swap (check_swap; pass sizeUsd or amount in USD). Handshake, get_proof and check_executed_swap are free; basic single-ticker reads are a per-IP daily free cap; check_swaps, get_exit_curve and signed verdicts return an isError tool result pointing at paid /api/x402/* HTTP. Read-only.";
      return { status: 200, json: ok(m.id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "navigator-fair-value", title: "NAVigator fair value", version: VERSION }, instructions: instr }) };
    }
    case "ping": return { status: 200, json: ok(m.id, {}) };
    case "tools/list": return { status: 200, json: ok(m.id, { tools: TOOLS }) };
    case "tools/call": {
      const r = call(String(m.params?.name ?? ""), m.params?.arguments ?? {}, c);
      return r ? { status: 200, json: ok(m.id, r) } : { status: 200, json: err(m.id, -32602, `unknown tool ${String(m.params?.name).slice(0, 40)}`) };
    }
    case "resources/list": return { status: 200, json: ok(m.id, { resources: [] }) };
    case "prompts/list": return { status: 200, json: ok(m.id, { prompts: [] }) };
    default: return { status: 200, json: err(m.id, -32601, `method not found: ${m.method.slice(0, 40)}`) };
  }
}

/** Same as handleMcp, plus the tools that need server state or async I/O (net quote, checks, session, after hours, proof). */
export async function handleMcpAsync(body: any, c: McpCtx): Promise<{ status: number; json?: any }> {
  const gated = paywallReply(body, c); if (gated) return gated;
  const rest: McpCtx = { ...c, paywall: undefined };
  const m = body as Rpc;
  const name = m?.method === "tools/call" ? String(m.params?.name ?? "") : "";
  if (!c.ext || !["get_net_quote", "get_trade_checks", "get_market_session", "get_after_hours", "get_proof", "check_swap", "check_swaps", "get_exit_curve", "check_executed_swap"].includes(name) || Array.isArray(body) || m.id === undefined) return handleMcp(body, rest);
  const a = m.params?.arguments ?? {};
  const done = (o: any, isError = false) => ({ status: 200, json: ok(m.id, text(o, isError)) });
  try {
    if (name === "get_market_session") return done(c.ext.session());
    if (name === "get_after_hours") return done(c.ext.afterHours(Math.min(14, Math.max(1, Number(a.days) || 7))));
    if (name === "get_proof") return done(c.ext.proof(typeof a.tx === "string" ? a.tx : undefined));
    if (name === "check_executed_swap") {
      const tx = typeof a.tx === "string" ? a.tx : typeof a.hash === "string" ? a.hash : typeof a.transactionHash === "string" ? a.transactionHash : "";
      if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return done({ error: "tx must be a 0x-prefixed 32-byte Base transaction hash" }, true);
      if (!c.ext.verdict) return done({ error: "post-swap verdict not available" }, true);
      return done(await c.ext.verdict(tx));
    }
    if (name === "get_exit_curve") { if (!c.ext.exitCurve) return done({ error: "exit curve not available" }, true); return done(await c.ext.exitCurve({ ...a, token: a.token ?? a.symbol })); }
    if (name === "check_swaps") { if (!c.ext.guardBatch) return done({ error: "batch swap guard not available" }, true); return done(await c.ext.guardBatch(a)); }
    if (name === "check_swap") { if (!c.ext.guard) return done({ error: "swap guard not available" }, true); return done(await c.ext.guard({ ...a, token: a.token ?? a.symbol, sizeUsd: a.sizeUsd ?? a.size ?? a.amountUsd ?? a.amount })); }
    const snap = c.snap(); if (!snap) return done({ error: "live data not ready yet, retry in a few seconds" }, true);
    const n = findName(snap, a?.symbol);
    if (!n) return done({ error: `unknown symbol ${String(a?.symbol ?? "").slice(0, 20)}; call list_stocks` }, true);
    if (name === "get_trade_checks") return done({ symbol: n.symbol, ...c.ext.checks(n) });
    const amt = Number(a.amount ?? a.sizeUsd ?? a.size ?? a.amountUsd); if (!(amt > 0)) return done({ error: "amount must be > 0" }, true);
    return done(await c.ext.quote({ symbol: n.symbol, side: a.side === "sell" ? "sell" : "buy", amount: amt }));
  } catch (e: any) { return done({ error: String(e?.shortMessage ?? e?.message ?? e).slice(0, 200) }, true); }
}
