import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rd = (f) => { try { return fs.readFileSync(path.join(root, "data", f), "utf8"); } catch { return null; } };
const pid = Number(rd("recorder.pid") ?? 0);
let running = false; if (pid) { try { process.kill(pid, 0); running = true; } catch {} }
console.log(JSON.stringify({ pid: pid || null, running, state: JSON.parse(rd("recorder-state.json") ?? "null") }, null, 2));
const log = (rd("recorder.log") ?? "").trim().split("\n").slice(-5).join("\n");
console.log(log);
