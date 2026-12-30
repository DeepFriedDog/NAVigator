/**
 * Machine-readable discovery documents for agents and x402 directories (x402scan, Agent402, 402 Index, x402dash).
 * Pure functions of the x402 config and the public origin: no secrets, no strategy parameters.
 *   GET /openapi.json        OpenAPI 3.1, paid operations carry x-payment-info + a 402 response (x402scan discovery spec).
 *                            Every paid operation declares an input schema (parameters, or an empty-object requestBody when the
 *                            route takes no inputs), and symbol routes are listed under a concrete example URL (NVDAc) because
 *                            x402scan probes and registers OpenAPI path keys literally (a "{symbol}" key became /fair/%7Bsymbol%7D).
 *   GET /.well-known/x402    service manifest: resources[] with accepts[] in the shape the paid 402s return
 *   GET /.well-known/x402-payto.json  payout address (X402_PAY_TO), Base USDC, pointer to the manifest
 *   GET /robots.txt          allows crawlers onto public docs/manifests
 *   GET /llms.txt            short plain-text guide with route prices
 */
import { requirements, X402_ROUTE_AMOUNT, USDC, type X402Cfg } from "./x402.js";
import { COVERAGE, COVERAGE_TEXT, SYMBOL_FORMS } from "./coverage.js";
import { VERSION } from "../version.js";
import { FREE_UNTIL_DEFAULT } from "./free-mode.js";

export interface DiscoveryOpt { freeMode?: boolean }

const CONTACT = "wgx7pz4p@mail.grokbot.com";
const EXAMPLE_SYMBOL = "NVDAc";
const usd = (atomic: string) => (Number(atomic) / 1e6).toFixed(6);
const usdShort = (atomic: string) => `$${Number(atomic) / 1e6}`;

interface PaidDef { path: string; template: string; pathTemplate?: string; operationId: string; summary: string; description: string; amount: string; symbol: boolean; query?: { name: string; description: string; example: string; enum?: string[] }[] }

function paidDefs(c: X402Cfg): PaidDef[] {
  return [
    { path: "/api/x402/fair", template: "/api/x402/fair", operationId: "fairAll", summary: "Fair value for all Coinbase tokenized stocks on Base", description: `One row per stock for ${COVERAGE_TEXT}: Aerodrome pool price vs 24/7 Hyperliquid fair value, gap in bps, and a Fair Swap link (pool fields null for fair-value-only names). Each pooled row also has \`executable\` (executable buy and sell vs fair at $100 and $1,000, pool fee and price impact included) and \`thinPool\` (true when one side of the pool is thin, so the pool-mid gap is not a tradable premium). Not available to US persons.`, amount: c.amount, symbol: false },
    { path: "/api/x402/fair/" + EXAMPLE_SYMBOL, pathTemplate: "/api/x402/fair/{symbol}", template: "/api/x402/fair/" + EXAMPLE_SYMBOL, operationId: "fairOne", summary: "Fair value for one tokenized stock", description: `Pool vs 24/7 fair value for one Coinbase tokenized stock, with NAV, dividend and identity checks and a net quote after costs. Adds \`executable\` (executable buy and sell vs fair at $100 and $1,000, pool fee and price impact included) and \`thinPool\` (true when one side of the pool is thin, so the pool-mid gap is not a tradable premium). Path: ${SYMBOL_FORMS}; ${COVERAGE.total} names covered. Not available to US persons.`, amount: c.amount, symbol: true },
    { path: "/api/x402/check/" + EXAMPLE_SYMBOL, pathTemplate: "/api/x402/check/{symbol}", template: "/api/x402/check/" + EXAMPLE_SYMBOL, operationId: "preTradeCheck", summary: "Pre-trade check: go, caution, no-go or block", description: `Is this Aerodrome swap above or below 24/7 fair value after pool fee, price impact and gas? Returns a verdict plus the all-in net edge in bps. Path: ${SYMBOL_FORMS}; needs an Aerodrome pool (${COVERAGE.withPool} of ${COVERAGE.total} covered names). Not available to US persons.`, amount: X402_ROUTE_AMOUNT.check, symbol: true, query: [{ name: "side", description: "buy or sell. Defaults to buy.", example: "buy", enum: ["buy", "sell"] }, { name: "amount", description: "Human-unit size in USDC (buy) or tokens (sell). Defaults to 1000.", example: "1000" }] },
    { path: "/api/x402/guard", template: "/api/x402/guard", operationId: "swapGuard", summary: "Swap guard: ok, warn or block before a swap", description: `One call before a tokenized-stock swap on Base. Compares the executable Aerodrome price at your USD size with 24/7 fair value and answers ok, warn or block with reasons (thin pool, closed-market stale reference, perp feed issues, pool cannot fill, fair value only), plus a suggested limit price. Defaults: ok up to 50 bps worse than fair, warn up to 150, block above; override with okBps and warnBps. Token: ${SYMBOL_FORMS}. Query sizeUsd (alias: amount). Price-quality check only, not investment advice. Not available to US persons.`, amount: X402_ROUTE_AMOUNT.guard, symbol: false, query: [{ name: "token", description: "Token symbol (NVDAc), ticker (NVDA, $NVDA) or token address. Required.", example: EXAMPLE_SYMBOL }, { name: "side", description: "buy or sell. Defaults to buy.", example: "buy", enum: ["buy", "sell"] }, { name: "sizeUsd", description: "Swap size in USD. Defaults to 1000, max 100000.", example: "1000" }, { name: "amount", description: "Alias of sizeUsd (USD). Same meaning as get_net_quote's amount.", example: "1000" }, { name: "expectedPrice", description: "Optional expected price per token in USDC.", example: "157.2" }, { name: "maxSlippageBps", description: "Optional tolerance in bps (vs expectedPrice if given, else replaces the ok band).", example: "50" }, { name: "okBps", description: "ok threshold, bps worse than fair. Default 50.", example: "50" }, { name: "warnBps", description: "warn threshold, bps worse than fair; above is block. Default 150.", example: "150" }] },
    { path: "/api/x402/guard/batch", template: "/api/x402/guard/batch", operationId: "swapGuardBatch", summary: "Batch swap guard: up to 10 swaps in one call", description: `The swap guard for an agent's basket: up to 10 items (TOKEN[:buy|sell][:usd]) in one call, each answered ok, warn or block with reasons, executable Aerodrome price vs 24/7 fair value at that size, suggested limit, and the Proof of Stock issuer / look-alike check. Token: ${SYMBOL_FORMS}. Price-quality check only, not investment advice. Not available to US persons.`, amount: X402_ROUTE_AMOUNT.guardBatch, symbol: false, query: [{ name: "tokens", description: "Comma-separated, up to 10: TOKEN[:buy|sell][:usd]. Required.", example: "NVDAc,AAPLc:sell,TSLAc:buy:2500" }, { name: "side", description: "Default side. Defaults to buy.", example: "buy", enum: ["buy", "sell"] }, { name: "sizeUsd", description: "Default USD size. Defaults to 1000, max 100000.", example: "1000" }, { name: "okBps", description: "ok threshold, bps worse than fair. Default 50.", example: "50" }, { name: "warnBps", description: "warn threshold; above is block. Default 150.", example: "150" }] },
    { path: "/api/x402/guard/exit-curve", template: "/api/x402/guard/exit-curve", operationId: "exitCurve", summary: "Exit curve: executable price vs fair by size", description: `Executable Aerodrome price vs 24/7 fair value at $100, $1k, $10k and $50k (sell by default) and the largest size that stays within the ok threshold. Token: ${SYMBOL_FORMS}. Price-quality check only, not investment advice. Not available to US persons.`, amount: X402_ROUTE_AMOUNT.exitCurve, symbol: false, query: [{ name: "token", description: "Token symbol (NVDAc), ticker (NVDA, $NVDA) or token address. Required.", example: EXAMPLE_SYMBOL }, { name: "side", description: "sell (default) = exit cost; buy = entry cost.", example: "sell", enum: ["buy", "sell"] }, { name: "okBps", description: "ok threshold, bps worse than fair. Default 50.", example: "50" }, { name: "warnBps", description: "warn threshold; above is block. Default 150.", example: "150" }] },
    { path: "/api/x402/snapshot", template: "/api/x402/snapshot", operationId: "marketSnapshot", summary: "Batch snapshot of all covered tokenized stocks", description: `All ${COVERAGE.total} covered names in one call (${COVERAGE.withPool} with an Aerodrome pool, the rest fair value only): fair vs pool, all-in net edge at $1,000, a go/no-go for a default buy, session and corporate-action flags, plus \`executable\` and \`thinPool\` (size-aware executable buy/sell vs fair at $100 and $1,000). Not available to US persons.`, amount: X402_ROUTE_AMOUNT.snapshot, symbol: false },
    { path: "/api/x402/afterhours", template: "/api/x402/afterhours", operationId: "afterHoursBoard", summary: "Weekend and after-hours confidence board", description: "Official NAV feeds hold the last close outside US hours while Aerodrome keeps trading. Returns a confidence and staleness summary, live 24/7 fair vs pool, per stock. Not available to US persons.", amount: X402_ROUTE_AMOUNT.afterhours, symbol: false },
  ];
}

/** Empty-object input schema for paid GET routes that take no inputs (x402scan: "Paid endpoint is missing an input schema"). */
const noInputBody = { required: false, description: "No request body. This GET route takes no inputs.", content: { "application/json": { schema: { type: "object", properties: {}, additionalProperties: false } } } };
const afterHoursQuery = { name: "days", in: "query", required: false, description: "Lookback in days for closed-hours pool samples, 1-14. Defaults to 7.", schema: { type: "string", example: "7" }, example: "7" };
const jsonOut = (description: string) => ({ description, content: { "application/json": { schema: { type: "object", additionalProperties: true, description: "NAVigator JSON payload. See https://github.com/DeepFriedDog/NAVigator for field notes." } } } });

export function openapiDoc(c: X402Cfg, origin: string, opt: DiscoveryOpt = {}): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  if (c.payTo) {
    for (const d of paidDefs(c)) {
      const parameters: unknown[] = [];
      // Concrete example path (e.g. /api/x402/fair/NVDAc) so discovery probes hit a real symbol; x-path-template keeps the
      // canonical template (/api/x402/fair/{symbol}) for clients that substitute their own symbol.
      if (d.operationId === "afterHoursBoard") parameters.push(afterHoursQuery);
      for (const q of d.query ?? []) parameters.push({ name: q.name, in: "query", required: false, description: q.description, schema: { type: "string", ...(q.enum ? { enum: q.enum } : {}), example: q.example }, example: q.example });
      const noInput = parameters.length === 0 ? { requestBody: noInputBody } : {};
      const tmpl = d.pathTemplate ? { "x-path-template": d.pathTemplate } : {};
      paths[d.path] = { get: { operationId: d.operationId, summary: d.summary, description: d.description, tags: ["Paid (x402)"], "x-payment-info": { price: { mode: "fixed", currency: "USD", amount: usd(d.amount) }, protocols: [{ x402: {} }] }, ...tmpl, ...(parameters.length ? { parameters } : {}), ...noInput, responses: { "200": jsonOut("Fair-value data"), "402": { description: "Payment Required. x402 v2 requirements in the PAYMENT-REQUIRED header and JSON body: exact scheme, USDC on Base." } } } };
    }
  }
  // Free symbol routes are listed under the concrete example URL too (x402scan registers OpenAPI path keys literally); x-path-template keeps the canonical template.
  const free = (operationId: string, summary: string, description: string, pathTemplate?: string) => ({ get: { operationId, summary, description, tags: ["Free"], security: [], ...(pathTemplate ? { "x-path-template": pathTemplate } : {}), responses: { "200": jsonOut("JSON payload") } } });
  paths["/api/fair"] = free("freeFairAll", "Fair value, free tier", `Same data as the paid fair route, free for ${c.freePerMin} calls per minute per IP, then 402.`);
  paths["/api/fair/" + EXAMPLE_SYMBOL] = free("freeFairOne", "Fair value for one stock, free tier", `Free for ${c.freePerMin} calls per minute per IP, then 402. Any covered symbol, plain ticker or token address works in place of ${EXAMPLE_SYMBOL} (/api/fair/{symbol}); ${COVERAGE.total} names covered.`, "/api/fair/{symbol}");
  paths["/api/check/" + EXAMPLE_SYMBOL] = free("freeCheck", "Pre-trade check, free tier", "Free for 2 calls per minute per IP, then 402. Any covered symbol with an Aerodrome pool (" + COVERAGE.withPool + " names), plain ticker or token address works in place of " + EXAMPLE_SYMBOL + " (/api/check/{symbol}).", "/api/check/{symbol}");
  paths["/api/guard"] = free("freeGuard", "Swap guard, free tier", opt.freeMode
    ? `Same as the paid swap guard (query: token, side, sizeUsd or amount, expectedPrice, maxSlippageBps, okBps, warnBps, signed), free during the distribution test until ${FREE_UNTIL_DEFAULT} (10 calls per minute per IP, then 429). Add signed=1 for an Ed25519-signed report block. Paid twin GET /api/x402/guard still accepts payment.`
    : "Same as the paid swap guard (query: token, side, sizeUsd or amount, expectedPrice, maxSlippageBps, okBps, warnBps, signed), free for 10 calls per minute per IP, then 402. Add signed=1 for an Ed25519-signed report block (public key at /.well-known/navigator-report-key.json).");
  paths["/.well-known/navigator-report-key.json"] = free("reportKey", "Public key for signed guard reports", "Ed25519 public key, key id, signing rules and rotation note for guard results requested with signed=1 (report: sha256, sig, keyId, signedAt, alg).");
  paths["/.well-known/x402-payto.json"] = free("x402Payto", "x402 payout address", "Configured X402_PAY_TO receiver, Base network, USDC asset, and a pointer to /.well-known/x402. No secrets.");
  paths["/robots.txt"] = { get: { operationId: "robots", summary: "robots.txt", description: "Allows discovery of public docs and manifests (OpenAPI, llms.txt, /.well-known/, MCP).", tags: ["Free"], security: [], responses: { "200": { description: "text/plain" } } } };
  paths["/api/guard/exit-curve"] = free("freeExitCurve", "Exit curve: price vs fair by size, free tier", "Executable price vs fair value at $100, $1k, $10k and $50k (query: token, side=sell|buy, okBps, warnBps) and the largest size that stays within the ok threshold. Free, 6 calls per minute per IP (then 429). Paid twin: GET /api/x402/guard/exit-curve.");
  paths["/api/guard/batch"] = free("freeGuardBatch", "Batch swap guard, free tier", opt.freeMode
    ? `Same as the paid batch guard (tokens=TOKEN[:buy|sell][:usd],... up to 10, signed), free during the distribution test until ${FREE_UNTIL_DEFAULT} (2 calls per minute per IP, then 429). Paid twin GET /api/x402/guard/batch still accepts payment.`
    : "Same as the paid batch guard (tokens=TOKEN[:buy|sell][:usd],... up to 10, signed), free for 2 calls per minute per IP, then 402. Add signed=1 for a signed report block.");
  paths["/api/afterhours"] = free("freeAfterHours", "After-hours board, free", "Weekend and after-hours board, free.");
  paths["/api/verdict"] = { get: { operationId: "executedSwapVerdict", summary: "Post-swap verdict for a Base transaction", description: "Given a Base tx hash, finds Aerodrome swaps of covered tokenized stocks in that transaction and grades the executed price vs NAVigator fair value at that block (history, else Hyperliquid 1m candle × multiplier). Always free, 20/min per IP. Also GET /api/verdict/tx/{hash}. MCP tool check_executed_swap.", tags: ["Free"], security: [], parameters: [{ name: "tx", in: "query", required: true, description: "Base transaction hash (0x… 32 bytes).", schema: { type: "string", example: "0x" + "ab".repeat(32) } }], responses: { "200": jsonOut("Post-swap verdict") } } };
  paths["/api/usage"] = free("usageSummary", "Own usage summary", "Aggregated request counts (per day, per MCP tool, distinct hashed callers, bot vs likely-real). No raw IPs.");
  paths["/mcp"] = { post: { operationId: "mcp", summary: "MCP server (Streamable HTTP, stateless, JSON-RPC)", description: opt.freeMode
    ? `MCP is free during the distribution test until ${FREE_UNTIL_DEFAULT}: handshake and every tool (including check_swaps, get_exit_curve, signed check_swap, check_executed_swap) run on MCP, rate-limited per IP. x402 HTTP twins still accept payment. POST JSON-RPC 2.0.`
    : "Freemium MCP: handshake (initialize, ping, tools/list), get_proof and check_executed_swap are unlimited. Basic single-ticker reads are free up to MCP_FREE_PER_DAY (default 30) per IP per UTC day. Batch guard, exit curve and Ed25519-signed verdicts convert to the matching paid GET /api/x402/* route as an MCP tool error (isError). POST JSON-RPC 2.0.", tags: ["Free"], security: [], requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { jsonrpc: { type: "string", example: "2.0" }, id: { type: "integer", example: 1 }, method: { type: "string", example: "tools/list" }, params: { type: "object" } }, required: ["jsonrpc", "method"] } } } }, responses: { "200": jsonOut("JSON-RPC response") } } };
  const net = c.network, asset = USDC[net]?.asset;
  return {
    openapi: "3.1.0",
    info: {
      title: "NAVigator fair value for tokenized stocks on Base",
      version: VERSION,
      description: opt.freeMode
        ? `Fair Swap for Coinbase tokenized stocks on Base. Covers ${COVERAGE_TEXT}. Compares the Aerodrome pool with 24/7 Hyperliquid fair value, with NAV, dividend and identity checks. Distribution test until ${FREE_UNTIL_DEFAULT}: MCP tools and HTTP guard routes are free (rate-limited). x402 paid twins still accept USDC on Base. Not available to US persons.`
        : `Fair Swap for Coinbase tokenized stocks on Base. Covers ${COVERAGE_TEXT}. Compares the Aerodrome pool with 24/7 Hyperliquid fair value, with NAV, dividend and identity checks. Pay per call in USDC on Base over x402. Not available to US persons.`,
      "x-guidance": opt.freeMode
        ? `Start with GET /api/guard?token=${EXAMPLE_SYMBOL}&side=buy&sizeUsd=1000 (free during the test), POST ${origin}/mcp, or GET /api/verdict/tx/{hash} to grade a filled swap. Paid /api/x402/* twins still answer 402 until paid. Symbols: ${SYMBOL_FORMS}; ${COVERAGE_TEXT}. The service returns HTTP 451 to persons in the United States.`
        : `Start with GET /api/x402/check/${EXAMPLE_SYMBOL}?side=buy&amount=1000 for a go/no-go on one swap, GET /api/x402/guard for the swap guard, GET /api/x402/snapshot for all names, or GET /api/x402/fair/{symbol} for the raw fair-value record. Paid routes answer HTTP 402 with x402 v2 requirements (exact scheme, USDC on Base, eip155:8453); sign and resend with the PAYMENT-SIGNATURE header. MCP at ${origin}/mcp is freemium (handshake free; basic reads capped per IP per day; pro tools convert to these paid routes). Symbols: ${SYMBOL_FORMS}; ${COVERAGE_TEXT}. The service returns HTTP 451 to persons in the United States.`,
      contact: { name: "NAVigator", url: "https://github.com/DeepFriedDog/NAVigator", email: CONTACT },
      license: { name: "MIT", url: "https://github.com/DeepFriedDog/NAVigator/blob/main/LICENSE" },
    },
    servers: [{ url: origin }],
    ...(c.payTo ? { "x-x402": { version: 2, scheme: "exact", network: net, asset, payTo: c.payTo } } : {}),
    paths,
  };
}

export function x402Manifest(c: X402Cfg, origin: string, opt: DiscoveryOpt = {}): Record<string, unknown> {
  if (!c.payTo) return { x402Version: 2, resources: [] };
  const resources = paidDefs(c).map((d) => ({ resource: origin + d.template, method: "GET", description: d.description, accepts: [requirements(c, d.amount)] }));
  return { x402Version: 2, name: "NAVigator", description: opt.freeMode
    ? `Fair value for ${COVERAGE_TEXT}. Distribution test until ${FREE_UNTIL_DEFAULT}: MCP and HTTP guard routes are free (rate-limited); these x402 resources still accept USDC payment. Not available to US persons.`
    : `Fair value for ${COVERAGE_TEXT}, pay per call in USDC over x402. Not available to US persons.`, openapi: origin + "/openapi.json", mcp: origin + "/mcp", repository: "https://github.com/DeepFriedDog/NAVigator", resources };
}

export function llmsTxt(c: X402Cfg, origin: string, opt: DiscoveryOpt = {}): string {
  const L: string[] = [
    "# NAVigator",
    "",
    opt.freeMode
      ? `> Fair value for Coinbase tokenized stocks on Base: Aerodrome pool vs 24/7 Hyperliquid fair value, with NAV, dividend and identity checks. Distribution test until ${FREE_UNTIL_DEFAULT}: MCP tools and HTTP guard routes are free (rate-limited per IP). x402 paid twins still accept USDC on Base. Not available to US persons (HTTP 451).`
      : "> Fair value for Coinbase tokenized stocks on Base: Aerodrome pool vs 24/7 Hyperliquid fair value, with NAV, dividend and identity checks. Pay per call in USDC on Base over x402. Not available to US persons (HTTP 451).",
    "",
    `Coverage: ${COVERAGE_TEXT}. Symbols: ${SYMBOL_FORMS}.`,
    "",
    "Gap fields: `gapBps` is the pool MID vs fair. `executable.sizes` gives the executable buy and sell vs fair at $100 and $1,000 (pool fee and price impact included). `thinPool: true` means one side of the pool is thin, so the mid gap is not a tradable premium.",
    "",
    opt.freeMode
      ? "Swap guard: `GET /api/guard?token=NVDAc&side=buy&sizeUsd=1000` (free during the test, 10/min then 429) answers ok, warn or block before a swap. Defaults: ok when the executable price is at most 50 bps worse than fair, warn up to 150, block above that or when the pool cannot fill the size; override with okBps and warnBps. Batch: `GET /api/guard/batch?tokens=NVDAc,AAPLc:sell,TSLAc:buy:2500` (free, 2/min then 429). Paid twins under `/api/x402/guard*` still accept payment. Price-quality check only, not investment advice."
      : "Swap guard: `GET /api/x402/guard?token=NVDAc&side=buy&sizeUsd=1000` answers ok, warn or block before a swap. Defaults: ok when the executable price is at most 50 bps worse than fair, warn up to 150, block above that or when the pool cannot fill the size; override with okBps and warnBps. Batch: `GET /api/x402/guard/batch?tokens=NVDAc,AAPLc:sell,TSLAc:buy:2500` checks up to 10 swaps in one call. Price-quality check only, not investment advice. The result also carries the Proof of Stock issuer / look-alike check (proofofstock.com), reported as returned: unknown means it could not be read, never verified.",
    "",
    "Post-swap verdict: `GET /api/verdict/tx/{hash}` (always free) grades the executed Aerodrome price of a covered tokenized-stock swap vs fair value at that block. MCP tool `check_executed_swap`.",
    "",
    "## Paid routes (x402 v2, exact, USDC on Base eip155:8453)",
  ];
  if (c.payTo) for (const d of paidDefs(c)) L.push(`- [GET ${d.pathTemplate ?? d.path}](${origin}${d.template}): ${d.summary}, ${usdShort(d.amount)} per call${opt.freeMode ? " (optional during the test; HTTP guard twins are free)" : ""}`);
  L.push("", "## Free", opt.freeMode
    ? `- [MCP server](${origin}/mcp): Streamable HTTP, POST JSON-RPC. All tools (including check_swaps, get_exit_curve, signed check_swap, check_executed_swap) are free until ${FREE_UNTIL_DEFAULT}, rate-limited per IP.`
    : `- [MCP server](${origin}/mcp): Streamable HTTP, POST JSON-RPC. Handshake (initialize, ping, tools/list), get_proof and check_executed_swap are unlimited. Basic single-ticker tools are free up to a per-IP daily cap (MCP_FREE_PER_DAY, default 30). check_swaps, get_exit_curve and signed check_swap convert to the paid HTTP routes above as an MCP tool error.`,
  `- [Post-swap verdict](${origin}/api/verdict/tx/{hash}): grade a filled Base swap vs fair value`,
  `- [Usage](${origin}/usage): own request counts (no raw IPs)`,
  `- [OpenAPI](${origin}/openapi.json)`,
  `- [Paid calls](${origin}/paid-calls): every x402 payment read from Base; team tests and automated/verifier wallets marked`,
  `- [x402 manifest](${origin}/.well-known/x402)`,
  `- [x402 pay-to](${origin}/.well-known/x402-payto.json)`,
  `- [robots.txt](${origin}/robots.txt)`,
  `- [Free tier](${origin}/api/fair): ${c.freePerMin} calls per minute per IP, then 402`,
  "", "## Source", "- https://github.com/DeepFriedDog/NAVigator (MIT)", "- Official MCP Registry: io.github.DeepFriedDog/navigator", "");
  return L.join("\n");
}

/** Payout discovery for x402 routers. Address comes from X402_PAY_TO (env); never a hardcoded secret. */
export function x402Payto(c: X402Cfg, origin: string): Record<string, unknown> {
  const host = (() => { try { return new URL(origin).host; } catch { return origin.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); } })();
  const u = USDC[c.network];
  return {
    version: 1,
    x402Version: 2,
    domain: host,
    network: c.network,
    asset: u?.asset ?? null,
    assetName: u?.name ?? "USDC",
    scheme: "exact",
    manifest: `${origin.replace(/\/$/, "")}/.well-known/x402`,
    openapi: `${origin.replace(/\/$/, "")}/openapi.json`,
    status: c.payTo ? "live" : (c.pending ? "pending" : "coming soon"),
    payTo: c.payTo ? [{ address: c.payTo, network: c.network, namespace: "eip155", asset: u?.asset ?? null }] : [],
  };
}

/** Public discovery only — no market data. */
export function robotsTxt(): string {
  return [
    "# NAVigator — public discovery for agents, MCP directories and x402 routers.",
    "# Market-data routes remain subject to the service geo-block and rate limits.",
    "User-agent: *",
    "Allow: /openapi.json",
    "Allow: /llms.txt",
    "Allow: /.well-known/",
    "Allow: /mcp",
    "Allow: /api/mcp/tools",
    "Allow: /skill.md",
    "Allow: /robots.txt",
    "Allow: /usage",
    "Allow: /api/usage",
    "Allow: /paid-calls",
    "Allow: /api/paid-calls",
    "Allow: /",
    "",
  ].join("\n");
}
