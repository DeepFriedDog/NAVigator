/**
 * Base Builder Codes (ERC-8021) attribution. Phase 2 appends this suffix to EVERY agent transaction
 * (viem wallet client `dataSuffix`), so onchain activity counts toward the hackathon's onchain-traction score.
 * Phase 1: computed for display only; no transactions are sent.
 */
import { Attribution } from "ox/erc8021";

export function builderCode(): string | null {
  const c = (process.env.BUILDER_CODE ?? "").trim();
  return /^bc_[a-z0-9]+$/i.test(c) ? c : null;
}
export function dataSuffix(code = builderCode()): `0x${string}` | null {
  return code ? (Attribution.toDataSuffix({ codes: [code] }) as `0x${string}`) : null;
}
