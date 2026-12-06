/**
 * Shareable proof card for one real, onchain-scored Fair Swap: "Bought NVDAc 12.4 bps below fair · markets closed".
 * Only fills read from chain (Builder Code attributed, scored vs recorded fair at that block) can get a card.
 * SVG -> PNG with resvg (WASM, bundled Inter fonts, no system fonts needed in the container).
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { phaseOf } from "./afterhours.js";
import { usFeedSession } from "../data/market-hours.js";

export interface ProofFill { tx: string; ts: number | null; symbol: string; side: "buy" | "sell" | string; usd: number; px: number; fair: number | null; bpsVsFair: number | null; wallet: string; block?: number }

export function proofOf(f: ProofFill) {
  const phase = f.ts ? phaseOf(usFeedSession(new Date(f.ts * 1000))) : null;
  const b = f.bpsVsFair, abs = b == null ? null : Math.abs(b);
  const verb = f.side === "sell" ? "Sold" : "Bought";
  const dir = b == null ? null : Math.abs(b) < 0.05 ? "at fair" : f.side === "sell" ? (b > 0 ? "above fair" : "below fair") : (b > 0 ? "below fair" : "above fair");
  const when = phase === "closed" ? "markets closed" : phase === "off-hours" ? "US off-hours" : "US market open";
  const headline = b == null ? `${verb} ${f.symbol} · not scored yet` : dir === "at fair" ? `${verb} ${f.symbol} at fair value` : `${verb} ${f.symbol} ${abs!.toFixed(1)} bps ${dir}`;
  return { ...f, phase, when, better: b != null && b > 0, headline, line: `${headline}, ${when}` };
}

const xe = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
export function cardSvg(p: ReturnType<typeof proofOf>, host: string) {
  const good = p.better, col = good ? "#3DDC97" : "#F5A524";
  const date = p.ts ? new Date(p.ts * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<rect width="1200" height="630" fill="#0A0D13"/><rect x="40" y="40" width="1120" height="550" rx="28" fill="#11161F" stroke="#3A4558" stroke-width="2"/>
<g transform="translate(88,88)"><rect x="1" y="1" width="48" height="48" rx="13" fill="#18202C" stroke="#3A4558" stroke-width="2"/><path d="M10 30h32" stroke="#E9EDF3" stroke-width="3" stroke-linecap="round"/><path d="M26 11l6 16h-12z" fill="#4C8DFF"/><circle cx="26" cy="30" r="3.6" fill="#E9EDF3"/></g>
<text x="152" y="124" font-family="Inter" font-weight="600" font-size="34" fill="#E9EDF3">NAVigator</text>
<circle cx="${1112 - 14 - (p.phase === "open" ? 205 : p.phase === "closed" ? 200 : 168)}" cy="115" r="8" fill="${p.phase === "open" ? "#3DDC97" : "#F5A524"}"/>
<text x="1112" y="124" text-anchor="end" font-family="Inter" font-size="26" fill="${p.phase === "open" ? "#A3ADBF" : "#F5A524"}">${xe(p.phase === "open" ? "US market open" : p.phase === "closed" ? "Markets closed" : "US off-hours")}</text>
<text x="88" y="268" font-family="Inter" font-weight="600" font-size="64" fill="#E9EDF3">${xe(p.headline)}</text>
<text x="88" y="332" font-family="Inter" font-size="30" fill="${col}">${xe(p.bpsVsFair == null ? "" : (good ? "Better than fair value" : "Worse than fair value") + ` · ${p.when}`)}</text>
<text x="88" y="420" font-family="Inter" font-size="28" fill="#A3ADBF">Fill $${p.px.toFixed(4)}  ·  fair $${p.fair == null ? "–" : p.fair.toFixed(4)}  ·  $${p.usd.toFixed(2)} USDC</text>
<text x="88" y="466" font-family="Inter" font-size="24" fill="#7C879A">Fair = Hyperliquid HIP-3 × share multiplier at that block · ${xe(date)}</text>
<text x="88" y="508" font-family="Inter" font-size="24" fill="#7C879A">Verified onchain · Base Builder Code · tx ${xe(p.tx.slice(0, 10))}…${xe(p.tx.slice(-6))}</text>
<text x="1112" y="556" text-anchor="end" font-family="Inter" font-weight="600" font-size="26" fill="#4C8DFF">${xe(host)}/proof</text>
</svg>`;
}

let ready: Promise<any> | null = null; let fonts: Uint8Array[] = [];
async function resvg() {
  if (!ready) ready = (async () => {
    const req = createRequire(import.meta.url);
    const mod: any = await import("@resvg/resvg-wasm");
    await mod.initWasm(fs.readFileSync(req.resolve("@resvg/resvg-wasm/index_bg.wasm")));
    const dir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../assets/fonts");
    fonts = ["Inter-Regular.ttf", "Inter-SemiBold.ttf"].map((f) => new Uint8Array(fs.readFileSync(path.join(dir, f))));
    return mod;
  })();
  return ready;
}
const cache = new Map<string, Buffer>();
export async function cardPng(svg: string, key: string) {
  const c = cache.get(key); if (c) return c;
  const mod = await resvg();
  const png = Buffer.from(new mod.Resvg(svg, { font: { fontBuffers: fonts, defaultFontFamily: "Inter", loadSystemFonts: false }, fitTo: { mode: "width", value: 1200 } }).render().asPng());
  cache.set(key, png); if (cache.size > 300) cache.clear();
  return png;
}
