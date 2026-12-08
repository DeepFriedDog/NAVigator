/**
 * Coverage counts quoted in tool descriptions, OpenAPI, the x402 manifest, llms.txt and Bazaar metadata.
 * Must equal config/config.json (names = with an Aerodrome pool, fairOnly = fair value only); scripts/test-features.ts checks it.
 * Selection (2026-12-08, scripts/verify-coverage.ts): every Coinbase tokenized stock on Base with a listed trade.xyz HIP-3 perp,
 * matching onchain symbol and decimals, price within 1% of an independent quote (and of the Chainlink NAV feed where Coinbase lists one),
 * not paused, perp median spread <= 30 bps and 24h volume >= $50k or open interest >= $150k.
 */
export const COVERAGE = { total: 55, withPool: 32 } as const;
export const COVERAGE_TEXT = `${COVERAGE.total} Coinbase tokenized stocks on Base (${COVERAGE.withPool} with an Aerodrome pool; the rest fair value only)`;
export const SYMBOL_FORMS = "token symbol (NVDAc), plain ticker (NVDA) or token contract address";
