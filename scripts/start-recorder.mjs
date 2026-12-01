// Launch the recorder hidden + detached (no console window on Windows). Output goes to data/recorder.log.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pidFile = path.join(root, "data", "recorder.pid");
fs.mkdirSync(path.join(root, "data"), { recursive: true });
if (fs.existsSync(pidFile)) {
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  try { process.kill(pid, 0); console.log(`recorder already running (pid ${pid})`); process.exit(0); } catch {}
}
const out = fs.openSync(path.join(root, "data", "recorder.log"), "a");
const child = spawn(process.execPath, ["--import", "tsx", "src/recorder/recorder.ts"], {
  cwd: root, detached: true, windowsHide: true, stdio: ["ignore", out, out],
});
child.unref();
console.log(`recorder started (pid ${child.pid}); log: data/recorder.log; stop with: npm run recorder:stop`);
