/**
 * Client IP and country for the US geo-block and the per-IP rate limits. Pure functions (no I/O) so they are testable.
 *
 * Railway's edge sets X-Real-IP to the client address and replaces (does not extend) X-Forwarded-For; a client-sent value
 * of either is ignored there (checked live). We still do not trust the LEFTMOST X-Forwarded-For entry, which is the one a
 * client controls behind any proxy that appends: order is X-Real-IP, then the RIGHTMOST X-Forwarded-For entry (appended by
 * the nearest proxy), then the socket address.
 *
 * Country order: dev-only ?geo=XX override (off unless GEO_DEV_OVERRIDE=1 AND not production), then edge country headers only
 * if GEO_TRUST_COUNTRY_HEADERS=1 (a client can send cf-ipcountry etc. itself; Railway does not set them), then the offline
 * IP lookup. Defaults are the safe ones: no override, no header trust.
 */
type Headers = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[v.length - 1] : v);

const norm = (s: string | undefined | null) => (s ?? "").trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
const IPISH = /^[0-9a-fA-F:.]{3,45}$/;

export function clientIpFrom(headers: Headers, socketAddr: string | undefined | null): string | null {
  const real = norm(one(headers["x-real-ip"]));
  if (real && IPISH.test(real)) return real;
  const xff = headers["x-forwarded-for"];
  const parts = (Array.isArray(xff) ? xff.join(",") : xff ?? "").split(",").map(norm).filter(Boolean);
  const last = parts[parts.length - 1];
  if (last && IPISH.test(last)) return last;
  return norm(socketAddr) || null;
}

export interface GeoEnv { GEO_DEV_OVERRIDE?: string; GEO_TRUST_COUNTRY_HEADERS?: string; NODE_ENV?: string; RAILWAY_ENVIRONMENT_ID?: string; RAILWAY_PROJECT_ID?: string; RAILWAY_ENVIRONMENT?: string }
/** The ?geo=XX override needs an explicit dev flag and is refused on Railway or when NODE_ENV=production. */
export function geoOverrideAllowed(env: GeoEnv): boolean {
  if (env.GEO_DEV_OVERRIDE !== "1") return false;
  return env.NODE_ENV !== "production" && !env.RAILWAY_ENVIRONMENT_ID && !env.RAILWAY_PROJECT_ID && !env.RAILWAY_ENVIRONMENT;
}

export function countryFrom(a: {
  headers: Headers; query: string | null; socketAddr: string | undefined | null; env: GeoEnv;
  countryHeaders: string[]; lookup: (ip: string) => string | null;
}): { cc: string | null; via: string } {
  if (a.query && geoOverrideAllowed(a.env)) return { cc: a.query.toUpperCase(), via: "dev override" };
  if (a.env.GEO_TRUST_COUNTRY_HEADERS === "1") {
    for (const h of a.countryHeaders) { const v = one(a.headers[h]); if (typeof v === "string" && v && v !== "XX") return { cc: v.toUpperCase(), via: h }; }
  }
  const ip = clientIpFrom(a.headers, a.socketAddr);
  if (ip) { const c = a.lookup(ip); if (c) return { cc: c.toUpperCase(), via: "ip lookup" }; }
  return { cc: null, via: "unknown" };
}
