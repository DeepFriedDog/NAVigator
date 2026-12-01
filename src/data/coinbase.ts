import { fetchJson } from "../util.js";

export interface TokenizedStock {
  contract_address: `0x${string}`;
  symbol: string;
  name: string;
  decimals: number;
  multiplier: number;
  total_supply?: number;
  nav_price?: number;
  nav_price_updated_at?: string;
  paused_features?: string[];
  isin?: string;
}

/** GET /v1/tokenized-stocks, all pages (public, no key). */
export async function listTokenizedStocks(api: string): Promise<TokenizedStock[]> {
  const out: TokenizedStock[] = [];
  let token: string | undefined;
  for (let i = 0; i < 20; i++) {
    const url = `${api}?page_size=500${token ? `&page_token=${encodeURIComponent(token)}` : ""}`;
    const d = await fetchJson<{ tokens: any[]; next_page_token?: string }>(url);
    for (const t of d.tokens ?? []) {
      out.push({
        ...t,
        multiplier: Number(t.multiplier ?? 1),
        nav_price: t.nav_price !== undefined ? Number(t.nav_price) : undefined,
        total_supply: t.total_supply !== undefined ? Number(t.total_supply) : undefined,
        description: undefined,
      } as TokenizedStock);
    }
    token = d.next_page_token;
    if (!token) break;
  }
  return out;
}

/** GET /v1/tokenized-stocks/nav-feeds -> token address (lowercase) -> Chainlink feed proxy. */
export async function listNavFeeds(api: string): Promise<Record<string, `0x${string}`>> {
  const d = await fetchJson<{ nav_feeds: { contract_address: string; nav_feed_address: `0x${string}` }[] }>(`${api}/nav-feeds`);
  const m: Record<string, `0x${string}`> = {};
  for (const f of d.nav_feeds ?? []) m[f.contract_address.toLowerCase()] = f.nav_feed_address;
  return m;
}
