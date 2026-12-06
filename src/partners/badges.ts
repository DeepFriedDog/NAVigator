/**
 * Partner badges shown next to each quote, from the partners' PUBLIC, FREE, key-less endpoints only:
 *  - Proof of Stock (proofofstock.com/docs/reference/http-api.md): GET /verify?chain=base&address=  -> issuer-listed / look-alike check.
 *    Free limit 60 units/min per IP; we cache each token for 1 h and refresh one token every 5 s (<= 12/min).
 *  - keldrin (usekeldrin.co/llms.txt, free, no key; every call sends the x-keldrin-client: navigator tag keldrin asked for):
 *      GET /v1/assets/{token}/check  (identity, issuance, NAV feed + freshness, session, DEX gap checks; the failing/review ones are named)
 *      GET /v1/events                (upcoming + overdue dividends / multiplier changes, each with its SEC filing)
 *      GET /v1/overview              (verified Chainlink NAV with round id, freshness verdict and NAV/DEX gap, one call for all verified stocks)
 *    Attribution follows keldrin's rules (docs/integrations/NAVIGATOR.md in danbuildss/Keldrin): only the NAV (feed + rounds) and the
 *    corporate-action records are "verified by keldrin"; never Hyperliquid prices or NAVigator's fair value.
 * Every badge says where it came from; if a partner is down or slow the badge reads "unavailable" and nothing else changes.
 */
import path from "node:path";
import { readJson, writeJsonAtomic } from "../util.js";
import type { CorporateHint } from "../api/fair.js";

const POS = "https://proofofstock.com";
const KEL = "https://usekeldrin.co";
const UA = { "User-Agent": "NAVigator/0.2 (+https://github.com/DeepFriedDog/NAVigator)" };
const KEL_HEADERS = { ...UA, "x-keldrin-client": "navigator" };
/** Wording keldrin allows next to the values it verified (keldrin NAVIGATOR.md, "Attribution rules"). */
export const KEL_ATTRIBUTION = {
  nav: "Official NAV: Chainlink, feed and rounds independently verified by keldrin",
  corporateActions: "Corporate actions and multiplier changes: verified by keldrin (onchain + SEC filing)",
};
const CHECK_NAMES: Record<string, string> = { identity: "identity", issuance: "issuance", nav_feed: "NAV feed", nav_freshness: "NAV freshness", market_session: "market session", dex_price: "DEX price", nav_dex_gap: "NAV/DEX gap", liquidity: "liquidity", corporate_action: "corporate action", multiplier: "multiplier" };

export interface PosBadge { listed: boolean | null; impostor: any; symbol: string | null; registryAgeSec: number | null; passport: string | null; checkedAt: string }
export interface KelBadge { status: string | null; pass: number; fail: number; review: number; unknown: number; reasons: { check: string; result: string }[]; checkedAt: string; url: string }
/** Verified Chainlink NAV as keldrin read it (round id = re-readable onchain with getRoundData on the feed). */
export interface KelNav { roundId: string; nav: number | null; updatedAt: string | null; ageSecAtRead: number | null; readAt: string | null; staleness: string | null; extended: string | null; dexPremiumPct: number | null; gapReflectsMarketClosure: boolean | null }
export interface KelEvent { token: string; ticker: string; type: string; status: string; perShare: number | null; recordDate: string | null; payableDate: string | null; expectedAdjustmentDate: string | null; secUrl: string | null; quoted: string | null; description: string | null; adjustedAt?: string | null }
interface Cache { pos: Record<string, PosBadge>; kel: Record<string, KelBadge>; events: KelEvent[]; eventsAt: string | null; navs?: Record<string, KelNav>; navsAt?: string | null; marketSession?: string | null; errors: Record<string, string> }

async function getJson(url: string, ms = 15_000, headers: Record<string, string> = UA) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json() as Promise<any>;
}

export class PartnerBadges {
  file: string; c: Cache; i = 0; timer: NodeJS.Timeout | null = null;
  constructor(dir: string, private tokens: () => { symbol: string; token: string }[], private ttlMs = 3600_000, private eventsTtlMs = 1800_000, private navsTtlMs = 300_000) {
    this.file = path.join(dir, "partners", "badges.json");
    this.c = readJson<Cache>(this.file, { pos: {}, kel: {}, events: [], eventsAt: null, navs: {}, navsAt: null, errors: {} });
  }
  start(everyMs = 5000) { const tick = async () => { await this.step().catch(() => {}); this.timer = setTimeout(tick, everyMs); }; tick(); }
  /** Refresh the stalest thing: the events list, else one token (round-robin, only when older than ttl). */
  async step() {
    const now = Date.now();
    if (!this.c.eventsAt || now - Date.parse(this.c.eventsAt) > this.eventsTtlMs) { await this.events(); return this.save(); }
    if (!this.c.navsAt || now - Date.parse(this.c.navsAt) > this.navsTtlMs) { await this.navs(); return this.save(); }
    const list = this.tokens(); if (!list.length) return;
    for (let k = 0; k < list.length; k++) {
      const t = list[(this.i++) % list.length]; const key = t.token.toLowerCase();
      const p = this.c.pos[key], q = this.c.kel[key];
      if (!p || now - Date.parse(p.checkedAt) > this.ttlMs) { await this.pos(t.token); return this.save(); }
      if (!q || now - Date.parse(q.checkedAt) > this.ttlMs) { await this.kel(t.token); return this.save(); }
    }
  }
  private save() { writeJsonAtomic(this.file, this.c); }
  async pos(token: string) {
    try {
      const d = await getJson(`${POS}/verify?chain=base&address=${token}`);
      this.c.pos[token.toLowerCase()] = { listed: typeof d.listed === "boolean" ? d.listed : null, impostor: d.impostor ?? null, symbol: d.symbol ?? null, registryAgeSec: d.registry_age_s ?? null, passport: d.passport ?? null, checkedAt: new Date().toISOString() };
      delete this.c.errors["pos:" + token.toLowerCase()];
    } catch (e: any) { this.c.errors["pos:" + token.toLowerCase()] = String(e?.message ?? e).slice(0, 80); }
  }
  async kel(token: string) {
    try {
      const d = (await getJson(`${KEL}/v1/assets/${token}/check`, 15_000, KEL_HEADERS))?.data ?? {};
      const k = d.counts ?? {};
      this.c.kel[token.toLowerCase()] = { status: d.status ?? null, pass: k.pass ?? 0, fail: k.fail ?? 0, review: k.review ?? 0, unknown: k.unknown ?? 0, reasons: (Array.isArray(d.checks) ? d.checks : []).filter((c: any) => c?.result === "review" || c?.result === "fail" || c?.result === "unknown").map((c: any) => ({ check: String(c.id ?? c.check ?? ""), result: String(c.result) })), checkedAt: new Date().toISOString(), url: `${KEL}/v1/assets/${token}/check` };
      delete this.c.errors["kel:" + token.toLowerCase()];
    } catch (e: any) { this.c.errors["kel:" + token.toLowerCase()] = String(e?.message ?? e).slice(0, 80); }
  }
  async events() {
    try {
      const d = (await getJson(`${KEL}/v1/events`, 15_000, KEL_HEADERS))?.data ?? [];
      // upcoming (predicted) and overdue (late and not applied yet); applied records are history, not a warning
      this.c.events = d.filter((e: any) => e.status === "predicted" || (e.status === "late" && !e.adjusted_at)).map((e: any) => ({ token: String(e.contract_address ?? "").toLowerCase(), ticker: e.ticker, type: e.event_type, status: e.status, perShare: e.per_share != null ? Number(e.per_share) : null, recordDate: e.record_date ?? null, payableDate: e.payable_date ?? null, expectedAdjustmentDate: e.expected_adjustment_date ?? null, secUrl: e.sec_filing_url ?? null, quoted: e.quoted_text ? String(e.quoted_text).slice(0, 300) : null, description: e.status_description ?? null, adjustedAt: e.adjusted_at ?? null }));
      this.c.eventsAt = new Date().toISOString(); delete this.c.errors.events;
    } catch (e: any) { this.c.errors.events = String(e?.message ?? e).slice(0, 80); this.c.eventsAt = new Date(Date.now() - this.eventsTtlMs + 300_000).toISOString(); }
  }
  /** Verified Chainlink NAV for every stock keldrin has a verified feed for: one cached call (/v1/overview), not one per token. */
  async navs() {
    try {
      const ov = (await getJson(`${KEL}/v1/overview`, 20_000, KEL_HEADERS))?.data ?? {};
      const rows = ov.stocks ?? [];
      const out: Record<string, KelNav> = {};
      for (const r of rows) {
        const n = r?.nav; if (!n?.round_id || !r.token) continue;
        out[String(r.token).toLowerCase()] = { roundId: String(n.round_id), nav: n.nav != null ? Number(n.nav) : null, updatedAt: n.updated_at ?? null, ageSecAtRead: n.age_s ?? null, readAt: n.read_at ?? null,
          staleness: r.staleness?.state ?? null, extended: r.staleness?.extended?.state ?? null, dexPremiumPct: r.dex?.nav_premium_pct != null ? Number(r.dex.nav_premium_pct) : null, gapReflectsMarketClosure: r.dex?.gap_reflects_market_closure ?? null };
      }
      this.c.navs = out; this.c.navsAt = new Date().toISOString(); this.c.marketSession = ov.market?.session ?? this.c.marketSession ?? null; delete this.c.errors.navs;
    } catch (e: any) { this.c.errors.navs = String(e?.message ?? e).slice(0, 80); this.c.navsAt = new Date(Date.now() - this.navsTtlMs + 60_000).toISOString(); }
  }
  /** true = keldrin says the official NAV is held because the market is closed; false = do not loosen the unit check; null = unknown (caller may use the calendar). */
  navHeld(token: string): boolean | null {
    const k = this.c.navs?.[token.toLowerCase()];
    if (k?.staleness === "expected_closed") return true;
    if (k?.staleness === "fresh" || k?.staleness === "unexpectedly_stale") return false;
    const ses = this.c.marketSession;
    if (ses === "weekend" || ses === "holiday") return true;
    if (ses === "regular") return false;
    return null;
  }
  /** Next corporate action for a token within `days`, with its estimated effect on fair value. */
  corporate(token: string, price: number | null, days = 45, now = new Date()): CorporateHint | null {
    const t = token.toLowerCase(); const today = now.toISOString().slice(0, 10);
    const horizon = new Date(now.getTime() + days * 86400_000).toISOString().slice(0, 10);
    const e = this.c.events.filter((x) => x.token === t && (x.status === "late" || (x.expectedAdjustmentDate ?? x.payableDate ?? "9999") >= today) && (x.recordDate ?? x.expectedAdjustmentDate ?? "9999") <= horizon)
      .sort((a, b) => String(a.recordDate ?? a.expectedAdjustmentDate).localeCompare(String(b.recordDate ?? b.expectedAdjustmentDate)))[0];
    if (!e) return null;
    // US ex-dividend date = record date (T+1 settlement). From then until the issuer raises the multiplier, the perp trades ex-dividend
    // while the token is still owed it: HIP-3 fair understates the token by about perShare / price.
    const pendingNow = e.type === "dividend" && !!e.recordDate && today >= e.recordDate;
    return { type: e.type, perShare: e.perShare, recordDate: e.recordDate, expectedAdjustmentDate: e.expectedAdjustmentDate ?? e.payableDate, status: e.status, source: "keldrin", url: e.secUrl, pendingBps: e.perShare && price ? Math.round((e.perShare / price) * 1e5) / 10 : null, pendingNow };
  }
  badges(token: string, price: number | null) {
    const t = token.toLowerCase(); const p = this.c.pos[t]; const k = this.c.kel[t];
    return {
      proofOfStock: p ? { ...p, label: p.listed ? "Issuer-listed" : p.listed === false ? "Not on issuer list" : "Can't verify", via: "via Proof of Stock", link: p.passport ?? `${POS}/verify?chain=base&address=${token}` } : { listed: null, label: "unavailable", via: "via Proof of Stock", link: `${POS}/verify?chain=base&address=${token}`, error: this.c.errors["pos:" + t] ?? "not checked yet" },
      keldrin: k ? { ...k, label: k.status === "all_checks_passed" ? `${k.pass} checks passed` : k.status ? k.status.replace(/_/g, " ") + (k.reasons?.length ? ` (${k.reasons.filter((r) => r.result !== "unknown").map((r) => CHECK_NAMES[r.check] ?? r.check).join(", ")})`.replace(" ()", "") : "") : "unknown", via: "via keldrin", link: k.url,
        nav: this.c.navs?.[t] ? { ...this.c.navs[t], attribution: KEL_ATTRIBUTION.nav, via: "via keldrin", link: `${KEL}/v1/assets/${token}/market-context` } : null, corporateActionsAttribution: KEL_ATTRIBUTION.corporateActions } : { status: null, label: "unavailable", via: "via keldrin", link: `${KEL}/v1/assets/${token}/check`, nav: null, error: this.c.errors["kel:" + t] ?? "not checked yet" },
      corporateAction: this.corporate(token, price),
    };
  }
}
