/**
 * Coinbase Developer Platform (CDP) API auth for the x402 facilitator, with no SDK dependency.
 * Same JWT as @coinbase/cdp-sdk generateJwt (used by @coinbase/x402's facilitator config): a fresh JWT per request,
 * bound to "METHOD host/path", valid 120 s. Supports Ed25519 secrets (base64, 64 bytes = seed + public key) and
 * EC (PEM, ES256) secrets. The secret is read from env by the caller and is never logged or returned.
 */
import { createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export interface CdpKey { id: string; alg: "EdDSA" | "ES256"; key: KeyObject }

export function cdpKey(id: string | undefined, secret: string | undefined): CdpKey | null {
  if (!id || !secret) return null;
  const s = secret.trim().replace(/\\n/g, "\n");
  try {
    if (s.includes("BEGIN")) return { id, alg: "ES256", key: createPrivateKey(s) };
    const raw = Buffer.from(s, "base64");
    if (raw.length !== 64) return null;
    const key = createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", d: b64u(raw.subarray(0, 32)), x: b64u(raw.subarray(32)) }, format: "jwk" });
    return { id, alg: "EdDSA", key };
  } catch { return null; }
}

/** Bearer JWT for one CDP REST request, e.g. ("POST", "https://api.cdp.coinbase.com/platform/v2/x402/verify"). */
export function cdpJwt(k: CdpKey, method: string, url: string, expiresIn = 120): string {
  const u = new URL(url);
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: k.alg, kid: k.id, typ: "JWT", nonce: randomBytes(16).toString("hex") };
  const claims = { sub: k.id, iss: "cdp", uris: [`${method.toUpperCase()} ${u.host}${u.pathname}`], iat: now, nbf: now, exp: now + expiresIn };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
  const sig = k.alg === "EdDSA" ? sign(null, Buffer.from(input), k.key) : sign("sha256", Buffer.from(input), { key: k.key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64u(sig)}`;
}
