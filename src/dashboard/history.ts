/**
 * Persistent pool-vs-fair history. Each snapshot is appended (at most once per cfg.history.everySec) as compact rows to
 * PERSIST_DIR/history/YYYY-MM-DD.jsonl (a Railway volume in production). A bundled seed (data/demo/history-seed.jsonl,
 * exported from the local recorder by `npm run history:export`) fills the time before the server existed.
 */
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";

export interface HistRow { t: number; s: string; dex: number; fair: number | null; nav: number | null; navFresh?: boolean; ses?: string }

export class HistoryStore {
  rows: Record<string, HistRow[]> = {};
  last: Record<string, number> = {};
  constructor(private cfg: Config, private dir: string, seedFile?: string) {
    const files = [...(seedFile && fs.existsSync(seedFile) ? [seedFile] : []), ...(fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().map((f) => path.join(dir, f)) : [])];
    for (const f of files) for (const l of fs.readFileSync(f, "utf8").split("\n")) { if (!l.trim()) continue; try { this.add(JSON.parse(l), false); } catch {} }
    for (const k of Object.keys(this.rows)) this.rows[k].sort((a, b) => a.t - b.t);
  }
  private add(r: HistRow, persist: boolean) {
    const prev = this.last[r.s] ?? 0;
    if (r.t - prev < this.cfg.history.everySec * 1000) return;
    (this.rows[r.s] ??= []).push(r); this.last[r.s] = r.t;
    if (persist) {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(path.join(this.dir, new Date(r.t).toISOString().slice(0, 10) + ".jsonl"), JSON.stringify(r) + "\n");
    }
  }
  /** Record a collector snapshot. */
  record(snap: any) {
    if (!snap?.names) return;
    for (const n of snap.names) if (n.dexMid) this.add({ t: snap.tsMs, s: n.symbol, dex: n.dexMid, fair: n.fair?.price ?? null, nav: n.nav?.price ?? null, navFresh: n.nav?.fresh, ses: snap.session }, true);
  }
  /** Downsampled series for one symbol over the last `hours`. */
  query(symbol: string, hours: number) {
    const since = Date.now() - hours * 3600_000;
    const all = (this.rows[symbol] ?? []).filter((r) => r.t >= since);
    const step = Math.max(1, Math.ceil(all.length / this.cfg.history.maxPoints));
    const pts = all.filter((_, i) => i % step === 0 || i === all.length - 1);
    return { symbol, hours, points: pts.length, first: pts[0]?.t ?? null, last: pts.at(-1)?.t ?? null, rows: pts.map((r) => ({ t: r.t, dex: r.dex, fair: r.fair, nav: r.nav, prem: r.fair ? Math.round(((r.dex - r.fair) / r.fair) * 1e5) / 10 : null, ses: r.ses ?? null })) };
  }
  /** Fair value recorded nearest to tMs (within tolMs), for scoring past fills. */
  fairAt(symbol: string, tMs: number, tolMs = 180_000): { fair: number; source: string } | null {
    const a = this.rows[symbol] ?? []; let lo = 0, hi = a.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].t < tMs) lo = m + 1; else hi = m; }
    const c = [a[lo - 1], a[lo]].filter((r) => r && r.fair && Math.abs(r.t - tMs) <= tolMs).sort((x, y) => Math.abs(x.t - tMs) - Math.abs(y.t - tMs))[0];
    return c ? { fair: c.fair!, source: `pool-vs-fair history (${Math.round(Math.abs(c.t - tMs) / 1000)} s from block)` } : null;
  }
  /** Keep memory bounded: drop rows older than `days` (files on disk are kept). */
  prune(days = 21) { const cut = Date.now() - days * 86400_000; for (const k of Object.keys(this.rows)) { const a = this.rows[k]; let i = 0; while (i < a.length && a[i].t < cut) i++; if (i) a.splice(0, i); } }
  coverage() { return Object.fromEntries(Object.entries(this.rows).map(([k, v]) => [k, { n: v.length, from: v[0]?.t ?? null, to: v.at(-1)?.t ?? null }])); }
}
