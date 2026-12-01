/** US equity session helpers. usMarketOpen copied/adapted from scalp_short hip3-spread-monitor. */
function etParts(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(now);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { weekday: g("weekday"), ymd: `${g("year")}-${g("month")}-${g("day")}`, mins: (Number(g("hour")) % 24) * 60 + Number(g("minute")) };
}

/** Regular session: 09:30-16:00 America/New_York, Mon-Fri, minus listed holidays. */
export function usMarketOpen(now: Date, holidays: string[] = []): boolean {
  const { weekday, ymd, mins } = etParts(now);
  if (weekday === "Sat" || weekday === "Sun" || holidays.includes(ymd)) return false;
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

/**
 * Session of the Coinbase/Chainlink tokenized-equity NAV feed, which runs 24/5
 * (observed 2026-11-30/12-01: it kept printing ~0.5% steps all weeknight).
 *  - "regular":  US regular hours
 *  - "extended": weekday outside regular hours (Sun 20:00 ET -> Fri 20:00 ET); feed is live
 *  - "weekend":  Fri 20:00 ET -> Sun 20:00 ET; feed holds its last print
 *  - "holiday":  listed US market holiday (ET date); feed holds its last print
 */
export type FeedSession = "regular" | "extended" | "weekend" | "holiday";
export function usFeedSession(now: Date, holidays: string[] = []): FeedSession {
  const { weekday, ymd, mins } = etParts(now);
  if (holidays.includes(ymd)) return "holiday";
  if (weekday === "Sat") return "weekend";
  if (weekday === "Fri" && mins >= 20 * 60) return "weekend";
  if (weekday === "Sun" && mins < 20 * 60) return "weekend";
  return usMarketOpen(now, holidays) ? "regular" : "extended";
}

export const SESSION_LABEL: Record<FeedSession, string> = {
  regular: "US market open",
  extended: "US off-hours (NAV feed live 24/5)",
  weekend: "weekend (NAV holds last print)",
  holiday: "US holiday (NAV holds last print)",
};
