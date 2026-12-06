# NAVigator: 3-minute Loom demo script

Target length: about 3:00. Record at 1440p with the browser at 110% zoom. Use Ledger light theme. Run it on a weekend or after 20:00 ET so "markets closed" is live.
Base URL: https://navigator-stocks.up.railway.app · Code: https://github.com/DeepFriedDog/NAVigator

| # | Time | Screen | Say (voice-over) |
|---|------|--------|------------------|
| 1 | 0:00–0:15 | `/` home: session badge says "US markets closed" | "Tokenized stocks on Base trade 24/7. Wall Street doesn't. When the exchange closes, the official NAV freezes and the pool keeps trading. NAVigator tells you what the stock is really worth right now." |
| 2 | 0:15–0:40 | `/afterhours`: the pools table and the "now" gaps | "Fair value is Hyperliquid's 24/7 HIP-3 perp times the token multiplier. This board shows every pool against fair this week. Most sit within 25 bps, and the ones trading below fair right now are at the top, with a one-click swap." |
| 3 | 0:40–1:20 | `/swap?symbol=NVDAc&side=buy&amount=250`: the net-edge box, token checks and "markets closed, NAV held" | "Fair Swap quotes the all-in price after the pool fee, price impact and gas, compared against fair. It also shows the worst case at your slippage floor. Next to it are the token checks: the Proof of Stock issuer list, a look-alike guard, keldrin's verified NAV, pause state and corporate actions. If a check blocks, NAVigator refuses to build the transaction." |
| 4 | 1:20–1:45 | Wallet connect, then sign a small swap (5 USDC) | "It's non-custodial with no fee. The transaction carries our Base Builder Code, so the fill is attributed onchain." |
| 5 | 1:45–2:05 | `/proof?tx=0xbc319f…369d`: the card | "Every scored fill gets a proof card. This first swap bought NVDAc 4 bps below fair while US markets were closed. The card is generated from chain data, not from screenshots." |
| 6 | 2:05–2:25 | `/paper-lp` and `/paper` | "The LP strategy runs as a public paper ledger first. It uses no real money, and you can see the losses as well as the wins. Strategy parameters stay private; the accounting is public." |
| 7 | 2:25–2:45 | `/treasury`, then the MCP config in the README / skill.md | "Agents pay for premium endpoints over x402. That revenue is tracked onchain into a visible stock treasury, and any buy needs the owner's sign-off. Agents can also use the free MCP server and the Bankr skill: get_net_quote, get_trade_checks, get_after_hours, get_proof." |
| 8 | 2:45–3:00 | `/alerts`: subscribe, then click an alert, which opens Fair Swap pre-filled with the "from alert" banner | "Set a below-fair alert and it opens Fair Swap pre-filled, comparing what fired with the live quote. NAVigator: fair value for tokenized stocks, every hour of the week. Built for Stocks Maxxing on Base." |

**Shots to avoid.** No real-money LP. No strategy config files. No secrets or .env files on screen.
**B-roll if needed.** /api/afterhours JSON, and the MCP `tools/list` from `curl -s -X POST $BASE/mcp`.
