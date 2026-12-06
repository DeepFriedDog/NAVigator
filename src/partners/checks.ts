/**
 * Independent token checks applied inside the Fair Swap quote (Proof of Stock issuer list + look-alike check,
 * keldrin identity / issuance / NAV-feed checks, corporate actions). Pure function over PartnerBadges.badges() output.
 * block = the server refuses to build the swap; warn = shown next to the quote; unknown = could not be verified.
 */
export type CheckState = "pass" | "warn" | "block" | "unknown";
export interface CheckItem { id: string; state: CheckState; text: string; via: string; link?: string }

export function tradeChecks(b: any, opts: { paused?: boolean } = {}) {
  const items: CheckItem[] = [];
  const p = b?.proofOfStock, k = b?.keldrin, c = b?.corporateAction;
  if (opts.paused) items.push({ id: "paused", state: "block", text: "Token paused by the issuer (corporate action in progress)", via: "onchain" });
  if (!p) items.push({ id: "issuer_list", state: "unknown", text: "Issuer list not checked yet", via: "Proof of Stock" });
  else if (p.impostor === true) items.push({ id: "impostor", state: "block", text: "Look-alike token: this address is not the issuer's token", via: "Proof of Stock", link: p.link });
  else if (p.listed === false) items.push({ id: "issuer_list", state: "block", text: "Not on the issuer's token list", via: "Proof of Stock", link: p.link });
  else if (p.listed === true) items.push({ id: "issuer_list", state: "pass", text: "Issuer-listed token, no look-alike", via: "Proof of Stock", link: p.link });
  else items.push({ id: "issuer_list", state: "unknown", text: "Issuer list could not be read", via: "Proof of Stock", link: p.link });
  if (!k) items.push({ id: "keldrin", state: "unknown", text: "keldrin checks not loaded yet", via: "keldrin" });
  else if (k.status === "all_checks_passed") items.push({ id: "keldrin", state: "pass", text: `All ${k.pass ?? ""} keldrin checks passed`.replace("  ", " "), via: "keldrin", link: k.link });
  else if ((k.fail ?? 0) > 0) items.push({ id: "keldrin", state: "warn", text: `${k.fail} keldrin check${k.fail === 1 ? "" : "s"} failed${k.reasons?.length ? ": " + k.reasons.filter((r: any) => r.result === "fail").map((r: any) => String(r.check).replace(/_/g, " ")).join(", ") : ""}`, via: "keldrin", link: k.link });
  else if (k.status === "review_required") items.push({ id: "keldrin", state: "warn", text: `${k.pass ?? 0} keldrin checks passed, ${k.review ?? 0} need a look${k.reasons?.length ? " (" + k.reasons.filter((r: any) => r.result === "review").map((r: any) => String(r.check).replace(/_/g, " ")).join(", ") + ")" : ""}`, via: "keldrin", link: k.link });
  else items.push({ id: "keldrin", state: "unknown", text: `keldrin: ${String(k.status ?? "unknown").replace(/_/g, " ")}`, via: "keldrin", link: k.link });
  const nav = k?.nav;
  if (nav) items.push({ id: "nav_feed", state: nav.staleness === "fresh" || nav.staleness === "expected_closed" ? "pass" : nav.staleness === "unexpectedly_stale" ? "warn" : "unknown",
    text: nav.staleness === "expected_closed" ? "Official NAV held at its last print (markets closed, as expected)" : nav.staleness === "fresh" ? "Official NAV feed fresh" : nav.staleness === "unexpectedly_stale" ? "Official NAV feed is unexpectedly stale" : "Official NAV freshness unknown", via: "keldrin", link: nav.link });
  if (c) items.push({ id: "corporate_action", state: "warn", text: c.type === "dividend" ? `Dividend${c.perShare ? ` $${c.perShare}/share` : ""}: multiplier change expected around ${c.expectedAdjustmentDate ?? "–"}${c.pendingNow ? `; fair may read low by ~${c.pendingBps ?? "?"} bps until then` : ""}` : `${c.type} expected around ${c.expectedAdjustmentDate ?? "–"}`, via: "keldrin", link: c.url });
  const verdict: "ok" | "warn" | "block" = items.some((i) => i.state === "block") ? "block" : items.some((i) => i.state === "warn") ? "warn" : "ok";
  const blockReason = items.find((i) => i.state === "block")?.text ?? null;
  return { verdict, blockReason, items };
}
