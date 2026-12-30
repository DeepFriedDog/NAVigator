/**
 * Distribution-test free mode: MCP tools and the HTTP guard routes stay free (rate-limited)
 * so a first caller is not turned away by x402. Paid /api/x402/* twins still settle if someone pays.
 *
 * FREE_MODE=1|true|on   force on
 * FREE_MODE=0|false|off force off (re-enable payment without a code change)
 * unset                 on until FREE_UNTIL (default 2027-01-31, inclusive UTC)
 */
export const FREE_UNTIL_DEFAULT = "2027-01-31";

export function freeUntil(env: Record<string, string | undefined> = process.env): string {
  const u = (env.FREE_UNTIL ?? "").trim();
  return /^\d{4}-\d{2}-\d{2}/.test(u) ? u.slice(0, 10) : FREE_UNTIL_DEFAULT;
}

export function freeMode(env: Record<string, string | undefined> = process.env, now: Date = new Date()): boolean {
  const v = (env.FREE_MODE ?? "").trim().toLowerCase();
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  const end = Date.parse(`${freeUntil(env)}T23:59:59.999Z`);
  if (!Number.isFinite(end)) return true;
  return now.getTime() <= end;
}

export function freeModeInfo(env: Record<string, string | undefined> = process.env, now: Date = new Date()) {
  const on = freeMode(env, now);
  const until = freeUntil(env);
  return {
    on,
    until,
    env: (env.FREE_MODE ?? "").trim() || null,
    note: on
      ? `Distribution test: MCP tools and HTTP guard routes are free until ${until} UTC (rate-limited per IP). Set FREE_MODE=0 to turn payment back on. x402 routes still accept payment.`
      : `Free mode is off. MCP basic tools use the daily cap; check_swaps, get_exit_curve and signed check_swap convert to paid x402 HTTP. Guard free-tier over the per-minute cap answers 402.`,
  };
}
