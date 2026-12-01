// Checks CDP facilitator auth: GET /supported with a fresh JWT. Prints status and the supported kinds only (never the secret or JWT).
import { cdpJwt, cdpKey } from "../src/api/cdp-auth.js";
const base = (process.env.X402_FACILITATOR_URL || "https://api.cdp.coinbase.com/platform/v2/x402").replace(/\/$/, "");
const k = cdpKey(process.env.CDP_API_KEY_ID, process.env.CDP_API_KEY_SECRET);
if (!k) { console.log("CDP key missing or invalid format"); process.exit(1); }
console.log("key type", k.alg);
for (const auth of [true, false]) {
  const r = await fetch(`${base}/supported`, { headers: auth ? { Authorization: `Bearer ${cdpJwt(k, "GET", `${base}/supported`)}` } : {} });
  const t = await r.text();
  console.log(auth ? "with JWT" : "no auth", r.status, t.slice(0, auth ? 1500 : 200));
}
