import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pidFile = path.join(root, "data", "recorder.pid");
if (!fs.existsSync(pidFile)) { console.log("no recorder.pid - not running"); process.exit(0); }
const pid = Number(fs.readFileSync(pidFile, "utf8"));
try {
  if (process.platform === "win32") execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" });
  else process.kill(pid, "SIGTERM");
  console.log(`stopped recorder pid ${pid}`);
} catch { console.log(`pid ${pid} not running`); }
try { fs.unlinkSync(pidFile); } catch {}
