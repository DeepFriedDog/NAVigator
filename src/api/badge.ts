/**
 * Embeddable badge (SVG) and card (HTML iframe) for one tokenized stock: executable Aerodrome price at a size vs 24/7 fair value.
 * Inputs are our own derived numbers (gapRow); nothing else is republished. Price-quality info only, not investment advice.
 * Colours use the swap guard's default thresholds (ok <= 50 bps worse than fair, warn <= 150, above that block).
 */
import { GUARD_DEFAULTS } from "./guard.js";

export interface BadgeOpts { side: "buy" | "sell"; usd: number; live: boolean }
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const C = { ok: "#1f9d55", warn: "#c27c0e", block: "#c0392b", grey: "#6b7280", label: "#0A0D13" };
const usdLbl = (u: number) => (u >= 1000 ? `$${+(u / 1000).toFixed(1)}k` : `$${u}`);

export function badgeOpts(get: (k: string) => string | null): BadgeOpts {
  const side = get("side") === "sell" ? "sell" : "buy";
  const u = Number(get("size") ?? get("sizeUsd") ?? 1000);
  return { side, usd: u === 100 ? 100 : 1000, live: true };
}

/** What the badge says: { text, colour, title }. row = gapRow(...) or null. */
export function badgeState(row: any, o: BadgeOpts): { text: string; color: string; title: string } {
  if (!row) return { text: "unknown token", color: C.grey, title: "Not a covered token" };
  if (!o.live) return { text: "data not live", color: C.grey, title: "Fair value is not live right now" };
  if (row.executable == null) return row.fair != null ? { text: `fair $${row.fair.toFixed(2)} · no pool`, color: C.grey, title: "No Aerodrome pool; fair value only" } : { text: "no data", color: C.grey, title: "No fair value" };
  const sz = (row.executable.sizes ?? []).find((s: any) => s.usd === o.usd) ?? (row.executable.sizes ?? [])[0];
  const leg = sz?.[o.side];
  if (!leg || leg.exhausted || leg.vsFairBps == null) return { text: `${usdLbl(o.usd)} ${o.side}: pool too thin`, color: C.block, title: "The pool cannot fill this size" };
  const worse = o.side === "buy" ? leg.vsFairBps : -leg.vsFairBps; // bps worse than fair (negative = better)
  const color = row.thinPool ? C.warn : worse <= GUARD_DEFAULTS.okBps ? C.ok : worse <= GUARD_DEFAULTS.warnBps ? C.warn : C.block;
  const amt = Math.abs(worse) < 0.05 ? "at fair" : `${Math.abs(worse).toFixed(1)} bps ${worse > 0 ? "worse" : "better"} than fair`;
  return { text: `${usdLbl(o.usd)} ${o.side} ${amt}${row.thinPool ? " · thin pool" : ""}`, color, title: `Executable Aerodrome ${o.side} price at ${usdLbl(o.usd)} vs 24/7 fair value. Price-quality info only, not investment advice.` };
}

const w = (s: string) => Math.round(s.length * 6.4 + 14);
export function badgeSvg(symbol: string, row: any, o: BadgeOpts): string {
  const st = badgeState(row, o), left = `NAVigator · ${symbol}`;
  const lw = w(left), rw = w(st.text), W = lw + rw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="20" role="img" aria-label="${esc(left + ": " + st.text)}"><title>${esc(st.title)}</title>`
    + `<clipPath id="r"><rect width="${W}" height="20" rx="3"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="${C.label}"/><rect x="${lw}" width="${rw}" height="20" fill="${st.color}"/></g>`
    + `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="7" y="14">${esc(left)}</text><text x="${lw + 7}" y="14">${esc(st.text)}</text></g></svg>`;
}

export function embedHtml(symbol: string, row: any, o: BadgeOpts, origin: string): string {
  const st = badgeState(row, o);
  const f = (v: any, d = 2) => (typeof v === "number" ? v.toFixed(d) : "–");
  const sz = row?.executable?.sizes?.find((s: any) => s.usd === o.usd);
  const leg = (s: "buy" | "sell") => { const l = sz?.[s]; return l && !l.exhausted ? `$${f(l.avgPx)} (${l.vsFairBps > 0 ? "+" : ""}${f(l.vsFairBps, 1)} bps)` : "–"; };
  const guard = `${origin}/?token=${encodeURIComponent(symbol)}&side=${o.side}&size=${o.usd}#guard`;
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><title>NAVigator · ${esc(symbol)}</title>
<style>body{margin:0;font:13px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;background:#0A0D13;color:#E6EAF2}.c{padding:12px 14px;border:1px solid #232a36;border-radius:10px;max-width:420px}.h{display:flex;justify-content:space-between;align-items:center;gap:8px}.s{font-weight:700;font-size:15px}.v{padding:3px 8px;border-radius:999px;color:#fff;font-size:12px;background:${st.color}}table{width:100%;border-collapse:collapse;margin:8px 0}td{padding:3px 0;color:#9aa4b2}td+td{text-align:right;color:#E6EAF2;font-family:ui-monospace,Menlo,monospace}a{color:#7fb2ff}.n{color:#6b7280;font-size:11px}</style></head>
<body><div class="c"><div class="h"><span class="s">${esc(symbol)}</span><span class="v">${esc(st.text)}</span></div>
<table><tr><td>24/7 fair value</td><td>$${f(row?.fair)}</td></tr><tr><td>Aerodrome pool price</td><td>$${f(row?.poolPrice)}</td></tr><tr><td>${usdLbl(o.usd)} buy vs fair</td><td>${leg("buy")}</td></tr><tr><td>${usdLbl(o.usd)} sell vs fair</td><td>${leg("sell")}</td></tr></table>
<a href="${esc(guard)}" target="_blank" rel="noopener">Run the full swap guard on NAVigator</a><div class="n">Executable price vs fair value, refreshed every minute. Price-quality info only, not investment advice. Not available to US persons.</div></div></body></html>`;
}
