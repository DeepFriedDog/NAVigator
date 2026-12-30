/**
 * Unit tests for the fair-value API, x402 gate, MCP handler, alerts, partner corporate-action logic and fill scoring.
 * No keys, no funds, no transactions. `--live-facilitator` also sends an UNSIGNED (garbage) payment to the public
 * x402.org TESTNET facilitator (Base Sepolia) to check the /verify round trip rejects it.
 *   npx tsx scripts/test-features.ts [--live-facilitator]
 */
import { b64, bazaarExtensions, CDP_FACILITATOR, facilitatorHeaders, blockedRegionPaidAction, gate, paidFairRoute, paidRoute, paymentInfo, PAYMENT_REQUEST_HEADERS, unb64, x402Config } from "../src/api/x402.js";
import { cdpJwt, cdpKey } from "../src/api/cdp-auth.js";
import { exitPnl, hip3TakerBps, netEdge, walk } from "../src/paper/costs.js";
import { PaperEngine, netEvents, paperParams } from "../src/paper/engine.js";
import os from "node:os";
import fsx from "node:fs";
import pathx from "node:path";
import { generateKeyPairSync, verify as edVerify } from "node:crypto";
import { fairPayload, findName } from "../src/api/fair.js";
import { computeFair, CLOSED_HOURS_LABEL } from "../src/engine/fairvalue.js";
import { handleMcp } from "../src/api/mcp.js";
import { llmsTxt, openapiDoc, x402Manifest, x402Payto, robotsTxt } from "../src/api/discovery.js";
import { DailyCounter, TtlCache } from "../src/api/cache.js";
import { MCP_HANDSHAKE, MCP_FREE_TOOLS, MCP_UNMETERED_TOOLS, mcpFreePerDay, mcpPaywallPayload, mcpProKind } from "../src/api/mcp-pay.js";
import { quoteAmountParam } from "../src/swap/swap.js";
import { events } from "../src/alerts/alerts.js";
import { PartnerBadges } from "../src/partners/badges.js";
import { score, shortAddr } from "../src/stats/fills.js";
import { allNames, gapRow } from "../src/api/fair.js";
import { marketSnapshot } from "../src/api/snapshot.js";
import { TOOLS } from "../src/api/mcp.js";
import { COVERAGE } from "../src/api/coverage.js";
import { loadConfig } from "../src/config.js";
import { paidCalls, isTeamWallet, TEAM_WALLET_HASHES } from "../src/treasury/paid-calls.js";
import { createHash } from "node:crypto";
import { PosClient, mapBuy, mapVerify } from "../src/partners/pos-gate.js";
import { clientIpFrom, countryFrom, geoOverrideAllowed } from "../src/api/geo.js";
import { evaluateGuard, guardThresholds, parseGuardArgs, parseGuardBatch, summarizeBatch, GUARD_BATCH_MAX, GUARD_DEFAULTS, type GuardInput } from "../src/api/guard.js";

let fails = 0; const ok = (c: boolean, m: string) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) fails++; };
const PAY = "0x000000000000000000000000000000000000dEaD";
const snap = { ts: "2026-12-01T15:00:00Z", tsMs: Date.now(), block: 1, session: "regular", names: [
  { symbol: "NVDAc", token: "0xb20000000000000000000078ee7ce2fE4908108C", pool: "0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC", hlCoin: "xyz:NVDA", multiplier: 1.0005, dexMid: 157.0, poolMeta: { feePips: 300 }, nav: { price: 157.1, source: "chainlink", ageSec: 60, fresh: true }, hl: null, fair: { price: 157.5, source: "HL_ORACLE", hlPerShare: 157.42, dexVsFairBps: -31.7, navVsHlBps: -2, flags: [] } },
] };

// fair payload
const n = findName(snap, "nvda")!; ok(n?.symbol === "NVDAc", "findName accepts NVDA / case-insensitive");
const fp = fairPayload(snap, n, { origin: "https://x" });
ok(fp.gapBps === -31.7 && fp.verdict.startsWith("pool below") && fp.swapUrl === "https://x/swap?symbol=NVDAc&side=buy", "fair payload: gap, verdict, buy link");
ok(fp.sources.length >= 3 && fp.nav.price === 157.1 && fp.pool!.feeBps === 3, "fair payload: sources, NAV, fee bps");

// ---------- closed-hours UNIT_MISMATCH guard ----------
{
  const fvCfg = { fairValue: { navMaxAgeSecMarketHours: 3600, navDeviationBandBps: 50, unitMismatchBps: 500, hlMaxBookSpreadBps: 50, useHlOracleInMarketHours: true } } as any;
  const nowSec = Date.parse("2026-12-06T19:00:00Z") / 1000;
  const hl = { coin: "xyz:NVDA", szDecimals: 2, funding: 0, fundingAnnPct: 0, openInterest: 0, oraclePx: 141.02, markPx: 141.6, midPx: 141.665, dayNtlVlm: 1 };
  const nav = { price: 134.08, updatedAt: nowSec - 160000, source: "chainlink" as const };
  const a = computeFair(fvCfg, nowSec, "weekend", 1.00054, hl, null, nav, false, { dexMid: 141.606, navHeld: true });
  ok(a.fair !== null && a.flags.includes("NAV_HELD") && a.label === CLOSED_HOURS_LABEL && !a.flags.includes("UNIT_MISMATCH"), "closed hours: NAV held, HL and pool agree => fair + label");
  const b = computeFair(fvCfg, nowSec, "weekend", 1.00054, hl, null, nav, false, { dexMid: 147.5, navHeld: true });
  ok(b.fair === null && b.flags.includes("HL_POOL_DISAGREE") && /disagree/.test(b.reason ?? ""), "closed hours: HL and pool disagree => no fair, clear reason");
  const c = computeFair(fvCfg, nowSec, "weekend", 1.00054, hl, null, { ...nav, price: 70 }, false, { dexMid: 141.606, navHeld: true });
  ok(c.fair === null && c.flags.includes("UNIT_MISMATCH"), "closed hours: NAV off by > 3000 bps => still unit mismatch");
  const d = computeFair(fvCfg, nowSec, "regular", 1.00054, hl, null, { ...nav, price: 120 }, false, { dexMid: 141.606, navHeld: false });
  ok(d.fair === null && d.flags.includes("UNIT_MISMATCH"), "regular hours: 540 bps NAV vs HL => unit mismatch");
  const e = computeFair(fvCfg, nowSec, "weekend", 1.00054, hl, null, nav, false, { dexMid: 141.606 });
  ok(e.fair !== null && e.label === CLOSED_HOURS_LABEL, "weekend calendar fallback applies the closed-hours guard");
  const heldSnap = { ...snap, session: "weekend", names: [{ ...n, fair: { ...n.fair, price: 141.74, flags: ["NAV_HELD"], label: CLOSED_HOURS_LABEL } }] };
  const fp2 = fairPayload(heldSnap, heldSnap.names[0], { origin: "https://x" });
  ok(fp2.closedHours === true && fp2.label === CLOSED_HOURS_LABEL && fp2.fair === 141.74, "fair payload: closed-hours label");
}

// x402: payments off
const off = x402Config({});
ok(off.payTo === null && paymentInfo(off).status === "coming soon", "no X402_PAY_TO => payments 'coming soon'");
ok((await gate(off, {}, "u", false)).kind === "free", "payments off: under quota => free");
const d0 = await gate(off, {}, "u", true); ok(d0.kind === "deny" && d0.status === 429, "payments off: over quota => 429 (never 402)");

// x402: payments on (Base Sepolia), mocked facilitator
const on = x402Config({ X402_PAY_TO: PAY, X402_NETWORK: "eip155:84532", X402_PRICE_ATOMIC: "1000" });
const d1 = await gate(on, {}, "https://x/api/fair/NVDAc", true);
ok(d1.kind === "deny" && d1.status === 402 && !!d1.headers["PAYMENT-REQUIRED"], "over quota => 402 with PAYMENT-REQUIRED header");
const pr = d1.kind === "deny" ? unb64(d1.headers["PAYMENT-REQUIRED"]) : null;
ok(pr?.x402Version === 2 && pr.accepts[0].scheme === "exact" && pr.accepts[0].network === "eip155:84532" && pr.accepts[0].amount === "1000" && pr.accepts[0].asset === "0x036CbD53842c5426634e7929541eC2318f3dCF7e" && pr.accepts[0].payTo === PAY && pr.accepts[0].extra.name === "USDC", "PAYMENT-REQUIRED decodes to a v2 exact USDC Base Sepolia offer");
ok(pr && Object.keys(pr.extensions ?? {}).length === 0, "free-tier /api/fair 402 has no bazaar extension (paid routes are the catalog entries)");
const accepted = pr.accepts[0];
ok(paidFairRoute("https://navigator-stocks.up.railway.app/api/x402/fair")?.kind === "list" && paidFairRoute("https://navigator-stocks.up.railway.app/api/x402/fair/NVDAc")?.kind === "symbol" && paidFairRoute("https://x/api/fair/NVDAc") === null, "paidFairRoute recognises list and symbol paid paths only");
const list402 = await gate(on, {}, "https://navigator-stocks.up.railway.app/api/x402/fair", true);
const listPr = list402.kind === "deny" ? list402.body : null;
const listBz = listPr?.extensions?.bazaar;
ok(list402.kind === "deny" && listBz?.info?.input?.type === "http" && listBz.info.input.method === "GET" && !listBz.info.input.pathParams && !listBz.routeTemplate && listBz.info.output?.example?.stocks && listBz.schema?.properties?.input && listPr.resource.description.length <= 500, "paid list 402 includes bazaar info+schema, no routeTemplate");
const sym402 = await gate(on, {}, "https://navigator-stocks.up.railway.app/api/x402/fair/GOOGLc", true);
const symPr = sym402.kind === "deny" ? sym402.body : listPr;
const symBz = symPr?.extensions?.bazaar;
ok(sym402.kind === "deny" && symBz?.routeTemplate === "/api/x402/fair/:symbol" && symBz.info.input.pathParams?.symbol === "GOOGLc" && symBz.schema.properties.input.properties.pathParams && symBz.info.output.example.symbol === "GOOGLc" && (bazaarExtensions("https://x/api/x402/fair/NVDAc") as any).bazaar.info.input.pathParams.symbol === "NVDAc" && symPr.resource.description.length <= 500, "paid symbol 402 includes bazaar pathParams, routeTemplate and schema");
const hdrBz = sym402.kind === "deny" ? unb64(sym402.headers["PAYMENT-REQUIRED"]).extensions.bazaar : null;
ok(hdrBz?.routeTemplate === "/api/x402/fair/:symbol" && hdrBz.info.input.pathParams.symbol === "GOOGLc", "PAYMENT-REQUIRED header carries the same bazaar metadata as the body");
const fake = { x402Version: 2, accepted, payload: { signature: "0x00", authorization: { from: PAY, to: PAY, value: "1000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "00".repeat(32) } } };
const calls: string[] = [];
const mock = (verdict: boolean, settled: boolean) => async (url: string, init: any) => { calls.push(url.split("/").pop()!); const body = JSON.parse(init.body); ok(body.x402Version === 2 && body.paymentRequirements.payTo === PAY, `facilitator ${url.split("/").pop()} gets v2 body with our requirements`); return { ok: true, status: 200, json: async () => url.endsWith("/verify") ? (verdict ? { isValid: true, payer: PAY } : { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" }) : (settled ? { success: true, transaction: "0xabc", network: "eip155:84532", payer: PAY } : { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:84532" }) }; };
const g1 = await gate(on, { "payment-signature": b64(fake) }, "u", false, mock(true, true) as any);
ok(g1.kind === "paid", "valid payment => paid");
if (g1.kind === "paid") { const s = await g1.settle(); ok(s.ok && unb64(s.header!).transaction === "0xabc", "settle => PAYMENT-RESPONSE header with tx"); }
ok(calls.join(",") === "verify,settle", "order: verify -> resource -> settle");
const g2 = await gate(on, { "payment-signature": b64(fake) }, "u", false, mock(false, false) as any);
ok(g2.kind === "deny" && g2.status === 402 && JSON.stringify(g2.body).includes("invalid_exact_evm_payload_signature"), "invalid signature => 402 with reason");
const g3 = await gate(on, { "payment-signature": b64({ ...fake, accepted: { ...accepted, amount: "1" } }) }, "u", false, mock(true, true) as any);
ok(g3.kind === "deny" && g3.status === 402, "underpaying 'accepted' => 402 before calling facilitator");
const g4 = await gate(on, { "payment-signature": "not-base64-json" }, "u", false);
ok(g4.kind === "deny" && g4.status === 402, "garbage header => 402");
const g5 = await gate(on, { "payment-signature": b64(fake) }, "u", false, mock(true, false) as any);
if (g5.kind === "paid") { const s = await g5.settle(); ok(!s.ok && s.error === "insufficient_funds", "failed settlement => not served"); }

// CDP facilitator auth (throwaway Ed25519 key generated here, never a real one)
{
  const kp = generateKeyPairSync("ed25519"); const jwk: any = kp.privateKey.export({ format: "jwk" });
  const secret = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]).toString("base64");
  const cfg = x402Config({ X402_PAY_TO: PAY, CDP_API_KEY_ID: "test-key-id", CDP_API_KEY_SECRET: secret });
  ok(cfg.facilitator === CDP_FACILITATOR && cfg.network === "eip155:8453" && cfg.cdp?.alg === "EdDSA", "CDP key set => CDP facilitator, Base mainnet, Ed25519 key");
  const h = facilitatorHeaders(cfg, "POST", `${CDP_FACILITATOR}/verify`);
  const [hd, pl, sg] = h.Authorization.replace("Bearer ", "").split(".");
  const head = JSON.parse(Buffer.from(hd, "base64url").toString()), claims = JSON.parse(Buffer.from(pl, "base64url").toString());
  ok(head.alg === "EdDSA" && head.kid === "test-key-id" && /^[0-9a-f]{32}$/.test(head.nonce) && claims.iss === "cdp" && claims.sub === "test-key-id" && claims.uris[0] === "POST api.cdp.coinbase.com/platform/v2/x402/verify" && claims.exp - claims.nbf === 120, "CDP JWT: header kid/nonce, claims iss/sub/uris, 120 s");
  ok(edVerify(null, Buffer.from(`${hd}.${pl}`), kp.publicKey, Buffer.from(sg, "base64url")), "CDP JWT signature verifies with the key's public half");
  const t2 = facilitatorHeaders(cfg, "POST", `${CDP_FACILITATOR}/verify`).Authorization;
  ok(t2 !== h.Authorization, "a fresh JWT per request (new nonce)");
  ok(!facilitatorHeaders({ ...cfg, facilitator: "https://x402.org/facilitator" }, "POST", "https://x402.org/facilitator/verify").Authorization, "CDP JWT is only sent to api.cdp.coinbase.com");
  ok(cdpKey("id", "not-a-key") === null && !JSON.stringify(paymentInfo(cfg)).includes(secret.slice(0, 12)), "bad secret => no key; payment info never contains the secret");
  const half = x402Config({ X402_PAY_TO: PAY, CDP_API_KEY_ID: "test-key-id" });
  ok(half.payTo === null && /incomplete/.test(String(paymentInfo(half).note)) && x402Config({ X402_PAY_TO: PAY }).payTo === null, "mainnet without facilitator credentials => payments stay off (no unsettleable 402)");
  ok(paymentInfo(cfg).status === "live" && paymentInfo(cfg).paidEndpoints?.[0] === "/api/x402/fair", "payments live, paid-only endpoint advertised");
  let seen: any = null; const mockCdp = async (url: string, init: any) => { seen = { url, auth: init.headers.Authorization }; return { ok: true, status: 200, json: async () => ({ isValid: false, invalidReason: "invalid_exact_evm_payload_signature" }) }; };
  const prc = await gate(cfg, {}, "u", true); const acc = prc.kind === "deny" ? unb64(prc.headers["PAYMENT-REQUIRED"]).accepts[0] : null;
  ok(acc?.network === "eip155:8453" && acc.asset === "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" && acc.amount === "1000" && acc.extra.name === "USD Coin", "mainnet 402: Base USDC, 1000 atomic, EIP-712 name 'USD Coin'");
  await gate(cfg, { "payment-signature": b64({ ...fake, accepted: acc }) }, "u", false, mockCdp as any);
  ok(seen?.url === `${CDP_FACILITATOR}/verify` && /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(seen.auth), "verify goes to CDP /verify with a Bearer JWT");
}

if (process.argv.includes("--live-facilitator")) {
  const live = await gate({ ...on, facilitator: "https://x402.org/facilitator" }, { "payment-signature": b64(fake) }, "https://navigator-stocks.up.railway.app/api/fair/NVDAc", false);
  ok(live.kind === "deny" && live.status === 402, `live x402.org testnet facilitator rejects an unsigned payment (${live.kind === "deny" ? JSON.stringify(live.body.error ?? live.body).slice(0, 120) : live.kind})`);
}

// MCP
const ctx = { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}) };
const init = handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, ctx);
ok(init.json.result.protocolVersion === "2025-03-26" && init.json.result.capabilities.tools, "MCP initialize negotiates version");
ok(handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx).status === 202, "MCP notification => 202");
const tl = handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx).json.result.tools.map((t: any) => t.name);
ok(["get_fair_value", "get_gap", "get_swap_link"].every((t) => tl.includes(t)), "MCP tools/list has get_fair_value, get_gap, get_swap_link");
const gg = handleMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_gap", arguments: { symbol: "NVDAc" } } }, ctx).json.result.structuredContent;
ok(gg.cheapNow === true && /31\.7 bps below/.test(gg.answer), "MCP get_gap answers 'is NVDAc cheap now?'");
const sl = handleMcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_swap_link", arguments: { symbol: "NVDA", side: "sell", amount: 0.5 } } }, ctx).json.result.structuredContent;
ok(sl.url === "https://x/swap?symbol=NVDAc&side=sell&amount=0.5", "MCP get_swap_link builds prefilled link");
ok(handleMcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_fair_value", arguments: { symbol: "ZZZ" } } }, ctx).json.result.isError === true, "MCP unknown symbol => isError");

// alerts: edge-triggered, re-arm at half threshold
const t0 = Date.now() - 3600_000; const row = (i: number, gap: number) => ({ t: t0 + i * 60_000, dex: 100 * (1 + gap / 1e4), fair: 100 });
const h = { rows: { NVDAc: [row(0, -5), row(1, -35), row(2, -40), row(3, -20), row(4, -10), row(5, -31), row(6, 0)] } };
const ev = events(h, "NVDAc", 30, "https://x", t0 - 1);
ok(ev.length === 2 && ev[1].gapBps === -35 && ev[0].gapBps === -31 && ev[0].url.endsWith("side=buy"), "alerts: fires on crossing, not on every minute; re-arms after recovery to half");

// corporate action: dividend between record date and multiplier change
const pb = new PartnerBadges("/tmp/navigator-test-partners", () => []);
pb.c.events = [{ token: "0xabc", ticker: "NVDAc", type: "dividend", status: "predicted", perShare: 0.25, recordDate: "2026-12-02", payableDate: "2026-12-23", expectedAdjustmentDate: "2026-12-23", secUrl: null, quoted: null, description: null }];
const before = pb.corporate("0xABC", 157, 45, new Date("2026-12-01T12:00:00Z")); const during = pb.corporate("0xabc", 157, 45, new Date("2026-12-05T12:00:00Z")); const after = pb.corporate("0xabc", 157, 45, new Date("2026-12-24T12:00:00Z"));
ok(before?.pendingNow === false && before.pendingBps === 15.9, "dividend: announced, ~15.9 bps of a $157 token");
ok(during?.pendingNow === true, "dividend: after record date, before multiplier change => pending (fair understated)");
ok(after === null, "dividend: gone once the multiplier date passed");
// keldrin: overdue (late, not applied) stays visible until the multiplier changes; navs() + attribution + tag
pb.c.events = [{ token: "0xabc", ticker: "NVDAc", type: "dividend", status: "late", perShare: 0.25, recordDate: "2026-12-02", payableDate: "2026-12-23", expectedAdjustmentDate: "2026-12-23", secUrl: null, quoted: null, description: null, adjustedAt: null }];
ok(pb.corporate("0xabc", 157, 45, new Date("2026-12-28T12:00:00Z"))?.status === "late", "dividend: overdue record stays visible");
pb.c.navs = { "0xabc": { roundId: "36893488147419105462", nav: 134.08, updatedAt: "2026-12-04T23:01:48.000Z", ageSecAtRead: 100, readAt: null, staleness: "expected_closed", extended: "expected_quiet", dexPremiumPct: 5.5, gapReflectsMarketClosure: true } };
pb.c.kel["0xabc"] = { status: "review_required", pass: 6, fail: 0, review: 2, unknown: 0, reasons: [{ check: "market_session", result: "review" }, { check: "nav_dex_gap", result: "review" }], checkedAt: new Date().toISOString(), url: "https://usekeldrin.co/x" };
const kb = pb.badges("0xABC", 157) as any;
ok(kb.keldrin.nav?.roundId === "36893488147419105462" && kb.keldrin.nav.attribution.startsWith("Official NAV: Chainlink") && kb.keldrin.corporateActionsAttribution.includes("verified by keldrin"), "keldrin badge: NAV round + attribution wording");

// fills
ok(score("buy", 157.0, 157.05) > 0 && score("sell", 157.0, 157.05) < 0, "fill score: + = better than fair");
ok(Math.abs(score("buy", 156.98, 157.03) - 3.2) < 0.05, "fill score in bps");
ok(shortAddr("0x591654510aD50e9Ee108B9b44a0ee4A9875F3E74") === "0x5916…3E74", "wallets truncated");


// ---------- net edge + paper trading (no real money) ----------
{
  const w = walk([{ px: 100, sz: 1 }, { px: 99, sz: 2 }], 2);
  ok(w.complete && Math.abs(w.avgPx - 99.5) < 1e-9 && !walk([{ px: 1, sz: 1 }], 2).complete, "book walk: average over levels, flags a thin book");
  ok(Math.abs(hip3TakerBps(1, true) - 0.9) < 1e-9 && Math.abs(hip3TakerBps(1, false) - 9) < 1e-9, "HIP-3 taker fee: 0.9 bps in growth mode, 9 bps without");
  const book = (mid: number, half = 0.01) => ({ bids: [{ px: mid - half, sz: 1e6 }], asks: [{ px: mid + half, sz: 1e6 }] });
  // pool mid 99, fair 100 (100 bps raw gap); $1k buys 10.0 tokens at $100 (fee+impact eat the whole gap) => net < 0
  const thin = netEdge({ notionalUsd: 1000, fair: 100, poolMid: 99, tokensOut: 10, sellBackUsd: 985, multiplier: 1, hl: book(100), takerBps: 0.9, gasUsdPerSwap: 0.03 });
  ok(thin.rawGapBps! < -99 && thin.netBps < 0 && thin.hedged, `raw −100 bps gap with costly fill => net ${thin.netBps.toFixed(1)} bps (< 0)`);
  // deep pool: $1k buys 10.2 tokens (avg $98.04), sell-back loses 0.1%, perp at 100 => net clearly positive
  const deep = netEdge({ notionalUsd: 1000, fair: 100, poolMid: 98, tokensOut: 10.2, sellBackUsd: 98 * 10.2 * 0.999, multiplier: 1, hl: book(100), takerBps: 0.9, gasUsdPerSwap: 0.03 });
  const expect = 10.2 * 99.99 - 1000 - 10.2 * 99.99 * 0.001 - 10.2 * 0.01 - (10.2 * 99.99 + 10.2 * 100.01) * 0.9e-4 - 0.06;
  ok(Math.abs(deep.netUsd - expect) < 1e-6 && deep.netBps > 0, `deep pool: net = locked − $1k − exit swap − close spread − fees − gas (${deep.netUsd.toFixed(2)} USD)`);
  const mult = netEdge({ notionalUsd: 1000, fair: 800, poolMid: 784, tokensOut: 1.275, sellBackUsd: 784 * 1.275 * 0.999, multiplier: 8, hl: book(100), takerBps: 0.9, gasUsdPerSwap: 0.03 });
  ok(Math.abs(mult.hedge!.qty - 10.2) < 1e-9, "hedge size = tokens x share multiplier (SNDKc-style multiplier 8)");
  const nh = netEdge({ notionalUsd: 1000, fair: 100, poolMid: 98, tokensOut: 10.2, sellBackUsd: 995, multiplier: 1, hl: null, takerBps: 0.9, gasUsdPerSwap: 0.03 });
  ok(!nh.hedged && nh.netUsd < 0 && /round trip/.test(nh.reason!), "no Hyperliquid book => round trip on the pool, never positive");
  const x = exitPnl({ notionalUsd: 1000, tokens: 10, hedgeQty: 10, entryPerpPx: 101, entryFeesUsd: 0.09, entryGasUsd: 0.03, fundingUsd: 0.05 }, 1005, [{ px: 100.5, sz: 100 }], 0.9, 0.03);
  ok(Math.abs(x.pnl - (5 + 5 + 0.05 - 0.09 - 10 * 100.5 * 0.9e-4 - 0.06)) < 1e-9, "exit PnL = spot + hedge + funding − fees − gas");
  const pp = paperParams({ PAPER_NOTIONAL_USD: "500", PAPER_MAX_OPEN: "999" });
  ok(pp.notionalUsd === 500 && pp.maxOpen === 30 && paperParams({}).notionalUsd === 1000 && paperParams({}).maxHoldHours === 24, "params from env with defaults and caps");

  // engine with mocked quotes (no network, no keys)
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), "navpaper-"));
  let T = Date.parse("2026-12-04T12:00:00Z"); let poolMid = 98, sellFrac = 0.999, perp = 100;
  const nm = (sym: string) => ({ symbol: sym, hlCoin: "xyz:" + sym, multiplier: 1, paused: false, hl: { funding: 0.00001 }, fair: { price: 100, flags: [] } });
  const snapP = { gapBlocks: 0, names: [nm("AAA"), nm("BBB"), nm("CCC")] };
  const deps = { snap: () => snapP, now: () => T,
    quoteBuy: async (_n: any, usd: number) => ({ tokensOut: usd / (poolMid * 1.0002), poolMid }),
    quoteSell: async (_n: any, tok: number) => tok * poolMid * sellFrac,
    book: async () => book(perp), hlMeta: async () => ({}) };
  const eng = new PaperEngine(dir, { ...paperParams({}), maxOpen: 2, takerBps: 0.9 }, deps);
  await eng.step(); await eng.step(); await eng.step();
  ok(eng.st.open.length === 2 && Object.keys(eng.edges).length === 3 && eng.edges.CCC.netBps > 0, "positive net => opens hedged paper positions, capped by PAPER_MAX_OPEN (2 of 3)");
  await eng.step(); ok(eng.st.open.filter((o) => o.symbol === "AAA").length === 1, "at most one open position per stock");
  T += 60_000; poolMid = 100; await eng.evaluate(snapP, snapP.names[0]); // AAA again: pool back at fair
  const c1 = eng.st.closed.find((c) => c.symbol === "AAA");
  ok(!!c1 && (c1.reason === "profitable" || c1.reason === "gap closed") && c1.pnl > 0, `pool converged => closes with real exit prices (${c1?.reason}, PnL $${c1?.pnl})`);
  const eng2 = new PaperEngine(dir, { ...paperParams({}), maxOpen: 2, takerBps: 0.9 }, deps);
  ok(eng2.st.closed.length === 1 && eng2.st.open.length === 1 && eng2.series.length >= 4, "state + net history survive a restart (persisted in PERSIST_DIR/paper)");
  poolMid = 97; perp = 95; T += 25 * 3600_000; await eng2.step(); await eng2.step(); // BBB: perp fell (hedge gains), pool cheaper; after 25 h => max hold
  const c2 = eng2.st.closed.find((c) => c.symbol === "BBB");
  ok(!!c2 && ["max hold", "profitable"].includes(c2.reason) && Math.abs(c2.pnl - (c2.spotPnl + c2.hedgePnl + c2.fundingUsd - c2.feesUsd - c2.gasUsd)) < 0.02, `closed trade accounting adds up (${c2?.reason})`);
  // no trade when net <= 0 (thin pool: big raw gap, costly fill)
  const dir2 = fsx.mkdtempSync(pathx.join(os.tmpdir(), "navpaper-")); poolMid = 98; perp = 100;
  const eng3 = new PaperEngine(dir2, { ...paperParams({}), takerBps: 0.9 }, { ...deps, quoteBuy: async (_n: any, usd: number) => ({ tokensOut: usd / 101, poolMid: 98 }) });
  await eng3.step(); ok(eng3.st.open.length === 0 && eng3.edges.AAA.rawGapBps! < -150 && eng3.edges.AAA.netBps < 0, "raw −200 bps but net < 0 => no paper trade");
  ok(fsx.existsSync(pathx.join(dir2, "paper", "state.json")), "ledger start date is persisted before the first trade");
  const s3 = eng3.summary(); ok(s3.label === "Paper trading, no real money" && s3.edges.positive === 0 && s3.stats.trades === 0, "summary is labelled and counts positive edges");
  const dirC = fsx.mkdtempSync(pathx.join(os.tmpdir(), "navpaper-")); poolMid = 98; perp = 100;
  const snapC = { gapBlocks: 0, session: "weekend", names: [{ symbol: "DDD", hlCoin: "xyz:DDD", multiplier: 1, paused: false, hl: { funding: 0 }, fair: { price: 100, flags: ["NAV_HELD"], label: "markets closed, NAV held" } }] };
  const engC = new PaperEngine(dirC, { ...paperParams({}), takerBps: 0.9 }, { ...deps, snap: () => snapC, now: () => Date.parse("2026-12-06T19:00:00Z"),
    quoteBuy: async (_n, usd) => ({ tokensOut: usd / (98 * 1.0002), poolMid: 98 }), quoteSell: async (_n, tok) => tok * 98 * 0.999, book: async () => book(100), hlMeta: async () => ({}) });
  await engC.step();
  ok(engC.st.open[0]?.session === "closed" && engC.edges.DDD.session === "closed" && engC.summary().bySession.closed.open === 1 && engC.summary().bySession.regular.trades === 0, "paper: closed-hours trades tagged session=closed and reported apart");
  const ev = netEvents([{ t: 1, s: "A", raw: -50, net: -5 }, { t: 2, s: "A", raw: -60, net: 3 }, { t: 3, s: "A", raw: -60, net: 4 }, { t: 4, s: "A", raw: 0, net: -1 }, { t: 5, s: "A", raw: -70, net: 2 }], "*", 0, 0);
  ok(ev.length === 2 && ev[0].t === 5 && ev[1].t === 2, "net alerts: fire only when net > 0, once per crossing, re-arm after it falls back");
  ok(netEvents([{ t: 1, s: "A", raw: -300, net: -40 }], "*", 0, 0).length === 0, "a big raw gap with negative net never alerts");
}
// discovery documents (x402scan OpenAPI, x402 manifest, llms.txt) stay in step with the 402 requirements
{
  const dc = x402Config({ X402_PAY_TO: PAY, X402_FACILITATOR_URL: "https://facilitator.invalid" });
  const o = "https://navigator-stocks.up.railway.app";
  const doc: any = openapiDoc(dc, o);
  const paid = Object.entries<any>(doc.paths).filter(([, v]) => v.get?.["x-payment-info"]);
  ok(doc.openapi.startsWith("3.") && doc.info.title && doc.info["x-guidance"] && doc.info.version && paid.length === 8, "openapi: required top-level fields and 8 paid operations");
  ok(paid.every(([, v]) => v.get.responses["402"] && v.get["x-payment-info"].protocols?.[0]?.x402 && v.get["x-payment-info"].price.mode === "fixed" && v.get.responses["200"]), "openapi: every paid operation has x-payment-info (x402, fixed price), a 200 schema and a 402 response");
  const man: any = x402Manifest(dc, o);
  ok(man.resources.length === 8 && man.resources.every((r: any) => paidRoute(r.resource)?.amount === r.accepts[0].amount && r.accepts[0].payTo === PAY && r.accepts[0].network === "eip155:8453"), "x402 manifest: amount, payTo and network match the paid route 402s");
  ok(paid.every(([p, v]) => { const m = man.resources.find((r: any) => r.resource.replace(o, "") === p); return m && Number(v.get["x-payment-info"].price.amount) * 1e6 === Number(m.accepts[0].amount); }), "openapi prices equal manifest prices");
  ok(JSON.stringify(doc).indexOf("PRIVATE") < 0 && /\$0\.005 per call/.test(llmsTxt(dc, o)), "llms.txt lists prices");
ok(paid.every(([p]) => !p.includes("{")), "openapi: paid paths are concrete URLs (no {symbol} template for x402scan to register literally)");
ok(paid.every(([, v]) => (v.get.parameters?.length ?? 0) > 0 || v.get.requestBody?.content?.["application/json"]?.schema?.type === "object"), "openapi: every paid operation declares an input schema (parameters or empty-object requestBody)");
ok(doc.paths["/api/x402/fair/NVDAc"]?.get?.["x-path-template"] === "/api/x402/fair/{symbol}" && doc.paths["/api/x402/check/NVDAc"]?.get?.["x-path-template"] === "/api/x402/check/{symbol}", "openapi: symbol routes keep the canonical template in x-path-template");
ok(Object.keys(doc.paths).every((p) => !p.includes("{")), "openapi: no path key (paid or free) is a {symbol} template");
ok(doc.paths["/api/fair/NVDAc"]?.get?.["x-path-template"] === "/api/fair/{symbol}" && doc.paths["/api/check/NVDAc"]?.get?.["x-path-template"] === "/api/check/{symbol}" && doc.paths["/api/fair/NVDAc"]?.get?.security?.length === 0, "openapi: free symbol routes use concrete NVDAc URLs with x-path-template and stay security: []");
{
  const bz = (r: string) => (bazaarExtensions(o + r) as any).bazaar;
  const routes = ["/api/x402/fair", "/api/x402/fair/NVDAc", "/api/x402/fair/%7Bsymbol%7D", "/api/x402/check/NVDAc", "/api/x402/snapshot", "/api/x402/afterhours", "/api/x402/guard/exit-curve"];
  ok(routes.every((r) => { const i = bz(r).schema.properties.input.properties; return i.queryParams?.type === "object" || i.body; }), "bazaar: every paid 402 schema declares queryParams (or body) input, including routes with no inputs");
  ok(bz("/api/x402/fair/%7Bsymbol%7D").info.input.pathParams.symbol === "NVDAc" && bz("/api/x402/check/%7Bsymbol%7D").info.input.pathParams.symbol === "NVDAc", "bazaar: literal {symbol} probe advertises the NVDAc example");
}
  ok((x402Manifest(x402Config({}), o) as any).resources.length === 0 && Object.keys(openapiDoc(x402Config({}), o).paths as any).every((p) => !p.startsWith("/api/x402")), "payments off: no paid routes advertised");
}
// blocked regions: unpaid request to a paid route -> 402 challenge; a request carrying a payment header -> 451
{
  const a = (p: string, pay = false, on = true) => blockedRegionPaidAction(p, pay, on);
  ok(["/api/x402/fair", "/api/x402/fair/NVDAc", "/api/x402/check/NVDAc", "/api/x402/snapshot", "/api/x402/afterhours", "/api/x402/guard", "/api/x402/guard/batch", "/api/x402/guard/exit-curve"].every((p) => a(p) === "challenge"), "geo: unpaid paid-route requests get the 402 challenge");
  ok(["/api/x402/fair", "/api/x402/fair/NVDAc", "/api/x402/check/NVDAc", "/api/x402/snapshot", "/api/x402/afterhours", "/api/x402/guard/exit-curve"].every((p) => a(p, true) === "block"), "geo: paid-route requests with a payment header stay 451");
  ok(["/api/fair", "/api/fair/NVDAc", "/api/check/NVDAc", "/api/afterhours", "/api/x402", "/mcp", "/"].every((p) => a(p) === "none" && a(p, true) === "none"), "geo: free routes, /api/x402 info and pages are not exempted");
  ok(a("/api/x402/snapshot", false, false) === "none", "geo: payments off -> no challenge exemption");
  ok(PAYMENT_REQUEST_HEADERS.includes("payment-signature") && PAYMENT_REQUEST_HEADERS.includes("x-payment"), "geo: v2 and legacy payment headers both count");
}
// ---------- coverage: ticker / symbol / address input, fair-value-only names (no Aerodrome pool) ----------
{
  const fo = { symbol: "SKHYc", token: "0xb200000000000000000000187f7071D6E321a7d2", pool: null, poolNote: "no Aerodrome USDC pool with usable depth", fairOnly: true, hlCoin: "xyz:SKHY", multiplier: 1, paused: false, poolMeta: null, dexMid: null, exec: [], hl: { mid: 127.9, oracle: 127.88, bookSpreadBps: 0.8, dayNtlVlm: 5e7 }, nav: { price: null, source: "none", ageSec: null, fresh: false, feed: null }, fair: { price: 127.9, source: "HL_ORACLE", hlPerShare: 127.9, dexVsFairBps: null, navVsHlBps: null, flags: [], label: null, reason: null }, quote: null, swaps: [] };
  const s2 = { ...snap, fairOnly: [fo] };
  ok(findName(s2, "NVDAc")?.symbol === "NVDAc" && findName(s2, "$nvda")?.symbol === "NVDAc" && findName(s2, "0xB20000000000000000000078EE7CE2FE4908108C")?.symbol === "NVDAc", "findName: token symbol, $ticker and checksum-insensitive contract address");
  ok(findName(s2, "SKHY")?.symbol === "SKHYc" && findName(s2, fo.token.toLowerCase())?.symbol === "SKHYc" && findName(snap, "SKHY") === null && findName(s2, "") === null && findName(s2, "ZZZZ") === null, "findName: fair-only names resolve by ticker and address; unknown / empty -> null");
  ok(allNames(s2).length === 2 && allNames({ names: [] }).length === 0 && allNames(null).length === 0, "allNames: pooled + fair-only, tolerant of missing arrays");
  const p = fairPayload(s2, findName(s2, "skhy"), { origin: "https://x" }) as any;
  ok(p.pool === null && p.poolPrice === null && p.gapBps === null && p.swapUrl === null && p.fairValueOnly === true && p.fair === 127.9 && p.verdict === "fair value only (no Aerodrome pool)" && !p.sources.some((x: any) => /Aerodrome/.test(x.name)), "fair payload (no pool): fair value served, pool fields null, no swap link, no Aerodrome source");
  const gr = gapRow(fo, "https://x") as any; ok(gr.swapUrl === null && gr.fairValueOnly === true && gr.poolPrice === null, "gapRow (no pool): no swap link");
  ok((fairPayload(snap, n, { origin: "https://x" }) as any).fairValueOnly === undefined, "fair payload (pooled): unchanged shape, no fairValueOnly flag");
  const ctx = { snap: () => s2, origin: "https://x", corporate: () => null, badges: () => ({}) };
  const call = (name: string, args: any) => (handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx as any).json as any).result;
  const ls = call("list_stocks", {}).structuredContent;
  ok(ls.count === 2 && ls.withPool === 1 && ls.stocks.find((x: any) => x.symbol === "SKHYc")?.pool === null && ls.stocks.find((x: any) => x.symbol === "SKHYc")?.fairValueOnly === true && ls.stocks[0].ticker === "NVDA", "mcp list_stocks: every covered name, pool null for fair-only, ticker field");
  ok(call("get_fair_value", { symbol: fo.token }).structuredContent.symbol === "SKHYc" && call("get_fair_value", { symbol: "NVDA" }).structuredContent.symbol === "NVDAc", "mcp get_fair_value: accepts contract address and plain ticker");
  ok(call("get_swap_link", { symbol: "SKHY" }).isError === true && call("get_swap_link", { symbol: "NVDA" }).isError === false, "mcp get_swap_link: refused for fair-only names, works for pooled");
  const gg = call("get_gap", { symbol: "SKHYc" }).structuredContent; ok(gg.gapBps === null && /no Aerodrome pool/.test(gg.answer), "mcp get_gap (no pool): explains there is no pool price");
  ok(call("get_gap", {}).structuredContent.rows.every((r: any) => r.gapBps != null), "mcp get_gap list: only names with a pool gap");
  const ms = marketSnapshot({ snap: s2, origin: "https://x", edges: {}, notionalUsd: 1000, corporate: () => null, badges: () => ({}) });
  const msr = ms.stocks.find((r) => r.symbol === "SKHYc")!;
  ok(ms.count === 2 && ms.withPool === 1 && msr.decision === "no-go" && msr.swapUrl === null && msr.fairValueOnly === true && msr.fair === 127.9, "paid snapshot: fair-only rows included as no-go with fair value and no swap link");
  const cfgC = loadConfig();
  const fos = cfgC.fairOnly ?? [];
  const syms = [...cfgC.names.map((x) => x.symbol), ...fos.map((x) => x.symbol)];
  const toks = [...cfgC.names.map((x) => x.token ?? ""), ...fos.map((x) => x.token)].map((t) => t.toLowerCase());
  ok(COVERAGE.total === syms.length && COVERAGE.withPool === cfgC.names.length, `coverage constants match config (${syms.length} names, ${cfgC.names.length} with a pool)`);
  ok(new Set(syms).size === syms.length && new Set(toks).size === toks.length && toks.every((t) => /^0xb2[0-9a-f]{38}$/.test(t)), "config: no duplicate symbols or tokens; every token is a Coinbase 0xb2... contract");
  ok([...cfgC.names, ...fos].every((x: any) => x.hlCoin === "xyz:" + x.symbol.replace(/c$/, "")), "config: every name maps to the trade.xyz perp of the same ticker");
  ok(fos.every((x: any) => !("pool" in x)) && cfgC.names.every((x) => /^0x[0-9a-fA-F]{40}$/.test(x.pool)), "config: fair-only names carry no pool; pooled names carry a pool address");
  const dc2 = x402Config({ X402_PAY_TO: PAY, X402_FACILITATOR_URL: "https://facilitator.invalid" }); const o2 = "https://nav.example";
  ok(llmsTxt(dc2, o2).includes(`${COVERAGE.total} Coinbase tokenized stocks`) && JSON.stringify(openapiDoc(dc2, o2)).includes(`${COVERAGE.total} Coinbase tokenized stocks`) && JSON.stringify(x402Manifest(dc2, o2)).includes(`${COVERAGE.total} Coinbase tokenized stocks`), "discovery: llms.txt, OpenAPI and manifest state the coverage");
  ok(TOOLS.find((t) => t.name === "list_stocks")!.description.includes(String(COVERAGE.total)) && /NVDA\)/.test(JSON.stringify(TOOLS[0].inputSchema)), "mcp tools: coverage and symbol forms in descriptions");
}
// ---------- paid calls: onchain x402 payments, team tests excluded ----------
{
  const TEAM = "0x00000000000000000000000000000000000Aa001", TEAM2 = "0x00000000000000000000000000000000000Bb002", OUT = "0x1111111111111111111111111111111111111111", OUT2 = "0x2222222222222222222222222222222222222222";
  const tx = (i: number) => "0x" + String(i).padStart(64, "0");
  const inflows = [
    { tx: tx(1), block: 10, ts: 1765000000, from: TEAM, usd: 0.005, x402: true, auth: true },
    { tx: tx(2), block: 11, ts: 1765000100, from: OUT, usd: 0.001, x402: false, auth: true },
    { tx: tx(3), block: 12, ts: 1765000200, from: OUT, usd: 0.01, x402: true },
    { tx: tx(4), block: 13, ts: 1765000300, from: OUT2, usd: 25, x402: false, auth: false },
    { tx: tx(5), block: 14, ts: 1765000400, from: OUT2, usd: 0.003, x402: false, auth: true },
    { tx: tx(6), block: 15, ts: 1765000500, from: TEAM2.toLowerCase(), usd: 0.001, x402: false, auth: true },
  ];
  const prices = [{ route: "/api/x402/fair", atomic: "1000" }, { route: "/api/x402/fair/{symbol}", atomic: "1000" }, { route: "/api/x402/check/{symbol}", atomic: "5000" }, { route: "/api/x402/snapshot", atomic: "10000" }, { route: "/api/x402/afterhours", atomic: "5000" }];
  const sha = (a: string) => createHash("sha256").update(a.toLowerCase()).digest("hex");
  const hashes = new Set([sha(TEAM), sha(TEAM2)]);
  const pc = paidCalls(inflows as any, { payTo: PAY, origin: "https://x", prices, scannedThroughBlock: 15, teamHashes: hashes });
  ok(isTeamWallet(TEAM, hashes) && isTeamWallet(TEAM2.toUpperCase().replace("0X", "0x"), hashes) && !isTeamWallet(OUT, hashes) && TEAM_WALLET_HASHES.size === 2 && [...TEAM_WALLET_HASHES].every((h) => /^[0-9a-f]{64}$/.test(h)), "paid calls: team wallets matched by sha256 (case-insensitive), others not; 2 real team hashes configured");
  ok(pc.all.calls === 4 && pc.outside.calls === 2 && pc.outside.payers === 1 && Math.abs(pc.outside.usdc - 0.011) < 1e-9, "paid calls: outside totals exclude team tests and non-x402 inflows");
  ok(pc.teamTest.calls === 2 && Math.abs(pc.teamTest.usdc - 0.006) < 1e-9 && pc.teamTest.wallets.every((w: string) => w.includes("…")), "paid calls: team tests counted separately, wallets shortened");
  ok(pc.otherInflows.count === 2 && pc.otherInflows.usdc === 25.003, "paid calls: plain transfers and off-price authorizations are other inflows, not paid calls");
  ok(pc.recent[0].tx === tx(6) && pc.recent[0].teamTest === true && pc.recent.every((r: any) => r.url === "https://basescan.org/tx/" + r.tx && r.from.includes("…")), "paid calls: newest first, Basescan links, shortened payers");
  ok(pc.recent.find((r: any) => r.tx === tx(2))!.route === "/api/x402/fair or /api/x402/fair/{symbol}" && pc.recent.find((r: any) => r.tx === tx(3))!.route === "/api/x402/snapshot", "paid calls: route inferred from the exact price");
  ok(pc.firstCall.curl === "curl -i https://x/api/x402/fair/NVDAc" && pc.firstCall.fetch.includes("@x402/fetch") && pc.firstCall.fetch.includes("process.env.PAYER_KEY") && pc.mcp === "https://x/mcp", "paid calls: first-call snippets (402 curl, @x402/fetch with the key from env) and MCP link");
  ok(!JSON.stringify(pc).includes(TEAM2.toLowerCase()) && !JSON.stringify(pc).includes(TEAM.toLowerCase()), "paid calls: full payer addresses never appear in the payload");
}
// ---- swap guard
{
  const base: GuardInput = { symbol: "NVDAc", token: "0xabc", side: "buy", sizeUsd: 1000, hasPool: true, pool: "0xpool", feeBps: 2.8, fair: 100, fairSource: "HL_MID", fairFlags: [], snapAgeSec: 20, session: { phase: "open", label: "US market open", marketOpen: true }, perpSpreadBps: 1, exec: { avgPx: 100.05, midBefore: 100, impactBps: 5, amountOut: 9.99 }, thinPool: false, checks: { verdict: "ok", blockReason: null }, paused: false };
  const g = (o: Partial<GuardInput>) => evaluateGuard({ ...base, ...o });
  ok(GUARD_DEFAULTS.okBps === 50 && GUARD_DEFAULTS.warnBps === 150, "guard: default thresholds ok<=50, warn<=150");
  ok(g({}).verdict === "ok" && g({}).executable?.costVsFairBps === 5, "guard: liquid pool 5 bps worse than fair => ok");
  ok(g({ exec: { avgPx: 101, midBefore: 100, impactBps: 60, amountOut: 9.9 } }).verdict === "warn", "guard: 100 bps worse => warn");
  ok(g({ exec: { avgPx: 109, midBefore: 100, impactBps: 900, amountOut: 9.2 } }).verdict === "block", "guard: 900 bps worse => block");
  ok(g({ side: "sell", exec: { avgPx: 99.8, midBefore: 100, impactBps: 20, amountOut: 998 } }).executable?.costVsFairBps === 20, "guard: sell below fair counts as worse (+bps)");
  ok(g({ side: "sell", exec: { avgPx: 100.3, midBefore: 100, impactBps: 2, amountOut: 1003 } }).executable?.costVsFairBps === -30, "guard: sell above fair counts as better (-bps)");
  const thin = g({ side: "sell", thinPool: true, thinReason: "the $1k buy side moves the price 884 bps", exec: { avgPx: 99.85, midBefore: 108, impactBps: 30, amountOut: 1 } });
  ok(thin.verdict === "warn" && thin.reasons.some((r) => r.code === "THIN_POOL"), "guard: thin pool with an ok price => warn with a thin-pool reason");
  ok(g({ exec: { avgPx: null, midBefore: 100, impactBps: null, amountOut: null, error: "quote reverted" } }).verdict === "block", "guard: pool cannot fill => block");
  ok(g({ exec: { avgPx: 150, midBefore: 100, impactBps: 6000, amountOut: 1 } }).reasons.some((r) => r.code === "CANNOT_FILL"), "guard: liquidity exhausted => CANNOT_FILL");
  const fo = g({ hasPool: false, exec: null, pool: null });
  ok(fo.verdict === "warn" && fo.executable === null && fo.reasons[0].code === "NO_POOL" && fo.suggestedLimitPrice === 100.5, "guard: fair-value-only token => warn, no executable, limit from fair");
  ok(g({ fair: null }).verdict === "block", "guard: no fair value => block");
  ok(g({ snapAgeSec: 600 }).reasons.some((r) => r.code === "FEED_STALE" && r.level === "block"), "guard: stale fair-value feed => block");
  const cl = g({ session: { phase: "closed", label: "US markets closed", marketOpen: false }, fairFlags: ["NAV_HELD"] });
  ok(cl.verdict === "warn" && cl.reasons.some((r) => r.code === "MARKET_CLOSED" && /stale reference/.test(r.text)), "guard: market closed => warn with a stale-reference note");
  ok(g({ session: { phase: "off-hours", label: "US off-hours", marketOpen: false } }).verdict === "ok", "guard: off-hours alone is info only");
  ok(g({ fairFlags: ["HL_MISSING"] }).reasons.some((r) => r.code === "PERP_FEED_STALE"), "guard: perp feed missing flagged");
  ok(g({ paused: true }).verdict === "block" && g({ checks: { verdict: "block", blockReason: "Look-alike token" } }).verdict === "block", "guard: paused or failed token check => block");
  ok(g({ okBps: 2 }).verdict === "warn" && g({ exec: { avgPx: 101, midBefore: 100, impactBps: 60, amountOut: 9.9 }, okBps: 120 }).verdict === "ok", "guard: okBps override");
  ok(g({ exec: { avgPx: 101, midBefore: 100, impactBps: 60, amountOut: 9.9 }, warnBps: 80 }).verdict === "block", "guard: warnBps override");
  ok(guardThresholds({ maxSlippageBps: 20 }).okBps === 20 && guardThresholds({ maxSlippageBps: 20, expectedPrice: 99 }).okBps === 50, "guard: maxSlippageBps replaces the ok band only without an expected price");
  const ex = g({ expectedPrice: 99.5, maxSlippageBps: 20 });
  ok(ex.verdict === "warn" && ex.reasons.some((r) => r.code === "PRICE_VS_EXPECTED") && ex.suggestedLimitPrice === 99.699, "guard: expected price beyond tolerance => warn, limit from expected");
  ok(g({}).suggestedLimitPrice === 100.5 && g({ side: "sell", exec: { avgPx: 99.9, midBefore: 100, impactBps: 10, amountOut: 999 } }).suggestedLimitPrice === 99.5, "guard: suggested limit = fair +/- ok band");
  ok(!/opportunit|buy now|should buy|should sell/i.test(JSON.stringify([g({}), thin, fo, cl])) && /not investment advice/i.test(g({}).disclaimer), "guard: price-quality wording, no advice language");
  const pa = parseGuardArgs((k) => ({ token: "$NVDA", side: "sell", sizeUsd: "250" } as any)[k]);
  ok(pa.error === null && pa.token === "$NVDA" && pa.side === "sell" && pa.sizeUsd === 250, "guard: args parse ($TICKER, side, size)");
  const paAmt = parseGuardArgs((k) => ({ token: "NVDAc", amount: 10000 } as any)[k]);
  ok(paAmt.error === null && paAmt.sizeUsd === 10000, "guard: amount=10000 maps to sizeUsd 10000 (not the $1000 default)");
  const pa10k = parseGuardArgs((k) => ({ token: "NVDAc", sizeUsd: 10000 } as any)[k]);
  const ev10k = g({ sizeUsd: pa10k.sizeUsd });
  ok(pa10k.error === null && pa10k.sizeUsd === 10000 && ev10k.sizeUsd === 10000 && ev10k.verdict === "ok", "guard: sizeUsd 10000 evaluates and echoes 10000, not 1000");
  ok(parseGuardArgs((k) => ({ token: "NVDAc", sizeUsd: 250, amount: 10000 } as any)[k]).sizeUsd === 250, "guard: explicit sizeUsd wins over amount");
  ok(parseGuardArgs((k) => ({ token: "NVDAc", amountUsd: 5000 } as any)[k]).sizeUsd === 5000 && parseGuardArgs((k) => ({ token: "NVDAc" } as any)[k]).sizeUsd === 1000, "guard: amountUsd alias and $1000 default still work");
  ok(parseGuardArgs(() => null).error !== null && parseGuardArgs((k) => (k === "token" ? "NVDAc" : k === "sizeUsd" ? "500000" : null)).error !== null && parseGuardArgs((k) => (k === "token" ? "NVDAc" : k === "okBps" ? "-1" : null)).error !== null, "guard: rejects missing token, oversize, negative thresholds");
  ok(paidRoute("https://x/api/x402/guard")?.amount === "2000" && paidRoute("https://x/api/x402/check/NVDAc")?.amount === "5000" && paidRoute("https://x/api/x402/snapshot")?.amount === "10000", "guard: paid route $0.002, existing prices unchanged");
  const bz: any = bazaarExtensions("https://x/api/x402/guard");
  ok(bz.bazaar?.schema?.properties?.input?.properties?.queryParams?.properties?.token && bz.bazaar.info.output.example.verdict, "guard: bazaar input schema + example");
  ok(blockedRegionPaidAction("/api/x402/guard", true, true) === "block" && blockedRegionPaidAction("/api/x402/guard", false, true) === "challenge", "guard: US geo rule like other paid routes");
  ok(TOOLS.some((t: any) => t.name === "check_swap" && t.inputSchema.required.includes("token")), "guard: MCP check_swap tool listed");
}
// ---- Proof of Stock gate
{
  const A = "0xb20000000000000000000078ee7ce2fe4908108c";
  const listed = { results: [{ listed: true, address: A, issuer: "coinbase", symbol: "NVDAc", impostor: null, passport: "https://proofofstock.com/?chain=base&address=" + A, checked_at: "t", valid_until: "u" }] };
  ok(mapVerify(listed, A).status === "listed", "pos: listed true => listed");
  ok(mapVerify({ results: [{ listed: false, address: A, impostor: { kinds: ["registry_symbol"], imitates_symbol: "NVDAc" } }] }, A).status === "look_alike", "pos: impostor => look_alike");
  ok(mapVerify({ results: [{ listed: false, address: A, impostor: null }] }, A).status === "not_listed", "pos: listed false => not_listed (not 'fake')");
  { const nl = mapVerify({ results: [{ listed: false, address: A, impostor: null, coverage_note: "Covers Coinbase, Dinari, Robinhood and Ondo lists" }] }, A);
    ok(/Not covered by Proof of Stock's issuer lists \(Coinbase, Dinari, Robinhood, Ondo\)/.test(nl.detail ?? "") && !/unlisted|fake\b(?!.*not a statement)/i.test((nl.detail ?? "").replace("not a statement that it is fake", "")), "pos: not_listed worded as not covered by the issuer lists");
    ok(nl.coverage === "Covers Coinbase, Dinari, Robinhood and Ondo lists" && mapVerify({ results: [{ listed: true, address: A, coverage: { note: "n1" } }] }, A).coverage === "n1" && mapVerify({ results: [{ listed: true, address: A }] }, A).coverage === null, "pos: coverage note passed through when present");
    const gnl = evaluateGuard({ symbol: "X", token: A, side: "buy", sizeUsd: 1000, hasPool: true, fair: 100, fairSource: "HL_MID", fairFlags: [], snapAgeSec: 5, session: { phase: "open", label: "open", marketOpen: true }, exec: { avgPx: 100.05, midBefore: 100, impactBps: 5, amountOut: 9.99 }, checks: { verdict: "ok", blockReason: null }, pos: { source: "proofofstock.com", issuerCheck: nl, preBuy: null, preBuyNote: null } } as any);
    const rr = gnl.reasons.find((r) => r.code === "POS_NOT_LISTED");
    ok(gnl.verdict === "block" && !!rr && rr.text.startsWith("Not covered by Proof of Stock's issuer lists") && rr.text.includes("Coverage note from Proof of Stock"), "pos: not covered still blocks for agents, reason text + coverage note"); }
  ok(mapVerify({}, A).status === "unknown" && mapVerify({ results: [{ listed: null, address: A }] }, A).status === "unknown" && mapVerify({ results: [{ listed: "yes", address: A }] }, A).status === "unknown", "pos: anything but an explicit boolean is unknown");
  ok(mapBuy({ decision: "allow", rules: [] }).decision === "allow" && mapBuy({ decision: "maybe" }).decision === "unknown" && mapBuy({}).decision === "unknown", "pos: decision other than allow/deny is unknown");
  const mb = mapBuy({ decision: "deny", failed: ["max_premium"], unchecked: [] });
  ok(mb.decision === "deny" && mb.failed[0] === "max_premium", "pos: deny keeps failed rules");
  let calls = 0; const okF: any = async (u: string) => { calls++; return { ok: true, status: 200, json: async () => (u.includes("/verify") ? listed : { decision: "unknown", failed: [], unchecked: ["max_premium"], summary: "s" }) }; };
  let t = 1000; const c1 = new PosClient(okF, () => t);
  const g1 = await c1.gate(A, "buy", 1000); const n1 = calls; await c1.gate(A, "buy", 1000);
  ok(g1.issuerCheck.status === "listed" && g1.preBuy?.decision === "unknown" && calls === n1, "pos: results are cached (no second call inside the TTL)");
  const sell = await c1.gate(A, "sell", 1000);
  ok(sell.preBuy === null && /buys only/.test(sell.preBuyNote ?? ""), "pos: pre-buy check is for buys only");
  const bad: any = async () => { throw new Error("boom"); };
  const g2 = await new PosClient(bad, () => 0).gate(A, "buy", 1000);
  ok(g2.issuerCheck.status === "unknown" && g2.preBuy?.decision === "unknown", "pos: fetch failure => unknown, never throws");
  const slow: any = (u: string, init: any) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("timeout"))));
  const keep = setInterval(() => {}, 50); // AbortSignal.timeout timers are unref'd; keep the test process alive
  const t0 = Date.now(); const g3 = await new PosClient(slow, Date.now, 150).gate(A, "buy", 1000);
  clearInterval(keep);
  ok(g3.issuerCheck.status === "unknown" && Date.now() - t0 < 2000, "pos: slow partner times out quickly => unknown");
  const http500: any = async () => ({ ok: false, status: 503, json: async () => ({}) });
  ok((await new PosClient(http500, () => 0).gate(A, "buy", 1000)).issuerCheck.status === "unknown", "pos: HTTP 503 (no verdict) => unknown");
  let bc = 0; const cnt: any = async (u: string) => { if (u.includes("check_before_buy")) bc++; return { ok: true, status: 200, json: async () => (u.includes("/verify") ? listed : { decision: "allow", rules: [] }) }; };
  const c2 = new PosClient(cnt, () => 5000); for (const usd of [100, 200, 300, 400, 500]) await c2.gate(A, "buy", usd);
  ok(bc === 3, "pos: check_before_buy calls are budgeted per minute");
  const base2: GuardInput = { symbol: "NVDAc", token: A, side: "buy", sizeUsd: 1000, hasPool: true, fair: 100, fairSource: "HL_MID", fairFlags: [], snapAgeSec: 5, session: { phase: "open", label: "US market open", marketOpen: true }, exec: { avgPx: 100.05, midBefore: 100, impactBps: 5, amountOut: 9.99 }, checks: { verdict: "ok", blockReason: null } };
  const gl = evaluateGuard({ ...base2, pos: g1 });
  ok(gl.verdict === "ok" && gl.proofOfStock?.issuerCheck.status === "listed" && gl.reasons.some((r) => r.code === "POS_LISTED") && gl.reasons.some((r) => r.code === "POS_PREBUY_UNKNOWN"), "pos: guard shows listed + unknown pre-buy, verdict unaffected");
  const gu = evaluateGuard({ ...base2, pos: g2 });
  ok(gu.verdict === "ok" && gu.reasons.some((r) => r.code === "POS_UNKNOWN" && /Not verified/.test(r.text)) && !gu.reasons.some((r) => r.code === "POS_LISTED"), "pos: partner down => 'unknown', not verified, guard still answers");
  const gx = evaluateGuard({ ...base2, pos: { source: "proofofstock.com", issuerCheck: mapVerify({ results: [{ listed: false, address: A, impostor: { kinds: ["registry_symbol"], imitates_symbol: "NVDAc" } }] }, A), preBuy: null, preBuyNote: null } });
  ok(gx.verdict === "block" && gx.reasons.some((r) => r.code === "POS_LOOK_ALIKE"), "pos: look-alike => block");
  ok(!/endors|recommend|verified by/i.test(JSON.stringify(gl.reasons)), "pos: wording makes no endorsement claim");
}

// ---- geo-block hardening
{
  const lk = (ip: string) => (ip === "8.8.8.8" ? "US" : ip === "5.2.3.4" ? "RO" : null);
  const H = ["cf-ipcountry", "x-vercel-ip-country", "x-country-code"];
  const geo = (headers: any, query: string | null, env: any = {}, sock = "10.0.0.1") => countryFrom({ headers, query, socketAddr: sock, env, countryHeaders: H, lookup: lk });
  ok(clientIpFrom({ "x-forwarded-for": "6.6.6.6, 8.8.8.8" }, "10.0.0.1") === "8.8.8.8", "geo: rightmost X-Forwarded-For entry is used, not the spoofable leftmost");
  ok(clientIpFrom({ "x-forwarded-for": "6.6.6.6", "x-real-ip": "5.2.3.4" }, "10.0.0.1") === "5.2.3.4", "geo: X-Real-IP wins over X-Forwarded-For");
  ok(clientIpFrom({}, "::ffff:5.2.3.4") === "5.2.3.4" && clientIpFrom({ "x-forwarded-for": "garbage!" }, "9.9.9.9") === "9.9.9.9", "geo: socket fallback, junk header ignored");
  ok(clientIpFrom({ "x-forwarded-for": "1.1.1.1, 2.2.2.2" }, null) !== clientIpFrom({ "x-forwarded-for": "3.3.3.3, 2.2.2.2" }, null) === false, "geo: rotating the leftmost XFF entry does not change the rate-limit key");
  ok(geo({ "x-real-ip": "8.8.8.8" }, "RO").cc === "US" && geo({ "x-real-ip": "8.8.8.8" }, "RO").via === "ip lookup", "geo: ?geo=RO no longer bypasses the US block by default");
  ok(geo({ "x-real-ip": "8.8.8.8" }, "RO", { NODE_ENV: "production", GEO_DEV_OVERRIDE: "1" }).cc === "US", "geo: override refused in production even with the dev flag");
  ok(geo({ "x-real-ip": "8.8.8.8" }, "RO", { RAILWAY_PROJECT_ID: "x", GEO_DEV_OVERRIDE: "1" }).cc === "US", "geo: override refused on Railway even with the dev flag");
  ok(geo({ "x-real-ip": "8.8.8.8" }, "RO", { GEO_DEV_OVERRIDE: "1" }).cc === "RO" && geoOverrideAllowed({ GEO_DEV_OVERRIDE: "1" }) && !geoOverrideAllowed({}), "geo: override works only with GEO_DEV_OVERRIDE=1 outside production");
  ok(geo({ "x-real-ip": "8.8.8.8", "cf-ipcountry": "RO", "x-country-code": "RO" }, null).cc === "US", "geo: client-sent country headers cannot unblock a US IP");
  ok(geo({ "x-real-ip": "5.2.3.4", "cf-ipcountry": "US" }, null).cc === "RO", "geo: nor can they block a non-US IP");
  ok(geo({ "cf-ipcountry": "DE" }, null, { GEO_TRUST_COUNTRY_HEADERS: "1" }).cc === "DE", "geo: country headers honoured only when explicitly trusted");
  ok(geo({ "x-forwarded-for": "6.6.6.6, 5.2.3.4" }, null).cc === "RO" && geo({}, null).cc === null, "geo: normal non-US client passes; unknown stays unknown");
  ok(blockedRegionPaidAction("/api/x402/guard", true, true) === "block" && blockedRegionPaidAction("/api/x402/snapshot", false, true) === "challenge", "geo: 451-before-verify rule for paid routes unchanged");
}
{ // batch swap guard
  const q = (o: Record<string, string>) => (k: string) => o[k] ?? null;
  const b1 = parseGuardBatch(q({ tokens: "NVDAc, AAPLc:sell ,TSLAc:buy:2500,MSFTc:250", sizeUsd: "1000" }));
  ok(!b1.error && b1.items.length === 4 && b1.items[0].side === "buy" && b1.items[0].sizeUsd === 1000 && b1.items[1].side === "sell" && b1.items[2].sizeUsd === 2500 && b1.items[3].sizeUsd === 250 && b1.items[3].side === "buy", "batch: TOKEN[:side][:usd] items parse with defaults");
  ok(parseGuardBatch(q({ side: "sell", tokens: "NVDAc" })).items[0].side === "sell", "batch: default side applies");
  ok(/required/.test(parseGuardBatch(q({})).error ?? ""), "batch: tokens required");
  ok(/at most/.test(parseGuardBatch(q({ tokens: Array.from({ length: GUARD_BATCH_MAX + 1 }, (_, i) => "T" + i).join(",") })).error ?? ""), "batch: more than the max is refused");
  const b2 = parseGuardBatch(q({ tokens: "NVDAc:hold,AAPLc:9999999" }));
  ok(!b2.error && /bad item/.test(b2.items[0].error ?? "") && /bad item/.test(b2.items[1].error ?? ""), "batch: a bad item gets its own error, others still run");
  ok(JSON.stringify(summarizeBatch([{ verdict: "ok" }, { verdict: "block" }, { error: "x" }, { verdict: "ok" }])) === JSON.stringify({ ok: 2, warn: 0, block: 1, error: 1 }), "batch: counts");
  ok(paidRoute("/api/x402/guard/batch")?.kind === "guard-batch" && paidRoute("/api/x402/guard/batch")?.amount === "10000" && paidRoute("/api/x402/guard")?.amount === "2000", "batch: paid route $0.01, single guard price unchanged");
  ok(TOOLS.some((t: any) => t.name === "check_swaps") && TOOLS.some((t: any) => t.name === "check_swap"), "batch: MCP check_swaps tool listed");
  const od: any = openapiDoc(x402Config({ X402_PAY_TO: "0x" + "9".repeat(40), X402_FACILITATOR_URL: "https://facilitator.invalid" }), "https://x.test"); ok(!!od.paths["/api/x402/guard/batch"] && !!od.paths["/api/guard/batch"], "batch: in openapi (paid + free)");
  const ext: any = bazaarExtensions("https://x.test/api/x402/guard/batch"); ok(ext?.bazaar?.schema && JSON.stringify(ext).includes("tokens"), "batch: bazaar schema has tokens");
  // Proof of Stock: one batched /verify call fills the cache for all tokens
  const A1 = "0x" + "1".repeat(40), A2 = "0x" + "2".repeat(40);
  let vc = 0; const bf: any = async (u: string) => { if (u.includes("/verify")) vc++; return { ok: true, status: 200, json: async () => ({ results: [{ address: A1, listed: true, issuer: "Coinbase" }, { address: A2, listed: false, impostor: null }] }) }; };
  const pc = new PosClient(bf, () => 1);
  await pc.prefetchIssuers([A1, A2, null, "NVDAc"]);
  const ga = await pc.gate(A1, "buy", 1000, { preBuy: false }), gb = await pc.gate(A2, "buy", 1000, { preBuy: false });
  ok(vc === 1 && ga.issuerCheck.status === "listed" && gb.issuerCheck.status === "not_listed", "batch pos: one /verify call for the whole basket");
  ok(ga.preBuy === null && /single-token guard/.test(ga.preBuyNote ?? ""), "batch pos: no per-item pre-buy calls");
}
{ // badge / embed
  const { badgeSvg, badgeState, embedHtml } = await import("../src/api/badge.js");
  const row = (buy: number, sell: number, thin = false, exhausted = false) => ({ fair: 100, poolPrice: 100, thinPool: thin, executable: { sizes: [{ usd: 1000, buy: { avgPx: 100, vsFairBps: buy, exhausted }, sell: { avgPx: 100, vsFairBps: sell, exhausted } }] } });
  const o = { side: "buy" as const, usd: 1000, live: true };
  ok(badgeState(row(10, -10), o).color === "#1f9d55" && /10\.0 bps worse than fair/.test(badgeState(row(10, -10), o).text), "badge: ok colour and wording");
  ok(badgeState(row(-3, 0), o).text.includes("better than fair") && badgeState(row(100, 0), o).color === "#c27c0e" && badgeState(row(400, 0), o).color === "#c0392b", "badge: warn / block thresholds");
  ok(badgeState(row(0, 200), { ...o, side: "sell" }).color === "#1f9d55" && /better/.test(badgeState(row(0, 200), { ...o, side: "sell" }).text) && badgeState(row(0, -200), { ...o, side: "sell" }).color === "#c0392b", "badge: sell sign (sell above fair is better)");
  ok(/too thin/.test(badgeState(row(0, 0, false, true), o).text) && /thin pool/.test(badgeState(row(5, 0, true), o).text), "badge: exhausted / thin pool");
  ok(badgeState(row(5, 0), { ...o, live: false }).text === "data not live" && badgeState(null, o).text === "unknown token" && /no pool/.test(badgeState({ fair: 5, executable: null }, o).text), "badge: not live / unknown / fair-only");
  const svg = badgeSvg("<x>", row(5, 0), o); ok(svg.startsWith("<svg") && !svg.includes("<x>") && svg.includes("&lt;x&gt;"), "badge: SVG escapes input");
  const em = embedHtml("NVDAc", row(5, 0), o, "https://o.test"); ok(em.includes("not investment advice") && em.includes("https://o.test/?token=NVDAc"), "embed: card has disclaimer and guard link");
}
{ // tool descriptions / annotations, exit curve, NAV cross-check, alerts manage link
  const { handleMcpAsync } = await import("../src/api/mcp.js");
  const { buildExitCurve } = await import("../src/api/exit.js");
  const { navCrossCheck } = await import("../src/api/guard.js");
  ok(TOOLS.every((t: any) => t.annotations?.readOnlyHint === true && t.annotations?.idempotentHint === true && t.annotations?.destructiveHint === false && typeof t.annotations?.openWorldHint === "boolean"), "tools: every tool has read-only, idempotent, non-destructive and open-world hints");
  ok(TOOLS.every((t: any) => t.outputSchema?.type === "object"), "tools: every tool has an outputSchema");
  ok(TOOLS.every((t: any) => /^Use /.test(t.description)), "tools: every description opens with when to use it");
  const byName: any = Object.fromEntries(TOOLS.map((t: any) => [t.name, t]));
  ok(/check_swaps/.test(byName.check_swap.description) && /get_exit_curve/.test(byName.check_swap.description) && /get_net_quote/.test(byName.check_swap.description) && /check_swap/.test(byName.get_gap.description) && /check_swap/.test(byName.get_trade_checks.description), "tools: overlapping tools name their alternatives");
  ok(byName.check_swap.description.length < 520, "tools: check_swap description is short");
  ok(["get_swap_link", "get_net_quote", "check_swap"].every((n) => !!byName[n].inputSchema.properties.side.description) && !!byName.check_swaps.inputSchema.properties.okBps.description && !!byName.check_swaps.inputSchema.properties.warnBps.description, "tools: side, okBps and warnBps have descriptions");
  ok(!!byName.get_exit_curve && byName.get_exit_curve.inputSchema.required.includes("token"), "tools: get_exit_curve listed");
  // exit curve (pure, injected quoter): cost grows with size
  const fair = 100, mkQ = (fill = true) => async (usd: number) => { const imp = 2 + usd / 100; return { avgPx: fill || usd < 50000 ? fair * (1 - imp / 1e4) : null, midBefore: fair, impactBps: imp, amountOut: 1 }; };
  const ec = await buildExitCurve({ symbol: "NVDAc", token: "0xabc", side: "sell", fair, fairSource: "HL_MID", quoteAt: mkQ() });
  ok(ec.curve.map((p) => p.usd).join() === "100,1000,10000,50000", "exit: sizes are $100 / $1k / $10k / $50k");
  ok(Math.abs(ec.curve[0].costVsFairBps! - 3) < 0.2 && ec.curve[0].level === "ok" && ec.curve[2].level === "warn" && ec.curve[3].level === "block", "exit: cost and level per size (+ = worse than fair)");
  ok(ec.maxSizeWithinOk.basis === "bracketed" && ec.maxSizeWithinOk.usd! >= 3200 && ec.maxSizeWithinOk.usd! <= 4800 && ec.maxSizeWithinOk.firstOutsideOkUsd! > 4800 && ec.refinement.length === 3, "exit: largest ok size is bracketed by refinement quotes");
  const ec2 = await buildExitCurve({ symbol: "X", token: null, side: "sell", fair, fairSource: "HL_MID", quoteAt: mkQ(), okBps: 400, warnBps: 900 });
  ok(ec2.maxSizeWithinOk.basis === "bracketed" && ec2.thresholds.okBps === 400, "exit: okBps override moves the bracket");
  const ec3 = await buildExitCurve({ symbol: "X", token: null, side: "sell", fair, fairSource: null, quoteAt: async (usd) => ({ avgPx: fair * (1 - 1 / 1e4), midBefore: fair, impactBps: 1, amountOut: 1 }) });
  ok(ec3.maxSizeWithinOk.basis === "at_least_tested_max" && ec3.maxSizeWithinOk.usd === 50000 && ec3.refinement.length === 0, "exit: deep pool stays ok up to the tested maximum");
  const ec4 = await buildExitCurve({ symbol: "X", token: null, side: "buy", fair, fairSource: null, quoteAt: async () => ({ avgPx: fair * 1.02, midBefore: fair, impactBps: 200, amountOut: 1 }) });
  ok(ec4.maxSizeWithinOk.basis === "below_smallest_tested" && ec4.maxSizeWithinOk.usd === null && ec4.curve.every((p) => p.level === "block"), "exit: buy side sign and 'already outside ok' case");
  const ec5 = await buildExitCurve({ symbol: "X", token: null, side: "sell", fair, fairSource: null, quoteAt: mkQ(false) });
  ok(ec5.curve[3].canFill === false && ec5.curve[3].avgPx === null, "exit: a size the pool cannot fill is flagged");
  const exitCtx: any = { snap: () => ({ names: [] }), origin: "https://o.test", corporate: () => null, badges: () => ({}), ext: { exitCurve: async (a: any) => ({ symbol: a.token, curve: [], maxSizeWithinOk: {} }), quote: async () => ({}), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } };
  const er: any = await handleMcpAsync({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_exit_curve", arguments: { symbol: "NVDAc" } } }, exitCtx);
  ok(er.json.result.structuredContent.symbol === "NVDAc" && er.json.result.isError === false, "exit: MCP get_exit_curve routes to the exit curve (symbol accepted as token)");
  // NAV cross-check
  const nb: GuardInput = { symbol: "NVDAc", token: "0xabc", side: "sell", sizeUsd: 1000, hasPool: true, fair: 100, fairSource: "HL_MID", fairFlags: [], snapAgeSec: 5, session: { phase: "open", label: "US market open", marketOpen: true }, exec: { avgPx: 99.95, midBefore: 100, impactBps: 5, amountOut: 1 } };
  const cls = { phase: "closed", label: "US market closed (weekend)", marketOpen: false };
  ok(evaluateGuard(nb).navCheck === null, "nav: no NAV input => no navCheck (unchanged output shape otherwise)");
  const n1 = evaluateGuard({ ...nb, session: cls, fairFlags: ["NAV_HELD"], nav: { price: 100.1, source: "chainlink", ageSec: 56966, fresh: false } });
  ok(n1.navCheck!.status === "held_expected" && n1.navCheck!.expectedHold === true && /expected behaviour/.test(n1.navCheck!.explanation) && Math.abs(n1.navCheck!.fairVsNavBps! + 10) < 0.2 && n1.navCheck!.executableVsNavBps! < n1.navCheck!.fairVsNavBps! + 1 && n1.verdict === "warn", "nav: closed market hold is expected (and the price verdict is unchanged)");
  const n2 = evaluateGuard({ ...nb, nav: { price: 100, source: "chainlink", ageSec: 7200, fresh: false } });
  ok(n2.navCheck!.status === "stale_unexpected" && n2.navCheck!.expectedHold === false && n2.reasons.some((r) => r.code === "NAV_STALE" && r.level === "info") && n2.verdict === "ok", "nav: market open and NAV not current => flagged stale, informational only");
  const n3 = evaluateGuard({ ...nb, session: cls, fairFlags: ["NAV_HELD"], nav: { price: 100, source: "chainlink", ageSec: 10 * 86400, fresh: false } });
  ok(n3.navCheck!.status === "stale_unexpected" && /may be stale/.test(n3.navCheck!.explanation), "nav: a hold far longer than a weekend is flagged");
  const n4 = evaluateGuard({ ...nb, nav: null });
  ok(n4.navCheck!.status === "unknown" && n4.navCheck!.navPrice === null && /Not verified/.test(n4.navCheck!.explanation) && n4.reasons.some((r) => r.code === "NAV_UNKNOWN") && n4.verdict === "ok", "nav: missing NAV shows as unknown / Not verified");
  ok(evaluateGuard({ ...nb, nav: { price: 100, source: "chainlink", ageSec: 30, fresh: true } }).navCheck!.status === "ok" && evaluateGuard({ ...nb, fairFlags: ["NAV_HL_DIVERGE"], nav: { price: 101, source: "chainlink", ageSec: 30, fresh: true } }).navCheck!.status === "diverged", "nav: current NAV is ok; divergence is reported");
  const n5 = navCrossCheck({ nav: { price: 100, source: "chainlink", ageSec: 3000, fresh: false }, fair: 100, avgPx: 100, session: { phase: "off-hours", label: "US off-hours", marketOpen: false }, flags: [] });
  ok(n5.status === "held_expected" && n5.expectedMaxHoldSec === 20 * 3600, "nav: weeknight off-hours hold is expected within its bound");
  ok(navCrossCheck({ nav: { price: 100, source: "chainlink", ageSec: 3000, fresh: false }, fair: 100, avgPx: 100, session: null, flags: [] }).status === "unknown", "nav: unknown session => not judged");
  // alerts sign-up: the manage link must not point at the retired /alerts page
  const srcTxt = (await import("node:fs")).readFileSync(new URL("../src/dashboard/server.ts", import.meta.url), "utf8");
  ok(!/alerts\?id=/.test(srcTxt) && /manage: `\$\{origin\(req\)\}\/api\/alerts\/\$\{s2\.id\}`/.test(srcTxt), "alerts: manage link points at the JSON view, not the retired /alerts page");
}
{ // signed guard reports
  const { ReportSigner, verifyReport, canonicalJson } = await import("../src/api/report.js");
  const { generateKeyPairSync } = await import("node:crypto");
  const kp = generateKeyPairSync("ed25519"), kp2 = generateKeyPairSync("ed25519");
  const b64 = kp.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const sg = new ReportSigner(b64, "test-key-1");
  ok(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: null }], c: "x" }, u: undefined }) === '{"a":{"c":"x","d":[2,{"y":null,"z":1}]},"b":1}', "report: canonical JSON sorts keys at every level, drops undefined, no whitespace");
  const body: any = { verdict: "ok", symbol: "NVDAc", sizeUsd: 1000, reasons: [{ code: "PRICE_VS_FAIR", level: "info", text: "x" }], executable: { avgPx: 127.82803, costVsFairBps: 3.6 }, fairValue: { price: 127.8738 }, paid: true };
  const s1: any = sg.sign(body);
  ok(sg.available && s1.report?.alg === "Ed25519" && s1.report.keyId === "test-key-1" && /^[0-9a-f]{64}$/.test(s1.report.sha256) && !!s1.report.sig && !!s1.report.signedAt, "report: signed result carries sha256, sig, keyId, signedAt, alg");
  ok(verifyReport(s1, kp.publicKey).ok, "report: signature verifies with the public key");
  ok(verifyReport(JSON.parse(JSON.stringify(s1)), (sg.publicDoc("https://o.test") as any).publicKey.value).ok && verifyReport(JSON.parse(JSON.stringify(s1)), (sg.publicDoc("https://o.test") as any).spki.value).ok, "report: verifies after a JSON round trip, with the published raw and SPKI keys");
  const t = (f: (o: any) => void) => { const o = JSON.parse(JSON.stringify(s1)); f(o); return verifyReport(o, kp.publicKey); };
  ok(!t((o) => { o.verdict = "block"; }).ok && /changed after signing/.test(t((o) => { o.verdict = "block"; }).reason ?? ""), "tamper: changing the verdict fails");
  ok(!t((o) => { o.executable.costVsFairBps = 0.1; }).ok && !t((o) => { o.reasons[0].text = "y"; }).ok && !t((o) => { delete o.fairValue; }).ok && !t((o) => { o.extra = 1; }).ok, "tamper: nested value, reason text, removed and added fields all fail");
  ok(!t((o) => { o.report.signedAt = "2020-01-01T00:00:00.000Z"; }).ok && !t((o) => { o.report.keyId = "other"; }).ok, "tamper: signedAt and keyId are covered by the signature");
  const re = JSON.parse(JSON.stringify(s1)); re.report.sha256 = (verifyReport as any) && sg.sign({ ...body, verdict: "block" }).report!.sha256;
  ok(!verifyReport(re, kp.publicKey).ok, "tamper: swapping in another digest fails");
  const o3 = JSON.parse(JSON.stringify(s1)); const { report: r3, ...b3 } = o3; const forged = new ReportSigner(kp2.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"), "test-key-1").sign({ ...b3, verdict: "block" });
  ok(!verifyReport(forged, kp.publicKey).ok && verifyReport(forged, kp2.publicKey).ok, "tamper: a signature from another key does not verify against ours");
  ok(!verifyReport({ ...body }, kp.publicKey).ok && !verifyReport({ ...body, report: null }, kp.publicKey).ok, "report: unsigned result is not valid");
  const none = new ReportSigner(undefined, undefined), junk = new ReportSigner("not-a-key", "k"), noid = new ReportSigner(b64, undefined);
  const u: any = none.sign(body);
  ok(!none.available && !junk.available && !noid.available && u.report === null && /not configured/.test(u.reportNote) && u.verdict === "ok" && none.publicDoc("https://o.test") === null, "report: no / bad key or no key id => unsigned with a note, no public doc");
  ok(!JSON.stringify(sg.publicDoc("https://o.test")).includes(b64) && !JSON.stringify(s1).includes(b64) && JSON.stringify(sg.publicDoc("https://o.test")).includes("rotation"), "report: public doc has no private key material and a rotation note");
  const ed = new ReportSigner(kp.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"), "k"), rsa = new ReportSigner(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"), "k");
  ok(ed.available && !rsa.available, "report: only Ed25519 keys are accepted");
  const sch = (n: string) => (TOOLS as any[]).find((x) => x.name === n).inputSchema.properties.signed;
  ok(sch("check_swap")?.type === "boolean" && sch("check_swaps")?.type === "boolean", "report: MCP check_swap / check_swaps have an optional signed param");
  const srcTxt2 = (await import("node:fs")).readFileSync(new URL("../src/dashboard/server.ts", import.meta.url), "utf8");
  ok(!/REPORT_SIGNING_KEY\b[^\n]*(console|log|JSON\.stringify)/.test(srcTxt2) && /gate\(X402, req\.headers, resourceUrl, guardPaid/.test(srcTxt2) && srcTxt2.indexOf("451") < srcTxt2.indexOf("signedIf(body, sg)"), "report: key is never logged, gate order and 451 before the signing routes unchanged");
  ok(paidRoute("/api/x402/guard")?.amount === "2000" && paidRoute("/api/x402/guard/batch")?.amount === "10000", "report: paid prices unchanged");
}
{ // MCP freemium, discovery files, ticker cache, check_swap amount alias
  const { handleMcpAsync } = await import("../src/api/mcp.js");
  ok(MCP_HANDSHAKE.has("initialize") && MCP_HANDSHAKE.has("tools/list") && MCP_HANDSHAKE.has("ping") && !MCP_HANDSHAKE.has("tools/call"), "mcp: handshake methods are listed; tools/call is not");
  ok(MCP_FREE_TOOLS.has("check_swap") && MCP_FREE_TOOLS.has("get_fair_value") && !MCP_FREE_TOOLS.has("check_swaps") && !MCP_FREE_TOOLS.has("get_exit_curve") && !MCP_FREE_TOOLS.has("get_proof"), "mcp: basic tools are free; batch, exit curve and get_proof are not quota tools");
  ok(MCP_UNMETERED_TOOLS.has("get_proof") && MCP_UNMETERED_TOOLS.has("check_executed_swap") && !MCP_UNMETERED_TOOLS.has("check_swap") && !MCP_UNMETERED_TOOLS.has("get_after_hours"), "mcp: get_proof and check_executed_swap are unmetered");
  ok(mcpProKind("check_swaps", {}) === "batch_guard" && mcpProKind("get_exit_curve", { token: "NVDAc" }) === "exit_curve" && mcpProKind("check_swap", { signed: true }) === "signed_verdict" && mcpProKind("check_swap", { amount: 10000 }) === null, "mcp: pro kinds; unsigned check_swap stays free");
  ok(mcpFreePerDay({}) === 30 && mcpFreePerDay({ MCP_FREE_PER_DAY: "12" }) === 12 && mcpFreePerDay({ MCP_FREE_PER_DAY: "-1" }) === 30, "mcp: MCP_FREE_PER_DAY default 30, configurable");
  const wall = { cfg: x402Config({ X402_PAY_TO: PAY, X402_FACILITATOR_URL: "https://facilitator.invalid" }), origin: "https://nav.test", overFree: false, used: 0, limit: 30 };
  const batch = mcpPaywallPayload("check_swaps", { tokens: ["NVDAc", "AAPLc:sell"] }, wall)!;
  ok(batch.paymentRequired && batch.reason === "pro_capability" && batch.x402.path === "/api/x402/guard/batch" && batch.x402.priceAtomic === "10000" && batch.x402.payTo === PAY && /tokens=/.test(batch.x402.url), "mcp: check_swaps converts to paid /api/x402/guard/batch");
  const exitP = mcpPaywallPayload("get_exit_curve", { token: "NVDAc" }, wall)!;
  ok(exitP.x402.path === "/api/x402/guard/exit-curve" && exitP.x402.priceUsd === 0.005 && exitP.capability === "exit_curve", "mcp: get_exit_curve converts to paid exit-curve");
  const sigP = mcpPaywallPayload("check_swap", { token: "NVDAc", signed: true, amount: 10000 }, wall)!;
  ok(sigP.capability === "signed_verdict" && /signed=1/.test(sigP.x402.url) && /sizeUsd=10000/.test(sigP.x402.url), "mcp: signed check_swap converts and keeps amount as sizeUsd");
  ok(mcpPaywallPayload("initialize" as any, {}, wall) === null, "mcp: unknown/handshake names are not consumed as free tools");
  let took = 0;
  const freeWall = { ...wall, takeFree: () => { took++; } };
  ok(mcpPaywallPayload("get_gap", { symbol: "NVDAc" }, freeWall) === null && took === 1, "mcp: a free tool under quota runs and consumes one slot");
  const over = mcpPaywallPayload("get_fair_value", { symbol: "NVDAc" }, { ...wall, overFree: true, used: 30, limit: 30 })!;
  ok(over.reason === "free_quota_exceeded" && over.x402.path === "/api/x402/fair/NVDAc" && over.freeTier.remaining === 0, "mcp: over daily cap converts basic reads to paid fair");
  ok(mcpPaywallPayload("check_swap", { token: "NVDAc", amount: 10000 }, { ...wall, overFree: true, used: 30 })!.x402.path === "/api/x402/guard", "mcp: over-quota check_swap points at paid guard");
  const init = handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), paywall: { ...wall, overFree: true } });
  ok(init.json.result.protocolVersion === "2025-06-18" && init.json.result.serverInfo.version, "mcp: initialize stays free even when the daily cap is exhausted");
  const listed = handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), paywall: { ...wall, overFree: true } });
  ok(listed.json.result.tools.length === TOOLS.length, "mcp: tools/list stays free and unmetered");
  const ping = handleMcp({ jsonrpc: "2.0", id: 3, method: "ping" }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), paywall: { ...wall, overFree: true } });
  ok(ping.status === 200 && ping.json.result && Object.keys(ping.json.result).length === 0, "mcp: ping stays free");
  const blockedExit: any = await handleMcpAsync({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_exit_curve", arguments: { symbol: "NVDAc" } } }, { snap: () => snap, origin: "https://nav.test", corporate: () => null, badges: () => ({}), paywall: wall, ext: { exitCurve: async () => ({ shouldNot: "run" }), quote: async () => ({}), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } });
  const exitHint = JSON.parse(blockedExit.json.result.content[0].text);
  ok(blockedExit.json.result.isError === true && blockedExit.json.result.structuredContent === undefined && exitHint.paymentRequired === true && exitHint.x402.path === "/api/x402/guard/exit-curve", "mcp: get_exit_curve with paywall is a tool error (no structuredContent), does not run the curve");
  const overSwap: any = handleMcp({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "check_swap", arguments: { token: "NVDAc", sizeUsd: 10000 } } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), paywall: { ...wall, overFree: true, used: 30, limit: 30 } });
  const overHint = JSON.parse(overSwap.json.result.content[0].text);
  ok(overSwap.json.result.isError === true && overSwap.json.result.structuredContent === undefined && overHint.reason === "free_quota_exceeded" && overHint.x402.path === "/api/x402/guard" && /sizeUsd=10000/.test(overHint.x402.url), "mcp: over-quota check_swap is a tool error and keeps sizeUsd");
  let proofTx: string | undefined;
  let proofTook = 0;
  const proofOver: any = await handleMcpAsync({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "get_proof", arguments: { tx: "0xabc" } } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), paywall: { ...wall, overFree: true, used: 30, limit: 30, takeFree: () => { proofTook++; } }, ext: { proof: (tx?: string) => { proofTx = tx; return { tx, line: "proof" }; }, quote: async () => ({}), checks: () => ({}), session: () => ({}), afterHours: () => ({}) } });
  ok(proofTook === 0 && proofTx === "0xabc" && proofOver.json.result.isError === false && proofOver.json.result.structuredContent.tx === "0xabc", "mcp: get_proof stays free over quota and keeps tx");
  ok(mcpPaywallPayload("get_proof", { tx: "0xdead" }, { ...wall, overFree: true, used: 30, limit: 30 }) === null, "mcp: get_proof never converts to afterhours");
  let guardArgs: any = null;
  const gAmt: any = await handleMcpAsync({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "check_swap", arguments: { token: "NVDAc", amount: 10000 } } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), ext: { guard: async (a: any) => { guardArgs = a; return evaluateGuard({ symbol: "NVDAc", token: "0xabc", side: "buy", sizeUsd: a.sizeUsd, hasPool: true, pool: "0xpool", feeBps: 2.8, fair: 100, fairSource: "HL_MID", fairFlags: [], snapAgeSec: 20, session: { phase: "open", label: "US market open", marketOpen: true }, perpSpreadBps: 1, exec: { avgPx: 100.05, midBefore: 100, impactBps: 5, amountOut: 9.99 }, thinPool: false, checks: { verdict: "ok", blockReason: null }, paused: false }); }, quote: async () => ({}), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } });
  ok(guardArgs?.sizeUsd === 10000 && gAmt.json.result.structuredContent.sizeUsd === 10000 && gAmt.json.result.structuredContent.verdict === "ok", "mcp: check_swap(amount=10000) forwards sizeUsd 10000, not 1000");
  const gSize: any = await handleMcpAsync({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "check_swap", arguments: { token: "NVDAc", sizeUsd: 10000 } } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), ext: { guard: async (a: any) => evaluateGuard({ symbol: "NVDAc", token: "0xabc", side: "buy", sizeUsd: a.sizeUsd, hasPool: true, pool: "0xpool", feeBps: 2.8, fair: 100, fairSource: "HL_MID", fairFlags: [], snapAgeSec: 20, session: { phase: "open", label: "open", marketOpen: true }, exec: { avgPx: 100.05, midBefore: 100, impactBps: 5, amountOut: 9.99 }, checks: { verdict: "ok", blockReason: null } }), quote: async () => ({}), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } });
  ok(gSize.json.result.isError === false && gSize.json.result.structuredContent.sizeUsd === 10000 && gSize.json.result.structuredContent.verdict === "ok", "mcp: check_swap(sizeUsd=10000) evaluates and echoes 10000");
  ok(quoteAmountParam((k) => ({ amount: "10000" } as any)[k]) === "10000" && quoteAmountParam((k) => ({ sizeUsd: 250 } as any)[k]) === "250" && quoteAmountParam((k) => ({ amount: "5", sizeUsd: "99" } as any)[k]) === "5" && quoteAmountParam(() => null) === "", "quote: amount= is canonical; sizeUsd is an alias");
  const nqAmt: any = await handleMcpAsync({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "get_net_quote", arguments: { symbol: "NVDAc", amount: 10000 } } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), ext: { quote: async (a: any) => ({ symbol: a.symbol, side: a.side, amount: a.amount }), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } });
  const nqSize: any = await handleMcpAsync({ jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "get_net_quote", arguments: { symbol: "NVDAc", sizeUsd: 10000 } } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), ext: { quote: async (a: any) => ({ symbol: a.symbol, side: a.side, amount: a.amount }), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } });
  ok(nqAmt.json.result.structuredContent.amount === 10000 && nqSize.json.result.structuredContent.amount === 10000, "mcp: get_net_quote accepts amount and sizeUsd alias");
  const dc = x402Config({ X402_PAY_TO: PAY, X402_FACILITATOR_URL: "https://facilitator.invalid" });
  const o = "https://navigator-stocks.up.railway.app";
  const payto: any = x402Payto(dc, o);
  ok(payto.version === 1 && payto.domain === "navigator-stocks.up.railway.app" && payto.network === "eip155:8453" && payto.asset === "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" && payto.payTo[0].address === PAY && payto.manifest.endsWith("/.well-known/x402") && !JSON.stringify(payto).includes("PRIVATE"), "payto.json: address, Base USDC, manifest pointer; no secrets");
  ok((x402Payto(x402Config({}), o) as any).payTo.length === 0 && (x402Payto(x402Config({}), o) as any).status !== "live", "payto.json: empty payTo when treasury is unset");
  const rb = robotsTxt();
  ok(/^User-agent: \*/m.test(rb) && /Allow: \/openapi\.json/.test(rb) && /Allow: \/\.well-known\//.test(rb) && /Allow: \/mcp/.test(rb) && /Allow: \/llms\.txt/.test(rb), "robots.txt allows public docs and manifests");
  ok(paidRoute("/api/x402/guard/exit-curve")?.kind === "exit-curve" && paidRoute("/api/x402/guard/exit-curve")?.amount === "5000", "paid route: exit-curve is $0.005");
  const od: any = openapiDoc(dc, o);
  ok(od.paths["/api/x402/guard/exit-curve"]?.get?.["x-payment-info"]?.price?.amount === "0.005000" && od.paths["/.well-known/x402-payto.json"] && od.paths["/robots.txt"], "openapi: exit-curve paid + payto + robots listed");
  const info = paymentInfo(dc) as any;
  ok(info.paidEndpoints.includes("/api/x402/guard") && info.paidEndpoints.includes("/api/x402/guard/exit-curve") && info.pricesUsd["/api/x402/guard/batch"] === 0.01, "paymentInfo lists guard, batch and exit-curve");
  const cache = new TtlCache<number>(50, 8);
  cache.set("a", 1); ok(cache.get("a") === 1 && cache.getOrSet("a", () => 99) === 1, "ttl cache: hit");
  await new Promise((r) => setTimeout(r, 60));
  ok(cache.get("a") === undefined && cache.getOrSet("a", () => 2) === 2, "ttl cache: expires");
  let now = new Date("2026-12-20T23:59:00Z");
  const day = new DailyCounter(100, () => now);
  ok(day.peek("ip") === 0 && day.take("ip") === 1 && day.take("ip") === 2 && day.peek("ip") === 2, "daily counter: increments");
  now = new Date("2026-12-21T00:00:01Z");
  ok(day.peek("ip") === 0 && day.take("ip") === 1, "daily counter: resets at UTC midnight");
  ok((TOOLS as any[]).find((t) => t.name === "check_swap").inputSchema.properties.amount?.type === "number", "mcp: check_swap schema advertises amount as a sizeUsd alias");
  const srcTxt3 = (await import("node:fs")).readFileSync(new URL("../src/dashboard/server.ts", import.meta.url), "utf8");
  ok(srcTxt3.indexOf("451") < srcTxt3.indexOf("handleMcpAsync") && /blockedCountries/.test(srcTxt3) && /mcpOpenForBlocked/.test(srcTxt3), "geo: US block and MCP handshake exemption are still in front of tools/call");
  ok(TOOLS.some((t: any) => t.name === "check_executed_swap" && t.inputSchema.properties.tx), "mcp: check_executed_swap is listed");
  ok(init.json.result.serverInfo.version === "0.3.0", "mcp: serverInfo.version is 0.3.0");
}
{
  const { freeMode, freeUntil, FREE_UNTIL_DEFAULT } = await import("../src/api/free-mode.js");
  ok(FREE_UNTIL_DEFAULT === "2027-01-31" && freeUntil({}) === "2027-01-31" && freeUntil({ FREE_UNTIL: "2027-06-01" }) === "2027-06-01", "free mode: until date default and override");
  ok(freeMode({ FREE_MODE: "1" }, new Date("2028-01-01")) === true && freeMode({ FREE_MODE: "0" }, new Date("2026-12-30")) === false, "free mode: explicit 1/0 wins over the date");
  ok(freeMode({}, new Date("2026-12-30T12:00:00Z")) === true && freeMode({}, new Date("2027-01-31T23:00:00Z")) === true && freeMode({}, new Date("2027-02-01T00:00:01Z")) === false, "free mode: default on through 2027-01-31 UTC, off after");
  const srvSrc = fsx.readFileSync(new URL("../src/dashboard/server.ts", import.meta.url), "utf8");
  const [beforeHandler, ...handlerRest] = srvSrc.split("http.createServer");
  const handlerSrc = handlerRest.join("http.createServer");
  ok(!/\bconst FREE = freeMode\(\)/.test(beforeHandler) && /const FREE = freeMode\(\)/.test(handlerSrc) && /freeModeInfo\(\)/.test(handlerSrc), "free mode: evaluated per request (and /api/meta), not once at process start");
  const wall = { cfg: x402Config({ X402_PAY_TO: PAY, X402_FACILITATOR_URL: "https://facilitator.invalid" }), origin: "https://nav.test", overFree: false, used: 0, limit: 30, freeMode: true };
  ok(mcpPaywallPayload("check_swaps", { tokens: ["NVDAc"] }, wall) === null && mcpPaywallPayload("get_exit_curve", { token: "NVDAc" }, wall) === null && mcpPaywallPayload("check_swap", { token: "NVDAc", signed: true }, wall) === null, "mcp: freeMode skips pro conversion (batch, exit, signed)");
  ok(mcpPaywallPayload("get_fair_value", { symbol: "NVDAc" }, { ...wall, overFree: true }) === null, "mcp: freeMode does not convert over-quota basic tools");
  const { handleMcpAsync } = await import("../src/api/mcp.js");
  const ran: any = await handleMcpAsync({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_exit_curve", arguments: { symbol: "NVDAc" } } }, { snap: () => snap, origin: "https://nav.test", corporate: () => null, badges: () => ({}), freeMode: true, paywall: wall, ext: { exitCurve: async () => ({ ran: true }), quote: async () => ({}), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } });
  ok(ran.json.result.isError === false && ran.json.result.structuredContent.ran === true, "mcp: freeMode actually runs get_exit_curve");
  const vrun: any = await handleMcpAsync({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "check_executed_swap", arguments: { tx: "0x" + "ab".repeat(32) } } }, { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}), ext: { verdict: async (tx: string) => ({ tx, verdict: "ok", swaps: [] }), quote: async () => ({}), checks: () => ({}), session: () => ({}), afterHours: () => ({}), proof: () => ({}) } });
  ok(vrun.json.result.structuredContent.verdict === "ok" && vrun.json.result.structuredContent.tx.startsWith("0xab"), "mcp: check_executed_swap forwards the hash");
}
{
  const { classifyUa, hashCaller, shouldLogPath, usageKind, UsageStore, applyHeaders, hasPaymentResponse } = await import("../src/api/usage.js");
  ok(classifyUa("GlamaBot/1.0") === "bot" && classifyUa("KitScout/0.1") === "bot" && classifyUa("AgentNative") === "bot" && classifyUa("Faceabot") === "bot" && classifyUa("UptimeRobot/2.0") === "bot" && classifyUa("") === "bot", "usage: directory scanners, uptime probes and empty UA are bots");
  ok(classifyUa("claude-code/1.0") === "likely-real" && classifyUa("Mozilla/5.0 Bankr") === "likely-real" && classifyUa("curl/8.0") === "likely-real", "usage: agent SDKs and curl are likely-real, not crawlers");
  ok(hashCaller("1.2.3.4") === hashCaller("1.2.3.4") && hashCaller("1.2.3.4") !== hashCaller("5.6.7.8") && hashCaller("1.2.3.4").length === 16 && !/1\.2\.3\.4/.test(hashCaller("1.2.3.4")), "usage: caller id is a stable truncated hash, never the raw IP");
  ok(shouldLogPath("/mcp") && shouldLogPath("/api/guard") && !shouldLogPath("/healthz") && !shouldLogPath("/app.css") && !shouldLogPath("/favicon.svg"), "usage: skip healthz and static assets");
  ok(usageKind("initialize") === "handshake" && usageKind("tools/list") === "handshake" && usageKind("tools/call") === "tool_call" && usageKind(null) === "http", "usage: kind splits handshake vs tool call vs http");
  const dir = pathx.join(os.tmpdir(), "navigator-usage-" + process.pid);
  const store = new UsageStore(dir, 7);
  store.record({ ts: Date.now(), route: "/mcp", method: "POST", mcpMethod: "tools/call", mcpTool: "check_swap", ua: "Bankr/1.0", callerId: hashCaller("9.9.9.9"), paymentAttached: false, paymentSettled: false, status: 200, latencyMs: 12 });
  store.record({ ts: Date.now(), route: "/mcp", method: "POST", mcpMethod: "initialize", mcpTool: null, ua: "GlamaBot/1", callerId: hashCaller("8.8.8.8"), paymentAttached: false, paymentSettled: false, status: 200, latencyMs: 3 });
  const sum = store.summary();
  ok(sum.today.requests === 2 && sum.today.toolCalls === 1 && sum.today.handshake === 1 && sum.today.bots === 1 && sum.today.likelyReal === 1 && sum.week.byTool.check_swap === 1, "usage: summary counts handshake, tool calls, bots and per-tool");
  ok(!JSON.stringify(sum).includes("9.9.9.9") && !JSON.stringify(sum).includes("8.8.8.8"), "usage: summary never contains raw IPs");
  const http = await import("node:http");
  await new Promise<void>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/writehead-only") {
        res.writeHead(200, { "PAYMENT-RESPONSE": "settled-via-writeHead", "Content-Type": "text/plain" });
        res.end(hasPaymentResponse(res) ? "visible" : "hidden");
        return;
      }
      applyHeaders(res, { "PAYMENT-RESPONSE": "settled-via-setHeader", "Content-Type": "text/plain" });
      res.writeHead(200);
      res.end(hasPaymentResponse(res) ? "visible" : "hidden");
    });
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as any).port;
      const get = (path: string) => new Promise<string>((resv, rej) => {
        http.get({ host: "127.0.0.1", port, path }, (r) => { let b = ""; r.on("data", (c) => { b += c; }); r.on("end", () => resv(b)); }).on("error", rej);
      });
      (async () => {
        try {
          const hidden = await get("/writehead-only");
          const shown = await get("/setheader");
          ok(hidden === "hidden", "usage: writeHead-only PAYMENT-RESPONSE is not visible to getHeader (Node)");
          ok(shown === "visible", "usage: setHeader then writeHead makes PAYMENT-RESPONSE visible to getHeader");
        } catch (e) { reject(e); return; }
        srv.close(() => resolve());
      })().catch(reject);
    });
  });
}
{
  const AUTO = "0xeda6e1203f26d0e68a0d57c10317ae03a093d776", PAYAPI = "0x171d8021b98c53dcbb3c9c30cbbbeb1b01850fca", SCOUT = "0xa1d1c0cf717402ff3651aa4873ccf96410b01978";
  const { isAutomatedPayer, AUTOMATED_PAYERS, paidCalls: pcFn } = await import("../src/treasury/paid-calls.js");
  ok(isAutomatedPayer(AUTO) && isAutomatedPayer(PAYAPI.toUpperCase()) && isAutomatedPayer(SCOUT) && !isAutomatedPayer("0x1111111111111111111111111111111111111111") && Object.keys(AUTOMATED_PAYERS).length === 3, "paid calls: three known automated/verifier wallets, case-insensitive");
  const tx = (i: number) => "0x" + String(i).padStart(64, "0");
  const inflows = [
    { tx: tx(1), block: 10, ts: 1765756800, from: AUTO, usd: 0.005, x402: true, auth: true },
    { tx: tx(2), block: 11, ts: 1765756900, from: PAYAPI, usd: 0.001, x402: false, auth: true },
    { tx: tx(3), block: 12, ts: 1765757000, from: SCOUT, usd: 0.001, x402: true },
    { tx: tx(4), block: 13, ts: 1765757100, from: "0x1111111111111111111111111111111111111111", usd: 0.001, x402: true, auth: true },
  ];
  const prices = [{ route: "/api/x402/fair", atomic: "1000" }, { route: "/api/x402/check/{symbol}", atomic: "5000" }];
  const pc = pcFn(inflows as any, { payTo: PAY, origin: "https://x", prices, scannedThroughBlock: 13, teamHashes: new Set() });
  ok(pc.outside.calls === 1 && pc.automated.calls === 3 && pc.teamTest.calls === 0 && pc.all.calls === 4, "paid calls: automated wallets excluded from outside totals");
  ok(pc.recent.find((r: any) => r.tx === tx(1))!.bucket === "automated" && /automated payer/.test(pc.recent.find((r: any) => r.tx === tx(1))!.label ?? ""), "paid calls: 0xEDA6…d776 is the automated micropayment payer, not an outside customer");
  ok(!JSON.stringify(pc).includes(AUTO) && pc.payers.every((p: any) => p.address.includes("…")), "paid calls: full automated addresses never appear (shortened like others)");
}
{
  const { gradeVsFair, swapsFromLogs, poolIndex, SWAP_TOPIC } = await import("../src/api/verdict.js");
  const g = gradeVsFair("buy", 100.05, 100, 1000);
  ok(g.priceVerdict === "ok" && g.costVsFairBps === 5 && Math.abs(g.usdDiff! - (1000 / 100.05) * 0.05) < 1e-8 && g.betterVsFairBps === -5, "verdict: 5 bps worse buy is ok; usdDiff is qty × (px − fair)");
  ok(gradeVsFair("buy", 101, 100, 1000).priceVerdict === "warn" && gradeVsFair("sell", 98, 100, 500).priceVerdict === "block", "verdict: 100 bps worse = warn, 200 bps worse sell = block");
  ok(gradeVsFair("sell", 100.4, 100, 1000).costVsFairBps === -40, "verdict: sell above fair is better (negative cost)");
  const far = gradeVsFair("buy", 200, 100, 1000);
  ok(far.costVsFairBps === 10_000 && Math.abs(far.usdDiff! - 500) < 1e-8, "verdict: buy 5 tokens at $200 vs fair $100 is $500 overpay, not $1000 (qty × gap, not sizeUsd × bps/fair)");
  const sold = gradeVsFair("sell", 50, 100, 250);
  ok(sold.costVsFairBps === 5000 && Math.abs(sold.usdDiff! - 250) < 1e-8, "verdict: sell 5 tokens at $50 vs fair $100 is $250 shortfall");
  const pool = "0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC";
  const { encodeEventTopics, encodeAbiParameters, parseAbiParameters } = await import("viem");
  // amount0 = +1000e6 USDC in (pool received USDC = buy), amount1 = -8e8 stock out
  const data = encodeAbiParameters(parseAbiParameters("int256, int256, uint160, uint128, int24"), [1_000_000_000n, -800_000_000n, 1n, 1n, 0]);
  const sender = "0x0000000000000000000000000000000000000001", recipient = "0x0000000000000000000000000000000000000002";
  const topics = encodeEventTopics({ abi: [{ type: "event", name: "Swap", inputs: [{ type: "address", name: "sender", indexed: true }, { type: "address", name: "recipient", indexed: true }, { type: "int256", name: "amount0" }, { type: "int256", name: "amount1" }, { type: "uint160", name: "sqrtPriceX96" }, { type: "uint128", name: "liquidity" }, { type: "int24", name: "tick" }] }], eventName: "Swap", args: { sender, recipient } }) as [`0x${string}`, ...`0x${string}`[]];
  ok(topics[0].toLowerCase() === SWAP_TOPIC, "verdict: Swap topic matches Aerodrome/Uniswap V3");
  const decoded = swapsFromLogs([{ address: pool, topics, data }], poolIndex([{ symbol: "NVDAc", pool: pool as `0x${string}`, hlCoin: "xyz:NVDA", stockIsToken1: true, dec0: 6, dec1: 8 }]));
  ok(decoded.length === 1 && decoded[0].side === "buy" && decoded[0].symbol === "NVDAc" && Math.abs(decoded[0].usd - 1000) < 1e-6 && Math.abs(decoded[0].qty - 8) < 1e-9 && Math.abs(decoded[0].px - 125) < 1e-9, "verdict: decodes a USDC-in stock-out swap as a buy at usd/qty");
  ok(swapsFromLogs([{ address: "0x000000000000000000000000000000000000dead", topics, data }], poolIndex([{ symbol: "NVDAc", pool: pool as `0x${string}`, hlCoin: "xyz:NVDA" }])).length === 0, "verdict: ignores swaps on uncovered pools");
  const { llmsTxt: llms, openapiDoc: oa } = await import("../src/api/discovery.js");
  const dc = x402Config({ X402_PAY_TO: PAY, X402_FACILITATOR_URL: "https://facilitator.invalid" });
  const txt = llms(dc, "https://x", { freeMode: true });
  ok(/free until 2027-01-31/i.test(txt) && /check_executed_swap/.test(txt) && !/convert to the paid HTTP routes above as an MCP tool error/.test(txt), "discovery: free-mode llms.txt does not claim MCP pro tools are paid");
  const doc: any = oa(dc, "https://x", { freeMode: true });
  ok(doc.info.version === "0.3.0" && /free during the distribution test/.test(doc.paths["/mcp"].post.description) && doc.paths["/api/verdict"] && doc.paths["/api/usage"], "discovery: OpenAPI 0.3.0 lists verdict + usage and free-mode MCP copy");
}
console.log(fails ? `\n${fails} FAILED` : "\nall passed"); process.exit(fails ? 1 : 0);
