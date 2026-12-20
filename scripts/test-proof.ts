/** Unit tests for the after-hours board, session badge and the Fair Swap net-edge block. No I/O, no keys. npx tsx scripts/test-proof.ts */
import { afterHoursBoard, phaseOf, sessionBadge } from "../src/proof/afterhours.js";
import { quoteNet } from "../src/swap/net.js";
import { tradeChecks } from "../src/partners/checks.js";
import { proofOf, cardSvg } from "../src/proof/card.js";
import { handleMcpAsync } from "../src/api/mcp.js";
import { nextBuyPlan } from "../src/treasury/treasury.js";
import { PaperLp } from "../src/paper/lp-ledger.js";
import { loadConfig } from "../src/config.js";
import osx from "node:os";
import fsy from "node:fs";
import pathy from "node:path";
let fails = 0; const ok = (c: boolean, m: string) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) fails++; };

ok(phaseOf("weekend") === "closed" && phaseOf("holiday") === "closed" && phaseOf("extended") === "off-hours" && phaseOf("regular") === "open", "phaseOf maps feed sessions");
ok(sessionBadge({ session: "weekend" }).marketOpen === false && sessionBadge({ session: "regular" }).label === "US market open", "session badge");

// Sat 5 Dec 2026 15:00 UTC = weekend; Tue 1 Dec 2026 15:00 UTC = regular (10:00 ET)
const sat = Date.UTC(2026, 11, 5, 15) / 1000, tue = Date.UTC(2026, 11, 1, 15) / 1000;
const b = afterHoursBoard({ days: 7, snap: { session: "weekend", names: [{ symbol: "A", dexMid: 99, fair: { price: 100, dexVsFairBps: -100, label: "markets closed, NAV held" } }, { symbol: "B", dexMid: 101, fair: { price: 100, dexVsFairBps: 100 } }] },
  fills: [{ ts: sat, symbol: "A", side: "buy", usd: 5, px: 99, fair: 100, bpsVsFair: 100, tx: "0x1", wallet: "w" }, { ts: tue, symbol: "A", side: "buy", usd: 5, px: 99, fair: 100, bpsVsFair: 50, tx: "0x2", wallet: "w" }],
  history: { A: [{ t: 1, prem: -10, ses: "weekend" }, { t: 2, prem: -30, ses: "weekend" }, { t: 3, prem: 500, ses: "regular" }] }, paperClosed: { trades: 2, open: 0, wins: 1, cumulativePnlUsd: 1.5 } });
ok(b.fills.count === 1 && b.fills.rows[0].tx === "0x1" && b.fills.best === 100, "only closed/off-hours fills count");
ok(b.pools[0].samples === 2 && b.pools[0].medianAbsGapBps === 20 && b.pools[0].within25Pct === 50 && b.pools[0].belowFairPct === 100, "pool tracking uses closed rows only");
ok(b.now[0].symbol === "A" && b.now[0].swapUrl.includes("side=buy") && b.now[1].swapUrl.includes("side=sell") && b.now[0].label === "markets closed, NAV held", "now table sorted, prefilled, keeps the NAV-held label");
ok(afterHoursBoard({ days: 7, snap: { session: "regular", names: [] }, fills: [], history: {} }).now.length === 0, "no 'now' table while open");

// net edge: buy $100 at 99.9 vs fair 100, fee 3 bps, gas $0.03 x2 (approval) = 6 bps
const n = quoteNet({ side: "buy", usdIn: 100, fair: 100, avgPx: 99.9, midBefore: 99.87, feeBps: 3, slippageBps: 50, gasUsdPerSwap: 0.03, needsApproval: true, hedge: null });
ok(n.vsFairBps === -10 && n.gasBps === 6 && n.allInVsFairBps === -4 && n.worstCaseVsFairBps === 46 && n.verdict.includes("better"), "buy all-in = vs fair + gas; worst = + slippage");
const s = quoteNet({ side: "sell", usdIn: 100, fair: 100, avgPx: 99.5, midBefore: 99.53, feeBps: 3, slippageBps: 50, gasUsdPerSwap: 0.03, needsApproval: false });
ok(s.vsFairBps === 50 && s.allInVsFairBps === 53 && s.hedgedRoundTrip === null, "sell below fair is worse; no hedge view for sells");
const h = quoteNet({ side: "buy", usdIn: 1000, fair: 100, avgPx: 99, midBefore: 98.97, feeBps: 3, slippageBps: 50, gasUsdPerSwap: 0.03, needsApproval: false,
  hedge: { tokensOut: 1000 / 99, sellBackUsd: (1000 / 99) * 98.9, multiplier: 1, book: { bids: [{ px: 99.95, sz: 100 }], asks: [{ px: 100.05, sz: 100 }] }, takerBps: 0.9 } });
ok(h.hedgedRoundTrip?.hedged === true && h.hedgedRoundTrip.netBps > 0, "hedged round trip uses netEdge and is positive for a 1% gap");
ok(quoteNet({ side: "buy", usdIn: 100, fair: null, avgPx: 1, midBefore: 1, feeBps: 3, slippageBps: 50, gasUsdPerSwap: 0.03, needsApproval: false }).allInVsFairBps === null, "no fair -> null, no verdict number");
// token checks inside the quote
const good = { proofOfStock: { listed: true, impostor: null, link: "l" }, keldrin: { status: "all_checks_passed", pass: 8, link: "k", nav: { staleness: "expected_closed", link: "n" } } };
ok(tradeChecks(good).verdict === "ok", "checks: listed + all keldrin passed + NAV held as expected = ok");
ok(tradeChecks({ ...good, proofOfStock: { listed: true, impostor: true } }).verdict === "block", "checks: impostor blocks");
ok(tradeChecks({ ...good, proofOfStock: { listed: false } }).verdict === "block", "checks: not issuer-listed blocks");
ok(tradeChecks(good, { paused: true }).blockReason?.includes("paused") === true, "checks: paused blocks");
ok(tradeChecks({ ...good, keldrin: { status: "review_required", pass: 6, review: 2 } }).verdict === "warn", "checks: keldrin review warns, does not block");
ok(tradeChecks({ ...good, keldrin: { status: "x", fail: 1, reasons: [{ check: "dex_gap", result: "fail" }] } }).items.find((i) => i.id === "keldrin")!.text.includes("dex gap"), "checks: keldrin failures named");
ok(tradeChecks(null).verdict === "ok" && tradeChecks(null).items.every((i) => i.state === "unknown"), "checks: nothing loaded = unknown, not a false block");
// proof card
const pr = proofOf({ tx: "0x" + "ab".repeat(32), ts: sat, symbol: "NVDAc", side: "buy", usd: 5, px: 99, fair: 100, bpsVsFair: 12.4, wallet: "w" });
ok(pr.line === "Bought NVDAc 12.4 bps below fair, markets closed" && pr.better, "proof line: buy below fair while closed");
ok(proofOf({ ...pr, side: "sell", bpsVsFair: -3 }).headline === "Sold NVDAc 3.0 bps below fair", "proof line: a bad sell is labelled honestly");
ok(proofOf({ ...pr, ts: tue }).when === "US market open" && cardSvg(pr, "h").includes("12.4 bps below fair"), "proof: session from fill time; card text");
// async MCP tools
const ext = { quote: async (a: any) => ({ symbol: a.symbol, amount: a.amount }), checks: () => ({ verdict: "ok" }), session: () => ({ phase: "closed" }), afterHours: (d: number) => ({ days: d }), proof: () => ({ count: 0 }) };
const mctx = { snap: () => ({ names: [{ symbol: "NVDAc", token: "0x1" }] }), origin: "https://x", corporate: () => null, badges: () => ({}), ext };
const call = async (name: string, args: any) => (await handleMcpAsync({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, mctx as any)).json.result;
ok((await call("get_market_session", {})).structuredContent.phase === "closed", "MCP get_market_session");
ok((await call("get_after_hours", { days: 99 })).structuredContent.days === 14, "MCP get_after_hours clamps days");
ok((await call("get_net_quote", { symbol: "nvda", amount: 5 })).structuredContent.symbol === "NVDAc", "MCP get_net_quote resolves symbol");
ok((await call("get_net_quote", { symbol: "nvda", sizeUsd: 5 })).structuredContent.amount === 5, "MCP get_net_quote accepts sizeUsd as amount alias");
ok((await call("get_net_quote", { symbol: "nvda" })).isError === true, "MCP get_net_quote needs amount");
ok((await call("get_trade_checks", { symbol: "ZZZ" })).isError === true, "MCP get_trade_checks unknown symbol");
const tl = (await handleMcpAsync({ jsonrpc: "2.0", id: 2, method: "tools/list" }, mctx as any)).json.result.tools.map((t: any) => t.name);
ok(["get_net_quote", "get_trade_checks", "get_market_session", "get_after_hours", "get_proof", "get_gap"].every((x) => tl.includes(x)), "MCP tools/list has the new tools");
// treasury plan: never automatic; picks the best exact buy vs fair; waits below the minimum
const plan = nextBuyPlan(10, { A: { netBps: -5, execGapBps: -12 }, B: { netBps: -1, execGapBps: -3 }, C: { netBps: 0, execGapBps: -50, skip: "UNIT_MISMATCH" } }, 25, "https://x");
ok(plan.candidate?.symbol === "A" && plan.status.startsWith("accumulating") && plan.needs.length === 2, "treasury plan: best exact buy, skips flagged, waits below min, lists what it needs");
ok(nextBuyPlan(30, {}, 25, "https://x").status.startsWith("ready") && nextBuyPlan(30, {}, 25, "https://x").candidate === null, "treasury plan: ready only says ready; no candidate without edges");
// paper LP: opens on a fresh fair, books fees for in-range swaps, persists
const cfgT = loadConfig(); const dirT = fsy.mkdtempSync(pathy.join(osx.tmpdir(), "plp-"));
const lp = new PaperLp(cfgT, dirT, ["NVDAc"]);
const pm = { dec0: 6, dec1: 18, stockIsToken1: true, feePips: 300, tickSpacing: 1 };
const sn = (ts: number, swaps: any[] = []) => ({ tsMs: ts, marketOpen: false, names: [{ symbol: "NVDAc", dexMid: 157, multiplier: 1, poolMeta: pm, fair: { price: 157 }, hl: { mid: 157, funding: 0 }, sigmaAnn: 0.4, swaps }] });
lp.step(sn(1_000_000));
const s1: any = lp.summary(true);
ok(s1.books[0]?.rebalances === 1 && s1.events[0]?.kind === "open" && s1.books[0].capitalUsd === cfgT.sim.capitalUsd, "paper LP opens one fair-centred position with the sim capital");
lp.step(sn(1_000_000));
ok((lp.summary(true) as any).books[0].rebalances === 1, "paper LP: same snapshot twice is a no-op");
ok(fsy.existsSync(pathy.join(dirT, "paper-lp", "state.json")) && new PaperLp(cfgT, dirT, ["NVDAc"]).st.books.NVDAc?.acc.rebalances === 1, "paper LP state persists across restarts");
console.log(fails ? `\n${fails} failed` : "\nall passed"); process.exit(fails ? 1 : 0);
