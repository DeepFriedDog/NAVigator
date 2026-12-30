/**
 * Paid calls, read from chain: every USDC transfer into the x402 payTo address on Base that is an x402 payment, split into
 * outside traction, automated/verifier payers, and team tests. Pure over the Treasury's inflow log (no I/O), so the same
 * numbers back /api/paid-calls, the /paid-calls page and the tests.
 *
 * An inflow counts as a paid call when this server settled it (its settlement tx hash), or when the transfer was made with an
 * EIP-3009 authorization (USDC AuthorizationUsed in the same tx, as the x402 "exact" scheme does) for exactly one route price.
 * Anything else sent to the treasury is listed as another inflow and never counted.
 * Payments from the builder's own wallets are marked "team test" and excluded from outside totals. Those wallets are stored
 * as sha256(lowercase address) so the repo does not publish them; the page still shows every payment with its Basescan link.
 * Known directory verifiers and automated micropayment wallets are a separate "automated" bucket and also never count as
 * outside/organic customers.
 */
import { createHash } from "node:crypto";
import type { Inflow } from "./treasury.js";

/** sha256 of the lowercase team wallet addresses (2 wallets). */
export const TEAM_WALLET_HASHES = new Set([
  "8ac1f4761959b6cf63e9945b0a9f13f563ea9bb332c2233095b66978331ab2c8",
  "4d9df57bbbc77256f90d5b7fb2e130165b430bcea77317ee9dd43e23c0703f4c",
]);
export const isTeamWallet = (addr: string, hashes: Set<string> = TEAM_WALLET_HASHES) => hashes.has(createHash("sha256").update(String(addr).toLowerCase()).digest("hex"));
export const shortAddr = (a: string) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** Public on-chain payers that are directory verifiers, crawlers or automated micropayment bots — never "outside". */
export const AUTOMATED_PAYERS: Record<string, { label: string }> = {
  "0xeda6e1203f26d0e68a0d57c10317ae03a093d776": { label: "automated payer (high-volume micropayments)" },
  "0x171d8021b98c53dcbb3c9c30cbbbeb1b01850fca": { label: "PayAPI Market test wallet" },
  "0xa1d1c0cf717402ff3651aa4873ccf96410b01978": { label: "SettledScout crawler" },
};
export const isAutomatedPayer = (addr: string, extra: Record<string, { label: string }> = AUTOMATED_PAYERS) => !!extra[String(addr).toLowerCase()];
export const automatedLabel = (addr: string, extra: Record<string, { label: string }> = AUTOMATED_PAYERS) => extra[String(addr).toLowerCase()]?.label ?? null;

export interface RoutePrice { route: string; atomic: string }
export interface PaidCallsOpts { payTo: string; origin: string; prices: RoutePrice[]; scannedThroughBlock: number; error?: string | null; syncedAt?: number | null; teamHashes?: Set<string>; automated?: Record<string, { label: string }>; limit?: number }
export type PayerBucket = "outside" | "team" | "automated";

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

export function paidCalls(inflows: Inflow[], o: PaidCallsOpts) {
  const team = o.teamHashes ?? TEAM_WALLET_HASHES;
  const auto = o.automated ?? AUTOMATED_PAYERS;
  const byAtomic = new Map<number, string[]>();
  for (const p of o.prices) { const k = Number(p.atomic); byAtomic.set(k, [...(byAtomic.get(k) ?? []), p.route]); }
  const rows = [...inflows].sort((a, b) => b.block - a.block || a.tx.localeCompare(b.tx)).map((f) => {
    const atomic = Math.round(f.usd * 1e6);
    const routes = byAtomic.get(atomic) ?? null;
    const paid = f.x402 || (f.auth === true && !!routes);
    const teamTest = isTeamWallet(f.from, team);
    const automated = !teamTest && isAutomatedPayer(f.from, auto);
    const bucket: PayerBucket = teamTest ? "team" : automated ? "automated" : "outside";
    return { f, atomic, routes, paid, teamTest, automated, bucket, automatedLabel: automated ? automatedLabel(f.from, auto) : null };
  });
  const calls = rows.filter((r) => r.paid);
  const outside = calls.filter((r) => r.bucket === "outside"), teamRows = calls.filter((r) => r.bucket === "team"), autoRows = calls.filter((r) => r.bucket === "automated"), other = rows.filter((r) => !r.paid);
  const usd = (a: typeof rows) => round6(a.reduce((s, r) => s + r.f.usd, 0));
  const payers = (a: typeof rows) => {
    const m = new Map<string, { address: string; calls: number; usdc: number; teamTest: boolean; automated: boolean; bucket: PayerBucket; label: string | null }>();
    for (const r of a) {
      const k = r.f.from.toLowerCase();
      const e = m.get(k) ?? { address: shortAddr(r.f.from), calls: 0, usdc: 0, teamTest: r.teamTest, automated: r.automated, bucket: r.bucket, label: r.automatedLabel };
      e.calls++; e.usdc = round6(e.usdc + r.f.usd); m.set(k, e);
    }
    return [...m.values()].sort((x, y) => y.calls - x.calls);
  };
  const time = (ts: number | null) => (ts ? new Date(ts * 1000).toISOString() : null);
  const recent = calls.slice(0, o.limit ?? 50).map((r) => ({
    tx: r.f.tx, url: `https://basescan.org/tx/${r.f.tx}`, block: r.f.block, time: time(r.f.ts), from: shortAddr(r.f.from), usdc: r.f.usd,
    route: r.routes ? r.routes.join(" or ") : "x402 payment", teamTest: r.teamTest, automated: r.automated, bucket: r.bucket, label: r.automatedLabel, settledHere: r.f.x402,
  }));
  const pc = payers(calls);
  return {
    payTo: o.payTo, network: "eip155:8453", asset: "USDC", scannedThroughBlock: o.scannedThroughBlock, syncedAt: o.syncedAt ? new Date(o.syncedAt).toISOString() : null, error: o.error ?? null,
    outside: { calls: outside.length, payers: payers(outside).length, usdc: usd(outside), note: "Paid x402 calls that are not team tests and not known automated/verifier wallets." },
    automated: { calls: autoRows.length, payers: payers(autoRows).length, usdc: usd(autoRows), wallets: payers(autoRows).map((p) => ({ address: p.address, label: p.label, calls: p.calls })), note: "Directory verifiers, crawlers and automated micropayment wallets. Shown here, never counted as outside/organic customers." },
    teamTest: { calls: teamRows.length, usdc: usd(teamRows), wallets: payers(teamRows).map((p) => p.address), note: "Payments from the builder's own wallets while testing. Shown here, never counted as traction." },
    all: { calls: calls.length, payers: pc.length, usdc: usd(calls) },
    otherInflows: { count: other.length, usdc: usd(other), note: "USDC sent to the treasury without an x402 payment. Not counted." },
    payers: pc,
    recent,
    prices: Object.fromEntries(o.prices.map((p) => [p.route, Number(p.atomic) / 1e6])),
    method: "Read from Base: USDC Transfer logs into the payTo address. A paid call is a transfer this server settled for an x402 request, or an EIP-3009 authorized transfer (USDC AuthorizationUsed in the same tx) for exactly one route price. Team test = builder wallets. Automated = known verifiers/crawlers/micropayment bots (PayAPI Market, SettledScout, and the 0xEDA6…d776 automated payer). Both are excluded from outside totals. Other inflows are listed and not counted.",
    firstCall: firstCallSnippets(o.origin),
    mcp: `${o.origin}/mcp`,
  };
}

export function firstCallSnippets(origin: string) {
  const url = `${origin}/api/x402/fair/NVDAc`;
  return {
    curl: `curl -i ${url}`,
    curlNote: "Answers HTTP 402 with the x402 v2 requirements in the PAYMENT-REQUIRED header (exact scheme, USDC on Base, $0.001).",
    fetch: [
      "// npm i @x402/fetch @x402/evm viem",
      'import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";',
      'import { ExactEvmScheme } from "@x402/evm";',
      'import { privateKeyToAccount } from "viem/accounts";',
      "",
      "const account = privateKeyToAccount(process.env.PAYER_KEY); // a wallet holding a little USDC on Base",
      'const pay = wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network: "eip155:8453", client: new ExactEvmScheme(account) }] });',
      `const res = await pay("${url}"); // pays $0.001 USDC`,
      "console.log(await res.json());",
    ].join("\n"),
  };
}
