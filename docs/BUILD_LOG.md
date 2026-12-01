# Build log (Stocks Maxxing season)

## 2026-11-30: phase 1 scaffold
- Repo created. Data layer for Coinbase tokenized-stocks API + nav-feeds, Aerodrome Slipstream pool reader (Multicall3, tick bitmap, Swap logs), Hyperliquid HIP-3 client.
- Fair-value engine (HIP-3 x multiplier, NAV freshness rules), range proposal, hedge sizing.
- Hidden, resumable recorder; paper simulator; read-only dashboard with US geo-block stub; Builder Code (ERC-8021) suffix helper.
- Findings: Base blocks ~0.2 s; Aerodrome fee is dynamic; NVDAc pool sees ~120 swaps / 10 min and heavy LP mint/burn churn (active competition).

## 2026-11-30: public demo
- NAVigator branding; offline IP-to-country US geo-block (geoip-country on the first X-Forwarded-For IP); Railway deploy; recorder autostart scheduled task.

## 2026-11-30 evening: first interim data
- 880 snapshots 17:46-21:28 UTC, 3 transient RPC errors, 0 missed blocks. Pools: NVDAc 2,905 swaps / $4.20M, GOOGLc 1,808 / $1.50M, SPCXc 2,497 / $1.33M.
- Bug fixed: dynamic fee was cached at startup; now read every snapshot, and sim uses per-swap implied fees (median 2.5-2.8 bps).
- After the 4pm ET close the GOOGLc NAV froze at $295.35 while the pool traded down to $294.00 (-46 bps); HIP-3 fair tracked it within 4 bps.
- Paper track (exploratory, $2k per pool): fees $2.2-2.7 per pool over 3.7 h, but costs + hedge basis made net negative (-$6.6 to -$11.1). Low-churn variant cut costs to $1.6-3.7 (net -$0.4 to -$5.9, in-sample).
- Dashboard: after-hours mode, dry-run mint plan with Builder Code suffix, paper-track panel.

## 2026-12-01: Fair Swap, onchain stats, persistent history
- Fair Swap page: users swap from their own wallet through the Aerodrome Slipstream router, with HIP-3 fair value next to an exact MetaQuoter quote. Every tx carries the ERC-8021 Builder Code; swaps stay disabled until the code is configured.
- Found on a mainnet fork: the pools' afterSwap hook reverts `IG` if the wallet's gas estimate is tight, so prepared swaps carry an explicit 750k gas limit (real use is about 360-435k).
- Fork test: 3 tokens × buy/sell. Fills matched the quote exactly in 5 of 6 swaps; one was 0.27 bps lower because the dynamic fee moved, and it stayed inside the slippage floor. The minimum-received guard reverts with "Too little received". The stats scanner found exactly the 6 attributed swaps among the router swaps it checked.
- /stats counts attributed swaps from chain logs; /history keeps a persistent pool-vs-fair chart.
