/**
 * Read-only dashboard + JSON API. No secrets, no wallet keys, no signing.
 * Data source priority: local recorder (data/latest.json, if < 2 min old) -> in-process live collector (public APIs; default on)
 * -> bundled demo snapshot (data/demo/). Listens on $PORT (Railway) or DASHBOARD_PORT (default 8787).
 * Geo-block: US (+territories) -> HTTP 451. Country = OFFLINE lookup (bundled geoip-country DB, no API key) of the client IP
 * (X-Real-IP, else the rightmost X-Forwarded-For entry, else the socket IP; see src/api/geo.ts). The ?geo=XX override only works
 * with GEO_DEV_OVERRIDE=1 outside production, and client-sendable country headers are ignored unless GEO_TRUST_COUNTRY_HEADERS=1.
 */
import http from "node:http";
import geoip from "geoip-country";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, PERSIST_DIR, ROOT, loadConfig, lpNames, strategySource } from "../config.js";
import { Collector, type Snapshot } from "../recorder/collector.js";
import { readJson } from "../util.js";
import { builderCode, dataSuffix } from "../attribution/builderCode.js";
import { buildMintPlan } from "../exec/lp-plan.js";
import { makeClient } from "../data/aerodrome.js";
import { REVERT_HINTS, allowanceAndBalance, buildSwapTxs, fromRaw, gasCheck, legs, minOut, quote, quoteAmountParam, toRaw, whyReverted, type Side, type SwapName } from "../swap/swap.js";
import { AttributionStats } from "../stats/attribution.js";
import { HistoryStore } from "./history.js";
import { allNames, fairPayload, findName, gapRow } from "../api/fair.js";
import { badgeOpts, badgeSvg, embedHtml } from "../api/badge.js";
import { pretradeDecision, pretradeMethod } from "../api/pretrade.js";
import { marketSnapshot } from "../api/snapshot.js";
import { executableGap } from "../api/executable.js";
import { pos as posClient } from "../partners/pos-gate.js";
import { clientIpFrom, countryFrom } from "../api/geo.js";
import { buildExitCurve } from "../api/exit.js";
import { ReportSigner } from "../api/report.js";
import { evaluateGuard, parseGuardArgs, parseGuardBatch, summarizeBatch, GUARD_BATCH_MAX, type GuardExec } from "../api/guard.js";
import { b64, blockedRegionPaidAction, checkFacilitator, gate, paidRoute, paymentInfo, paymentRequired, PAYMENT_REQUEST_HEADERS, x402Config, X402_ROUTE_AMOUNT, type FacilitatorStatus } from "../api/x402.js";
import { handleMcpAsync, TOOLS, MCP_HANDSHAKE, mcpFreePerDay } from "../api/mcp.js";
import { llmsTxt, openapiDoc, x402Manifest, x402Payto, robotsTxt } from "../api/discovery.js";
import { DailyCounter, TtlCache } from "../api/cache.js";
import { AlertStore, atom, events as alertEvents, netAtom } from "../alerts/alerts.js";
import { PaperEngine, netEvents, paperParams } from "../paper/engine.js";
import { PartnerBadges } from "../partners/badges.js";
import { Fills } from "../stats/fills.js";
import { afterHoursBoard, afterHoursConfidence, sessionBadge } from "../proof/afterhours.js";
import { quoteNet } from "../swap/net.js";
import { tradeChecks } from "../partners/checks.js";
import { cardPng, cardSvg, proofOf } from "../proof/card.js";
import { PaperLp } from "../paper/lp-ledger.js";
import { Treasury, nextBuyPlan } from "../treasury/treasury.js";
import { paidCalls } from "../treasury/paid-calls.js";
import { hip3TakerBps } from "../paper/costs.js";
import { VERSION } from "../version.js";
import { freeMode, freeModeInfo } from "../api/free-mode.js";
import { UsageStore, applyHeaders, hashCaller, hasPaymentResponse, shouldLogPath, usageKind, usagePageHtml } from "../api/usage.js";
import { verdictForTx } from "../api/verdict.js";

const cfg = loadConfig();
const PORT = Number(process.env.PORT || process.env.DASHBOARD_PORT || 8787);
const LIVE = process.env.LIVE_COLLECT !== "0";
const POLL = Number(process.env.DASH_POLL_SECONDS || 30) * 1000;
const PUB = path.join(ROOT, "src", "dashboard", "public");

let live: Snapshot | null = null; let liveErr: string | null = null;
const store = new HistoryStore(cfg, path.join(PERSIST_DIR, "history"), path.join(DATA_DIR, "demo", "history-seed.jsonl"));
function remember(snap: any) { store.record(snap); }
const rpc = makeClient(cfg.rpcUrls);
const CODE = builderCode(); const SUFFIX = dataSuffix();
const stats = CODE && SUFFIX ? new AttributionStats(cfg, rpc, CODE, SUFFIX, PERSIST_DIR) : null;
if (stats && process.env.STATS_SCAN !== "0") { const loop = async () => { await stats.sync(); setTimeout(loop, cfg.stats.pollSeconds * 1000); }; loop(); }

const X402 = x402Config();
const usage = new UsageStore(path.join(PERSIST_DIR, "usage"));
// Signed guard reports (opt-in): the Ed25519 private key only ever lives in this environment variable; with no key results stay unsigned.
const signer = new ReportSigner(process.env.REPORT_SIGNING_KEY, process.env.REPORT_SIGNING_KEY_ID);
const wantSigned = (v: unknown) => v === true || /^(1|true|yes)$/i.test(String(v ?? ""));
const signedIf = <T extends object>(body: T, want: boolean) => (want ? signer.sign(body) : body);
// facilitator health (authenticated GET /supported), refreshed every 30 min while payments are on; status only, never credentials
let facStatus: FacilitatorStatus | null = null;
if (X402.payTo) { const chk = () => checkFacilitator(X402).then((st) => { facStatus = st; }).catch(() => {}); chk(); setInterval(chk, 30 * 60_000).unref(); }
const alerts = new AlertStore(PERSIST_DIR);
const partners = new PartnerBadges(PERSIST_DIR, () => (current().snap?.names ?? []).map((n: any) => ({ symbol: n.symbol, token: n.token })));
if (process.env.PARTNERS !== "0") partners.start();
const fills = stats ? new Fills(cfg, rpc, CODE!, PERSIST_DIR, (sym, t) => store.fairAt(sym, t), cfg.hyperliquid.info,
  (sym) => current().snap?.names?.find((n: any) => n.symbol === sym)?.multiplier ?? null,
  (sym) => { const n = current().snap?.names?.find((x: any) => x.symbol === sym); return n ? (n.poolMeta.stockIsToken1 ? n.poolMeta.dec1 : n.poolMeta.dec0) : 8; }) : null;
if (fills) { const loop = async () => { await fills.sync(stats!.cache.txs).catch(() => {}); setTimeout(loop, 60_000); }; setTimeout(loop, 20_000); }
setInterval(() => store.prune(), 3600_000).unref();
// Paper trading, no real money: executable $1k quotes + HL hedge -> net edge per stock; simulated positions in PERSIST_DIR/paper
const HL_INFO = cfg.hyperliquid.info;
const hlPost = (body: any) => fetch(HL_INFO, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) }).then((r) => { if (!r.ok) throw new Error(`HL ${r.status}`); return r.json(); });
const PP = paperParams();
const paper = new PaperEngine(PERSIST_DIR, PP, {
  snap: () => liveSnap(),
  quoteBuy: async (n, usd) => { const q = await quote(rpc, cfg, swapName(liveSnap(), n.symbol), "buy", BigInt(Math.round(usd * 1e6))); return { tokensOut: q.amountOutHuman, poolMid: q.midBefore }; },
  quoteSell: async (n, tokens) => { const sn = swapName(liveSnap(), n.symbol); const q = await quote(rpc, cfg, sn, "sell", BigInt(Math.floor(tokens * 10 ** sn.tokenDecimals))); return q.amountOutHuman; },
  book: async (coin) => { const d: any = await hlPost({ type: "l2Book", coin }); const [b, a] = d?.levels ?? []; const m = (x: any[]) => (x ?? []).map((l: any) => ({ px: Number(l.px), sz: Number(l.sz) })).filter((l) => l.px > 0 && l.sz > 0); const bids = m(b), asks = m(a); return bids.length && asks.length ? { bids, asks } : null; },
  hlMeta: async () => { const d: any = await hlPost({ type: "meta", dex: cfg.names[0]?.hlCoin?.split(":")[0] ?? "xyz" }); return Object.fromEntries((d?.universe ?? []).map((u: any) => [u.name, { deployerFeeScale: Number(u.deployerFeeScale ?? 1), growthMode: u.growthMode === "enabled" }])); },
});
if (LIVE && process.env.PAPER_ENABLED !== "0") paper.start();
// 9. Public paper-LP ledger: steps the LP sim accounting on every live snapshot (no orders, no keys)
const paperLp = new PaperLp(cfg, PERSIST_DIR, lpNames(cfg).map((n) => n.symbol));
if (LIVE && process.env.PAPER_LP !== "0") setInterval(() => { try { paperLp.step(liveSnap()); } catch (e) { console.error("paper-lp", e); } }, POLL).unref();
// 7. x402 treasury, read from chain (USDC inflows to payTo + balances); a buy plan only, never a buy
const tokenDec = (sym: string) => { const n = current().snap?.names?.find((x: any) => x.symbol === sym); return n ? (n.poolMeta.stockIsToken1 ? n.poolMeta.dec1 : n.poolMeta.dec0) : 18; };
const treasury = X402.payTo ? new Treasury(rpc as any, cfg.swap.usdc, X402.payTo, PERSIST_DIR, Number(process.env.TREASURY_START_BLOCK || 64_630_000)) : null;
if (treasury && process.env.TREASURY_SCAN !== "0") { const loop = async () => { await treasury.sync((current().snap?.names ?? []).map((n: any) => ({ symbol: n.symbol, token: n.token }))); setTimeout(loop, 10 * 60_000); }; setTimeout(loop, 30_000); }
const TREASURY_MIN_BUY = Number(process.env.TREASURY_MIN_BUY_USD || 25);
// Hyperliquid L2 book for the quote's hedged net edge; cached 10 s per coin so quotes never hammer HL
const bookCache = new Map<string, { t: number; v: Promise<{ bids: { px: number; sz: number }[]; asks: { px: number; sz: number }[] } | null> }>();
function hlBook(coin: string) {
  const c = bookCache.get(coin); if (c && Date.now() - c.t < 10_000) return c.v;
  const v = hlPost({ type: "l2Book", coin }).then((d: any) => { const [b, a] = d?.levels ?? []; const m = (x: any[]) => (x ?? []).map((l: any) => ({ px: Number(l.px), sz: Number(l.sz) })).filter((l) => l.px > 0 && l.sz > 0); const bids = m(b), asks = m(a); return bids.length && asks.length ? { bids, asks } : null; }).catch(() => null);
  bookCache.set(coin, { t: Date.now(), v }); if (bookCache.size > 200) bookCache.clear(); return v;
}
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
function origin(req: http.IncomingMessage) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost");
  const proto = String(req.headers["x-forwarded-proto"] ?? (host.startsWith("localhost") ? "http" : "https")).split(",")[0];
  return `${proto}://${host}`;
}
const corporateOf = (n: any) => partners.corporate(n.token, n.fair?.price ?? n.dexMid);
const badgesOf = (n: any) => partners.badges(n.token, n.fair?.price ?? n.dexMid);
function readBody(req: http.IncomingMessage, max = 16_384): Promise<string> {
  return new Promise((resolve, reject) => { let b = ""; req.on("data", (c) => { b += c; if (b.length > max) { reject(new Error("body too large")); req.destroy(); } }); req.on("end", () => resolve(b)); req.on("error", reject); });
}
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, PAYMENT-SIGNATURE, Mcp-Session-Id, MCP-Protocol-Version", "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE", "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS" };
const sendX = (res: http.ServerResponse, code: number, body: string, headers: Record<string, string> = {}, type = "application/json") => {
  applyHeaders(res, { "Content-Type": type, "Cache-Control": "no-store", ...CORS, ...headers });
  res.writeHead(code);
  res.end(body);
};
/** Static discovery documents change only when origin/config does; ticker payloads are short-lived. */
const docsCache = new TtlCache<string>(60_000, 32);
const fairCache = new TtlCache<any>(10_000, 200);
const MCP_DAY = mcpFreePerDay();
const mcpDay = new DailyCounter();
/** MCP handshake + read-only listings carry no market data, so they stay reachable from blocked regions (directory health checks, client discovery). tools/call stays blocked. */
async function mcpOpenForBlocked(req: http.IncomingMessage, url: URL): Promise<boolean> {
  if (url.pathname !== "/mcp" || req.method !== "POST") return false;
  try { const t = await readBody(req); (req as any).__mcpBody = t; const m = JSON.parse(t); return !!m && !Array.isArray(m) && typeof m.method === "string" && MCP_HANDSHAKE.has(m.method); } catch { return false; }
}
/** A blocked-region request carrying a payment header (x402 v2 PAYMENT-SIGNATURE, legacy X-PAYMENT) is refused before any verify or settle. */
function hasPaymentHeader(req: http.IncomingMessage): boolean {
  return PAYMENT_REQUEST_HEADERS.some((h) => { const v = req.headers[h]; return Array.isArray(v) ? v.some(Boolean) : !!v; });
}
/** Separate per-IP minute windows per feature. */
const buckets = new Map<string, number[]>();
function over(key: string, perMin: number, peek = false) { const now = Date.now(); const a = (buckets.get(key) ?? []).filter((t) => now - t < 60_000); if (!peek) a.push(now); buckets.set(key, a); if (buckets.size > 20_000) buckets.clear(); return a.length > perMin; }
function liveSnap() { const { snap, source } = current(); return snap && !source.startsWith("bundled") && Date.now() - snap.tsMs < 180_000 ? snap : null; }

function localLatest(): any | null {
  const s = readJson<any>(path.join(DATA_DIR, "latest.json"), null);
  return s && Date.now() - s.tsMs < 120_000 ? s : null;
}
function current(): { snap: any; source: string } {
  const loc = localLatest(); if (loc) { remember(loc); return { snap: loc, source: "local recorder" }; }
  if (live) return { snap: live, source: "live (in-process collector)" };
  return { snap: readJson<any>(path.join(DATA_DIR, "demo", "snapshot.json"), null), source: "bundled demo snapshot" };
}

if (LIVE) {
  const col = new Collector(cfg, (token) => partners.navHeld(token));
  const tick = async () => {
    if (!localLatest()) {
      try { live = await col.snapshot(live ? live.toBlock + 1 : null); remember(live); liveErr = null; }
      catch (e: any) { liveErr = String(e?.shortMessage ?? e?.message ?? e).slice(0, 200); }
    }
    setTimeout(tick, POLL);
  };
  tick();
}

function clientIp(req: http.IncomingMessage): string | null { return clientIpFrom(req.headers, req.socket.remoteAddress); }
export function country(req: http.IncomingMessage, url: URL): { cc: string | null; via: string } {
  return countryFrom({ headers: req.headers, query: url.searchParams.get("geo"), socketAddr: req.socket.remoteAddress, env: process.env, countryHeaders: cfg.geo.countryHeaders, lookup: (ip) => geoip.lookup(ip)?.country ?? null });
}
const hits = new Map<string, number[]>();
function limited(ip: string, perMin: number) { const now = Date.now(); const a = (hits.get(ip) ?? []).filter((t) => now - t < 60_000); a.push(now); hits.set(ip, a); if (hits.size > 5000) hits.clear(); return a.length > perMin; }
function swapName(snap: any, symbol: string | null): SwapName & { fair: number | null; dexMid: number; fairSource: string; snapTs: string } {
  const n = findName(snap, symbol);
  if (!n) throw new Error("unknown symbol");
  if (!n.pool || !n.poolMeta) throw new Error(`${n.symbol} has no Aerodrome pool on Base: fair value only (no quote or swap)`);
  return { symbol: n.symbol, pool: n.pool, token: n.token, tickSpacing: n.poolMeta.tickSpacing, tokenDecimals: n.poolMeta.stockIsToken1 ? n.poolMeta.dec1 : n.poolMeta.dec0, paused: n.paused, fair: n.fair?.price ?? null, dexMid: n.dexMid, fairSource: n.fair?.source, snapTs: snap.ts };
}
const isAddr = (a: string | null): a is `0x${string}` => !!a && /^0x[0-9a-fA-F]{40}$/.test(a);
async function swapQuote(url: URL) {
  const { snap, source } = current();
  if (!snap || source.startsWith("bundled") || Date.now() - snap.tsMs > 180_000) throw new Error("live fair value not ready yet; try again in a few seconds");
  const n = swapName(snap, url.searchParams.get("symbol"));
  const side = (url.searchParams.get("side") === "sell" ? "sell" : "buy") as Side;
  const { decIn } = legs(cfg, n, side);
  const amountInRaw = toRaw(quoteAmountParam((k) => url.searchParams.get(k)), decIn);
  if (amountInRaw <= 0n) throw new Error("amount must be > 0");
  const usdIn = side === "buy" ? fromRaw(amountInRaw, 6) : fromRaw(amountInRaw, decIn) * n.dexMid;
  if (usdIn > cfg.swap.maxUsd) throw new Error(`max $${cfg.swap.maxUsd.toLocaleString()} per swap in this demo`);
  const q = await quote(rpc, cfg, n, side, amountInRaw);
  const slip = Math.min(cfg.swap.maxSlippageBps, Math.max(1, Number(url.searchParams.get("slippageBps") ?? cfg.swap.defaultSlippageBps)));
  const mo = minOut(BigInt(q.amountOut), slip);
  const vsFair = n.fair ? (side === "buy" ? (q.avgPx - n.fair) / n.fair : (n.fair - q.avgPx) / n.fair) * 1e4 : null; // + = you pay more / receive less than fair
  const impact = (side === "buy" ? (q.avgPx - q.midBefore) / q.midBefore : (q.midBefore - q.avgPx) / q.midBefore) * 1e4; // includes the pool fee
  n.dexMid = q.midBefore;
  const owner = url.searchParams.get("owner");
  const sn = snap.names.find((x: any) => x.symbol === n.symbol);
  let wallet = null;
  if (isAddr(owner)) { const ab = await allowanceAndBalance(rpc, cfg, legs(cfg, n, side).tokenIn, owner); const g = await gasCheck(rpc, owner, ab.allowance < amountInRaw); wallet = { balanceIn: ab.balance.toString(), balanceInHuman: fromRaw(ab.balance, decIn), allowance: ab.allowance.toString(), needsApproval: ab.allowance < amountInRaw, enough: ab.balance >= amountInRaw, ethWei: g.ethWei.toString(), ethHuman: fromRaw(g.ethWei, 18), gasWeiNeeded: g.gasWeiNeeded.toString(), enoughGas: g.enoughGas }; }
  // net edge: fee + impact + gas vs fair, worst case at the slippage floor, and (buys) the hedged round trip via netEdge()
  let hedge = null;
  if (side === "buy" && sn?.hlCoin && n.fair) {
    try {
      const [book, back] = await Promise.all([hlBook(sn.hlCoin), quote(rpc, cfg, n, "sell", BigInt(q.amountOut)).then((x) => x.amountOutHuman).catch(() => null)]);
      hedge = { tokensOut: q.amountOutHuman, sellBackUsd: back, multiplier: sn.multiplier, book, takerBps: PP.takerBps ?? hip3TakerBps() };
    } catch { hedge = null; }
  }
  const net = quoteNet({ side, usdIn, fair: n.fair, avgPx: q.avgPx, midBefore: q.midBefore, feeBps: (sn?.poolMeta?.feePips ?? 0) / 100, slippageBps: slip, gasUsdPerSwap: PP.gasUsdPerSwap, needsApproval: wallet ? (wallet as any).needsApproval : side === "buy", hedge });
  const closed = { ...sessionBadge(snap), fairLabel: sn?.fair?.label ?? null, fairReason: sn?.fair?.reason ?? null };
  const checks = tradeChecks(sn ? badgesOf(sn) : null, { paused: !!n.paused });
  return { n, side, amountInRaw, q, slip, mo, owner, wallet, body: { symbol: n.symbol, side, pool: n.pool, router: cfg.swap.router, fair: n.fair, fairSource: n.fairSource, dexMid: q.midBefore, dexVsFairBps: n.fair ? ((n.dexMid - n.fair) / n.fair) * 1e4 : null, snapshotTs: n.snapTs, quote: q, costVsFairBps: vsFair, priceImpactBps: impact, slippageBps: slip, amountOutMin: mo.toString(), amountOutMinHuman: fromRaw(mo, legs(cfg, n, side).decOut), wallet, net, session: closed, checks, swapsEnabled: !!SUFFIX } };
}
/** Swap guard: live exact quote at the requested USD size + fair value, data-quality flags and token checks -> ok / warn / block. */
/** On-chain Aerodrome quote at a USD size -> executable price. basisPx converts a sell's USD size to tokens. Throws status 503 unless the pool simply cannot fill. */
async function execAt(n: any, side: "buy" | "sell", usd: number, basisPx: number | null): Promise<GuardExec> {
  const sn: SwapName = { symbol: n.symbol, pool: n.pool, token: n.token, tickSpacing: n.poolMeta.tickSpacing, tokenDecimals: n.poolMeta.stockIsToken1 ? n.poolMeta.dec1 : n.poolMeta.dec0, paused: n.paused };
  const { decIn } = legs(cfg, sn, side);
  const human = side === "buy" ? usd : usd / (basisPx || NaN);
  try {
    if (!(human > 0) || !Number.isFinite(human)) throw new Error("no pool price to size the sell");
    const q = await quote(rpc, cfg, sn, side, toRaw(human.toFixed(Math.min(decIn, 18)), decIn));
    const impact = (side === "buy" ? (q.avgPx - q.midBefore) / q.midBefore : (q.midBefore - q.avgPx) / q.midBefore) * 1e4;
    return { avgPx: q.amountOutHuman > 0 ? q.avgPx : null, midBefore: q.midBefore, impactBps: impact, amountOut: q.amountOutHuman };
  } catch (e: any) {
    const msg = String(e?.shortMessage ?? e?.message ?? e);
    if (!/revert|liquidity|SPL|no pool price/i.test(msg)) throw Object.assign(new Error("executable quote unavailable right now; try again"), { status: 503 });
    return { avgPx: null, midBefore: n.dexMid ?? null, impactBps: null, amountOut: null, error: "quote reverted" };
  }
}
/** Exit-curve quotes are cached for a few seconds (and de-duplicated while in flight) so repeated calls do not multiply RPC load. */
const EXEC_CACHE_MS = 15_000;
const execCache = new Map<string, { t: number; p: Promise<GuardExec> }>();
function execAtCached(n: any, side: "buy" | "sell", usd: number, basisPx: number | null): Promise<GuardExec> {
  const now = Date.now(), key = `${n.symbol}|${side}|${usd}`;
  const hit = execCache.get(key);
  if (hit && now - hit.t < EXEC_CACHE_MS) return hit.p;
  if (execCache.size > 400) execCache.clear();
  const p = execAt(n, side, usd, basisPx);
  execCache.set(key, { t: now, p });
  p.catch(() => { if (execCache.get(key)?.p === p) execCache.delete(key); });
  return p;
}
async function runExitCurve(a: { token: string | null; side: "buy" | "sell"; okBps: number | null; warnBps: number | null }) {
  const { snap, source } = current();
  if (!snap || source.startsWith("bundled")) throw Object.assign(new Error("live fair value not ready yet; try again in a few seconds"), { status: 503 });
  const n = findName(snap, a.token);
  if (!n) throw Object.assign(new Error(`unknown token ${String(a.token ?? "").slice(0, 42)}; see /api/fair for the covered list`), { status: 400 });
  if (n.fairOnly || !n.pool || !n.poolMeta) throw Object.assign(new Error(`${n.symbol} has no Aerodrome pool on Base: fair value only, so there is no exit curve`), { status: 400 });
  const fair: number | null = n.fair?.price ?? null;
  if (!(fair && fair > 0)) throw Object.assign(new Error("no fair value for this token right now, so the exit curve cannot be priced"), { status: 503 });
  const ses = sessionBadge(snap);
  return buildExitCurve({ symbol: n.symbol, token: n.token ?? null, side: a.side, fair, fairSource: n.fair?.source ?? null, okBps: a.okBps, warnBps: a.warnBps,
    quoteAt: (usd) => execAtCached(n, a.side, usd, fair), session: { phase: ses.phase, label: ses.label, marketOpen: ses.marketOpen } });
}
function parseExitArgs(get: (k: string) => string | number | null | undefined) {
  const r = parseGuardArgs((k) => (k === "side" ? (get("side") ?? "sell") : k === "sizeUsd" || k === "size" || k === "amountUsd" || k === "amount" ? null : get(k)));
  return { token: r.token, side: r.side, okBps: r.okBps, warnBps: r.warnBps, error: r.error };
}
async function runGuard(a: ReturnType<typeof parseGuardArgs>, opts: { preBuy?: boolean } = {}) {
  const { snap, source } = current();
  if (!snap || source.startsWith("bundled")) throw Object.assign(new Error("live fair value not ready yet; try again in a few seconds"), { status: 503 });
  const n = findName(snap, a.token);
  if (!n) throw Object.assign(new Error(`unknown token ${String(a.token ?? "").slice(0, 42)}; see /api/fair for the covered list`), { status: 400 });
  const hasPool = !n.fairOnly && !!n.pool && !!n.poolMeta;
  let exec: GuardExec | null = null;
  const posP = posClient.gate(n.token ?? null, a.side, a.sizeUsd, opts); // runs alongside the quote; never throws, 4 s timeout, cached
  if (hasPool) exec = await execAt(n, a.side, a.sizeUsd, n.dexMid ?? null);
  const xg = hasPool ? executableGap(n) : null;
  const corp = corporateOf(n);
  const ses = sessionBadge(snap);
  const posRes = await posP;
  return evaluateGuard({
    symbol: n.symbol, token: n.token ?? null, side: a.side, sizeUsd: a.sizeUsd, hasPool, pool: n.pool ?? null, feeBps: n.poolMeta ? n.poolMeta.feePips / 100 : null,
    fair: n.fair?.price ?? null, fairSource: n.fair?.source ?? null, fairFlags: n.fair?.flags ?? [], fairLabel: n.fair?.label ?? null,
    snapAgeSec: snap.tsMs ? (Date.now() - snap.tsMs) / 1000 : null,
    session: { phase: ses.phase, label: ses.label, marketOpen: ses.marketOpen }, perpSpreadBps: n.hl?.bookSpreadBps ?? null,
    exec, thinPool: !!xg?.thinPool, thinReason: xg?.thinReason ?? null,
    checks: tradeChecks(badgesOf(n), { paused: !!n.paused }), paused: !!n.paused,
    dividendPendingBps: corp?.pendingNow ? (corp.pendingBps ?? null) : null,
    expectedPrice: a.expectedPrice, maxSlippageBps: a.maxSlippageBps, okBps: a.okBps, warnBps: a.warnBps,
    timestamp: snap.ts ?? new Date(snap.tsMs).toISOString(), pos: posRes,
    nav: n.nav ? { price: n.nav.price ?? null, source: n.nav.source ?? null, ageSec: n.nav.ageSec ?? null, fresh: !!n.nav.fresh } : null,
  });
}
/** Batch guard: one result per item, at most 4 quotes in flight; Proof of Stock issuer checks in one batched call, no per-item pre-buy calls. */
async function runGuardBatch(items: ReturnType<typeof parseGuardBatch>["items"]) {
  const snap = current().snap;
  await posClient.prefetchIssuers(items.map((it) => (snap ? findName(snap, it.token)?.token : null)));
  const results: any[] = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; const it = items[i];
    if (it.error) { results[i] = { token: it.token, error: it.error }; continue; }
    try { results[i] = await runGuard(it, { preBuy: false }); } catch (e: any) { results[i] = { token: it.token, error: String(e?.message ?? e).slice(0, 160) }; } } };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { count: results.length, counts: summarizeBatch(results), results, maxItems: GUARD_BATCH_MAX, note: "Same checks as the single swap guard, per item. Proof of Stock issuer / look-alike checks are included; its per-swap pre-buy check is not (call the single guard for that).", disclaimer: "Price-quality check only: compares executable prices with fair value. Not investment advice.", timestamp: new Date().toISOString() };
}
function enrichPool(symbol: string) {
  const n = current().snap?.names?.find((x: any) => x.symbol === symbol);
  if (!n) return null;
  return { stockIsToken1: n.poolMeta?.stockIsToken1, dec0: n.poolMeta?.dec0, dec1: n.poolMeta?.dec1, multiplier: n.multiplier ?? null, token: n.token };
}
async function runVerdict(hash: string) {
  return verdictForTx(hash, {
    client: rpc as any,
    names: cfg.names.map((n) => ({ symbol: n.symbol, pool: n.pool, token: n.token, hlCoin: n.hlCoin })),
    holidays: cfg.usMarketHolidays,
    enrich: enrichPool,
    fairAt: (sym, t, tol) => store.fairAt(sym, t, tol),
    hlInfo: cfg.hyperliquid.info,
  });
}
const send = (res: http.ServerResponse, code: number, body: string, type = "application/json") => {
  applyHeaders(res, { "Content-Type": type, "Cache-Control": "no-store" });
  res.writeHead(code);
  res.end(body);
};

http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const t0 = Date.now();
  const FREE = freeMode();
  let mcpMethod: string | null = null;
  let mcpTool: string | null = null;
  if (shouldLogPath(url.pathname)) {
    res.on("finish", () => {
      try {
        const ua = String(req.headers["user-agent"] ?? "");
        usage.record({
          ts: t0, route: url.pathname, method: req.method ?? "GET",
          mcpMethod, mcpTool, ua, callerId: hashCaller(clientIp(req)),
          kind: usageKind(mcpMethod),
          paymentAttached: hasPaymentHeader(req),
          paymentSettled: hasPaymentResponse(res),
          status: res.statusCode, latencyMs: Date.now() - t0,
        });
      } catch { /* never fail a response because of the log */ }
    });
  }
  if (url.pathname === "/healthz") return send(res, 200, JSON.stringify({ ok: true }));
  // Discovery documents describe the service and return no market data, so they are served before the geo-block.
  const discOpt = { freeMode: FREE };
  if (req.method === "GET" || req.method === "HEAD") {
    const dp = url.pathname;
    if (dp === "/openapi.json") { const o = origin(req); return sendX(res, 200, docsCache.getOrSet("openapi:" + o + ":fm" + FREE, () => JSON.stringify(openapiDoc(X402, o, discOpt), null, 2)), { "Cache-Control": "public, max-age=300" }); }
    if (dp === "/.well-known/x402" || dp === "/.well-known/x402.json") { const o = origin(req); return sendX(res, 200, docsCache.getOrSet("x402:" + o + ":fm" + FREE, () => JSON.stringify(x402Manifest(X402, o, discOpt), null, 2)), { "Cache-Control": "public, max-age=300" }); }
    if (dp === "/.well-known/x402-payto.json") { const o = origin(req); return sendX(res, 200, docsCache.getOrSet("payto:" + o, () => JSON.stringify(x402Payto(X402, o), null, 2)), { "Cache-Control": "public, max-age=300" }); }
    if (dp === "/robots.txt") return sendX(res, 200, docsCache.getOrSet("robots", () => robotsTxt()), { "Cache-Control": "public, max-age=3600" }, "text/plain; charset=utf-8");
    if (dp === "/.well-known/navigator-report-key.json") { const d = signer.publicDoc(origin(req)); return d ? sendX(res, 200, docsCache.getOrSet("report-key:" + origin(req), () => JSON.stringify(d, null, 2)), { "Cache-Control": "public, max-age=300" }) : sendX(res, 404, JSON.stringify({ error: "report signing is not configured on this server" })); }
    if (dp === "/llms.txt") { const o = origin(req); return sendX(res, 200, docsCache.getOrSet("llms:" + o + ":fm" + FREE, () => llmsTxt(X402, o, discOpt)), { "Cache-Control": "public, max-age=300" }, "text/plain; charset=utf-8"); }
    if (dp === "/mcp") {
      // Streamable HTTP: a GET that asks for an SSE stream gets 405 (stateless server, never streams); any other GET/HEAD gets a small info body.
      if (String(req.headers.accept ?? "").includes("text/event-stream")) return sendX(res, 405, JSON.stringify({ error: "POST JSON-RPC to this endpoint (MCP Streamable HTTP, stateless, no SSE stream)" }), { Allow: "POST" });
      const o = origin(req);
      return sendX(res, 200, docsCache.getOrSet("mcp-info:" + o + VERSION + ":fm" + FREE, () => JSON.stringify({ name: "navigator-fair-value", title: "NAVigator fair value", version: VERSION, freeMode: FREE, transport: "streamable-http", stateless: true, method: "POST JSON-RPC 2.0 to this URL", tools: "/api/mcp/tools", openapi: o + "/openapi.json", repository: "https://github.com/DeepFriedDog/NAVigator" })), { Allow: "GET, HEAD, POST, OPTIONS" });
    }
  }
  const { cc, via } = country(req, url);
  // Paid routes, blocked region: an unpaid request gets the normal 402 challenge (price and requirements only, no data), so directories can
  // verify the paywall. A request carrying a payment header still gets 451 below, before the gate verifies or settles anything.
  if (cc && cfg.geo.blockedCountries.includes(cc) && blockedRegionPaidAction(url.pathname, hasPaymentHeader(req), !!X402.payTo, X402.amount) === "challenge") {
    const pr = paymentRequired(X402, origin(req) + url.pathname, "PAYMENT-SIGNATURE header is required");
    return sendX(res, 402, req.method === "HEAD" ? "" : JSON.stringify(pr), { "PAYMENT-REQUIRED": b64(pr) });
  }
  if (cc && cfg.geo.blockedCountries.includes(cc) && !(await mcpOpenForBlocked(req, url))) {
    return send(res, 451, `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#0A0D13"><title>NAVigator · not available in your region</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0A0D13;color:#E9EDF3;font:400 15px/1.55 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px;box-sizing:border-box}.b{max-width:520px;background:#11161F;border:1px solid #3A4558;border-radius:16px;padding:32px;box-shadow:0 1px 2px rgba(0,0,0,.4)}.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:16px;margin-bottom:20px}h2{font-size:22px;line-height:1.25;margin:0 0 12px;font-weight:600}p{color:#A3ADBF;margin:0 0 10px}code{font:500 13px ui-monospace,"JetBrains Mono",monospace;color:#E9EDF3;background:#0D1118;border:1px solid #2A3445;border-radius:6px;padding:1px 6px}</style></head><body><main class="b" role="main"><div class="brand"><svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><rect x="1" y="1" width="24" height="24" rx="7" fill="#18202C" stroke="#3A4558"/><path d="M5 15.5h16" stroke="#E9EDF3" stroke-width="1.6" stroke-linecap="round"/><path d="M13 5.5l3.2 8.2h-6.4z" fill="#4C8DFF"/><circle cx="13" cy="15.5" r="1.9" fill="#E9EDF3"/></svg>NAVigator</div><h2>NAVigator isn't available in your region</h2><p>This service isn't offered to persons in the United States or its territories. Detected region: <code>${cc}</code>.</p><p>No wallet connection, quotes or transactions are offered on this page.</p></main></body></html>`, "text/html; charset=utf-8");
  }
  if (url.pathname === "/api/latest") {
    const { snap, source } = current();
    const slim = snap ? { ...snap, names: snap.names.map((n: any) => ({ ...n, swaps: undefined, swapCount: n.swaps?.length ?? 0, ...(n.fairOnly ? {} : { executable: executableGap(n), thinPool: !!executableGap(n)?.thinPool }) })) } : null;
    const hs = url.searchParams.get("symbol"); const history = Object.fromEntries(cfg.names.filter((n) => n.lp !== false || n.symbol === hs).map((n) => [n.symbol, store.query(n.symbol, 4).rows]));
    return send(res, 200, JSON.stringify({ source, liveErr, geo: cc ?? "unknown", geoVia: via, strategy: strategySource().kind === "example" ? "example" : "private", snapshot: slim, history }));
  }
  if (url.pathname === "/api/history") {
    const h = Math.min(24 * 14, Math.max(1, Number(url.searchParams.get("hours") ?? 24)));
    const sym = url.searchParams.get("symbol");
    return send(res, 200, JSON.stringify(sym ? store.query(sym, h) : { coverage: store.coverage() }));
  }
  if (url.pathname === "/api/stats") {
    if (!stats) return send(res, 200, JSON.stringify({ enabled: false, reason: "BUILDER_CODE not configured yet; nothing to attribute", router: cfg.swap.router, pools: cfg.names }));
    return send(res, 200, JSON.stringify({ enabled: true, router: cfg.swap.router, pools: cfg.names, ...stats.summary() }));
  }
  if (url.pathname === "/api/swap/quote" || url.pathname === "/api/swap/build") {
    if (limited(clientIp(req) ?? "?", 40)) return send(res, 429, JSON.stringify({ error: "rate limited; try again in a minute" }));
    try {
      const r = await swapQuote(url);
      if (url.pathname === "/api/swap/quote") return send(res, 200, JSON.stringify(r.body));
      if (!SUFFIX) return send(res, 403, JSON.stringify({ error: "swaps disabled: Builder Code not configured yet" }));
      if (r.body.checks.verdict === "block") return send(res, 403, JSON.stringify({ error: `blocked by token checks: ${r.body.checks.blockReason}`, checks: r.body.checks }));
      if (url.searchParams.get("confirmNonUS") !== "1") return send(res, 400, JSON.stringify({ error: "confirm you are not a US person and accept the disclaimer" }));
      if (!isAddr(r.owner)) return send(res, 400, JSON.stringify({ error: "owner wallet address required" }));
      if (r.wallet && !r.wallet.enough) return send(res, 400, JSON.stringify({ error: "insufficient balance for this amount" }));
      const deadline = Math.floor(Date.now() / 1000) + cfg.swap.deadlineSec;
      const txs = buildSwapTxs(cfg, r.n, { owner: r.owner, side: r.side, amountInRaw: r.amountInRaw, amountOutMinRaw: r.mo, deadline, needsApproval: r.wallet?.needsApproval ?? true });
      return send(res, 200, JSON.stringify({ ...r.body, deadline, chainId: cfg.chainId, builderCode: CODE, dataSuffix: SUFFIX, txs }));
    } catch (e: any) { return send(res, 400, JSON.stringify({ error: String(e?.shortMessage ?? e?.message ?? e).slice(0, 240) })); }
  }
  if (url.pathname === "/api/swap/why") {
    if (limited(clientIp(req) ?? "?", 40)) return send(res, 429, JSON.stringify({ error: "rate limited; try again in a minute" }));
    const h = url.searchParams.get("hash") ?? "";
    if (!/^0x[0-9a-fA-F]{64}$/.test(h)) return send(res, 400, JSON.stringify({ error: "hash required" }));
    try { return send(res, 200, JSON.stringify(await whyReverted(rpc, h as `0x${string}`))); }
    catch (e: any) { return send(res, 400, JSON.stringify({ error: String(e?.shortMessage ?? e?.message ?? e).slice(0, 240) })); }
  }
  if (req.method === "OPTIONS" && (url.pathname.startsWith("/api/") || url.pathname === "/mcp")) return sendX(res, 204, "");
  const ip = clientIp(req) ?? "?";
  // 1. Fair-value API (x402 pay-per-call; free rate-limited tier while no treasury address is configured)
  // /api/x402/fair[/symbol] = the same data, paid-only (every call answers 402 until it carries a valid x402 payment)
  const paidOnly = url.pathname === "/api/x402/fair" || url.pathname.startsWith("/api/x402/fair/");
  if (url.pathname === "/api/fair" || url.pathname.startsWith("/api/fair/") || paidOnly) {
    if (paidOnly && !X402.payTo) return sendX(res, 404, JSON.stringify({ error: "x402 payments are not configured on this server", payments: paymentInfo(X402) }));
    const snap = liveSnap();
    if (!snap) return sendX(res, 503, JSON.stringify({ error: "live fair value not ready yet; try again in a few seconds", payments: paymentInfo(X402) }));
    const prefix = paidOnly ? "/api/x402/fair/" : "/api/fair/";
    const sym = decodeURIComponent(url.pathname.slice(prefix.length) || "");
    const n = sym ? findName(snap, sym) : null;
    if (sym && !n) return sendX(res, 404, JSON.stringify({ error: "unknown symbol", supported: allNames(snap).map((x: any) => x.symbol) }));
    const resourceUrl = origin(req) + url.pathname;
    const g = await gate(X402, req.headers, resourceUrl, paidOnly || over("fair:" + ip, X402.freePerMin));
    if (g.kind === "deny") return sendX(res, g.status, JSON.stringify(g.body), g.headers);
    const ne = (s: string) => { const r = paper.edges[s]; return r ? { netBps: r.netBps, netUsd: r.netUsd, notionalUsd: paper.p.notionalUsd, hedged: r.hedged, execGapBps: r.execGapBps, at: new Date(r.t).toISOString(), ...(r.skip ? { skip: r.skip } : {}) } : null; };
    const o = origin(req);
    const cacheKey = `${snap.ts}|${url.pathname}|${o}`;
    const body = fairCache.getOrSet(cacheKey, () => n
      ? { ...fairPayload(snap, n, { origin: o, corporate: corporateOf(n) }), netEdge: ne(n.symbol), partners: badgesOf(n), payments: paymentInfo(X402) }
      : { timestamp: snap.ts, block: snap.block, session: snap.session, count: allNames(snap).length, withPool: snap.names.length, stocks: allNames(snap).map((x: any) => ({ ...gapRow(x, o), netBps: paper.edges[x.symbol]?.netBps ?? null })), payments: paymentInfo(X402) });
    if (g.kind === "paid") {
      const st = await g.settle();
      if (!st.ok) return sendX(res, 402, JSON.stringify({ error: `payment settlement failed: ${st.error}` }));
      try { treasury?.noteSettled(st.response, Number((paidRoute(resourceUrl, X402.amount)?.amount) ?? X402.amount) / 1e6); } catch { }
      return sendX(res, 200, JSON.stringify({ ...body, paid: true }), { "PAYMENT-RESPONSE": st.header! });
    }
    return sendX(res, 200, JSON.stringify(body), { "X-Payments": X402.payTo ? "x402" : "coming-soon" });
  }
  if (url.pathname === "/api/x402") return sendX(res, 200, JSON.stringify({ payments: paymentInfo(X402), facilitator: X402.payTo ? { url: X402.facilitator, ...(facStatus ?? { ok: null, note: "checking" }) } : null, endpoints: X402.payTo ? ["/api/x402/fair", "/api/x402/fair/{symbol}", "/api/x402/check/{symbol}", "/api/x402/snapshot", "/api/x402/afterhours", "/api/x402/guard", "/api/x402/guard/batch", "/api/x402/guard/exit-curve", "/api/fair (free tier, then 402)", "/api/fair/{symbol} (free tier, then 402)", "/api/check/{symbol} (free tier, 2/min, then 402)", "/api/guard (free tier, 10/min, then 402)", "/api/guard/batch (free tier, 2/min, then 402)", "/api/guard/exit-curve (free, 6/min)", "/api/afterhours (free)"] : ["/api/fair", "/api/fair/{symbol}", "/api/check/{symbol}", "/api/guard", "/api/guard/exit-curve", "/api/afterhours"], spec: "https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md" }));
  const batchPaid = url.pathname === "/api/x402/guard/batch";
  if (batchPaid || url.pathname === "/api/guard/batch") {
    if (batchPaid && !X402.payTo) return sendX(res, 404, JSON.stringify({ error: "x402 payments are not configured on this server", payments: paymentInfo(X402) }));
    const resourceUrl = origin(req) + "/api/x402/guard/batch";
    const overBatch = over("guardb:" + ip, 2);
    if (FREE && !batchPaid && overBatch) return sendX(res, 429, JSON.stringify({ error: "rate limited: batch guard is 2 requests per minute" }));
    const g = await gate(X402, req.headers, resourceUrl, batchPaid || (!FREE && overBatch));
    if (g.kind === "deny") return sendX(res, g.status, JSON.stringify(g.body), g.headers);
    // validated after the gate so an unpaid discovery probe gets the 402; a paid call with bad input is never settled
    const sg = wantSigned(url.searchParams.get("signed"));
    const b = parseGuardBatch((k) => url.searchParams.get(k));
    if (b.error) return sendX(res, 400, JSON.stringify({ error: b.error, hint: "/api/x402/guard/batch?tokens=NVDAc,AAPLc:sell,TSLAc:buy:2500&sizeUsd=1000" }));
    if (!liveSnap()) return sendX(res, 503, JSON.stringify({ error: "live fair value not ready yet; try again in a few seconds" }));
    const body = await runGuardBatch(b.items);
    if (g.kind === "paid") {
      const st = await g.settle();
      if (!st.ok) return sendX(res, 402, JSON.stringify({ error: `payment settlement failed: ${st.error}` }));
      try { treasury?.noteSettled(st.response, Number(X402_ROUTE_AMOUNT.guardBatch) / 1e6); } catch { }
      return sendX(res, 200, JSON.stringify(signedIf({ ...body, paid: true }, sg)), { "PAYMENT-RESPONSE": st.header! });
    }
    return sendX(res, 200, JSON.stringify(signedIf(body, sg)), { "X-Payments": X402.payTo ? "x402" : "coming-soon" });
  }
  const exitPaid = url.pathname === "/api/x402/guard/exit-curve" || url.pathname === "/api/x402/guard/exit-curve/";
  if (exitPaid || url.pathname === "/api/guard/exit-curve") {
    if (exitPaid && !X402.payTo) return sendX(res, 404, JSON.stringify({ error: "x402 payments are not configured on this server", payments: paymentInfo(X402) }));
    const resourceUrl = origin(req) + "/api/x402/guard/exit-curve";
    const g = exitPaid ? await gate(X402, req.headers, resourceUrl, true) : { kind: "free" as const };
    if (g.kind === "deny") return sendX(res, g.status, JSON.stringify(g.body), g.headers);
    if (!exitPaid && (over("exit:" + ip, 6) || over("exit:all", 90))) return sendX(res, 429, JSON.stringify({ error: "rate limited: exit curve is 6 requests per minute (each runs several on-chain quotes)" }));
    const a = parseExitArgs((k) => url.searchParams.get(k));
    if (a.error) return sendX(res, 400, JSON.stringify({ error: a.error, hint: "/api/x402/guard/exit-curve?token=NVDAc&side=sell" }));
    let body: any;
    try { body = await runExitCurve(a); } catch (e: any) { return sendX(res, e?.status ?? 400, JSON.stringify({ error: String(e?.message ?? e).slice(0, 200) })); }
    if (g.kind === "paid") {
      const st = await g.settle();
      if (!st.ok) return sendX(res, 402, JSON.stringify({ error: `payment settlement failed: ${st.error}` }));
      try { treasury?.noteSettled(st.response, Number(X402_ROUTE_AMOUNT.exitCurve) / 1e6); } catch { }
      return sendX(res, 200, JSON.stringify({ ...body, paid: true }), { "PAYMENT-RESPONSE": st.header! });
    }
    return sendX(res, 200, JSON.stringify(body));
  }
  const guardPaid = url.pathname === "/api/x402/guard" || url.pathname === "/api/x402/guard/";
  if (guardPaid || url.pathname === "/api/guard") {
    if (guardPaid && !X402.payTo) return sendX(res, 404, JSON.stringify({ error: "x402 payments are not configured on this server", payments: paymentInfo(X402) }));
    const resourceUrl = origin(req) + (guardPaid ? url.pathname : "/api/x402/guard");
    const overGuard = over("guard:" + ip, 10);
    if (FREE && !guardPaid && overGuard) return sendX(res, 429, JSON.stringify({ error: "rate limited: guard is 10 requests per minute" }));
    const g = await gate(X402, req.headers, resourceUrl, guardPaid || (!FREE && overGuard));
    if (g.kind === "deny") return sendX(res, g.status, JSON.stringify(g.body), g.headers);
    // validated after the gate so an unpaid discovery probe gets the 402; a paid call with bad input is never settled
    const sg = wantSigned(url.searchParams.get("signed"));
    const a = parseGuardArgs((k) => url.searchParams.get(k));
    if (a.error) return sendX(res, 400, JSON.stringify({ error: a.error, hint: "/api/x402/guard?token=NVDAc&side=buy&sizeUsd=1000" }));
    let body: any;
    try { body = await runGuard(a); } catch (e: any) { return sendX(res, e?.status ?? 400, JSON.stringify({ error: String(e?.message ?? e).slice(0, 200), payments: paymentInfo(X402) })); }
    if (g.kind === "paid") {
      const st = await g.settle();
      if (!st.ok) return sendX(res, 402, JSON.stringify({ error: `payment settlement failed: ${st.error}` }));
      try { treasury?.noteSettled(st.response, Number(X402_ROUTE_AMOUNT.guard) / 1e6); } catch { }
      return sendX(res, 200, JSON.stringify(signedIf({ ...body, paid: true }, sg)), { "PAYMENT-RESPONSE": st.header! });
    }
    return sendX(res, 200, JSON.stringify(signedIf(body, sg)), { "X-Payments": X402.payTo ? "x402" : "coming-soon" });
  }
  const checkPaid = url.pathname === "/api/x402/check" || url.pathname.startsWith("/api/x402/check/");
  const checkFree = url.pathname === "/api/check" || url.pathname.startsWith("/api/check/");
  if (checkPaid || checkFree) {
    if (checkPaid && !X402.payTo) return sendX(res, 404, JSON.stringify({ error: "x402 payments are not configured on this server", payments: paymentInfo(X402) }));
    const prefix = checkPaid ? "/api/x402/check/" : "/api/check/";
    const fromPath = url.pathname === "/api/x402/check" || url.pathname === "/api/check" || url.pathname === "/api/x402/check/" || url.pathname === "/api/check/" ? "" : url.pathname.slice(prefix.length);
    const sym = decodeURIComponent(fromPath || url.searchParams.get("symbol") || "");
    if (!sym) return sendX(res, 400, JSON.stringify({ error: "symbol is required", hint: "/api/x402/check/{symbol}?side=buy&amount=1000" }));
    { const cs = liveSnap(); const cn = cs ? findName(cs, sym) : null; if (cn?.fairOnly) return sendX(res, 400, JSON.stringify({ error: `${cn.symbol} has no Aerodrome pool on Base: fair value only, nothing to check. Use /api/fair/${cn.symbol}.`, payments: paymentInfo(X402) })); }
    const resourceUrl = origin(req) + url.pathname;
    const g = await gate(X402, req.headers, resourceUrl, checkPaid || over("check:" + ip, 2));
    if (g.kind === "deny") return sendX(res, g.status, JSON.stringify(g.body), g.headers);
    const qUrl = new URL(url.toString());
    qUrl.searchParams.set("symbol", sym);
    if (!quoteAmountParam((k) => qUrl.searchParams.get(k))) qUrl.searchParams.set("amount", "1000");
    let quoted: Awaited<ReturnType<typeof swapQuote>>;
    try { quoted = await swapQuote(qUrl); } catch (e: any) {
      const msg = String(e?.message ?? e);
      return sendX(res, /not ready/.test(msg) ? 503 : 400, JSON.stringify({ error: msg, payments: paymentInfo(X402) }));
    }
    const hedge = quoted.body.net?.hedgedRoundTrip?.netBps;
    const allIn = (typeof hedge === "number" ? hedge : quoted.body.net?.allInVsFairBps) ?? null;
    const corp = corporateOf(quoted.n);
    const d = pretradeDecision({ symbol: quoted.body.symbol, side: quoted.body.side, fair: quoted.body.fair, allInVsFairBps: allIn, session: quoted.body.session, checks: quoted.body.checks, corporate: corp });
    const amountUsd = quoted.side === "buy" ? fromRaw(quoted.amountInRaw, 6) : fromRaw(quoted.amountInRaw, quoted.n.tokenDecimals) * (quoted.body.dexMid ?? 0);
    const body = { ...d, symbol: quoted.body.symbol, side: quoted.body.side, amountUsd, fair: quoted.body.fair, fairSource: quoted.body.fairSource, dexMid: quoted.body.dexMid, midVsFairBps: quoted.body.dexVsFairBps, priceImpactBps: quoted.body.priceImpactBps, net: quoted.body.net, session: quoted.body.session, checks: quoted.body.checks, corporate: corp, swapUrl: `${origin(req)}/swap?symbol=${encodeURIComponent(quoted.body.symbol)}&side=${quoted.body.side}`, method: pretradeMethod(), payments: paymentInfo(X402) };
    if (g.kind === "paid") {
      const st = await g.settle();
      if (!st.ok) return sendX(res, 402, JSON.stringify({ error: `payment settlement failed: ${st.error}` }));
      try { treasury?.noteSettled(st.response, Number((paidRoute(resourceUrl, X402.amount)?.amount) ?? X402.amount) / 1e6); } catch { }
      return sendX(res, 200, JSON.stringify({ ...body, paid: true }), { "PAYMENT-RESPONSE": st.header! });
    }
    return sendX(res, 200, JSON.stringify(body), { "X-Payments": X402.payTo ? "x402" : "coming-soon" });
  }
  if (url.pathname === "/api/x402/snapshot") {
    if (!X402.payTo) return sendX(res, 404, JSON.stringify({ error: "x402 payments are not configured on this server", payments: paymentInfo(X402) }));
    const resourceUrl = origin(req) + url.pathname;
    const g = await gate(X402, req.headers, resourceUrl, true);
    if (g.kind === "deny") return sendX(res, g.status, JSON.stringify(g.body), g.headers);
    const snapLive = liveSnap();
    if (!snapLive) return sendX(res, 503, JSON.stringify({ error: "live fair value not ready yet; try again in a few seconds", payments: paymentInfo(X402) }));
    const body = { ...marketSnapshot({ snap: snapLive, origin: origin(req), edges: paper.edges as any, notionalUsd: paper.p.notionalUsd, corporate: corporateOf, badges: badgesOf, session: sessionBadge(snapLive) }), payments: paymentInfo(X402) };
    if (g.kind === "paid") {
      const st = await g.settle();
      if (!st.ok) return sendX(res, 402, JSON.stringify({ error: `payment settlement failed: ${st.error}` }));
      try { treasury?.noteSettled(st.response, Number((paidRoute(resourceUrl, X402.amount)?.amount) ?? X402.amount) / 1e6); } catch { }
      return sendX(res, 200, JSON.stringify({ ...body, paid: true }), { "PAYMENT-RESPONSE": st.header! });
    }
    return sendX(res, 200, JSON.stringify(body));
  }
  if (url.pathname === "/api/x402/afterhours") {
    if (!X402.payTo) return sendX(res, 404, JSON.stringify({ error: "x402 payments are not configured on this server", payments: paymentInfo(X402) }));
    const resourceUrl = origin(req) + url.pathname;
    const g = await gate(X402, req.headers, resourceUrl, true);
    if (g.kind === "deny") return sendX(res, g.status, JSON.stringify(g.body), g.headers);
    const daysPaid = Math.min(14, Math.max(1, Number(url.searchParams.get("days") ?? 7)));
    const { snap: ahSnap } = current();
    const historyPaid = Object.fromEntries(cfg.names.map((x) => [x.symbol, store.query(x.symbol, daysPaid * 24).rows]));
    const psPaid: any = paper.summary();
    const boardPaid = afterHoursBoard({ fills: fills ? fills.board(1000).fills : [], history: historyPaid, snap: ahSnap, paperClosed: psPaid?.bySession?.closed ?? null, days: daysPaid });
    const body = { ...boardPaid, confidence: afterHoursConfidence(boardPaid, ahSnap), payments: paymentInfo(X402) };
    if (g.kind === "paid") {
      const st = await g.settle();
      if (!st.ok) return sendX(res, 402, JSON.stringify({ error: `payment settlement failed: ${st.error}` }));
      try { treasury?.noteSettled(st.response, Number((paidRoute(resourceUrl, X402.amount)?.amount) ?? X402.amount) / 1e6); } catch { }
      return sendX(res, 200, JSON.stringify({ ...body, paid: true }), { "PAYMENT-RESPONSE": st.header! });
    }
    return sendX(res, 200, JSON.stringify(body));
  }
  // 3. MCP server for agents (Bankr, Claude, any MCP client). Handshake is unmetered; basic tools share a per-IP daily free cap unless FREE_MODE is on.
  if (url.pathname === "/mcp") {
    if (req.method === "GET") return sendX(res, 405, JSON.stringify({ error: "POST JSON-RPC to this endpoint (MCP Streamable HTTP, stateless)" }), { Allow: "POST" });
    if (req.method !== "POST") return sendX(res, 405, JSON.stringify({ error: "method not allowed" }), { Allow: "POST" });
    let body: any; try { body = JSON.parse((req as any).__mcpBody ?? await readBody(req)); } catch { return sendX(res, 400, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })); }
    mcpMethod = typeof body?.method === "string" ? body.method : null;
    mcpTool = mcpMethod === "tools/call" ? String(body?.params?.name ?? "") || null : null;
    const o = origin(req);
    if (mcpMethod === "tools/call" && over("mcp-call:" + ip, 30)) {
      return sendX(res, 200, JSON.stringify({ jsonrpc: "2.0", id: body?.id ?? null, result: { content: [{ type: "text", text: JSON.stringify({ error: "rate limited: 30 MCP tool calls per minute per IP" }, null, 1) }], isError: true } }));
    }
    const used = mcpDay.peek(ip);
    const r = await handleMcpAsync(body, { snap: liveSnap, origin: o, corporate: corporateOf, badges: badgesOf, freeMode: FREE, paywall: { cfg: X402, origin: o, overFree: used >= MCP_DAY, used, limit: MCP_DAY, takeFree: () => { mcpDay.take(ip); }, freeMode: FREE }, ext: {
      quote: async (a: any) => { const u = new URL(o + "/api/swap/quote"); u.searchParams.set("symbol", a.symbol); u.searchParams.set("side", a.side === "sell" ? "sell" : "buy"); u.searchParams.set("amount", String(a.amount)); const q = (await swapQuote(u)).body; return { symbol: q.symbol, side: q.side, fair: q.fair, avgPx: q.quote.avgPx, amountOut: q.quote.amountOutHuman, net: q.net, session: q.session, checks: q.checks, swapUrl: `${o}/swap?symbol=${encodeURIComponent(q.symbol)}&side=${q.side}&amount=${encodeURIComponent(String(a.amount))}` }; },
      checks: (n: any) => tradeChecks(badgesOf(n), { paused: !!n.paused }),
      guardBatch: async (args: any) => { const b = parseGuardBatch((k) => (k === "tokens" && Array.isArray(args?.tokens) ? args.tokens.join(",") : args?.[k])); if (b.error) throw new Error(b.error); return signedIf(await runGuardBatch(b.items), wantSigned(args?.signed)); },
      guard: async (args: any) => { const a = parseGuardArgs((k) => args?.[k]); if (a.error) throw new Error(a.error); return signedIf(await runGuard(a), wantSigned(args?.signed)); },
      exitCurve: async (args: any) => { if (over("exit:" + ip, 6) || over("exit:all", 90)) throw new Error("rate limited: exit curve is 6 calls per minute"); const a = parseExitArgs((k) => args?.[k === "token" ? "token" : k] ?? (k === "token" ? args?.symbol : undefined)); if (a.error) throw new Error(a.error); return runExitCurve(a); },
      verdict: (tx: string) => runVerdict(tx),
      session: () => sessionBadge(current().snap),
      afterHours: (days: number) => { const { snap } = current(); const history = Object.fromEntries(cfg.names.map((x) => [x.symbol, store.query(x.symbol, days * 24).rows])); const ps: any = paper.summary(); const b = afterHoursBoard({ fills: fills ? fills.board(1000).fills : [], history, snap, paperClosed: ps?.bySession?.closed ?? null, days }); return { ...b, fills: { ...b.fills, rows: b.fills.rows.slice(0, 10) }, now: b.now.slice(0, 10), pools: b.pools.slice(0, 10) }; },
      proof: (tx?: string) => { const all: any[] = fills ? fills.board(1000).fills : []; const rows = all.filter((f) => !tx || f.tx.toLowerCase() === tx.toLowerCase()).slice(0, 10).map((f) => ({ ...proofOf(f), url: `${o}/proof?tx=${f.tx}`, card: `${o}/api/proof/card.png?tx=${f.tx}` })); return { count: rows.length, rows }; },
    } });
    return r.json ? sendX(res, r.status, JSON.stringify(r.json)) : sendX(res, r.status, "");
  }
  if (url.pathname === "/api/mcp/tools") { const o = origin(req); return sendX(res, 200, docsCache.getOrSet("mcp-tools:" + o + ":v" + VERSION + ":fm" + FREE, () => JSON.stringify({ endpoint: o + "/mcp", transport: "streamable-http", version: VERSION, freeMode: FREE, tools: TOOLS }))); }
  const verdictPath = url.pathname.match(/^\/api\/verdict(?:\/tx\/([^/]+))?$/);
  if (verdictPath && (req.method === "GET" || req.method === "HEAD")) {
    if (over("verdict:" + ip, 20)) return sendX(res, 429, JSON.stringify({ error: "rate limited: 20 verdicts per minute" }));
    const hash = verdictPath[1] || url.searchParams.get("tx") || url.searchParams.get("hash") || "";
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return sendX(res, 400, JSON.stringify({ error: "tx must be a 0x-prefixed 32-byte Base transaction hash", hint: "/api/verdict/tx/0x… or /api/verdict?tx=0x…" }));
    try { return sendX(res, 200, JSON.stringify(await runVerdict(hash))); }
    catch (e: any) { return sendX(res, e?.status ?? 400, JSON.stringify({ error: String(e?.message ?? e).slice(0, 200) })); }
  }
  if (url.pathname === "/api/usage") return sendX(res, 200, JSON.stringify(usage.summary()), { "Cache-Control": "public, max-age=15" });
  if (url.pathname === "/usage") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); return void res.end(usagePageHtml()); }
  // 2. Below-fair alerts (no accounts, no personal data)
  if (url.pathname === "/api/alerts" && req.method === "POST") {
    if (over("alert-new:" + ip, 5)) return sendX(res, 429, JSON.stringify({ error: "rate limited; try again in a minute" }));
    try {
      const b = JSON.parse((await readBody(req, 2048)) || "{}");
      const s2 = alerts.create(String(b.symbol ?? "*"), Number(b.bps), cfg.names.map((x) => x.symbol));
      return sendX(res, 201, JSON.stringify({ ...s2, feed: `${origin(req)}/alerts/${s2.id}.xml`, json: `${origin(req)}/api/alerts/${s2.id}`, manage: `${origin(req)}/api/alerts/${s2.id}` }));
    } catch (e: any) { return sendX(res, 400, JSON.stringify({ error: String(e?.message ?? e).slice(0, 160) })); }
  }
  const am = url.pathname.match(/^\/(?:api\/alerts|alerts)\/([0-9a-f]{32})(\.xml)?$/);
  if (am) {
    const sub = alerts.get(am[1]);
    if (!sub) return sendX(res, 404, JSON.stringify({ error: "no such alert" }));
    if (req.method === "DELETE") { alerts.remove(sub.id); return sendX(res, 200, JSON.stringify({ deleted: true })); }
    const ev = netEvents(paper.series, sub.symbol, sub.bps).map((e) => ({ ...e, url: `${origin(req)}/swap?symbol=${e.symbol}&side=buy&amount=${paper.p.notionalUsd}&from=alert&at=${e.t}&net=${e.netBps}${e.rawGapBps != null ? `&gap=${e.rawGapBps}` : ""}` }));
    if (am[2]) return sendX(res, 200, netAtom(`${origin(req)}/alerts/${sub.id}.xml`, `NAVigator: ${sub.symbol === "*" ? "any stock" : sub.symbol} net edge > ${sub.bps} bps for a $${paper.p.notionalUsd} buy`, ev, paper.p.notionalUsd), {}, "application/atom+xml; charset=utf-8");
    return sendX(res, 200, JSON.stringify({ ...sub, feed: `${origin(req)}/alerts/${sub.id}.xml`, events: ev }));
  }
  if (url.pathname === "/alerts/feed.xml" || url.pathname === "/api/alerts/events") {
    const sym = url.searchParams.get("symbol") || "*";
    const raw = url.searchParams.get("basis") === "raw";
    const bpsQ = Number(url.searchParams.get("bps") ?? (raw ? 30 : 0));
    const bps = raw ? Math.min(2000, Math.max(5, bpsQ || 30)) : Math.min(2000, Math.max(0, Number.isFinite(bpsQ) ? bpsQ : 0));
    const known = sym === "*" ? "*" : cfg.names.find((x) => x.symbol.toLowerCase() === sym.toLowerCase())?.symbol;
    if (!known) return sendX(res, 404, JSON.stringify({ error: "unknown symbol" }));
    if (raw) return sendX(res, 200, JSON.stringify({ basis: "raw", label: "Raw mid-price gaps, BEFORE pool fee, price impact, exit and hedge costs. Not a tradable signal.", symbol: known, bps, events: alertEvents(store, known, bps, origin(req)) }));
    const ev = netEvents(paper.series, known, bps).map((e) => ({ ...e, url: `${origin(req)}/swap?symbol=${e.symbol}&side=buy&amount=${paper.p.notionalUsd}&from=alert&at=${e.t}&net=${e.netBps}${e.rawGapBps != null ? `&gap=${e.rawGapBps}` : ""}` }));
    if (url.pathname.endsWith(".xml")) return sendX(res, 200, netAtom(`${origin(req)}/alerts/feed.xml?symbol=${known}&bps=${bps}`, `NAVigator: ${known === "*" ? "any stock" : known} net edge > ${bps} bps for a $${paper.p.notionalUsd} buy`, ev, paper.p.notionalUsd), {}, "application/atom+xml; charset=utf-8");
    return sendX(res, 200, JSON.stringify({ basis: "net", label: `Net edge for a $${paper.p.notionalUsd} buy after pool fee, price impact, exit swap, Hyperliquid hedge (taker fee + spread, open and close) and gas`, trackingSince: paper.series[0] ? new Date(paper.series[0].t).toISOString() : null, symbol: known, bps, subscriptions: alerts.count(), events: ev }));
  }
  // Paper trading ledger (no real money)
  if (url.pathname === "/api/paper") return sendX(res, 200, JSON.stringify({ ...paper.summary(), method: "Every ~60 s per stock: exact Aerodrome quote for the buy and for selling the tokens back (MetaQuoter eth_call), Hyperliquid HIP-3 L2 book walked for the hedge (short at the bids, buy back at the asks), HIP-3 taker fee on both legs, gas per swap. Opens a simulated hedged position when net > 0; closes when its executable exit is profitable, when the pool is back at fair, or at max hold. No orders are ever sent." }));
  // 4. Partner badges + 5. best fills
  if (url.pathname === "/api/partners") {
    const snap = current().snap;
    return sendX(res, 200, JSON.stringify({ updated: partners.c.eventsAt, badges: Object.fromEntries((snap?.names ?? []).map((n: any) => [n.symbol, badgesOf(n)])) }));
  }
  if (url.pathname === "/api/fills") {
    if (!fills) return sendX(res, 200, JSON.stringify({ enabled: false, reason: "BUILDER_CODE not configured", fills: [] }));
    return sendX(res, 200, JSON.stringify({ enabled: true, code: CODE, ...fills.board() }));
  }
  if (url.pathname === "/api/sim") {
    const sim = readJson<any>(path.join(DATA_DIR, "sim", "latest-sim.json"), null) ?? readJson<any>(path.join(DATA_DIR, "demo", "sim.json"), null);
    return send(res, 200, JSON.stringify(sim));
  }
  if (url.pathname === "/api/plan") {
    const { snap } = current();
    const plans = snap ? snap.names.map((n: any) => ({ symbol: n.symbol, ...buildMintPlan(cfg, n) })) : [];
    return send(res, 200, JSON.stringify({ dryRun: true, note: "Unsigned, unsent calldata the agent would submit; recipient is a placeholder; no key exists.", plans }));
  }
  // 5. Proof: share cards for real, onchain-scored Fair Swaps only
  if (url.pathname === "/api/proof") {
    const all = fills ? fills.board(1000).fills : [];
    const tx = url.searchParams.get("tx")?.toLowerCase();
    const rows = all.filter((f: any) => !tx || f.tx.toLowerCase() === tx).map((f: any) => { const pr = proofOf(f); return { ...pr, card: `${origin(req)}/api/proof/card.png?tx=${f.tx}`, url: `${origin(req)}/proof?tx=${f.tx}` }; });
    if (tx && !rows.length) return sendX(res, 404, JSON.stringify({ error: "no scored Fair Swap with that tx yet (fills are scored a minute or two after they confirm)" }));
    return sendX(res, 200, JSON.stringify({ count: rows.length, code: CODE, rows }));
  }
  if (url.pathname === "/api/proof/card.png") {
    const tx = (url.searchParams.get("tx") ?? "").toLowerCase();
    const f: any = fills?.board(1000).fills.find((x: any) => x.tx.toLowerCase() === tx);
    if (!f) return sendX(res, 404, JSON.stringify({ error: "no scored Fair Swap with that tx" }));
    if (over("card:" + ip, 30)) return sendX(res, 429, JSON.stringify({ error: "rate limited" }));
    try { const png = await cardPng(cardSvg(proofOf(f), new URL(origin(req)).host), f.tx + ":" + f.bpsVsFair); res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=600", ...CORS }); return void res.end(png); }
    catch (e: any) { return sendX(res, 500, JSON.stringify({ error: "card render failed: " + String(e?.message ?? e).slice(0, 120) })); }
  }
  if (url.pathname === "/proof") {
    const tx = (url.searchParams.get("tx") ?? "").toLowerCase();
    const all: any[] = fills ? fills.board(1000).fills : [];
    const f = (/^0x[0-9a-f]{64}$/.test(tx) ? all.find((x) => x.tx.toLowerCase() === tx) : null) ?? all[0];
    const o = origin(req), pr = f ? proofOf(f) : null;
    const og = pr ? { title: `${pr.line} · NAVigator Fair Swap`, img: `${o}/api/proof/card.png?tx=${f.tx}`, desc: `Fill $${pr.px.toFixed(4)} vs fair $${pr.fair?.toFixed(4) ?? "–"} (Hyperliquid HIP-3 × multiplier), verified onchain on Base.` }
      : { title: "NAVigator proof · Fair Swap fills vs fair value", img: `${o}/tonight-googlc.png`, desc: "Every Fair Swap scored against fair value at its block, verified onchain." };
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
    const html = fs.readFileSync(path.join(PUB, "proof.html"), "utf8").replaceAll("{{OG_TITLE}}", esc(og.title)).replaceAll("{{OG_DESC}}", esc(og.desc)).replaceAll("{{OG_IMAGE}}", esc(og.img)).replaceAll("{{OG_URL}}", esc(`${o}/proof${f && tx ? "?tx=" + f.tx : ""}`));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); return void res.end(html);
  }
  if (url.pathname === "/api/paid-calls") {
    if (!treasury) return sendX(res, 200, JSON.stringify({ enabled: false, reason: "x402 payTo not configured" }));
    // onchain inflow scan at most once a minute (incremental, cached in PERSIST_DIR/treasury); answers within ~4 s either way
    if (process.env.TREASURY_SCAN !== "0" && Date.now() - treasury.lastInflowSync > 60_000) await Promise.race([treasury.syncInflows(), new Promise((r) => setTimeout(r, 4000))]);
    const o = origin(req);
    const prices = [{ route: "/api/x402/fair", atomic: String(paidRoute(o + "/api/x402/fair", X402.amount)?.amount ?? X402.amount) }, { route: "/api/x402/fair/{symbol}", atomic: String(paidRoute(o + "/api/x402/fair/NVDAc", X402.amount)?.amount ?? X402.amount) }, { route: "/api/x402/check/{symbol}", atomic: X402_ROUTE_AMOUNT.check }, { route: "/api/x402/snapshot", atomic: X402_ROUTE_AMOUNT.snapshot }, { route: "/api/x402/afterhours", atomic: X402_ROUTE_AMOUNT.afterhours }, { route: "/api/x402/guard", atomic: X402_ROUTE_AMOUNT.guard }, { route: "/api/x402/guard/batch", atomic: X402_ROUTE_AMOUNT.guardBatch }, { route: "/api/x402/guard/exit-curve", atomic: X402_ROUTE_AMOUNT.exitCurve }];
    return sendX(res, 200, JSON.stringify({ enabled: true, ...paidCalls(treasury.st.inflows, { payTo: treasury.payTo, origin: o, prices, scannedThroughBlock: treasury.st.cursor, error: treasury.lastErr, syncedAt: treasury.lastInflowSync || null }) }), { "Cache-Control": "public, max-age=30" });
  }
  if (url.pathname === "/api/treasury") {
    if (!treasury) return sendX(res, 200, JSON.stringify({ enabled: false, reason: "x402 payTo not configured" }));
    const s = treasury.summary(current().snap, tokenDec);
    return sendX(res, 200, JSON.stringify({ enabled: true, label: "x402 revenue → stock treasury (read from chain)", ...s, plan: nextBuyPlan(s.holdings?.usdc ?? 0, paper.edges as any, TREASURY_MIN_BUY, origin(req)), price: paymentInfo(X402) }));
  }
  if (url.pathname === "/api/paper-lp") { const pub = strategySource().kind === "example"; const s: any = paperLp.summary(pub); if (!pub) s.books.forEach((b: any) => { b.range = null; }); if (!pub) s.events = s.events.map((e: any) => ({ t: e.t, symbol: e.symbol, kind: e.kind, costUsd: e.costUsd, why: e.why })); return sendX(res, 200, JSON.stringify(s)); }
  if (url.pathname === "/api/session") return sendX(res, 200, JSON.stringify(sessionBadge(current().snap)));
  if (url.pathname === "/api/afterhours") {
    const days = Math.min(14, Math.max(1, Number(url.searchParams.get("days") ?? 7)));
    const { snap } = current();
    const history = Object.fromEntries(cfg.names.map((x) => [x.symbol, store.query(x.symbol, days * 24).rows]));
    const ps: any = paper.summary();
    const board = afterHoursBoard({ fills: fills ? fills.board(1000).fills : [], history, snap, paperClosed: ps?.bySession?.closed ?? null, days });
    return sendX(res, 200, JSON.stringify({ ...board, confidence: afterHoursConfidence(board, snap) }));
  }
  if (url.pathname === "/api/meta") {
    return send(res, 200, JSON.stringify({ phase: 1, readOnly: true, version: VERSION, freeMode: freeModeInfo(), builderCode: CODE, dataSuffix: SUFFIX, names: cfg.names, blockedCountries: cfg.geo.blockedCountries, revertHints: REVERT_HINTS, swap: { enabled: !!SUFFIX, router: cfg.swap.router, metaQuoter: cfg.swap.metaQuoter, usdc: cfg.swap.usdc, defaultSlippageBps: cfg.swap.defaultSlippageBps, maxSlippageBps: cfg.swap.maxSlippageBps, maxUsd: cfg.swap.maxUsd, chainId: cfg.chainId } }));
  }
  // One main page (swap guard + coverage + developers). Fair Swap (/swap) and proof pages (/proof) stay; every retired page
  // redirects (301) to the main page or its section, so old links and bookmarks never 404. The JSON APIs are unchanged.
  const RETIRED: Record<string, string> = { "/history": "#coverage", "/alerts": "#coverage", "/fills": "", "/afterhours": "", "/paper": "", "/paper-lp": "", "/agents": "#developers", "/stats": "#developers", "/treasury": "#developers" };
  const rp = url.pathname.replace(/\.html$/, "").replace(/\/$/, "") || "/";
  if (rp in RETIRED || url.pathname === "/index.html") {
    const sym = url.searchParams.get("symbol");
    res.writeHead(301, { Location: "/" + (sym ? "?token=" + encodeURIComponent(sym) : "") + (RETIRED[rp] ?? ""), "Cache-Control": "public, max-age=3600" });
    return void res.end();
  }
  const bm = url.pathname.match(/^\/(badge|embed)\/([A-Za-z0-9._-]{1,48}?)(\.svg)?$/);
  if (bm && (bm[1] === "embed" || bm[3]) && !(bm[1] === "embed" && bm[3])) {
    if (over("badge:" + ip, 120)) return sendX(res, 429, JSON.stringify({ error: "too many requests" }));
    const snap = current().snap, n = snap ? findName(snap, bm[2]) : null;
    const row = n ? gapRow(n, origin(req)) : null, sym = n?.symbol ?? bm[2];
    const o = { ...badgeOpts((k) => url.searchParams.get(k)), live: !!liveSnap() };
    const hdr = { "Cache-Control": "public, max-age=60", "Access-Control-Allow-Origin": "*" };
    if (bm[1] === "badge") { res.writeHead(n ? 200 : 404, { ...hdr, "Content-Type": "image/svg+xml; charset=utf-8" }); return void res.end(badgeSvg(sym, row, o)); }
    res.writeHead(n ? 200 : 404, { ...hdr, "Content-Type": "text/html; charset=utf-8" }); return void res.end(embedHtml(sym, row, o, origin(req)));
  }
  if (url.pathname === "/favicon.ico" || url.pathname === "/favicon.svg") { res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" }); return void res.end(fs.readFileSync(path.join(PUB, "favicon.svg"))); }
  const pages: Record<string, string> = { "/": "index.html", "/swap": "swap.html", "/paid-calls": "paid-calls.html" };
  if (url.pathname === "/skill.md" || url.pathname === "/skills/navigator/SKILL.md") { const f = path.join(ROOT, "skills", "navigator", "SKILL.md"); if (fs.existsSync(f)) return sendX(res, 200, fs.readFileSync(f, "utf8"), {}, "text/markdown; charset=utf-8"); }
  const file = pages[url.pathname] ?? url.pathname.slice(1);
  const p = path.join(PUB, path.normalize(file).replace(/^(\.\.[\/\\])+/, ""));
  if (p.startsWith(PUB) && fs.existsSync(p) && fs.statSync(p).isFile()) {
    const type = p.endsWith(".html") ? "text/html; charset=utf-8" : p.endsWith(".js") ? "text/javascript" : p.endsWith(".css") ? "text/css" : p.endsWith(".png") ? "image/png" : p.endsWith(".svg") ? "image/svg+xml" : p.endsWith(".md") ? "text/markdown; charset=utf-8" : p.endsWith(".json") ? "application/json" : "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": p.endsWith(".png") || p.includes("/icons/") ? "public, max-age=3600" : "no-store" });
    return void res.end(fs.readFileSync(p));
  }
  send(res, 404, JSON.stringify({ error: "not found" }));
}).listen(PORT, () => console.log(`dashboard on http://localhost:${PORT} (live collector: ${LIVE ? "on" : "off"}; freeMode: ${freeMode()}; v${VERSION})`));
