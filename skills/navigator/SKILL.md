---
name: navigator
description: Check whether a Coinbase tokenized stock on Base (NVDAc, GOOGLc, AAPLc, TSLAc and 26 more) is cheap or expensive right now versus its 24/7 fair value (Hyperliquid HIP-3 perp x Coinbase share multiplier), get the full fair-value record with sources, and get a one-click NAVigator Fair Swap link on Aerodrome. Use before buying or selling a tokenized stock, when the user asks "is NVDAc cheap now?", "which stock token trades below fair?", or wants a fair price outside US market hours. Read-only, no API key.
metadata:
  {
    "clawdbot":
      {
        "emoji": "🧭",
        "homepage": "https://navigator-stocks.up.railway.app/agents",
        "requires": { "bins": ["curl"] },
      },
  }
---

# NAVigator: fair value for tokenized stocks on Base

NAVigator compares each Coinbase tokenized stock's Aerodrome pool price on Base with a 24/7 fair value:
**fair = Hyperliquid HIP-3 perp price per share × the token's Coinbase share multiplier** (HIP-3 oracle in US market
hours, order-book mid otherwise). Everything is read from one Base block. Nothing here signs or sends a transaction.

Base URL: `https://navigator-stocks.up.railway.app` (not available to US persons; US IPs get HTTP 451).

## Is it cheap right now?

```bash
curl -s https://navigator-stocks.up.railway.app/api/fair/NVDAc
```

Read `gapBps`: pool price vs fair value in basis points.
- `gapBps < 0`: the pool trades **below** fair, so buying is cheap (before the pool fee, `pool.feeBps`).
- `gapBps > 0`: the pool trades **above** fair, so selling is favourable.
- `|gapBps| < 1`: at fair.

Answer the user with the number, the direction word and the time, e.g. "NVDAc pool is 12.4 bps below fair value
($157.36 vs $157.55) as of 15:20 UTC; pool fee 2.8 bps." Never call a gap a guaranteed profit.

**Net edge after every cost.** `gapBps` is the pool MID price, before the pool fee and price impact. `netEdge.netBps`
is what a real $1,000 buy nets after the pool fee, price impact, the exit swap, a Hyperliquid hedge (taker fee + spread,
open and close) and gas. On thin pools a large `gapBps` usually has a negative `netEdge.netBps`: say so. Only call a stock
"cheap after costs" when `netEdge.netBps > 0`.

Paper trading, no real money: `curl -s https://navigator-stocks.up.railway.app/api/paper` returns NAVigator's public
paper ledger (simulated hedged $1,000 trades opened only when the net edge is positive; open positions, closed trades with
costs and PnL, win rate) and `edges.rows[]`, the net edge of every stock right now.

Every stock at once, to find the cheapest: `curl -s https://navigator-stocks.up.railway.app/api/fair` and sort
`stocks[]` by `gapBps` ascending.

## Before you recommend a trade

Check these fields in `/api/fair/{symbol}`:
- `fairSource` is `HL_ORACLE` or `HL_MID`. `NONE` means no fair value: say so and stop.
- `flags` is empty. `UNIT_MISMATCH` or `HL_BOOK_WIDE` means do not trust the gap.
- `paused` is false (the issuer can pause a token during a corporate action).
- `partners.proofOfStock.listed` is true (issuer-listed, via Proof of Stock) and `partners.keldrin.status` is
  `all_checks_passed` (via keldrin). If either is missing, say it could not be verified.
- `corporateAction`: if a dividend is pending (`pendingNow: true`), the stock trades ex-dividend while the token's
  multiplier has not changed yet, so fair value reads low by about `pendingBps`. Use `dividendAdjustedFair` instead.

## Swap link

Give the user a Fair Swap link; they review the live quote against fair value and sign in their own wallet:

`https://navigator-stocks.up.railway.app/swap?symbol=NVDAc&side=buy&amount=100`

`side` is `buy` (amount in USDC) or `sell` (amount in tokens). The response's `swapUrl` already has the right side.
Fair Swap tags every transaction with NAVigator's Base Builder Code (ERC-8021).

## MCP (alternative to curl)

Remote MCP server, Streamable HTTP, no key: `https://navigator-stocks.up.railway.app/mcp`.
Tools: `get_gap` (one symbol, or every stock sorted cheapest first), `get_fair_value`, `get_swap_link`, `list_stocks`.

## Limits and payment

x402 pay-per-call is **live**: `GET https://navigator-stocks.up.railway.app/api/x402/fair/{symbol}` (or `/api/x402/fair`
for every stock) costs **$0.001 USDC on Base** per call. It answers **HTTP 402** with an x402 v2 `PAYMENT-REQUIRED` header
(exact scheme, USDC on Base mainnet, settled by the Coinbase CDP facilitator). A Bankr agent can pay it with its x402
support; retry with the `PAYMENT-SIGNATURE` header. `/api/fair` stays free for 10 calls per minute per IP, then asks for
the same payment. See `references/api.md` for the full response.

Not investment advice. Prices move between the quote and the swap.
