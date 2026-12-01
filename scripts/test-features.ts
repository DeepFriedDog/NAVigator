/**
 * Unit tests for the fair-value API, x402 gate, MCP handler, alerts, partner corporate-action logic and fill scoring.
 * No keys, no funds, no transactions. `--live-facilitator` also sends an UNSIGNED (garbage) payment to the public
 * x402.org TESTNET facilitator (Base Sepolia) to check the /verify round trip rejects it.
 *   npx tsx scripts/test-features.ts [--live-facilitator]
 */
import { b64, CDP_FACILITATOR, facilitatorHeaders, gate, paymentInfo, unb64, x402Config } from "../src/api/x402.js";
import { cdpJwt, cdpKey } from "../src/api/cdp-auth.js";
import { generateKeyPairSync, verify as edVerify } from "node:crypto";
import { fairPayload, findName } from "../src/api/fair.js";
import { handleMcp } from "../src/api/mcp.js";
import { events } from "../src/alerts/alerts.js";
import { PartnerBadges } from "../src/partners/badges.js";
import { score, shortAddr } from "../src/stats/fills.js";

let fails = 0; const ok = (c: boolean, m: string) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) fails++; };
const PAY = "0x000000000000000000000000000000000000dEaD";
const snap = { ts: "2026-12-01T15:00:00Z", tsMs: Date.now(), block: 1, session: "regular", names: [
  { symbol: "NVDAc", token: "0xb20000000000000000000078ee7ce2fE4908108C", pool: "0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC", hlCoin: "xyz:NVDA", multiplier: 1.0005, dexMid: 157.0, poolMeta: { feePips: 300 }, nav: { price: 157.1, source: "chainlink", ageSec: 60, fresh: true }, hl: null, fair: { price: 157.5, source: "HL_ORACLE", hlPerShare: 157.42, dexVsFairBps: -31.7, navVsHlBps: -2, flags: [] } },
] };

// fair payload
const n = findName(snap, "nvda")!; ok(n?.symbol === "NVDAc", "findName accepts NVDA / case-insensitive");
const fp = fairPayload(snap, n, { origin: "https://x" });
ok(fp.gapBps === -31.7 && fp.verdict.startsWith("pool below") && fp.swapUrl === "https://x/swap?symbol=NVDAc&side=buy", "fair payload: gap, verdict, buy link");
ok(fp.sources.length >= 3 && fp.nav.price === 157.1 && fp.pool.feeBps === 3, "fair payload: sources, NAV, fee bps");

// x402: payments off
const off = x402Config({});
ok(off.payTo === null && paymentInfo(off).status === "coming soon", "no X402_PAY_TO => payments 'coming soon'");
ok((await gate(off, {}, "u", false)).kind === "free", "payments off: under quota => free");
const d0 = await gate(off, {}, "u", true); ok(d0.kind === "deny" && d0.status === 429, "payments off: over quota => 429 (never 402)");

// x402: payments on (Base Sepolia), mocked facilitator
const on = x402Config({ X402_PAY_TO: PAY, X402_NETWORK: "eip155:84532", X402_PRICE_ATOMIC: "1000" });
const d1 = await gate(on, {}, "https://x/api/fair/NVDAc", true);
ok(d1.kind === "deny" && d1.status === 402 && !!d1.headers["PAYMENT-REQUIRED"], "over quota => 402 with PAYMENT-REQUIRED header");
const pr = d1.kind === "deny" ? unb64(d1.headers["PAYMENT-REQUIRED"]) : null;
ok(pr?.x402Version === 2 && pr.accepts[0].scheme === "exact" && pr.accepts[0].network === "eip155:84532" && pr.accepts[0].amount === "1000" && pr.accepts[0].asset === "0x036CbD53842c5426634e7929541eC2318f3dCF7e" && pr.accepts[0].payTo === PAY && pr.accepts[0].extra.name === "USDC", "PAYMENT-REQUIRED decodes to a v2 exact USDC Base Sepolia offer");
const accepted = pr.accepts[0];
const fake = { x402Version: 2, accepted, payload: { signature: "0x00", authorization: { from: PAY, to: PAY, value: "1000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "00".repeat(32) } } };
const calls: string[] = [];
const mock = (verdict: boolean, settled: boolean) => async (url: string, init: any) => { calls.push(url.split("/").pop()!); const body = JSON.parse(init.body); ok(body.x402Version === 2 && body.paymentRequirements.payTo === PAY, `facilitator ${url.split("/").pop()} gets v2 body with our requirements`); return { ok: true, status: 200, json: async () => url.endsWith("/verify") ? (verdict ? { isValid: true, payer: PAY } : { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" }) : (settled ? { success: true, transaction: "0xabc", network: "eip155:84532", payer: PAY } : { success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:84532" }) }; };
const g1 = await gate(on, { "payment-signature": b64(fake) }, "u", false, mock(true, true) as any);
ok(g1.kind === "paid", "valid payment => paid");
if (g1.kind === "paid") { const s = await g1.settle(); ok(s.ok && unb64(s.header!).transaction === "0xabc", "settle => PAYMENT-RESPONSE header with tx"); }
ok(calls.join(",") === "verify,settle", "order: verify -> resource -> settle");
const g2 = await gate(on, { "payment-signature": b64(fake) }, "u", false, mock(false, false) as any);
ok(g2.kind === "deny" && g2.status === 402 && JSON.stringify(g2.body).includes("invalid_exact_evm_payload_signature"), "invalid signature => 402 with reason");
const g3 = await gate(on, { "payment-signature": b64({ ...fake, accepted: { ...accepted, amount: "1" } }) }, "u", false, mock(true, true) as any);
ok(g3.kind === "deny" && g3.status === 402, "underpaying 'accepted' => 402 before calling facilitator");
const g4 = await gate(on, { "payment-signature": "not-base64-json" }, "u", false);
ok(g4.kind === "deny" && g4.status === 402, "garbage header => 402");
const g5 = await gate(on, { "payment-signature": b64(fake) }, "u", false, mock(true, false) as any);
if (g5.kind === "paid") { const s = await g5.settle(); ok(!s.ok && s.error === "insufficient_funds", "failed settlement => not served"); }

// CDP facilitator auth (throwaway Ed25519 key generated here, never a real one)
{
  const kp = generateKeyPairSync("ed25519"); const jwk: any = kp.privateKey.export({ format: "jwk" });
  const secret = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]).toString("base64");
  const cfg = x402Config({ X402_PAY_TO: PAY, CDP_API_KEY_ID: "test-key-id", CDP_API_KEY_SECRET: secret });
  ok(cfg.facilitator === CDP_FACILITATOR && cfg.network === "eip155:8453" && cfg.cdp?.alg === "EdDSA", "CDP key set => CDP facilitator, Base mainnet, Ed25519 key");
  const h = facilitatorHeaders(cfg, "POST", `${CDP_FACILITATOR}/verify`);
  const [hd, pl, sg] = h.Authorization.replace("Bearer ", "").split(".");
  const head = JSON.parse(Buffer.from(hd, "base64url").toString()), claims = JSON.parse(Buffer.from(pl, "base64url").toString());
  ok(head.alg === "EdDSA" && head.kid === "test-key-id" && /^[0-9a-f]{32}$/.test(head.nonce) && claims.iss === "cdp" && claims.sub === "test-key-id" && claims.uris[0] === "POST api.cdp.coinbase.com/platform/v2/x402/verify" && claims.exp - claims.nbf === 120, "CDP JWT: header kid/nonce, claims iss/sub/uris, 120 s");
  ok(edVerify(null, Buffer.from(`${hd}.${pl}`), kp.publicKey, Buffer.from(sg, "base64url")), "CDP JWT signature verifies with the key's public half");
  const t2 = facilitatorHeaders(cfg, "POST", `${CDP_FACILITATOR}/verify`).Authorization;
  ok(t2 !== h.Authorization, "a fresh JWT per request (new nonce)");
  ok(!facilitatorHeaders({ ...cfg, facilitator: "https://x402.org/facilitator" }, "POST", "https://x402.org/facilitator/verify").Authorization, "CDP JWT is only sent to api.cdp.coinbase.com");
  ok(cdpKey("id", "not-a-key") === null && !JSON.stringify(paymentInfo(cfg)).includes(secret.slice(0, 12)), "bad secret => no key; payment info never contains the secret");
  const half = x402Config({ X402_PAY_TO: PAY, CDP_API_KEY_ID: "test-key-id" });
  ok(half.payTo === null && /incomplete/.test(String(paymentInfo(half).note)) && x402Config({ X402_PAY_TO: PAY }).payTo === null, "mainnet without facilitator credentials => payments stay off (no unsettleable 402)");
  ok(paymentInfo(cfg).status === "live" && paymentInfo(cfg).paidEndpoints?.[0] === "/api/x402/fair", "payments live, paid-only endpoint advertised");
  let seen: any = null; const mockCdp = async (url: string, init: any) => { seen = { url, auth: init.headers.Authorization }; return { ok: true, status: 200, json: async () => ({ isValid: false, invalidReason: "invalid_exact_evm_payload_signature" }) }; };
  const prc = await gate(cfg, {}, "u", true); const acc = prc.kind === "deny" ? unb64(prc.headers["PAYMENT-REQUIRED"]).accepts[0] : null;
  ok(acc?.network === "eip155:8453" && acc.asset === "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" && acc.amount === "1000" && acc.extra.name === "USD Coin", "mainnet 402: Base USDC, 1000 atomic, EIP-712 name 'USD Coin'");
  await gate(cfg, { "payment-signature": b64({ ...fake, accepted: acc }) }, "u", false, mockCdp as any);
  ok(seen?.url === `${CDP_FACILITATOR}/verify` && /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(seen.auth), "verify goes to CDP /verify with a Bearer JWT");
}

if (process.argv.includes("--live-facilitator")) {
  const live = await gate({ ...on, facilitator: "https://x402.org/facilitator" }, { "payment-signature": b64(fake) }, "https://navigator-stocks.up.railway.app/api/fair/NVDAc", false);
  ok(live.kind === "deny" && live.status === 402, `live x402.org testnet facilitator rejects an unsigned payment (${live.kind === "deny" ? JSON.stringify(live.body.error ?? live.body).slice(0, 120) : live.kind})`);
}

// MCP
const ctx = { snap: () => snap, origin: "https://x", corporate: () => null, badges: () => ({}) };
const init = handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, ctx);
ok(init.json.result.protocolVersion === "2025-03-26" && init.json.result.capabilities.tools, "MCP initialize negotiates version");
ok(handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx).status === 202, "MCP notification => 202");
const tl = handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, ctx).json.result.tools.map((t: any) => t.name);
ok(["get_fair_value", "get_gap", "get_swap_link"].every((t) => tl.includes(t)), "MCP tools/list has get_fair_value, get_gap, get_swap_link");
const gg = handleMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_gap", arguments: { symbol: "NVDAc" } } }, ctx).json.result.structuredContent;
ok(gg.cheapNow === true && /31\.7 bps below/.test(gg.answer), "MCP get_gap answers 'is NVDAc cheap now?'");
const sl = handleMcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_swap_link", arguments: { symbol: "NVDA", side: "sell", amount: 0.5 } } }, ctx).json.result.structuredContent;
ok(sl.url === "https://x/swap?symbol=NVDAc&side=sell&amount=0.5", "MCP get_swap_link builds prefilled link");
ok(handleMcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_fair_value", arguments: { symbol: "ZZZ" } } }, ctx).json.result.isError === true, "MCP unknown symbol => isError");

// alerts: edge-triggered, re-arm at half threshold
const t0 = Date.now() - 3600_000; const row = (i: number, gap: number) => ({ t: t0 + i * 60_000, dex: 100 * (1 + gap / 1e4), fair: 100 });
const h = { rows: { NVDAc: [row(0, -5), row(1, -35), row(2, -40), row(3, -20), row(4, -10), row(5, -31), row(6, 0)] } };
const ev = events(h, "NVDAc", 30, "https://x", t0 - 1);
ok(ev.length === 2 && ev[1].gapBps === -35 && ev[0].gapBps === -31 && ev[0].url.endsWith("side=buy"), "alerts: fires on crossing, not on every minute; re-arms after recovery to half");

// corporate action: dividend between record date and multiplier change
const pb = new PartnerBadges("/tmp/navigator-test-partners", () => []);
pb.c.events = [{ token: "0xabc", ticker: "NVDAc", type: "dividend", status: "predicted", perShare: 0.25, recordDate: "2026-12-02", payableDate: "2026-12-23", expectedAdjustmentDate: "2026-12-23", secUrl: null, quoted: null, description: null }];
const before = pb.corporate("0xABC", 157, 45, new Date("2026-12-01T12:00:00Z")); const during = pb.corporate("0xabc", 157, 45, new Date("2026-12-05T12:00:00Z")); const after = pb.corporate("0xabc", 157, 45, new Date("2026-12-24T12:00:00Z"));
ok(before?.pendingNow === false && before.pendingBps === 15.9, "dividend: announced, ~15.9 bps of a $157 token");
ok(during?.pendingNow === true, "dividend: after record date, before multiplier change => pending (fair understated)");
ok(after === null, "dividend: gone once the multiplier date passed");

// fills
ok(score("buy", 157.0, 157.05) > 0 && score("sell", 157.0, 157.05) < 0, "fill score: + = better than fair");
ok(Math.abs(score("buy", 156.98, 157.03) - 3.2) < 0.05, "fill score in bps");
ok(shortAddr("0x591654510aD50e9Ee108B9b44a0ee4A9875F3E74") === "0x5916…3E74", "wallets truncated");

console.log(fails ? `\n${fails} FAILED` : "\nall passed"); process.exit(fails ? 1 : 0);
