# Changelog

## 0.3.0 — 2026-12-30

30-day distribution test (free mode until 2027-01-31).

- **Usage log.** Every meaningful request is appended to `PERSIST_DIR/usage/YYYY-MM-DD.jsonl` (Railway volume): timestamp, route, MCP method/tool, hashed caller id (never a raw IP), user-agent class (bot vs likely-real), whether an x402 payment was attached or settled, status, latency. Read-only summary at `GET /api/usage` and `/usage`.
- **Free mode.** `FREE_MODE` (default on until `FREE_UNTIL`, default 2027-01-31). All MCP tools — including `check_swaps`, `get_exit_curve` and signed `check_swap` — run on MCP. HTTP guard routes (`/api/guard`, `/api/guard/batch`, `/api/guard/exit-curve`) stay free (rate-limited 429, not 402). Set `FREE_MODE=0` to turn payment back on. `/api/x402/*` still accepts payment.
- **Post-swap verdict.** `GET /api/verdict/tx/{hash}` and MCP `check_executed_swap`: Aerodrome fills of covered tokenized stocks in a Base tx, graded vs fair value at that block (history, else Hyperliquid 1m candle × multiplier). Web form on the home page.
- **Paid-calls buckets.** Known automated/verifier wallets (`0xEDA6…d776` micropayment bot, PayAPI Market `0x171d…0fca`, SettledScout `0xa1d1…1978`) are an `automated` bucket and never count as outside/organic traction. Team tests stay separate. Page at `/paid-calls`.
- **Listings.** mcprush badge in the README. MCP Registry `server.json` and MCP `serverInfo.version` are 0.3.0. GitHub Actions (OIDC, no owner login) publishes `io.github.DeepFriedDog/navigator` when `server.json` or `.github/workflows/publish-mcp.yml` lands on `main`.
- **Fixes.** Free mode is evaluated per request (not once at process start). Usage `paymentSettled` reads headers set via `setHeader` (Node hides `writeHead`-only headers from `getHeader`). Post-swap `usdDiff` is quantity × price gap, not executed USDC × bps/fair.
