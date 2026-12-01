/**
 * x402 v2 (https://github.com/x402-foundation/x402, specs/x402-specification-v2.md + transports-v2/http.md),
 * "exact" scheme, USDC (EIP-3009) on Base, implemented directly from the spec with no SDK dependency:
 *   402 + base64 PAYMENT-REQUIRED header  ->  client retries with base64 PAYMENT-SIGNATURE  ->  facilitator POST /verify
 *   -> resource runs -> facilitator POST /settle -> 200 + base64 PAYMENT-RESPONSE header.
 * The server never holds a key: the payer signs an EIP-3009 authorization to `payTo`, and the facilitator submits it.
 *
 * Config (env, all optional):
 *   X402_PAY_TO           treasury address that receives USDC. UNSET => payments off ("coming soon"): free, rate-limited tier only.
 *   X402_NETWORK          CAIP-2 network, default eip155:8453 (Base). Use eip155:84532 (Base Sepolia) for tests.
 *   X402_PRICE_ATOMIC     price per call in USDC atomic units (6 dp), default 1000 = $0.001.
 *   CDP_API_KEY_ID + CDP_API_KEY_SECRET  Coinbase CDP API key => the official CDP facilitator
 *                         (https://api.cdp.coinbase.com/platform/v2/x402, Base mainnet), with a fresh 120 s JWT per request (cdp-auth.ts).
 *   X402_FACILITATOR_URL  override; default is CDP when a CDP key is set, else https://x402.org/facilitator (testnet only).
 *   X402_FACILITATOR_HEADERS  JSON object of extra static headers for another facilitator. Never logged.
 *   X402_FREE_PER_MIN     free calls per IP per minute before payment is asked (default 10 when paid, 30 when payments are off).
 */
export const USDC: Record<string, { asset: `0x${string}`; name: string; version: string }> = {
  "eip155:8453": { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", name: "USD Coin", version: "2" },
  "eip155:84532": { asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", name: "USDC", version: "2" },
};
import { cdpJwt, cdpKey, type CdpKey } from "./cdp-auth.js";
export const CDP_FACILITATOR = "https://api.cdp.coinbase.com/platform/v2/x402";
export interface X402Cfg { payTo: `0x${string}` | null; pending?: string; network: string; amount: string; facilitator: string; headers: Record<string, string>; cdp: CdpKey | null; freePerMin: number; maxTimeoutSeconds: number }

export function x402Config(env: Record<string, string | undefined> = process.env): X402Cfg {
  const p = (env.X402_PAY_TO ?? "").trim();
  const payTo = /^0x[0-9a-fA-F]{40}$/.test(p) ? (p as `0x${string}`) : null;
  const network = USDC[env.X402_NETWORK ?? ""] ? env.X402_NETWORK! : "eip155:8453";
  let headers: Record<string, string> = {};
  try { headers = env.X402_FACILITATOR_HEADERS ? JSON.parse(env.X402_FACILITATOR_HEADERS) : {}; } catch { headers = {}; }
  const amount = /^\d+$/.test(env.X402_PRICE_ATOMIC ?? "") ? env.X402_PRICE_ATOMIC! : "1000";
  const cdp = cdpKey(env.CDP_API_KEY_ID?.trim(), env.CDP_API_KEY_SECRET);
  const facilitator = (env.X402_FACILITATOR_URL || (cdp ? CDP_FACILITATOR : "https://x402.org/facilitator")).replace(/\/$/, "");
  // safety: the default x402.org facilitator is testnet-only, so on Base mainnet payments stay off until a CDP key
  // (or an explicit facilitator URL) is configured, instead of advertising a 402 nobody could settle
  if (payTo && network === "eip155:8453" && !cdp && !env.X402_FACILITATOR_URL) {
    const pending = env.CDP_API_KEY_ID || env.CDP_API_KEY_SECRET ? "CDP API key is incomplete or not in a supported format" : "waiting for facilitator credentials (CDP API key)";
    return { payTo: null, pending, network, amount, facilitator, headers, cdp, freePerMin: Number(env.X402_FREE_PER_MIN || 30), maxTimeoutSeconds: 60 };
  }
  return { payTo, network, amount, facilitator, headers, cdp, freePerMin: Number(env.X402_FREE_PER_MIN || (payTo ? 10 : 30)), maxTimeoutSeconds: 60 };
}

export function requirements(c: X402Cfg) {
  if (!c.payTo) return null;
  const u = USDC[c.network];
  return { scheme: "exact", network: c.network, amount: c.amount, asset: u.asset, payTo: c.payTo, maxTimeoutSeconds: c.maxTimeoutSeconds, extra: { name: u.name, version: u.version } };
}
export function paymentRequired(c: X402Cfg, resourceUrl: string, error: string, description = "NAVigator fair value for a Coinbase tokenized stock on Base") {
  return { x402Version: 2, error, resource: { url: resourceUrl, description, mimeType: "application/json", serviceName: "NAVigator", tags: ["stocks", "fair-value", "base"] }, accepts: [requirements(c)!], extensions: {} };
}
export const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
export const unb64 = <T = any>(s: string): T => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

/** Public description of the payment state for docs / response bodies. */
export function paymentInfo(c: X402Cfg) {
  if (!c.payTo) return { status: "coming soon", x402: false, freeTier: `${c.freePerMin} calls per minute per IP`, note: c.pending ? `Pay-per-call over x402 (USDC on Base): treasury is set, ${c.pending}.` : "Pay-per-call over x402 (USDC on Base) switches on once the treasury address is configured." };
  return { status: "live", x402: true, version: 2, scheme: "exact", network: c.network, asset: USDC[c.network].asset, priceAtomic: c.amount, priceUsd: Number(c.amount) / 1e6, payTo: c.payTo, paidEndpoints: ["/api/x402/fair", "/api/x402/fair/{symbol}"], freePerMin: c.freePerMin, freeTier: `/api/fair: ${c.freePerMin} calls per minute per IP, then 402` };
}

function sameReq(a: any, r: any) {
  return a && a.scheme === r.scheme && a.network === r.network && String(a.amount) === r.amount && String(a.asset).toLowerCase() === r.asset.toLowerCase() && String(a.payTo).toLowerCase() === r.payTo.toLowerCase();
}

/** Headers for one facilitator call: static headers, plus a fresh CDP JWT when the facilitator is CDP. */
export function facilitatorHeaders(c: X402Cfg, method: string, url: string): Record<string, string> {
  const h = { ...c.headers };
  if (c.cdp && url.startsWith("https://api.cdp.coinbase.com/")) h.Authorization = `Bearer ${cdpJwt(c.cdp, method, url)}`;
  return h;
}
export interface FacilitatorStatus { ok: boolean; status: number | null; supportsNetwork: boolean; auth: "cdp-jwt" | "headers" | "none"; checkedAt: string; error?: string }
/** GET {facilitator}/supported (authenticated) and confirm it lists x402 v2 "exact" on our network. */
export async function checkFacilitator(c: X402Cfg, f: typeof fetch = fetch): Promise<FacilitatorStatus> {
  const url = `${c.facilitator}/supported`;
  const auth = c.cdp && url.startsWith("https://api.cdp.coinbase.com/") ? "cdp-jwt" : Object.keys(c.headers).length ? "headers" : "none";
  try {
    const r = await f(url, { headers: facilitatorHeaders(c, "GET", url), signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json().catch(() => ({}));
    const supportsNetwork = Array.isArray(j?.kinds) && j.kinds.some((k: any) => k.x402Version === 2 && k.scheme === "exact" && k.network === c.network);
    return { ok: r.ok && supportsNetwork, status: r.status, supportsNetwork, auth, checkedAt: new Date().toISOString(), ...(r.ok ? {} : { error: `HTTP ${r.status}` }) };
  } catch (e: any) { return { ok: false, status: null, supportsNetwork: false, auth, checkedAt: new Date().toISOString(), error: String(e?.message ?? e).slice(0, 80) }; }
}

type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
async function facil(c: X402Cfg, path: "verify" | "settle", paymentPayload: any, paymentRequirements: any, f: FetchLike) {
  const url = `${c.facilitator}/${path}`;
  const r = await f(url, { method: "POST", headers: { "Content-Type": "application/json", ...facilitatorHeaders(c, "POST", url) }, body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements }), signal: AbortSignal.timeout(20_000) });
  const j = await r.json().catch(() => ({}));
  return j;
}

export type GateResult =
  | { kind: "free" }
  | { kind: "paid"; settle: () => Promise<{ ok: boolean; header?: string; error?: string; response: any }> }
  | { kind: "deny"; status: number; headers: Record<string, string>; body: any };

/**
 * Decide one request. `overFree` = the caller already used its free quota this minute.
 * A request that carries PAYMENT-SIGNATURE is always processed as a payment.
 */
export async function gate(c: X402Cfg, headers: Record<string, string | string[] | undefined>, resourceUrl: string, overFree: boolean, f: FetchLike = fetch as any): Promise<GateResult> {
  const sig = headers["payment-signature"];
  const sigStr = Array.isArray(sig) ? sig[0] : sig;
  if (!c.payTo) {
    if (overFree) return { kind: "deny", status: 429, headers: { "Retry-After": "60" }, body: { error: "free tier: rate limited, try again in a minute", payments: paymentInfo(c) } };
    return { kind: "free" };
  }
  const req = requirements(c)!;
  if (!sigStr) {
    if (!overFree) return { kind: "free" };
    const pr = paymentRequired(c, resourceUrl, "PAYMENT-SIGNATURE header is required");
    return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr };
  }
  let payload: any;
  try { payload = unb64(sigStr); } catch { const pr = paymentRequired(c, resourceUrl, "PAYMENT-SIGNATURE is not base64 JSON"); return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr }; }
  if (payload?.x402Version !== 2 || !sameReq(payload.accepted, req)) {
    const pr = paymentRequired(c, resourceUrl, "payment does not match the advertised requirements (x402Version 2, scheme, network, amount, asset, payTo)");
    return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr };
  }
  let v: any;
  try { v = await facil(c, "verify", payload, req, f); } catch (e: any) { return { kind: "deny", status: 502, headers: {}, body: { error: "payment facilitator unreachable", detail: String(e?.message ?? e).slice(0, 120) } }; }
  if (!v?.isValid) {
    const pr = paymentRequired(c, resourceUrl, `payment invalid: ${v?.invalidReason ?? "unknown"}${v?.invalidMessage ? ` (${String(v.invalidMessage).slice(0, 160)})` : ""}`);
    return { kind: "deny", status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) }, body: pr };
  }
  return {
    kind: "paid",
    settle: async () => {
      let s: any;
      try { s = await facil(c, "settle", payload, req, f); } catch (e: any) { return { ok: false, error: "facilitator unreachable at settle", response: null }; }
      return s?.success ? { ok: true, header: b64(s), response: s } : { ok: false, error: s?.errorReason ?? "settlement failed", response: s };
    },
  };
}
