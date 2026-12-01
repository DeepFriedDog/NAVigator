/** Export the local recorder's chunks to a compact 1-minute seed (data/demo/history-seed.jsonl) for the hosted history chart. Read-only. */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../src/config.js";
const out = path.join(DATA_DIR, "demo", "history-seed.jsonl");
const last: Record<string, number> = {}; const lines: string[] = [];
const days = fs.readdirSync(path.join(DATA_DIR, "chunks")).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
for (const d of days) for (const f of fs.readdirSync(path.join(DATA_DIR, "chunks", d)).sort()) {
  for (const l of fs.readFileSync(path.join(DATA_DIR, "chunks", d, f), "utf8").split("\n")) {
    if (!l.trim()) continue; let s: any; try { s = JSON.parse(l); } catch { continue; }
    for (const n of s.names ?? []) {
      if (!n.dexMid || s.tsMs - (last[n.symbol] ?? 0) < 60_000) continue;
      last[n.symbol] = s.tsMs;
      lines.push(JSON.stringify({ t: s.tsMs, s: n.symbol, dex: n.dexMid, fair: n.fair?.price ?? null, nav: n.nav?.price ?? null, navFresh: n.nav?.fresh, ses: s.session ?? (s.marketOpen ? "regular" : "extended") }));
    }
  }
}
fs.writeFileSync(out, lines.join("\n") + "\n");
console.log(`wrote ${lines.length} rows to ${path.relative(process.cwd(), out)}`);
