/**
 * Signed guard reports (opt-in). A guard or batch result can carry `report: { sha256, sig, keyId, signedAt, alg }`
 * so a consumer can prove later that NAVigator produced exactly this answer.
 *
 *   canonical JSON : object keys sorted (by UTF-16 code unit) at every level, no whitespace, undefined values dropped,
 *                    numbers and strings exactly as JSON.stringify writes them (the same rule as RFC 8785 for our data)
 *   signed document: the result with `report` = { keyId, signedAt, alg } (so those three fields are covered too)
 *   digest         : SHA-256 of the canonical UTF-8 bytes (hex in report.sha256)
 *   signature      : Ed25519 over the 32 digest bytes (base64 in report.sig)
 *
 * The private key lives only in the REPORT_SIGNING_KEY environment variable (PKCS8 DER, base64) and is never logged or
 * returned. The public key is published at /.well-known/navigator-report-key.json. With no key, results stay unsigned.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

export const REPORT_ALG = "Ed25519";

export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x === undefined ? null : x)).join(",") + "]";
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
  }
  return "null";
}

const digestOf = (doc: unknown) => createHash("sha256").update(canonicalJson(doc), "utf8").digest();

export interface ReportMeta { sha256: string; sig: string; keyId: string; signedAt: string; alg: string }

export class ReportSigner {
  private priv: KeyObject | null = null;
  readonly keyId: string | null;
  constructor(keyB64: string | undefined | null, keyId: string | undefined | null) {
    this.keyId = keyId?.trim() || null;
    if (keyB64?.trim() && this.keyId) {
      try { this.priv = createPrivateKey({ key: Buffer.from(keyB64.trim(), "base64"), format: "der", type: "pkcs8" }); } catch { this.priv = null; }
      if (this.priv && this.priv.asymmetricKeyType !== "ed25519") this.priv = null;
    }
  }
  get available() { return !!this.priv; }
  /** Public-key document (safe to publish). Null when no key is configured. */
  publicDoc(origin: string) {
    if (!this.priv) return null;
    const pub = createPublicKey(this.priv);
    return {
      keyId: this.keyId, alg: REPORT_ALG, digest: "sha256",
      publicKey: { format: "raw-base64url", value: (pub.export({ format: "jwk" }) as any).x },
      spki: { format: "der-base64", value: pub.export({ type: "spki", format: "der" }).toString("base64") },
      signs: "The 32-byte SHA-256 digest of the canonical JSON of the result with report = { keyId, signedAt, alg } (sha256 and sig removed).",
      canonicalization: "JSON with object keys sorted at every level, no whitespace, undefined dropped, numbers and strings as JSON.stringify writes them.",
      appliesTo: ["GET /api/guard?signed=1", "GET /api/guard/batch?signed=1", "GET /api/x402/guard?signed=1", "GET /api/x402/guard/batch?signed=1", "MCP check_swap / check_swaps with signed: true"],
      rotation: "The key id changes when the key is rotated and the new public key is published here under the new id. Reports signed earlier stay verifiable with the key id they name; keep the public key you verified against. A report whose keyId is not listed here should be treated as unverified.",
      verify: `${origin}/#developers`, repository: "https://github.com/DeepFriedDog/NAVigator",
      note: "A signature shows NAVigator produced this exact result at signedAt. It does not make the price quality check investment advice, and it does not vouch for any later price.",
    };
  }
  /** Returns the body with a `report` block. Never throws: on any failure returns the body unsigned with a note. */
  sign<T extends object>(body: T, now = new Date()): T & { report: ReportMeta | null; reportNote?: string } {
    if (!this.priv || !this.keyId) return { ...body, report: null, reportNote: "Report signing is not configured on this server, so this result is unsigned." };
    try {
      const meta = { keyId: this.keyId, signedAt: now.toISOString(), alg: REPORT_ALG };
      const d = digestOf({ ...body, report: meta });
      return { ...body, report: { ...meta, sha256: d.toString("hex"), sig: sign(null, d, this.priv).toString("base64") } };
    } catch { return { ...body, report: null, reportNote: "Report signing failed, so this result is unsigned." }; }
  }
}

/** Verify a signed result against a public key (KeyObject, SPKI DER base64 or raw base64url). */
export function verifyReport(signed: any, publicKey: KeyObject | string): { ok: boolean; reason?: string } {
  const r = signed?.report;
  if (!r || typeof r !== "object" || !r.sig || !r.sha256) return { ok: false, reason: "no signature" };
  const { sha256, sig, ...meta } = r;
  const { report: _drop, ...body } = signed;
  const d = digestOf({ ...body, report: meta });
  if (d.toString("hex") !== sha256) return { ok: false, reason: "digest mismatch: the result was changed after signing" };
  try {
    const key = typeof publicKey === "string"
      ? (/^[A-Za-z0-9_-]{43}$/.test(publicKey) ? createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" }) : createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }))
      : publicKey;
    return verify(null, d, key, Buffer.from(sig, "base64")) ? { ok: true } : { ok: false, reason: "signature does not match" };
  } catch { return { ok: false, reason: "signature could not be checked" }; }
}