/**
 * Unit tests for the paid pre-trade / snapshot / after-hours shovel endpoints:
 * decision rules, route prices, and x402 402 bazaar metadata. No network, no secrets.
 */
import http from "node:http";
import { afterHoursBoard, afterHoursConfidence, sessionBadge } from "../src/proof/afterhours.js";
import { b64, bazaarExtensions, gate, paidFairRoute, paidRoute, paymentInfo, paymentRequired, unb64, x402Config } from "../src/api/x402.js";
import { GO_BPS, pretradeDecision } from "../src/api/pretrade.js";
import { marketSnapshot } from "../src/api/snapshot.js";

let fails = 0;
const ok = (c: boolean, m: string) => { if (!c) { fails++; console.error("FAIL", m); } else console.log("ok  ", m); };

ok(GO_BPS === 0.5, "go threshold is 0.5 bps");
ok(pretradeDecision({ symbol: "NVDAc", side: "buy", fair: 100, allInVsFairBps: -4.2 }).decision === "go", "cheaper than fair after costs -> go");
ok(pretradeDecision({ symbol: "NVDAc", side: "buy", fair: 100, allInVsFairBps: 8 }).decision === "no-go", "more expensive than fair -> no-go");
ok(pretradeDecision({ symbol: "NVDAc", side: "buy", fair: 100, allInVsFairBps: 0.2 }).decision === "caution", "at fair -> caution");
ok(pretradeDecision({ symbol: "NVDAc", side: "buy", fair: null, allInVsFairBps: -5 }).decision === "no-go", "missing fair -> no-go");
ok(pretradeDecision({ symbol: "NVDAc", side: "buy", fair: 100, allInVsFairBps: -4, checks: { verdict: "block", blockReason: "Token paused by the issuer (corporate action in progress)" } }).decision === "block", "issuer pause -> block");
ok(pretradeDecision({ symbol: "NVDAc", side: "buy", fair: 100, allInVsFairBps: -4, corporate: { pendingNow: true, type: "dividend", pendingBps: 18 } }).decision === "caution", "cheap but pending dividend -> caution");
ok(pretradeDecision({ symbol: "NVDAc", side: "buy", fair: 100, allInVsFairBps: -4, checks: { verdict: "warn" } }).decision === "caution", "cheap but partner warn -> caution");

const snap = {
  ts: "2026-12-07T11:00:00.000Z", block: 1, session: "closed",
  names: [
    { symbol: "NVDAc", dexMid: 99.6, paused: false, fair: { price: 100, source: "HL_MID", flags: ["NAV_HELD"], label: "markets closed, NAV held", dexVsFairBps: -40 } },
    { symbol: "TSLAc", dexMid: 101, paused: false, fair: { price: 100, source: "HL_MID", flags: [], dexVsFairBps: 100 } },
  ],
};
const board = afterHoursBoard({ fills: [], history: { NVDAc: [{ t: 1, prem: -4, ses: "closed" }, { t: 2, prem: -6, ses: "closed" }], TSLAc: [{ t: 1, prem: 3, ses: "closed" }] }, snap, days: 7 });
const confLow = afterHoursConfidence(board, { names: [] });
ok(confLow.level === "low" && confLow.stocksWithFair === 0, "confidence is low with no fair values");
const confHigh = afterHoursConfidence({ ...board, session: { ...board.session, marketOpen: false }, pools: Array.from({ length: 20 }, (_, i) => ({ symbol: "S" + i, samples: 2, medianAbsGapBps: 4, within25Pct: 90, belowFairPct: 50 })), now: board.now }, { names: snap.names.concat(Array.from({ length: 18 }, (_, i) => ({ symbol: "X" + i, fair: { price: 1, flags: ["NAV_HELD"] } })) as any) });
ok(confHigh.level === "high" && confHigh.officialNavHeld >= 1 && confHigh.poolSamples >= 20, "confidence is high after hours with fair + samples");

const shot = marketSnapshot({
  snap, origin: "https://navigator-stocks.up.railway.app",
  edges: { NVDAc: { netBps: -4.2 }, TSLAc: { netBps: 12 } },
  notionalUsd: 1000,
  corporate: () => null,
  badges: () => ({}),
  session: { marketOpen: false, phase: "closed", label: "closed" },
});
ok(shot.count === 2 && shot.stocks[0].decision === "go" && shot.stocks[1].decision === "no-go" && shot.counts.go === 1 && shot.notionalUsd === 1000, "snapshot scores a default $1,000 buy on every name");

const fairList = paidRoute("https://x/api/x402/fair");
const fairSym = paidRoute("https://x/api/x402/fair/NVDAc");
const check = paidRoute("https://x/api/x402/check/NVDAc");
const snapR = paidRoute("https://x/api/x402/snapshot");
const ah = paidRoute("https://x/api/x402/afterhours");
ok(fairList?.kind === "fair-list" && fairList.amount === "1000", "fair list still priced at 1000 atomic ($0.001 default)");
ok(fairSym?.kind === "fair-symbol" && fairSym.symbol === "NVDAc" && fairSym.amount === "1000", "fair symbol still $0.001");
ok(check?.kind === "check" && check.symbol === "NVDAc" && check.amount === "5000", "check priced at 5000 atomic ($0.005)");
ok(snapR?.kind === "snapshot" && snapR.amount === "10000", "snapshot priced at 10000 atomic ($0.01)");
ok(ah?.kind === "afterhours" && ah.amount === "5000", "afterhours priced at 5000 atomic ($0.005)");
ok(paidRoute("https://x/api/x402/guard/exit-curve")?.kind === "exit-curve" && paidRoute("https://x/api/x402/guard/exit-curve")?.amount === "5000", "exit-curve priced at 5000 atomic ($0.005)");
ok(paidRoute("https://x/api/fair/NVDAc") === null && paidRoute("https://x/api/afterhours") === null && paidRoute("https://x/api/check/NVDAc") === null, "free hooks are not paid catalog routes");
ok(paidFairRoute("https://x/api/x402/fair/NVDAc")?.kind === "symbol" && paidFairRoute("https://x/api/x402/check/NVDAc") === null, "paidFairRoute stays fair-only for existing tests");

const on = { ...x402Config(), payTo: "0x551e3DFF2b069D0f37fA2e1dBC8a8EB0f0E78804" as `0x${string}`, amount: "1000" };
const check402 = await gate(on, {}, "https://navigator-stocks.up.railway.app/api/x402/check/NVDAc", true);
const checkPr = check402.kind === "deny" ? check402.body : null;
const checkBz = checkPr?.extensions?.bazaar;
ok(check402.kind === "deny" && check402.status === 402 && checkPr.accepts[0].amount === "5000" && checkBz?.routeTemplate === "/api/x402/check/:symbol" && checkBz.info.input.pathParams.symbol === "NVDAc" && checkBz.info.input.queryParams && checkPr.resource.description.length <= 500 && /go/.test(checkPr.resource.description), "paid check 402 uses $0.005 and bazaar path+query schema");
const snap402 = await gate(on, {}, "https://navigator-stocks.up.railway.app/api/x402/snapshot", true);
const snapPr = snap402.kind === "deny" ? snap402.body : null;
ok(snap402.kind === "deny" && snapPr.accepts[0].amount === "10000" && !snapPr.extensions.bazaar.routeTemplate && snapPr.extensions.bazaar.info.output.example.stocks && snapPr.resource.description.length <= 500, "paid snapshot 402 uses $0.01 and a list bazaar schema");
const ah402 = await gate(on, {}, "https://navigator-stocks.up.railway.app/api/x402/afterhours", true);
const ahPr = ah402.kind === "deny" ? ah402.body : null;
ok(ah402.kind === "deny" && ahPr.accepts[0].amount === "5000" && ahPr.extensions.bazaar.info.output.example.confidence && ahPr.resource.description.length <= 500, "paid afterhours 402 uses $0.005 and includes a confidence example");
const hdr = check402.kind === "deny" ? unb64(check402.headers["PAYMENT-REQUIRED"]) : null;
ok(hdr?.accepts?.[0]?.amount === "5000" && hdr.extensions.bazaar.routeTemplate === "/api/x402/check/:symbol", "PAYMENT-REQUIRED header matches the check body, including the route price");

const fair402 = await gate(on, {}, "https://navigator-stocks.up.railway.app/api/x402/fair/NVDAc", true);
ok(fair402.kind === "deny" && fair402.body.accepts[0].amount === "1000", "existing paid fair 402 is still $0.001");
ok((paymentInfo(on).paidEndpoints as string[]).includes("/api/x402/check/{symbol}") && (paymentInfo(on).paidEndpoints as string[]).includes("/api/x402/snapshot") && (paymentInfo(on).paidEndpoints as string[]).includes("/api/x402/guard/exit-curve") && (paymentInfo(on).paidEndpoints as string[])[0] === "/api/x402/fair", "paymentInfo advertises the new paid endpoints and keeps fair first");
ok(paymentRequired(on, "https://x/api/x402/check/AAPLc", "PAYMENT-SIGNATURE header is required").resource.tags.includes("pre-trade"), "check resource is tagged pre-trade");

const info = bazaarExtensions("https://x/api/x402/check/NVDAc") as any;
ok(info.bazaar.schema.properties.input.properties.queryParams && info.bazaar.schema.properties.input.properties.pathParams, "check schema declares path and query params");


const http402 = await new Promise<{ status: number; amount: string; route: string; descLen: number }>((resolve, reject) => {
  const cfg = on;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const pr = paymentRequired(cfg, "https://navigator-stocks.up.railway.app" + u.pathname, "PAYMENT-SIGNATURE header is required");
    res.writeHead(402, { "Content-Type": "application/json", "PAYMENT-REQUIRED": b64(pr) });
    res.end(JSON.stringify(pr));
  });
  srv.listen(0, "127.0.0.1", () => {
    const port = (srv.address() as any).port;
    fetch(`http://127.0.0.1:${port}/api/x402/check/NVDAc`).then(async (r) => {
      const j: any = await r.json();
      srv.close();
      resolve({ status: r.status, amount: j.accepts[0].amount, route: j.extensions.bazaar.routeTemplate, descLen: j.resource.description.length });
    }).catch((e) => { srv.close(); reject(e); });
  });
});
ok(http402.status === 402 && http402.amount === "5000" && http402.route === "/api/x402/check/:symbol" && http402.descLen <= 500, "end-to-end unpaid HTTP 402 on /api/x402/check/NVDAc advertises $0.005 and bazaar metadata");

if (fails) { console.error(fails, "failed"); process.exit(1); }
console.log("all shovel tests passed");
