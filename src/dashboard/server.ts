/**
 * Read-only dashboard + JSON API. No secrets, no wallet keys, no signing.
 * Data source priority: local recorder (data/latest.json, if < 2 min old) -> in-process live collector (public APIs; default on)
 * -> bundled demo snapshot (data/demo/). Listens on $PORT (Railway) or DASHBOARD_PORT (default 8787).
 * Geo-block: US (+territories) -> HTTP 451. Country = ?geo=XX test override, else an edge country header (Cloudflare/Vercel),
 * else an OFFLINE lookup (bundled geoip-country DB, no API key) of the first X-Forwarded-For IP (Railway sets XFF), else the socket IP.
 */
import http from "node:http";
import geoip from "geoip-country";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, PERSIST_DIR, ROOT, loadConfig, strategySource } from "../config.js";
import { Collector, type Snapshot } from "../recorder/collector.js";
import { readJson } from "../util.js";
import { builderCode, dataSuffix } from "../attribution/builderCode.js";
import { buildMintPlan } from "../exec/lp-plan.js";
import { makeClient } from "../data/aerodrome.js";
import { REVERT_HINTS, allowanceAndBalance, buildSwapTxs, fromRaw, gasCheck, legs, minOut, quote, toRaw, whyReverted, type Side, type SwapName } from "../swap/swap.js";
import { AttributionStats } from "../stats/attribution.js";
import { HistoryStore } from "./history.js";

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
  const col = new Collector(cfg);
  const tick = async () => {
    if (!localLatest()) {
      try { live = await col.snapshot(live ? live.toBlock + 1 : null); remember(live); liveErr = null; }
      catch (e: any) { liveErr = String(e?.shortMessage ?? e?.message ?? e).slice(0, 200); }
    }
    setTimeout(tick, POLL);
  };
  tick();
}

function clientIp(req: http.IncomingMessage): string | null {
  const xff = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
  const ip = first || req.socket.remoteAddress || "";
  return ip.replace(/^::ffff:/, "") || null;
}
export function country(req: http.IncomingMessage, url: URL): { cc: string | null; via: string } {
  const q = url.searchParams.get("geo"); if (q) return { cc: q.toUpperCase(), via: "query override" };
  for (const h of cfg.geo.countryHeaders) { const v = req.headers[h]; if (typeof v === "string" && v && v !== "XX") return { cc: v.toUpperCase(), via: h }; }
  const ip = clientIp(req);
  if (ip) { const g = geoip.lookup(ip); if (g?.country) return { cc: g.country.toUpperCase(), via: "ip lookup" }; }
  return { cc: null, via: "unknown" };
}
const hits = new Map<string, number[]>();
function limited(ip: string, perMin: number) { const now = Date.now(); const a = (hits.get(ip) ?? []).filter((t) => now - t < 60_000); a.push(now); hits.set(ip, a); if (hits.size > 5000) hits.clear(); return a.length > perMin; }
function swapName(snap: any, symbol: string | null): SwapName & { fair: number | null; dexMid: number; fairSource: string; snapTs: string } {
  const n = snap?.names?.find((x: any) => x.symbol === symbol);
  if (!n) throw new Error("unknown symbol");
  return { symbol: n.symbol, pool: n.pool, token: n.token, tickSpacing: n.poolMeta.tickSpacing, tokenDecimals: n.poolMeta.stockIsToken1 ? n.poolMeta.dec1 : n.poolMeta.dec0, paused: n.paused, fair: n.fair?.price ?? null, dexMid: n.dexMid, fairSource: n.fair?.source, snapTs: snap.ts };
}
const isAddr = (a: string | null): a is `0x${string}` => !!a && /^0x[0-9a-fA-F]{40}$/.test(a);
async function swapQuote(url: URL) {
  const { snap, source } = current();
  if (!snap || source.startsWith("bundled") || Date.now() - snap.tsMs > 180_000) throw new Error("live fair value not ready yet; try again in a few seconds");
  const n = swapName(snap, url.searchParams.get("symbol"));
  const side = (url.searchParams.get("side") === "sell" ? "sell" : "buy") as Side;
  const { decIn } = legs(cfg, n, side);
  const amountInRaw = toRaw(url.searchParams.get("amount") ?? "", decIn);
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
  let wallet = null;
  if (isAddr(owner)) { const ab = await allowanceAndBalance(rpc, cfg, legs(cfg, n, side).tokenIn, owner); const g = await gasCheck(rpc, owner, ab.allowance < amountInRaw); wallet = { balanceIn: ab.balance.toString(), balanceInHuman: fromRaw(ab.balance, decIn), allowance: ab.allowance.toString(), needsApproval: ab.allowance < amountInRaw, enough: ab.balance >= amountInRaw, ethWei: g.ethWei.toString(), ethHuman: fromRaw(g.ethWei, 18), gasWeiNeeded: g.gasWeiNeeded.toString(), enoughGas: g.enoughGas }; }
  return { n, side, amountInRaw, q, slip, mo, owner, wallet, body: { symbol: n.symbol, side, pool: n.pool, router: cfg.swap.router, fair: n.fair, fairSource: n.fairSource, dexMid: q.midBefore, dexVsFairBps: n.fair ? ((n.dexMid - n.fair) / n.fair) * 1e4 : null, snapshotTs: n.snapTs, quote: q, costVsFairBps: vsFair, priceImpactBps: impact, slippageBps: slip, amountOutMin: mo.toString(), amountOutMinHuman: fromRaw(mo, legs(cfg, n, side).decOut), wallet, swapsEnabled: !!SUFFIX } };
}
const send = (res: http.ServerResponse, code: number, body: string, type = "application/json") => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };

http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/healthz") return send(res, 200, JSON.stringify({ ok: true }));
  const { cc, via } = country(req, url);
  if (cc && cfg.geo.blockedCountries.includes(cc)) {
    return send(res, 451, `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#0A0D13"><title>NAVigator · not available in your region</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0A0D13;color:#E9EDF3;font:400 15px/1.55 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px;box-sizing:border-box}.b{max-width:520px;background:#11161F;border:1px solid #3A4558;border-radius:16px;padding:32px;box-shadow:0 1px 2px rgba(0,0,0,.4)}.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:16px;margin-bottom:20px}h2{font-size:22px;line-height:1.25;margin:0 0 12px;font-weight:600}p{color:#A3ADBF;margin:0 0 10px}code{font:500 13px ui-monospace,"JetBrains Mono",monospace;color:#E9EDF3;background:#0D1118;border:1px solid #2A3445;border-radius:6px;padding:1px 6px}</style></head><body><main class="b" role="main"><div class="brand"><svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><rect x="1" y="1" width="24" height="24" rx="7" fill="#18202C" stroke="#3A4558"/><path d="M5 15.5h16" stroke="#E9EDF3" stroke-width="1.6" stroke-linecap="round"/><path d="M13 5.5l3.2 8.2h-6.4z" fill="#4C8DFF"/><circle cx="13" cy="15.5" r="1.9" fill="#E9EDF3"/></svg>NAVigator</div><h2>NAVigator isn't available in your region</h2><p>This service isn't offered to persons in the United States or its territories. Detected region: <code>${cc}</code>.</p><p>No wallet connection, quotes or transactions are offered on this page.</p></main></body></html>`, "text/html; charset=utf-8");
  }
  if (url.pathname === "/api/latest") {
    const { snap, source } = current();
    const slim = snap ? { ...snap, names: snap.names.map((n: any) => ({ ...n, swaps: undefined, swapCount: n.swaps?.length ?? 0 })) } : null;
    const history = Object.fromEntries(cfg.names.map((n) => [n.symbol, store.query(n.symbol, 4).rows]));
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
  if (url.pathname === "/api/sim") {
    const sim = readJson<any>(path.join(DATA_DIR, "sim", "latest-sim.json"), null) ?? readJson<any>(path.join(DATA_DIR, "demo", "sim.json"), null);
    return send(res, 200, JSON.stringify(sim));
  }
  if (url.pathname === "/api/plan") {
    const { snap } = current();
    const plans = snap ? snap.names.map((n: any) => ({ symbol: n.symbol, ...buildMintPlan(cfg, n) })) : [];
    return send(res, 200, JSON.stringify({ dryRun: true, note: "Unsigned, unsent calldata the agent would submit; recipient is a placeholder; no key exists.", plans }));
  }
  if (url.pathname === "/api/meta") {
    return send(res, 200, JSON.stringify({ phase: 1, readOnly: true, builderCode: CODE, dataSuffix: SUFFIX, names: cfg.names, blockedCountries: cfg.geo.blockedCountries, revertHints: REVERT_HINTS, swap: { enabled: !!SUFFIX, router: cfg.swap.router, metaQuoter: cfg.swap.metaQuoter, usdc: cfg.swap.usdc, defaultSlippageBps: cfg.swap.defaultSlippageBps, maxSlippageBps: cfg.swap.maxSlippageBps, maxUsd: cfg.swap.maxUsd, chainId: cfg.chainId } }));
  }
  const pages: Record<string, string> = { "/": "index.html", "/swap": "swap.html", "/stats": "stats.html", "/history": "history.html" };
  const file = pages[url.pathname] ?? url.pathname.slice(1);
  const p = path.join(PUB, path.normalize(file).replace(/^(\.\.[\/\\])+/, ""));
  if (p.startsWith(PUB) && fs.existsSync(p) && fs.statSync(p).isFile()) {
    const type = p.endsWith(".html") ? "text/html; charset=utf-8" : p.endsWith(".js") ? "text/javascript" : p.endsWith(".css") ? "text/css" : p.endsWith(".png") ? "image/png" : p.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": p.endsWith(".png") || p.includes("/icons/") ? "public, max-age=3600" : "no-store" });
    return void res.end(fs.readFileSync(p));
  }
  send(res, 404, JSON.stringify({ error: "not found" }));
}).listen(PORT, () => console.log(`dashboard on http://localhost:${PORT} (live collector: ${LIVE ? "on" : "off"})`));
