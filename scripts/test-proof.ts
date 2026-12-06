/** Unit tests for the after-hours board, session badge and the Fair Swap net-edge block. No I/O, no keys. npx tsx scripts/test-proof.ts */
import { afterHoursBoard, phaseOf, sessionBadge } from "../src/proof/afterhours.js";
import { quoteNet } from "../src/swap/net.js";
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
console.log(fails ? `\n${fails} failed` : "\nall passed"); process.exit(fails ? 1 : 0);
