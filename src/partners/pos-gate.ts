/**
 * Proof of Stock look-alike / issuer check for the swap guard (proofofstock.com/docs/reference/http-api.md).
 *  - GET /verify?chain=base&addresses=0x...   issuer list + look-alike check (1 unit of their 60/min per IP limit)
 *  - GET /api/check_before_buy?chain=base&token=0x...&usd=N   allow / deny / unknown for a BUY of that size (10 units)
 * Rules from Proof of Stock: show "unknown" as unknown, never as verified. Anything we cannot read, or cannot read in time,
 * is "unknown". Short timeout, small cache, and a failure here never breaks or delays the guard beyond TIMEOUT_MS.
 * We report only what their API returns; no endorsement is implied.
 */
const BASE = "https://proofofstock.com";
const UA = { "User-Agent": "NAVigator/0.3 (+https://github.com/DeepFriedDog/NAVigator)", Accept: "application/json" };
export const POS_TIMEOUT_MS = 4000;
const VERIFY_TTL_MS = 120_000, VERIFY_FAIL_TTL_MS = 20_000, BUY_TTL_MS = 12_000, BUY_FAIL_TTL_MS = 20_000;
/** At most this many check_before_buy calls per minute from this server (each costs 10 of their 60 units/min). */
export const BUY_CALLS_PER_MIN = 3;

export type PosStatus = "listed" | "not_listed" | "look_alike" | "unknown";
export type PosDecision = "allow" | "deny" | "unknown";
export interface PosIssuer { status: PosStatus; issuer: string | null; symbol: string | null; detail: string | null; coverage: string | null; passport: string | null; checkedAt: string | null; validUntil: string | null }
export interface PosBuy { decision: PosDecision; failed: string[]; unchecked: string[]; summary: string | null; allowBasis: string | null; validUntil: string | null }
export interface PosGate { source: "proofofstock.com"; issuerCheck: PosIssuer; preBuy: PosBuy | null; preBuyNote: string | null }

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const unknownIssuer = (detail: string): PosIssuer => ({ status: "unknown", issuer: null, symbol: null, detail, coverage: null, passport: null, checkedAt: null, validUntil: null });

/** Issuer lists Proof of Stock covers today; "not_listed" only means "not on these lists". */
export const POS_LISTS = "Coinbase, Dinari, Robinhood, Ondo";
export const POS_NOT_COVERED = `Not covered by Proof of Stock's issuer lists (${POS_LISTS})`;
/** Pass through Proof of Stock's coverage note (coverage / coverage_note / coverageNote / note_coverage), as text, if present. */
export function coverageOf(...objs: any[]): string | null {
  for (const o of objs) {
    if (!o || typeof o !== "object") continue;
    for (const k of Object.keys(o)) {
      if (!/^coverage(_?note)?$|^coverageNote$|_coverage$/i.test(k)) continue;
      const v = o[k];
      const t = typeof v === "string" ? v : Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") : v && typeof v === "object" ? (typeof v.note === "string" ? v.note : JSON.stringify(v)) : null;
      if (t && t.trim()) return t.trim().slice(0, 300);
    }
  }
  return null;
}
/** Map a /verify batch answer (one address) to our status. Only an explicit boolean listed counts; anything else is unknown. */
export function mapVerify(d: any, address: string): PosIssuer {
  const r = Array.isArray(d?.results) ? d.results.find((x: any) => String(x?.address ?? "").toLowerCase() === address.toLowerCase()) ?? d.results[0] : d;
  if (!r || typeof r !== "object" || typeof r.listed !== "boolean") return unknownIssuer("the answer did not say whether the token is listed");
  const base = { issuer: r.issuer ?? null, symbol: r.symbol ?? null, coverage: coverageOf(r, d), passport: typeof r.passport === "string" ? r.passport : null, checkedAt: r.checked_at ?? null, validUntil: r.valid_until ?? null };
  if (r.listed === true) return { ...base, status: "listed", detail: `on the ${r.issuer ?? "issuer"} list${r.symbol ? ` as ${r.symbol}` : ""}` };
  if (r.impostor && typeof r.impostor === "object") {
    const kinds = Array.isArray(r.impostor.kinds) ? r.impostor.kinds.join(", ") : null;
    return { ...base, status: "look_alike", detail: `Proof of Stock lists it as a look-alike${r.impostor.imitates_symbol ? ` of ${r.impostor.imitates_symbol}` : ""}${kinds ? ` (${kinds})` : ""}` };
  }
  return { ...base, status: "not_listed", detail: `${POS_NOT_COVERED}; tokens from other issuers land here too` };
}

/** Map a check_before_buy answer. decision must be exactly allow or deny, else unknown. */
export function mapBuy(d: any): PosBuy {
  const decision: PosDecision = d?.decision === "allow" ? "allow" : d?.decision === "deny" ? "deny" : "unknown";
  const names = (v: any) => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : x?.rule)).filter((x) => typeof x === "string") : []);
  const rules: any[] = Array.isArray(d?.rules) ? d.rules : [];
  const failed = names(d?.failed).length ? names(d.failed) : rules.filter((r) => r?.ok === false).map((r) => r.rule);
  const unchecked = names(d?.unchecked).length ? names(d.unchecked) : rules.filter((r) => r?.ok === null && r?.reason !== "turned_off").map((r) => r.rule);
  return { decision, failed, unchecked, summary: typeof d?.summary === "string" ? d.summary.slice(0, 400) : null, allowBasis: d?.allow_basis ?? null, validUntil: d?.valid_until ?? null };
}

type Fetch = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
interface Entry<T> { at: number; ttl: number; v: T }
export class PosClient {
  private verify = new Map<string, Entry<PosIssuer>>(); private buy = new Map<string, Entry<PosBuy>>();
  private inflight = new Map<string, Promise<any>>(); private buyCalls: number[] = [];
  constructor(private f: Fetch = fetch as any, private now: () => number = Date.now, private timeoutMs = POS_TIMEOUT_MS) {}
  private async get(url: string): Promise<any> {
    const r = await this.f(url, { headers: UA, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  private dedupe<T>(key: string, run: () => Promise<T>): Promise<T> {
    const p = this.inflight.get(key); if (p) return p;
    const q = run().finally(() => this.inflight.delete(key)); this.inflight.set(key, q); return q;
  }
  async issuer(token: string): Promise<PosIssuer> {
    if (!isAddr(token)) return unknownIssuer("no token address to check");
    const k = token.toLowerCase(), c = this.verify.get(k);
    if (c && this.now() - c.at < c.ttl) return c.v;
    return this.dedupe("v:" + k, async () => {
      let v: PosIssuer, ttl = VERIFY_TTL_MS;
      try { v = mapVerify(await this.get(`${BASE}/verify?chain=base&addresses=${k}`), k); }
      catch (e: any) { v = unknownIssuer(`Proof of Stock could not be read (${String(e?.message ?? e).slice(0, 40)})`); ttl = VERIFY_FAIL_TTL_MS; }
      if (v.status === "unknown") ttl = VERIFY_FAIL_TTL_MS;
      if (this.verify.size > 200) this.verify.clear();
      this.verify.set(k, { at: this.now(), ttl, v }); return v;
    });
  }
  async preBuy(token: string, usd: number): Promise<{ v: PosBuy | null; note: string | null }> {
    if (!isAddr(token) || !(usd >= 1 && usd <= 1_000_000)) return { v: null, note: "pre-buy check needs a token address and a size of $1 to $1,000,000" };
    const k = `${token.toLowerCase()}|${usd.toFixed(2)}`, c = this.buy.get(k);
    if (c && this.now() - c.at < c.ttl) return { v: c.v, note: null };
    const t = this.now(); this.buyCalls = this.buyCalls.filter((x) => t - x < 60_000);
    if (this.buyCalls.length >= BUY_CALLS_PER_MIN && !this.inflight.has("b:" + k)) return { v: null, note: "pre-buy check skipped: our request budget to Proof of Stock for this minute is used up" };
    if (!this.inflight.has("b:" + k)) this.buyCalls.push(t);
    const v = await this.dedupe("b:" + k, async () => {
      let out: PosBuy, ttl = BUY_TTL_MS;
      try { out = mapBuy(await this.get(`${BASE}/api/check_before_buy?chain=base&token=${token.toLowerCase()}&usd=${usd.toFixed(2)}`)); }
      catch (e: any) { out = { decision: "unknown", failed: [], unchecked: [], summary: `Proof of Stock could not be read (${String(e?.message ?? e).slice(0, 40)})`, allowBasis: null, validUntil: null }; ttl = BUY_FAIL_TTL_MS; }
      if (this.buy.size > 200) this.buy.clear();
      this.buy.set(k, { at: this.now(), ttl, v: out }); return out;
    });
    return { v, note: null };
  }
  /** Fill the issuer cache for many tokens with ONE /verify batch call (<= 50 addresses, ceil(n/10) units). Never throws. */
  async prefetchIssuers(tokens: (string | null | undefined)[]): Promise<void> {
    const now = this.now();
    const need = [...new Set(tokens.filter(isAddr).map((t) => t.toLowerCase()))].filter((k) => { const c = this.verify.get(k); return !c || now - c.at >= c.ttl; }).slice(0, 50);
    if (!need.length) return;
    try {
      const d = await this.get(`${BASE}/verify?chain=base&addresses=${need.join(",")}`);
      for (const k of need) {
        const r = Array.isArray(d?.results) ? d.results.find((x: any) => String(x?.address ?? "").toLowerCase() === k) : null;
        const v = r ? mapVerify({ results: [r] }, k) : unknownIssuer("not in the batch answer");
        this.verify.set(k, { at: this.now(), ttl: v.status === "unknown" ? VERIFY_FAIL_TTL_MS : VERIFY_TTL_MS, v });
      }
    } catch { /* single lookups (or unknown) follow */ }
  }
  /** Both checks in parallel; never throws. The pre-buy check applies to buys only, and only when asked for. */
  async gate(token: string | null | undefined, side: "buy" | "sell", sizeUsd: number, opts: { preBuy?: boolean } = {}): Promise<PosGate> {
    const wantBuy = opts.preBuy !== false;
    const [issuerCheck, buy] = await Promise.all([
      this.issuer(token ?? "").catch(() => unknownIssuer("Proof of Stock could not be read")),
      !wantBuy ? Promise.resolve({ v: null, note: "pre-buy check is per swap: call the single-token guard for it" }) : side === "buy" ? this.preBuy(token ?? "", sizeUsd).catch(() => ({ v: null, note: "pre-buy check unavailable" })) : Promise.resolve({ v: null, note: "pre-buy check from Proof of Stock covers buys only" }),
    ]);
    return { source: "proofofstock.com", issuerCheck, preBuy: buy.v, preBuyNote: buy.note };
  }
}
export const pos = new PosClient();
