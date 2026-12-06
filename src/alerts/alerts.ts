/**
 * Below-fair alerts with no accounts and no personal data.
 *  - A subscription is only { id, symbol, bps } (id = 128-bit random, unguessable). No email, no wallet, no IP is stored.
 *  - Delivery: an Atom feed per subscription (/alerts/<id>.xml) that any feed reader, Telegram/Discord RSS bot, IFTTT or
 *    Zapier can follow, plus a JSON view; the Fair Swap tab can also raise a browser notification while open.
 *  - Events are derived from the persistent pool-vs-fair history (one row per minute per stock): an alert fires when the pool
 *    goes from above the threshold to at least `bps` below fair, and re-arms once it recovers above half the threshold.
 */
import crypto from "node:crypto";
import path from "node:path";
import { readJson, writeJsonAtomic } from "../util.js";
import { swapLink } from "../api/fair.js";

export interface Sub { id: string; symbol: string; bps: number; createdAt: string }
export interface AlertEvent { symbol: string; t: number; gapBps: number; pool: number; fair: number; url: string }
export interface HistLike { rows: Record<string, { t: number; dex: number; fair: number | null }[]> }

export const MIN_BPS = 0, MAX_BPS = 2000, MAX_SUBS = 20_000;

export class AlertStore {
  file: string; subs: Record<string, Sub>;
  constructor(dir: string) { this.file = path.join(dir, "alerts", "subs.json"); this.subs = readJson<Record<string, Sub>>(this.file, {}); }
  create(symbol: string, bps: number, known: string[]): Sub {
    const sym = symbol === "*" ? "*" : known.find((k) => k.toLowerCase() === String(symbol).toLowerCase());
    if (!sym) throw new Error("unknown symbol");
    if (!Number.isFinite(bps) || bps < MIN_BPS || bps > MAX_BPS) throw new Error(`bps must be between ${MIN_BPS} and ${MAX_BPS}`);
    if (Object.keys(this.subs).length >= MAX_SUBS) throw new Error("subscription limit reached; use the public feed /alerts/feed.xml?symbol=…&bps=…");
    const s: Sub = { id: crypto.randomBytes(16).toString("hex"), symbol: sym, bps: Math.round(bps), createdAt: new Date().toISOString() };
    this.subs[s.id] = s; writeJsonAtomic(this.file, this.subs); return s;
  }
  get(id: string) { return /^[0-9a-f]{32}$/.test(id) ? this.subs[id] ?? null : null; }
  remove(id: string) { if (!this.get(id)) return false; delete this.subs[id]; writeJsonAtomic(this.file, this.subs); return true; }
  count() { return Object.keys(this.subs).length; }
}

/** Edge-triggered crossings below -bps in the history (newest first). */
export function events(h: HistLike, symbol: string, bps: number, origin: string, sinceMs = Date.now() - 7 * 86400_000, max = 50): AlertEvent[] {
  const syms = symbol === "*" ? Object.keys(h.rows) : [symbol];
  const out: AlertEvent[] = [];
  for (const s of syms) {
    let armed = true; let lastT = 0;
    for (const r of h.rows[s] ?? []) {
      if (r.t < sinceMs - 3600_000 || !r.fair) continue;
      const gap = ((r.dex - r.fair) / r.fair) * 1e4;
      if (r.t - lastT > 30 * 60_000) armed = true; // data gap: re-arm
      lastT = r.t;
      if (armed && gap <= -bps) { if (r.t >= sinceMs) out.push({ symbol: s, t: r.t, gapBps: Math.round(gap * 10) / 10, pool: r.dex, fair: r.fair, url: `${origin}/swap?symbol=${encodeURIComponent(s)}&from=alert&at=${r.t}&gap=${Math.round(gap * 10) / 10}&side=buy` }); armed = false; }
      else if (!armed && gap > -bps / 2) armed = true;
    }
  }
  return out.sort((a, b) => b.t - a.t).slice(0, max);
}

const x = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));
export function atom(feedUrl: string, title: string, ev: AlertEvent[], origin: string) {
  const updated = new Date(ev[0]?.t ?? Date.now()).toISOString();
  const entries = ev.map((e) => {
    const t = `${e.symbol} pool ${Math.abs(e.gapBps).toFixed(1)} bps below fair`;
    const body = `${e.symbol} traded at $${e.pool.toFixed(4)} on Aerodrome vs fair value $${e.fair.toFixed(4)} (Hyperliquid HIP-3 x share multiplier) at ${new Date(e.t).toISOString()}. One-click Fair Swap: ${e.url}. Prices move; check the live quote before you sign. Not investment advice.`;
    return `<entry><id>urn:navigator:alert:${e.symbol}:${e.t}</id><title>${x(t)}</title><updated>${new Date(e.t).toISOString()}</updated><link rel="alternate" href="${x(e.url)}"/><summary>${x(body)}</summary></entry>`;
  }).join("");
  return `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><id>${x(feedUrl)}</id><title>${x(title)}</title><subtitle>Below-fair alerts from NAVigator Fair Swap</subtitle><updated>${updated}</updated><link rel="self" href="${x(feedUrl)}"/><link rel="alternate" href="${x(origin + "/alerts")}"/><author><name>NAVigator</name></author>${entries}</feed>`;
}

/** Atom feed for net-edge alerts (net > threshold for an $N buy after every cost). */
export function netAtom(feedUrl: string, title: string, ev: { symbol: string; t: number; netBps: number; rawGapBps: number | null; url: string }[], notionalUsd: number) {
  const updated = new Date(ev[0]?.t ?? Date.now()).toISOString();
  const entries = ev.map((e) => {
    const t = `${e.symbol}: net edge +${e.netBps.toFixed(1)} bps for a $${notionalUsd} buy`;
    const body = `${e.symbol} at ${new Date(e.t).toISOString()}: a $${notionalUsd} buy on Aerodrome, hedged on Hyperliquid, nets about +${e.netBps.toFixed(1)} bps after pool fee, price impact, the exit swap, hedge taker fees and spread, and gas (raw mid gap ${e.rawGapBps == null ? "n/a" : e.rawGapBps.toFixed(1) + " bps"}). Fair Swap: ${e.url}. Prices move; check the live quote before you sign. Not investment advice.`;
    return `<entry><id>urn:navigator:net:${e.symbol}:${e.t}</id><title>${x(t)}</title><updated>${new Date(e.t).toISOString()}</updated><link rel="alternate" href="${x(e.url)}"/><summary>${x(body)}</summary></entry>`;
  }).join("");
  return `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><id>${x(feedUrl)}</id><title>${x(title)}</title><subtitle>Net-edge alerts from NAVigator (after all costs of a real fill)</subtitle><updated>${updated}</updated><link rel="self" href="${x(feedUrl)}"/>${entries}</feed>`;
}
