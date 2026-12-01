/** `npm run plan`: live snapshot -> dry-run mint plans (no key, nothing signed or sent). Verifies the NFPM's factory matches each pool's factory. */
import { loadConfig } from "../config.js";
import { Collector } from "../recorder/collector.js";
import { buildMintPlan, NFPM_ABI } from "./lp-plan.js";

const cfg = loadConfig();
const c = new Collector(cfg);
const s = await c.snapshot(null);
const nfpmFactory = await c.client.readContract({ address: cfg.slipstreamNfpm, abi: NFPM_ABI, functionName: "factory" });
console.log(`NFPM ${cfg.slipstreamNfpm} factory=${nfpmFactory}  (dry run: nothing is signed or sent)`);
for (const n of s.names) {
  const p: any = buildMintPlan(cfg, n);
  const ok = n.poolMeta.factory?.toLowerCase() === String(nfpmFactory).toLowerCase();
  console.log(`\n${n.symbol}: ${p.status} factoryMatch=${ok}`);
  if (p.status === "DRY_RUN") {
    console.log(`  range $${p.range.lowerPx.toFixed(2)}-$${p.range.upperPx.toFixed(2)} ticks [${p.range.lowerTick}, ${p.range.upperTick}]  deposit ${p.deposit.usdc} USDC + ${p.deposit.stock} ${n.symbol}`);
    console.log(`  hedge: ${p.hedge?.action} ${p.hedge?.perpShares} ${p.hedge?.coin}  builderCode: ${p.builderCode}`);
    console.log(`  to ${p.to}  calldata ${p.calldataBytes} bytes  ${p.calldataPreview}`);
  } else console.log(`  ${p.reason}`);
}
