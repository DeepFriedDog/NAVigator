/**
 * Minimal MCP server (Streamable HTTP transport, stateless, JSON responses) at POST /mcp.
 * Spec: modelcontextprotocol.io/specification (protocol 2025-06-18; also answers 2025-03-26 / 2024-11-05 clients).
 * Read-only tools: nothing here signs, sends or holds funds. A swap link opens Fair Swap, where the user signs in their own wallet.
 */
import { fairPayload, findName, gapRow, swapLink, type CorporateHint } from "./fair.js";

export const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SYM = { type: "string", description: "Coinbase tokenized stock symbol on Base, e.g. NVDAc (the trailing c is optional: NVDA works) or its token address" };
export const TOOLS = [
  { name: "get_fair_value", title: "Fair value of a tokenized stock", description: "Fair value (Hyperliquid HIP-3 perp x Coinbase share multiplier), Aerodrome pool price, gap in bps, issuer NAV, upcoming corporate action and sources for one Coinbase tokenized stock on Base.", inputSchema: { type: "object", properties: { symbol: SYM }, required: ["symbol"] }, annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: "get_gap", title: "Is it cheap right now?", description: "Pool price vs fair value in bps (negative = pool below fair = cheap to buy) for one symbol, or for every supported stock sorted from cheapest when symbol is omitted.", inputSchema: { type: "object", properties: { symbol: SYM, limit: { type: "number", description: "max rows when listing (default 10)" } } }, annotations: { readOnlyHint: true, openWorldHint: true } },
  { name: "get_swap_link", title: "Fair Swap link", description: "A one-click NAVigator Fair Swap link (Aerodrome, Base) prefilled with symbol, side and amount. The user reviews the live quote vs fair value and signs in their own wallet. Nothing is executed by this tool.", inputSchema: { type: "object", properties: { symbol: SYM, side: { type: "string", enum: ["buy", "sell"] }, amount: { type: "number", description: "USDC to spend when buying, tokens when selling" } }, required: ["symbol"] }, annotations: { readOnlyHint: true } },
  { name: "list_stocks", title: "Supported stocks", description: "Every tokenized stock NAVigator quotes, with token and pool addresses.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
];

export interface McpCtx { snap: () => any; origin: string; corporate: (n: any) => CorporateHint | null; badges: (n: any) => any }
type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };
const ok = (id: any, result: any) => ({ jsonrpc: "2.0", id, result });
const err = (id: any, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (o: any, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(o, null, 1) }], structuredContent: o, isError });

function call(name: string, a: any, c: McpCtx) {
  const snap = c.snap();
  if (!snap) return text({ error: "live data not ready yet, retry in a few seconds" }, true);
  if (name === "list_stocks") return text({ stocks: snap.names.map((n: any) => ({ symbol: n.symbol, token: n.token, pool: n.pool, hyperliquid: n.hlCoin })) });
  if (name === "get_gap" && !a?.symbol) {
    const rows = snap.names.map((n: any) => gapRow(n, c.origin)).filter((r: any) => r.gapBps != null).sort((x: any, y: any) => x.gapBps - y.gapBps);
    return text({ timestamp: snap.ts, block: snap.block, note: "gapBps < 0: pool below fair (cheap to buy); > 0: above fair (cheap to sell). Pool fee not included.", rows: rows.slice(0, Math.min(50, Math.max(1, Number(a?.limit) || 10))) });
  }
  const n = findName(snap, a?.symbol);
  if (!n) return text({ error: `unknown symbol ${String(a?.symbol ?? "").slice(0, 20)}; call list_stocks` }, true);
  if (name === "get_fair_value") return text({ ...fairPayload(snap, n, { origin: c.origin, corporate: c.corporate(n) }), partners: c.badges(n) });
  if (name === "get_gap") { const r = gapRow(n, c.origin); const g = r.gapBps; return text({ ...r, cheapNow: g != null && g < 0, answer: g == null ? `No fair value for ${n.symbol} right now.` : Math.abs(g) < 1 ? `${n.symbol} is at fair value.` : g < 0 ? `${n.symbol} pool is ${(-g).toFixed(1)} bps below fair value: cheap to buy (before the pool fee).` : `${n.symbol} pool is ${g.toFixed(1)} bps above fair value: expensive to buy, good to sell.`, timestamp: snap.ts }); }
  if (name === "get_swap_link") { const side = a?.side === "sell" ? "sell" : "buy"; const amt = Number(a?.amount); return text({ symbol: n.symbol, side, url: swapLink(c.origin, n.symbol, side, amt > 0 ? amt : undefined), note: "Opens NAVigator Fair Swap: live quote vs fair value, signed in the user's own wallet. Not available to US persons." }); }
  return null;
}

export function handleMcp(body: any, c: McpCtx): { status: number; json?: any } {
  if (Array.isArray(body)) return { status: 400, json: err(null, -32600, "batching is not supported") };
  const m = body as Rpc;
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return { status: 400, json: err(m?.id, -32600, "invalid JSON-RPC request") };
  if (m.id === undefined) return { status: 202 }; // notification (e.g. notifications/initialized)
  switch (m.method) {
    case "initialize": {
      const want = m.params?.protocolVersion; const v = PROTOCOLS.includes(want) ? want : PROTOCOLS[0];
      return { status: 200, json: ok(m.id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "navigator-fair-value", title: "NAVigator fair value", version: "0.2.0" }, instructions: "Ask whether a Coinbase tokenized stock on Base is cheap vs its 24/7 fair value (get_gap), get the full fair-value record (get_fair_value), or a Fair Swap link (get_swap_link). Read-only." }) };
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
