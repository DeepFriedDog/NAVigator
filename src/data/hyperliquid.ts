/**
 * Public Hyperliquid info client for the HIP-3 "xyz" builder dex (trade.xyz equities).
 * Adapted from scalp_short/src/arbitrage/hyperliquid.ts + scripts/arb-funding/hip3-spread-monitor.ts (fetch instead of axios).
 * UNIT NOTE: HIP-3 perps quote ONE underlying share. A Coinbase token = `multiplier` shares
 * (e.g. SNDKc multiplier = 8 -> token ~ 8x the xyz:SNDK perp price). Always convert with the multiplier.
 */
import { fetchJson } from "../util.js";

export interface HlCtx {
  coin: string; szDecimals: number; funding: number; fundingAnnPct: number; openInterest: number;
  oraclePx: number; markPx: number; midPx: number; dayNtlVlm: number; impactBid?: number; impactAsk?: number;
}
export interface HlBook { bid: number; ask: number; spreadBps: number }

export class HyperliquidClient {
  constructor(private infoUrl: string, private dex: string) {}
  private post<T = any>(body: Record<string, unknown>) {
    return fetchJson<T>(this.infoUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }

  async assetCtxs(): Promise<Record<string, HlCtx>> {
    const [meta, ctxs] = await this.post<[any, any[]]>({ type: "metaAndAssetCtxs", dex: this.dex });
    const out: Record<string, HlCtx> = {};
    (meta?.universe ?? []).forEach((u: any, i: number) => {
      const c = ctxs?.[i] ?? {};
      const funding = Number(c.funding ?? 0);
      out[u.name] = {
        coin: u.name, szDecimals: Number(u.szDecimals ?? 2), funding, fundingAnnPct: funding * 24 * 365 * 100,
        openInterest: Number(c.openInterest ?? 0), oraclePx: Number(c.oraclePx ?? 0), markPx: Number(c.markPx ?? 0),
        midPx: Number(c.midPx ?? 0), dayNtlVlm: Number(c.dayNtlVlm ?? 0),
        impactBid: c.impactPxs ? Number(c.impactPxs[0]) : undefined, impactAsk: c.impactPxs ? Number(c.impactPxs[1]) : undefined,
      };
    });
    return out;
  }

  async book(coin: string): Promise<HlBook | null> {
    try {
      const d = await this.post<any>({ type: "l2Book", coin });
      const [b, a] = d?.levels ?? [];
      const bid = Number(b?.[0]?.px ?? 0), ask = Number(a?.[0]?.px ?? 0);
      if (!(bid > 0 && ask > bid)) return null;
      return { bid, ask, spreadBps: ((ask - bid) / ((ask + bid) / 2)) * 1e4 };
    } catch { return null; }
  }

  /** 1h candles -> annualized close-to-close vol (HIP-3 trades 24/7). */
  async annualVol(coin: string, hours = 168): Promise<number | null> {
    const end = Date.now();
    const rows = await this.post<any[]>({ type: "candleSnapshot", req: { coin, interval: "1h", startTime: end - hours * 3600e3, endTime: end } });
    const closes = (rows ?? []).map((r) => Number(r.c)).filter((x) => x > 0);
    if (closes.length < 24) return null;
    const rets = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
    const mu = rets.reduce((s, x) => s + x, 0) / rets.length;
    const v = rets.reduce((s, x) => s + (x - mu) ** 2, 0) / (rets.length - 1);
    return Math.sqrt(v * 24 * 365);
  }
}
