/**
 * Long-running recorder. Every pollSeconds: one snapshot -> appended as a JSON line to
 * data/chunks/YYYY-MM-DD/HH.jsonl (UTC hour chunks). data/latest.json is rewritten atomically for the dashboard.
 * Resumable: data/recorder-state.json keeps the next block to scan for Swap logs, so after a restart
 * no swaps are missed (up to maxLogBlockRange blocks back; any older gap is recorded in `gapBlocks`).
 * Single instance enforced via data/recorder.pid. Read-only: no keys, no transactions.
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, loadConfig } from "../config.js";
import { Collector } from "./collector.js";
import { readJson, sleep, writeJsonAtomic } from "../util.js";

const cfg = loadConfig();
const PID = path.join(DATA_DIR, "recorder.pid");
const STATE = path.join(DATA_DIR, "recorder-state.json");
const LATEST = path.join(DATA_DIR, "latest.json");
const log = (m: string) => fs.appendFileSync(path.join(DATA_DIR, "recorder.log"), `${new Date().toISOString()} ${m}\n`);

function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }

fs.mkdirSync(DATA_DIR, { recursive: true });
if (fs.existsSync(PID)) {
  const old = Number(fs.readFileSync(PID, "utf8"));
  if (old && old !== process.pid && alive(old)) { log(`another recorder is running (pid ${old}); exiting`); process.exit(0); }
}
fs.writeFileSync(PID, String(process.pid));
let stopping = false;
const cleanup = () => { stopping = true; try { if (Number(fs.readFileSync(PID, "utf8")) === process.pid) fs.unlinkSync(PID); } catch {} };
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
process.on("exit", cleanup);

interface State { nextBlock: number | null; snapshots: number; errors: number; startedAt: string; lastOkAt?: string }
const state = readJson<State>(STATE, { nextBlock: null, snapshots: 0, errors: 0, startedAt: new Date().toISOString() });
log(`recorder start pid=${process.pid} resumeFrom=${state.nextBlock}`);

const collector = new Collector(cfg);
let backoff = 0;
while (!stopping) {
  const t0 = Date.now();
  try {
    const snap = await collector.snapshot(state.nextBlock);
    const d = new Date(snap.tsMs);
    const dir = path.join(DATA_DIR, "chunks", d.toISOString().slice(0, 10));
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${d.toISOString().slice(11, 13)}.jsonl`), JSON.stringify(snap) + "\n");
    writeJsonAtomic(LATEST, snap);
    state.nextBlock = snap.toBlock + 1;
    state.snapshots++; state.lastOkAt = snap.ts;
    writeJsonAtomic(STATE, state);
    if (snap.gapBlocks > 0) log(`gap of ${snap.gapBlocks} blocks not scanned for swaps (downtime > range)`);
    backoff = 0;
  } catch (e: any) {
    state.errors++;
    writeJsonAtomic(STATE, state);
    log(`error: ${String(e?.shortMessage ?? e?.message ?? e).slice(0, 300)}`);
    backoff = Math.min(120_000, (backoff || 5_000) * 2);
  }
  const wait = Math.max(1_000, cfg.recorder.pollSeconds * 1000 - (Date.now() - t0)) + backoff;
  await sleep(wait);
}
