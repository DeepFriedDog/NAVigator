# NAVigator: fair-value LP agent for tokenized stocks on Base

[![NAVigator MCP server](https://mcprush.com/badge/deepfrieddog-navigator-mcp/card.svg)](https://mcprush.com/to/deepfrieddog-navigator-mcp?ref=badge)

Built for **Base "Stocks Maxxing"** (Agentic Stock Finance track). Deadline 2026-12-12 23:59 UTC. **v0.3.0** — distribution test until 2027-01-31: MCP tools and HTTP guard routes are free (rate-limited).

NAVigator provides liquidity to **Coinbase tokenized-stock (B20) pools on Aerodrome Slipstream** (Base). It centers its range on a **fresh fair value** taken from **Hyperliquid HIP-3 equity perps** (trade.xyz `xyz` dex). The Coinbase/Chainlink NAV is used only when it isn't stale. Any stock inventory left over is **hedged with HIP-3 shorts**, so the agent earns pool fees without holding the stock's direction.

> **Not available to US persons.** The app returns HTTP 451 to the US and its territories (PR, GU, VI, AS, MP, UM), using an offline IP-to-country lookup on the first `X-Forwarded-For` address. Live demo: https://navigator-stocks.up.railway.app
>
> Exceptions that carry no market data: `/openapi.json`, `/.well-known/x402`, `/.well-known/x402-payto.json`, `/.well-known/navigator-report-key.json`, `/llms.txt`, `/robots.txt`, a `GET`/`HEAD` info reply on `/mcp`, and the MCP handshake and listings (`initialize`, `ping`, `tools/list`, `resources/list`, `prompts/list`) so directories and clients can discover the service. Every data route and `tools/call` still answer 451 from the US. On a paid route (`/api/x402/...`), an unpaid request from the US gets the normal 402 challenge (price and payment requirements only, no data), so directories can verify the paywall. A request from the US that carries a payment header (`PAYMENT-SIGNATURE` or legacy `X-PAYMENT`) still gets 451, before anything is verified or settled.

## Status: phase 1 (read-only)
This phase places no orders, holds no keys, moves no funds and sends no transactions. It contains:

| Piece | Path | What it does |
|---|---|---|
| Config | `config/config.json` | names/pools, RPCs, staleness, quoting, hedge, sim, geo |
| Coinbase data | `src/data/coinbase.ts` | `GET /v1/tokenized-stocks` (paged), multiplier, `nav_price`; `/nav-feeds` Chainlink proxies |
| Aerodrome data | `src/data/aerodrome.ts` | Slipstream `slot0`, `liquidity`, dynamic `fee`, `tickSpacing`, tick bitmap + `liquidityNet`, Chainlink `latestRoundData`, `Swap` logs (Multicall3, block-consistent) |
| Hyperliquid data | `src/data/hyperliquid.ts` | HIP-3 `xyz` marks/oracle/mid/funding, L2 top, 1h-candle vol (adapted from `scalp_short`) |
| CL math | `src/engine/clmath.ts` | tick/price conversion, position amounts, **executable price** by walking initialized ticks |
| Fair value | `src/engine/fairvalue.ts` | HL per-share price x multiplier; NAV freshness/deviation rules; unit-mismatch guard |
| Quoting | `src/engine/quoting.ts` | vol-scaled range, inventory-skewed reservation price, tick snapping, DEX-vs-fair gap signal |
| Hedge | `src/engine/hedge.ts` | HIP-3 short sizing (tokens x multiplier shares), delta band, fee + funding estimate |
| Recorder | `src/recorder/recorder.ts` | 15 s snapshots -> `data/chunks/YYYY-MM-DD/HH.jsonl`; resumable from `data/recorder-state.json` |
| Paper sim | `src/sim/paper-sim.ts` | replays chunks: fees from observed swaps x liquidity share, LP MTM/IL, hedge PnL, funding, gas, rebalance costs, 2x cost stress |
| Dashboard | `src/dashboard/` | read-only web UI + JSON API, US geo-block (offline IP lookup), wallet-connect stub (no signing) |
| Dry-run LP manager | `src/exec/lp-plan.ts`, `npm run plan` | builds the exact Slipstream `NonfungiblePositionManager.mint()` calldata (NFPM `0x4857…C60b`, factory verified onchain) with the Builder Code suffix; unsigned, never sent, placeholder recipient |
| Builder Codes | `src/attribution/builderCode.ts` | ERC-8021 `dataSuffix` via `ox/erc8021` (wired into phase-2 tx client) |

### Units and conventions to watch
- **1 token = `multiplier` underlying shares.** HIP-3 perps quote one share, so `fair = perShare x multiplier`. For example, SNDKc has multiplier 8, so its token trades around 8x the `xyz:SNDK` perp. NVDAc and GOOGLc are about 1.0004–1.0005 because of reinvested dividends.
- Pools here are **USDC = token0 (6 dp), stock = token1 (8 dp)**. The code derives this from the pool and doesn't assume it.
- **Aerodrome fees are dynamic.** The recorder re-reads `fee()` in every snapshot (from 2026-11-30 ~23:45 Bucharest); the sim also infers the fee each swap actually paid from its price move. **Unstaked LPs** lose `getUnstakedFee(pool)` (5% on NVDAc) of their fees.
- **Base blocks are about 0.2 s.** Block windows are sized from `recorder.blockTimeSec`.
- **The Chainlink NAV is total-return and runs 24/5.** It prints on a ~0.5% move or a 24h heartbeat, including weeknights (observed overnight 2026-11-30 → 12-01), and holds its last print over weekends (Fri 20:00 → Sun 20:00 ET), US holidays and corporate-action pauses. Freshness (`src/engine/fairvalue.ts`, sessions in `src/data/market-hours.ts`): in regular hours NAV is fresh if under 60 min old or within 50 bps of the HIP-3 fair; on weeknights it is fresh while within 50 bps of the HIP-3 fair; on weekends/holidays it is always stale.
- **Off-hours fair value = HIP-3 mid**, which is the only 24/7 price discovery. During market hours it is the HIP-3 oracle, i.e. the external stock price.
- **Unstaked Slipstream LPs** earn swap fees minus an unstaked-fee haircut (default 10% in the sim; verify per pool). Staked LPs earn AERO instead of fees.

## Run (Windows / PowerShell, Node 22)
```powershell
cd "D:\Coding\Stocks Maxxing"
npm install
npm run snapshot          # one live reading in the console
npm run recorder:start    # hidden, detached recorder (no console window); log: data\recorder.log
npm run recorder:status   # pid + counters + last log lines
npm run recorder:stop     # stop it
npm run sim               # paper sim over everything recorded so far, with a US-market-hours vs off-hours split (writes data\sim\latest-sim.json)
npm run dashboard         # http://localhost:8787  (to see the geo-block locally: `GEO_DEV_OVERRIDE=1 npm run dashboard`, then add ?geo=US)
npm run builder-code      # shows the ERC-8021 suffix for BUILDER_CODE in .env (placeholder if unset)
```
**Autostart:** `powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1` registers the per-user scheduled task `NAVigator-Recorder`. At logon (after a 1 min delay) it runs `scripts\recorder-autostart.vbs` through wscript, so no window appears, and the launcher does nothing if the recorder is already running.

The recorder is single-instance (`data\recorder.pid`). After a restart it resumes from the next unscanned block, up to `maxLogBlockRange` blocks back. Any older gap is logged and written into the snapshot as `gapBlocks`.

## Public demo (Railway)
`Dockerfile` + `railway.json` build a **read-only** demo that listens on `$PORT` and needs **no secrets and no wallet**.
- Data priority: (1) a local recorder's `data/latest.json` if under 2 min old; (2) an in-process live collector polling public APIs every 30 s (`LIVE_COLLECT=1`, the default); (3) the bundled `data/demo/snapshot.json`.
- Health check: `/healthz`. API: `/api/latest`, `/api/sim`, `/api/meta`.
- Optional env: `BASE_RPC_URL` (a private RPC, to avoid public-RPC 429s), `DASH_POLL_SECONDS`, `BUILDER_CODE` (display only).
- Geo-block: US and territories get HTTP 451, decided by an **offline lookup** of the client IP against the bundled `geoip-country` database (no API key, no network call). Client IP = `X-Real-IP` (set by Railway's edge), else the **rightmost** `X-Forwarded-For` entry, else the socket address; the leftmost entry is never trusted. The `?geo=XX` override exists for local testing only: it needs `GEO_DEV_OVERRIDE=1` and is refused in production and on Railway. Country headers (`cf-ipcountry`, `x-vercel-ip-country`, `x-country-code`) are ignored unless `GEO_TRUST_COUNTRY_HEADERS=1` (only set that behind a proxy that overwrites them). The database is a snapshot; refresh it with `npm update geoip-country`.

## Architecture
```
Coinbase API (list, multiplier, nav) --+
Chainlink NAV feeds (Base) ------------+--> Collector (block-consistent snapshot) --> fair value --> range proposal --> hedge plan
Aerodrome Slipstream pool (Base RPC) --+          |                                                          |
Hyperliquid HIP-3 xyz (marks, funding) +          v                                                          v
                                       data/chunks/*.jsonl  --> paper sim (PREREG)            phase 2: LP executor (viem + Builder Code suffix)
                                       data/latest.json     --> dashboard / API                          + HIP-3 hedger (API wallet)
```

## Closed hours, proof, treasury (season additions)

- **`/afterhours`** (`/api/afterhours`, `/api/session`) is Fair Swap while US markets are closed. It has a session badge on every page, a 7-day board of each pool vs HIP-3 fair (median gap, % within 25 bps), the pools below fair right now, scored Builder Code fills and closed-session paper trades. It builds on the "markets closed, NAV held" guard.
- **Net-edge quote.** The Fair Swap quote returns `net` (all-in vs fair after pool fee, impact and gas, the worst case at the slippage floor, and a hedged round trip), `session` and `checks`.
- **Token checks** (`src/partners/checks.ts`) cover the Proof of Stock issuer list and look-alike guard, keldrin verified NAV, pause state and corporate actions. If a check blocks, `/api/swap/build` refuses.
- **`/proof?tx=`** gives a shareable card for a real Builder Code fill, scored against fair at that block (`/api/proof`, `/api/proof/card.png`, with X/OG tags).
- **MCP** adds `get_net_quote`, `get_trade_checks`, `get_market_session`, `get_after_hours` and `get_proof`.
- **`/treasury`** (`/api/treasury`) shows USDC inflows to `X402_PAY_TO`, read from chain and tagged x402 by settlement tx, plus balances at fair. The next stock buy is a **plan only**: it needs the owner's go and a treasury signer, and nothing is ever executed by the server.
- **Alerts** open Fair Swap pre-filled (`from=alert`), showing what fired next to the live quote.
- **`/paper-lp`** (`/api/paper-lp`) is a public paper LP ledger and a live step of the LP sim accounting. No real money. Ranges are hidden when private parameters are used.
- Demo script: `docs/LOOM_SCRIPT.md`.

## Built during the season (for judges)
All code in this repo was written from 2026-11-30 onward for Stocks Maxxing. Two pieces were adapted from the author's earlier private research code, and nothing else was reused: the Hyperliquid info-API patterns and the US market-hours check (from an HIP-3 funding monitor), and the PREREG / bootstrap evaluation pattern. See `docs/BUILD_LOG.md`.

## Roadmap
- **Phase 2:** onchain LP execution with tiny size from a fresh wallet, Builder Code on every tx, and an HIP-3 hedger. It needs the owner's go.
- **Phase 3:** a public agent page with live positions, fees earned and hedge state, plus a short demo video.

## Safety
`.env`, keys and wallet files are git-ignored. Phase 1 reads only public data. Results from the sim are exploratory until `PREREG.md` is frozen and a holdout is sealed.

## Fair Swap, onchain stats and history (public pages)

- **`/swap` Fair Swap.** Connect your own wallet (EIP-6963 discovery, injected fallback, Coinbase Wallet / MetaMask deep links on mobile). For NVDAc, GOOGLc and SPCXc it shows the live pool price, the HIP-3 fair value and the premium/discount in bps. It also gives an exact executable quote for your size: an `eth_call` of Aerodrome's MetaQuoter `quoteExactInputSingleV3`, which walks every initialized tick.
  - You swap USDC <-> token through the Aerodrome Slipstream SwapRouter `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418`. Its `factory()` is the pools' CLFactory.
  - Each swap uses `exactInputSingle` with a minimum-received floor (default 0.5%), a 5-minute deadline and an exact-amount approval.
  - Swaps carry explicit gas limits, because the pool's afterSwap hook reverts `IG` under a tight gas estimate.
  - No fee, no custody: the server only returns unsigned calldata, and output goes to your own address.
  - **Builder Code:** every tx carries the ERC-8021 suffix `Attribution.toDataSuffix({ codes: [BUILDER_CODE] })`, following docs.base.org/specifications/builder-codes.
    - EOAs: `data + suffix`.
    - ERC-5792 wallets that report the `dataSuffix` capability: `wallet_sendCalls` with that capability.
    - With no `BUILDER_CODE` env set, building is refused and the page shows "swaps disabled".
  - Disclaimer and non-US confirmation are required, and the US geo-block stays in place. There's an optional browser-side "alert me when ≥X bps below fair".
- **`/stats`** counts Swap logs in the three pools whose `sender` is the router and whose tx calldata carries our Builder Code. It shows tx count, unique wallets (swap recipient), USDC volume and per-tx links. The scan is incremental and saved after each 5,000-block chunk to `PERSIST_DIR/stats/`.
- **`/history`** is the pool vs fair vs NAV chart with a premium panel and US-hours shading. The server appends one point per minute to `PERSIST_DIR/history/*.jsonl` (a Railway volume) on top of a seed exported from the local recorder (`npm run history:export`).
- **Tests:** `npm run test:swap-fork` runs against a local anvil fork of Base mainnet. It refuses any non-anvil RPC and uses an impersonated throwaway address and a test code. It checks quote == fill, slippage-guard reverts, suffix decode, exact approvals, and that the stats scanner finds exactly the attributed swaps.

## For agents: fair-value API (x402), MCP server, Bankr skill

One fair value (Hyperliquid HIP-3 perp x Coinbase share multiplier vs the Aerodrome pool, one Base block), three ways in. Docs page: `/agents`.

| | |
|---|---|
| `GET /api/fair/{symbol}` | Fair value, pool price, gap in bps, NAV, upcoming corporate action, partner checks, sources, Fair Swap link (free, 10/min then 402) |
| `GET /api/fair` | Every supported stock, compact (free, 10/min then 402) |
| `GET /api/check/{symbol}` | Pre-trade go / caution / no-go / block after fee, impact and gas (free, 2/min then 402). Query: `side`, `amount` |
| `GET /api/afterhours` | Weekend / after-hours board, with a confidence and staleness summary |
| `GET /api/x402/check/{symbol}` | Paid twin of the pre-trade check, $0.005 USDC |
| `GET /api/guard?token=&side=&sizeUsd=` | Swap guard: ok / warn / block before a swap, with reasons, executable price vs fair at that size and a suggested limit. Defaults ok <= 50 bps worse than fair, warn <= 150, block above or when the pool cannot fill (override `okBps`, `warnBps`; optional `expectedPrice`, `maxSlippageBps`). Free during the distribution test (10/min then 429); otherwise 10/min then 402 |
| `GET /api/x402/guard` | Paid twin of the swap guard, $0.002 USDC |
| `GET /api/guard/exit-curve?token=NVDAc&side=sell` | Exit curve: executable price vs fair at $100 / $1k / $10k / $50k (sell by default) and the largest size that stays within the ok threshold. Quotes cached a few seconds; free, 6/min per IP. Paid twin `GET /api/x402/guard/exit-curve` ($0.005). MCP `get_exit_curve` runs on MCP during the test. |
| `GET /api/verdict/tx/{hash}` | Post-swap verdict (always free, 20/min): Aerodrome fills of covered stocks in a Base tx, graded vs fair at that block. MCP `check_executed_swap`. |
| `GET /api/usage`, `/usage` | Own usage summary (per day, per MCP tool, distinct hashed callers, bot vs likely-real). No raw IPs. |
| `GET /api/x402/guard/batch?tokens=NVDAc,AAPLc:sell,TSLAc:buy:2500` | Batch swap guard, up to 10 swaps per call, $0.01 USDC (free tier `GET /api/guard/batch`, 2/min then 429 during the test). MCP `check_swaps` runs on MCP while `FREE_MODE` is on. |
| `GET /badge/{symbol}.svg`, `GET /embed/{symbol}` | Embeddable live badge (SVG) and card (iframe): executable price at $1k (or `?size=100`, `?side=sell`) vs fair value |
| `GET /api/x402/snapshot` | Paid batch of all 55 covered names (32 with an Aerodrome pool) with net edge at $1,000 and a default-buy decision, $0.01 USDC |
| `GET /api/x402/afterhours` | Paid after-hours board + confidence, $0.005 USDC |
| `GET /api/x402/fair`, `/api/x402/fair/{symbol}` | Paid fair-value twins, $0.001 USDC |
| `GET /openapi.json`, `/.well-known/x402`, `/.well-known/x402-payto.json`, `/llms.txt`, `/robots.txt` | Discovery for agents and x402 directories: paid routes with x402 prices and the payTo, payout address (from `X402_PAY_TO`), free routes marked `security: []`, plain-text guide, robots allow-list |
| `POST /mcp` | MCP server (Streamable HTTP, stateless, read-only). Handshake (`initialize`, `ping`, `tools/list`) is unlimited. During the distribution test (`FREE_MODE`, default on until 2027-01-31) **every tool is free** (30 `tools/call` per IP per minute), including `check_swaps`, `get_exit_curve`, signed `check_swap` and `check_executed_swap`. After that, or with `FREE_MODE=0`: `get_proof` and `check_executed_swap` stay free; basic tools use `MCP_FREE_PER_DAY` (default 30) then convert to paid `/api/x402/*`; `check_swaps`, `get_exit_curve` and signed `check_swap` convert. x402 HTTP twins always accept payment. |
| `skills/navigator/` | Bankr skill (`SKILL.md` + `catalog.json`): `install the navigator skill from https://github.com/DeepFriedDog/NAVigator/tree/main/skills/navigator` |

**x402 pay-per-call** (`src/api/x402.ts`) follows the [x402 v2 spec](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md): `exact` scheme, USDC (EIP-3009) on Base, base64 `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` headers, facilitator `/verify` before the response and `/settle` after. The server never holds a key. **Live on Base mainnet**: paid routes are `GET /api/x402/fair/{symbol}` ($0.001), `GET /api/x402/check/{symbol}` ($0.005), `GET /api/x402/guard` ($0.002), `GET /api/x402/guard/batch` ($0.01), `GET /api/x402/guard/exit-curve` ($0.005), `GET /api/x402/snapshot` ($0.01) and `GET /api/x402/afterhours` ($0.005), USDC via x402, treasury `X402_PAY_TO`. During `FREE_MODE` (default on until 2027-01-31) the HTTP guard twins and all MCP tools are free; the `/api/x402/*` twins still settle if someone pays. Free hooks: `/api/fair` (10/min/IP then 402), `/api/check/{symbol}` (2/min/IP then 402), `/api/afterhours`, `/api/verdict/tx/{hash}`. 402 responses on paid routes include Agentic Market `extensions.bazaar` metadata. Settlement goes through the official [CDP facilitator](https://docs.cdp.coinbase.com/x402/welcome) (`https://api.cdp.coinbase.com/platform/v2/x402`), authenticated with a fresh 120 s JWT per request signed from `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` (`src/api/cdp-auth.ts`, same JWT as `@coinbase/cdp-sdk`, no SDK dependency). `/api/x402` shows the facilitator health check (authenticated `GET /supported`). Config: `X402_PAY_TO` (treasury; unset = payments off, free tier 30 calls/min/IP), `CDP_API_KEY_ID` + `CDP_API_KEY_SECRET` (server env only, never in git), optional `X402_FACILITATOR_URL` / `X402_FACILITATOR_HEADERS` for another facilitator, `MCP_FREE_PER_DAY` (MCP basic-tool cap per IP per UTC day when free mode is off, default 30), `FREE_MODE` (`1`/`0`; unset = on until `FREE_UNTIL`, default 2027-01-31), `USAGE_SALT` (optional, rotates hashed caller ids). Test on Base Sepolia with `X402_NETWORK=eip155:84532`; `npx tsx scripts/cdp-supported-check.ts` checks CDP auth without printing credentials.

Usage logs and history live on the Railway volume (`PERSIST_DIR=/data`). No extra volume is required.

## Signed guard reports (opt-in)

Add `signed=1` to `GET /api/guard`, `/api/guard/batch`, `/api/x402/guard` or `/api/x402/guard/batch` and the result carries `report: { sha256, sig, keyId, signedAt, alg }`. MCP `check_swap` / `check_swaps` with `signed: true` sign in the MCP response during free mode; afterwards they convert to those paid HTTP routes. It proves NAVigator produced exactly this answer at `signedAt`; it is not investment advice and says nothing about later prices. Prices and the 451 / 402 flow are unchanged. Without a key on the server the result is returned unsigned with `report: null` and a `reportNote`. `check_swap` accepts `sizeUsd` or `amount` (USD); `amount` is the same field `get_net_quote` uses.

- **Signs**: SHA-256 of the canonical JSON of the result with `report = { keyId, signedAt, alg }` (`sha256` and `sig` removed); Ed25519 over the 32 digest bytes. Canonical JSON = object keys sorted at every level, no whitespace, numbers and strings as `JSON.stringify` writes them.
- **Public key**: `/.well-known/navigator-report-key.json` (key id, raw and SPKI public key, rotation note). The private key exists only as the `REPORT_SIGNING_KEY` environment variable (PKCS8 DER, base64) with `REPORT_SIGNING_KEY_ID`; it is never in the repo.
- **Rotation**: a new key gets a new `keyId` and its public key is published at the same URL; keep the public key you verified a report against.

Verify (Node 20+):

```js
import { createHash, createPublicKey, verify } from "node:crypto";
const B = "https://navigator-stocks.up.railway.app";
const canon = (v) => v === null || typeof v !== "object" ? JSON.stringify(v)
  : Array.isArray(v) ? "[" + v.map(canon).join(",") + "]"
  : "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
const key = await (await fetch(`${B}/.well-known/navigator-report-key.json`)).json();
const res = await (await fetch(`${B}/api/guard?token=NVDAc&side=sell&sizeUsd=1000&signed=1`)).json();
const { sha256, sig, ...meta } = res.report, { report, ...body } = res;
const digest = createHash("sha256").update(canon({ ...body, report: meta })).digest();
const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.publicKey.value }, format: "jwk" });
console.log(digest.toString("hex") === sha256 && verify(null, digest, pub, Buffer.from(sig, "base64")) ? "valid" : "INVALID");
```

Verify (Python, `pip install cryptography`; numbers written in exponent form such as `1e-7` would need JavaScript-style formatting, which NAVigator's price fields do not use):

```python
import base64, hashlib, json, urllib.request
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
B = "https://navigator-stocks.up.railway.app"
get = lambda p: json.load(urllib.request.urlopen(B + p))
key, res = get("/.well-known/navigator-report-key.json"), get("/api/guard?token=NVDAc&side=sell&sizeUsd=1000&signed=1")
meta = {k: v for k, v in res["report"].items() if k not in ("sha256", "sig")}
doc = {**{k: v for k, v in res.items() if k != "report"}, "report": meta}
digest = hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).digest()
x = key["publicKey"]["value"]; pub = Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(x + "=" * (-len(x) % 4)))
assert digest.hex() == res["report"]["sha256"]; pub.verify(base64.b64decode(res["report"]["sig"]), digest); print("valid")
```

## Net edge and paper trading (no real money)

The raw pool-vs-fair gap is a MID price, before the pool fee and price impact; on thin pools it is mostly a liquidity illusion. `src/paper/` measures what a real fill would net:

- **Net edge for $1,000** (`src/paper/costs.ts`): exact Aerodrome quote for the buy and for selling those tokens back (MetaQuoter `eth_call`, pool fee + impact), Hyperliquid HIP-3 L2 book walked for the hedge (short at the bids, buy back at the asks), HIP-3 taker fee on both legs (read from HL `meta`: 4.5 bps × (1 + deployerFeeScale), −90% in growth mode), gas per swap. Not hedgeable => an immediate round trip (never positive). Shown as **Raw gap** vs **Net for $1k** on `/alerts` and `/paper`; alerts fire only when net > 0 (`?basis=raw` keeps the raw history, labelled).
- **Paper trader** (`src/paper/engine.ts`): opens a simulated hedged position when net > `PAPER_MIN_NET_BPS`, one per stock, marks it to real executable exits every minute (fees, gas, funding) and closes it when the exit is profitable, the pool is back at fair, or at max hold. State in `PERSIST_DIR/paper/` (Railway volume). Public ledger: `/paper`, `GET /api/paper`. No order is ever sent.
- Env (defaults): `PAPER_ENABLED=1`, `PAPER_NOTIONAL_USD=1000`, `PAPER_MAX_OPEN=5`, `PAPER_MAX_HOLD_HOURS=24`, `PAPER_MIN_NET_BPS=0`, `PAPER_COOLDOWN_MIN=30`, `PAPER_GAS_USD_PER_SWAP=0.03`, `PAPER_HL_TAKER_BPS` (override; default from HL meta), `PAPER_STEP_MS=2000` (one stock per step).

## Below-fair alerts, partner badges, best fills, 30 stocks

- **Alerts** (`POST /api/alerts`, `src/alerts/alerts.ts`; the sign-up response links the private feed and a JSON view at `/api/alerts/<id>`): pick a stock and a bps threshold, get a private Atom feed (`/alerts/<id>.xml`) for any feed reader, Telegram/Discord/Slack RSS bot or IFTTT; each entry has a one-click Fair Swap link. A subscription stores only `{id, symbol, bps}`. Public feeds: `/alerts/feed.xml?symbol=NVDAc&bps=30`. Alerts fire on the crossing and re-arm at half the threshold. A Telegram bot DM or email channel would need a bot token / mail provider credentials and is not enabled.
- **Partner badges** next to each quote (`src/partners/badges.ts`), from public free endpoints only, cached and rate-limited: issuer-list / look-alike check via [Proof of Stock](https://proofofstock.com) (`/verify`), identity + NAV checks, upcoming and overdue dividends and the verified Chainlink NAV round (round id, freshness verdict) via [keldrin](https://usekeldrin.co) (`/v1/assets/{token}/check`, `/v1/events`, `/v1/overview`; free and keyless, every call tagged `x-keldrin-client: navigator`). Attribution follows keldrin's rules: only the NAV feed and rounds and the corporate-action records are "verified by keldrin", never Hyperliquid prices or NAVigator's fair value. Agents can also use keldrin's own MCP server (`claude mcp add --transport http keldrin https://usekeldrin.co/mcp`, `npx keldrin`) next to NAVigator's. Dividend warning: from the record (ex) date until the issuer raises the token multiplier, the perp trades ex-dividend, so HIP-3 fair reads low by about dividend / price (NVDA $0.25 = ~16 bps); the API also returns `dividendAdjustedFair`.
- **Best fills** (`/fills`, `src/stats/fills.ts`): every attributed Fair Swap scored by fill price (from its `Swap` log) vs fair value at block time; wallets shortened.
- **30 stocks**: `npm run discover:pools` lists every Coinbase stock with a HIP-3 perp and an Aerodrome USDC pool, with two-sided depth. Config keeps those with >= $50k on both sides and >= $1M HIP-3 daily volume (30 of 33 found). `lp: true` marks the three names in the LP strategy / paper sim; all 30 are quoted by Fair Swap, the API, alerts and stats.
- **55 stocks (2026-12-08)**: `npx tsx scripts/verify-coverage.ts out.json` audits every Coinbase tokenized stock (Coinbase API row, onchain symbol and decimals, Chainlink NAV feed, trade.xyz HIP-3 perp volume and spread, every Aerodrome USDC pool). Covered = a listed trade.xyz perp of the same ticker, matching onchain symbol and decimals, price within 1% of an independent quote and of the NAV feed where Coinbase lists one, not paused, perp median spread <= 30 bps and 24h volume >= $50k or open interest >= $150k. 32 have an Aerodrome pool with >= $50k a side (`names`); 23 are fair value only (`fairOnly`: no pool price, quote or swap). Every route and MCP tool takes the token symbol (NVDAc), the plain ticker (NVDA) or the token address.

## Strategy config is private

NAVigator's engine is open source (MIT), but its tuned strategy parameters are not.
- **What counts as strategy:** range width, skew, recenter/churn thresholds, hedge bands and sim assumptions.
- **Where they're read from:** `config/strategy.local.json` (gitignored, along with any `*.local.json`), or a file named by `SM_STRATEGY`.
- **What's committed:** only `config/strategy.example.json`, with neutral placeholders so everything runs out of the box. They are **not** the values NAVigator uses.
- **Getting started:** copy it to `config/strategy.local.json` and set your own.
- **Public demo:** it runs on the placeholders, so its proposed LP ranges and hedges are illustrative. Paper-sim outputs don't embed parameters.

## License

MIT, see `LICENSE`. Not investment advice. Tokenized stocks track the price of the underlying; they are not shares. Not available to US persons.
