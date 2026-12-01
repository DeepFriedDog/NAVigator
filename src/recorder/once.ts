/** One snapshot printed as a compact table (no secrets, read-only). `npm run snapshot` */
import { loadConfig } from "../config.js";
import { Collector } from "./collector.js";

const cfg = loadConfig();
const c = new Collector(cfg);
const s = await c.snapshot(null);
console.log(`ts=${s.ts} block=${s.block} session=${s.session} (${s.sessionLabel})`);
for (const n of s.names) {
  console.log(`\n${n.symbol}  pool=${n.pool} fee=${n.poolMeta.feePips / 100}bps tickSpacing=${n.poolMeta.tickSpacing} mult=${n.multiplier}`);
  console.log(`  DEX mid ${n.dexMid}  | fair ${n.fair.price} (${n.fair.source})  dex-vs-fair ${n.fair.dexVsFairBps}bps  flags=${n.fair.flags.join(",") || "-"}`);
  console.log(`  HL ${n.hlCoin} mid ${n.hl?.mid} oracle ${n.hl?.oracle} spread ${n.hl?.bookSpreadBps}bps funding ${n.hl?.fundingAnnPct}%/yr  sigma ${n.sigmaAnn?.toFixed(3)}`);
  console.log(`  NAV ${n.nav.price} (${n.nav.source}, age ${n.nav.ageSec}s, fresh=${n.nav.fresh}: ${n.nav.reason})  nav-vs-HL ${n.fair.navVsHlBps}bps`);
  console.log(`  exec: ${n.exec.map((e) => `${e.side}$${e.usd}=${e.avgPx} (${e.impactBps}bps)`).join("  ")}`);
  if (n.quote.status === "QUOTE") console.log(`  range [${n.quote.lowerPx?.toFixed(2)}, ${n.quote.upperPx?.toFixed(2)}] halfwidth ${n.quote.halfWidthBps?.toFixed(1)}bps stockShare ${(100 * (n.quote.stockShareAtMid ?? 0)).toFixed(0)}% gap=${n.quote.gapSignal ?? "-"}  hedge ${n.hedgeExample?.action} ${n.hedgeExample?.tradeShares} sh`);
  else console.log(`  PAUSE: ${n.quote.reason}`);
  console.log(`  swaps in last poll window: ${n.swaps.length}`);
}
