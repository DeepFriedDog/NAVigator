/**
 * Durable own-usage log. Railway logs do not name the MCP tool and vanish after ~8 days.
 * One JSONL line per meaningful request under PERSIST_DIR/usage/YYYY-MM-DD.jsonl (volume when PERSIST_DIR is set).
 * Caller id is a truncated sha256 of IP + salt — raw IPs are never stored.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";

export type UsageKind = "handshake" | "tool_call" | "http";
export type CallerClass = "bot" | "likely-real";

export interface UsageEvent {
  ts: number;
  route: string;
  method: string;
  mcpMethod: string | null;
  mcpTool: string | null;
  ua: string;
  callerId: string;
  kind: UsageKind;
  class: CallerClass;
  paymentAttached: boolean;
  paymentSettled: boolean;
  status: number;
  latencyMs: number;
}

const HANDSHAKE = new Set([
  "initialize", "notifications/initialized", "ping", "tools/list", "resources/list", "prompts/list",
]);

const BOT_RES: RegExp[] = [
  /glama/i, /kitscout/i, /agentnative/i, /faceabot/i, /facebookexternalhit/i,
  /mcpbeat/i, /mcp-scanner/i, /mcpjunkie/i, /mcprush/i, /mcp\.so/i,
  /googlebot/i, /bingbot/i, /yandexbot/i, /baiduspider/i, /semrush/i, /ahrefs/i, /dotbot/i,
  /\bbot\b/i, /crawler/i, /spider/i, /scrap(e|er|ing)/i,
  /uptime/i, /pingdom/i, /healthcheck/i, /better(up)?time/i, /statuscake/i,
  /newrelic/i, /datadog/i, /\bprobe\b/i, /site24x7/i, /uptimerobot/i,
];

export function classifyUa(ua: string): CallerClass {
  const s = String(ua ?? "").trim();
  if (!s || s === "-") return "bot";
  return BOT_RES.some((r) => r.test(s)) ? "bot" : "likely-real";
}

export function usageKind(mcpMethod: string | null | undefined): UsageKind {
  if (!mcpMethod) return "http";
  if (HANDSHAKE.has(mcpMethod)) return "handshake";
  if (mcpMethod === "tools/call") return "tool_call";
  return "http";
}

export function hashCaller(ip: string | null | undefined, env: Record<string, string | undefined> = process.env): string {
  const salt = env.USAGE_SALT || "navigator-usage-v1";
  const raw = ip && ip !== "?" ? ip : "unknown";
  return createHash("sha256").update(`${salt}\0${raw}`).digest("hex").slice(0, 16);
}

export function shouldLogPath(pathname: string): boolean {
  const p = pathname || "/";
  if (p === "/healthz") return false;
  if (p.startsWith("/icons/") || p.startsWith("/fonts/") || p.startsWith("/assets/")) return false;
  if (/\.(css|js|png|svg|ico|woff2?|map|jpg|webp)$/i.test(p)) return false;
  return true;
}

/**
 * Node does not expose headers passed only to writeHead() via getHeader().
 * Always setHeader first so the usage log (and anything else) can read them after the response is sent.
 */
export function applyHeaders(res: ServerResponse, headers: Record<string, string | number | readonly string[]>) {
  for (const [k, v] of Object.entries(headers)) {
    if (v == null || v === "") continue;
    res.setHeader(k, v);
  }
}

/** True when this response carried an x402 PAYMENT-RESPONSE (settlement). Case-insensitive. */
export function hasPaymentResponse(res: ServerResponse): boolean {
  const v = res.getHeader("payment-response");
  if (v == null) return false;
  if (Array.isArray(v)) return v.some((x) => String(x).length > 0);
  return String(v).length > 0;
}

const ymd = (t: number) => new Date(t).toISOString().slice(0, 10);

interface DayAgg {
  requests: number;
  handshake: number;
  toolCalls: number;
  http: number;
  bots: number;
  likelyReal: number;
  paidAttached: number;
  paidSettled: number;
  byTool: Record<string, number>;
  byRoute: Record<string, number>;
  callers: Set<string>;
  realCallers: Set<string>;
}

function emptyDay(): DayAgg {
  return { requests: 0, handshake: 0, toolCalls: 0, http: 0, bots: 0, likelyReal: 0, paidAttached: 0, paidSettled: 0, byTool: {}, byRoute: {}, callers: new Set(), realCallers: new Set() };
}

function bump(d: DayAgg, e: UsageEvent) {
  d.requests++;
  if (e.kind === "handshake") d.handshake++;
  else if (e.kind === "tool_call") d.toolCalls++;
  else d.http++;
  if (e.class === "bot") d.bots++; else d.likelyReal++;
  if (e.paymentAttached) d.paidAttached++;
  if (e.paymentSettled) d.paidSettled++;
  const route = e.route.slice(0, 120);
  d.byRoute[route] = (d.byRoute[route] ?? 0) + 1;
  if (e.mcpTool) d.byTool[e.mcpTool] = (d.byTool[e.mcpTool] ?? 0) + 1;
  d.callers.add(e.callerId);
  if (e.class === "likely-real" && e.kind === "tool_call") d.realCallers.add(e.callerId);
}

export class UsageStore {
  private days = new Map<string, DayAgg>();
  /** callerId -> UTC days seen (bounded window). */
  private callerDays = new Map<string, Set<string>>();
  persistOk = true;
  persistNote: string | null = null;
  constructor(private dir: string, lookbackDays = 30) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (e: any) {
      this.persistOk = false;
      this.persistNote = `could not create usage dir: ${String(e?.message ?? e).slice(0, 120)}`;
    }
    this.load(lookbackDays);
  }
  private load(lookbackDays: number) {
    if (!fs.existsSync(this.dir)) return;
    const cut = Date.now() - lookbackDays * 86400_000;
    let files: string[] = [];
    try { files = fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort(); } catch { return; }
    for (const f of files) {
      const day = f.slice(0, 10);
      if (Date.parse(day + "T00:00:00Z") < cut - 86400_000) continue;
      let text = "";
      try { text = fs.readFileSync(path.join(this.dir, f), "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as UsageEvent;
          if (!e?.ts || e.ts < cut) continue;
          this.ingest(e, false);
        } catch { /* skip a bad line */ }
      }
    }
  }
  private ingest(e: UsageEvent, persist: boolean) {
    const day = ymd(e.ts);
    const d = this.days.get(day) ?? emptyDay();
    bump(d, e);
    this.days.set(day, d);
    const seen = this.callerDays.get(e.callerId) ?? new Set();
    seen.add(day);
    this.callerDays.set(e.callerId, seen);
    if (this.days.size > 40) {
      const keys = [...this.days.keys()].sort();
      for (const k of keys.slice(0, keys.length - 32)) this.days.delete(k);
    }
    if (this.callerDays.size > 50_000) this.callerDays.clear();
    if (persist && this.persistOk) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        const row = { ...e, ua: String(e.ua ?? "").slice(0, 180) };
        fs.appendFileSync(path.join(this.dir, day + ".jsonl"), JSON.stringify(row) + "\n");
      } catch (err: any) {
        this.persistOk = false;
        this.persistNote = `append failed: ${String(err?.message ?? err).slice(0, 120)} (in-memory only until restart)`;
      }
    }
  }
  record(partial: Omit<UsageEvent, "class" | "kind"> & { kind?: UsageKind; class?: CallerClass }) {
    const e: UsageEvent = {
      ...partial,
      ua: String(partial.ua ?? "").slice(0, 180),
      mcpMethod: partial.mcpMethod ? String(partial.mcpMethod).slice(0, 80) : null,
      mcpTool: partial.mcpTool ? String(partial.mcpTool).slice(0, 64) : null,
      route: String(partial.route ?? "/").slice(0, 180),
      kind: partial.kind ?? usageKind(partial.mcpMethod),
      class: partial.class ?? classifyUa(partial.ua),
      latencyMs: Math.max(0, Math.round(partial.latencyMs)),
    };
    this.ingest(e, true);
  }
  summary(now = Date.now()) {
    const today = ymd(now);
    const weekAgo = ymd(now - 7 * 86400_000);
    const days = [...this.days.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, d]) => ({
      day,
      requests: d.requests,
      handshake: d.handshake,
      toolCalls: d.toolCalls,
      http: d.http,
      bots: d.bots,
      likelyReal: d.likelyReal,
      distinctCallers: d.callers.size,
      likelyRealToolCallers: d.realCallers.size,
      paidAttached: d.paidAttached,
      paidSettled: d.paidSettled,
      byTool: d.byTool,
      topRoutes: Object.entries(d.byRoute).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([route, n]) => ({ route, n })),
    }));
    const weekDays = days.filter((d) => d.day >= weekAgo);
    const tools: Record<string, number> = {};
    let weekReq = 0, weekBots = 0, weekReal = 0, weekTools = 0, weekHandshake = 0, weekPaid = 0;
    const weekCallers = new Set<string>();
    for (const [day, d] of this.days) {
      if (day < weekAgo) continue;
      weekReq += d.requests; weekBots += d.bots; weekReal += d.likelyReal; weekTools += d.toolCalls; weekHandshake += d.handshake; weekPaid += d.paidSettled;
      for (const [t, n] of Object.entries(d.byTool)) tools[t] = (tools[t] ?? 0) + n;
      for (const c of d.callers) weekCallers.add(c);
    }
    let repeat = 0, repeatReal = 0;
    for (const [id, set] of this.callerDays) {
      let n = 0;
      for (const d of set) if (d >= weekAgo) n++;
      if (n >= 2) {
        repeat++;
        const last = [...set].sort().at(-1)!;
        const agg = this.days.get(last);
        if (agg?.realCallers.has(id)) repeatReal++;
      }
    }
    const todayAgg = this.days.get(today);
    return {
      persist: { dir: "PERSIST_DIR/usage", ok: this.persistOk, note: this.persistNote },
      today: todayAgg ? { requests: todayAgg.requests, handshake: todayAgg.handshake, toolCalls: todayAgg.toolCalls, bots: todayAgg.bots, likelyReal: todayAgg.likelyReal, distinctCallers: todayAgg.callers.size, paidSettled: todayAgg.paidSettled } : { requests: 0, handshake: 0, toolCalls: 0, bots: 0, likelyReal: 0, distinctCallers: 0, paidSettled: 0 },
      week: {
        requests: weekReq, handshake: weekHandshake, toolCalls: weekTools, bots: weekBots, likelyReal: weekReal,
        distinctCallers: weekCallers.size, repeatCallers: repeat, repeatLikelyRealToolCallers: repeatReal, paidSettled: weekPaid,
        byTool: tools,
      },
      days,
      classification: {
        bot: "Directory scanners (Glama, KitScout, AgentNative, Faceabot, mcprush, …), generic crawlers, uptime probes, empty UA.",
        likelyReal: "Anything else, including curl/python/agent SDKs — may still be a script, but is not a known crawler.",
      },
      note: "Caller id is a truncated hash; raw IPs, headers and payment payloads are never stored. Handshake = MCP initialize/ping/tools/list. A tool call is MCP tools/call.",
    };
  }
}

export function usagePageHtml(): string {
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="theme-color" content="#0A0D13"/>
<title>NAVigator · usage</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"/>
<link rel="stylesheet" href="/tokens.css"/>
<link rel="stylesheet" href="/app.css"/>
<style>
main{max-width:980px;margin:0 auto;padding:24px 20px 64px}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:16px 0}
.kpi{background:var(--c-inset);border:1px solid var(--c-line);border-radius:12px;padding:12px}
.kpi .v{font:var(--t-num-lg);margin-top:4px}
table{width:100%;border-collapse:collapse;font:var(--t-small)}
th{font:var(--t-cap);color:var(--c-text-3);text-align:left;padding:8px 10px;border-bottom:1px solid var(--c-line)}
td{padding:8px 10px;border-bottom:1px solid var(--c-line)}
.r{text-align:right}
.card{margin-top:20px}
@media(max-width:700px){.kpis{grid-template-columns:1fr 1fr}}
</style>
</head>
<body>
<header class="top"><div class="top-in"><a class="brand" href="/"><svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><rect x="1" y="1" width="24" height="24" rx="7" fill="#18202C" stroke="#3A4558"/><path d="M5 15.5h16" stroke="#E9EDF3" stroke-width="1.6" stroke-linecap="round"/><path d="M13 5.5l3.2 8.2h-6.4z" fill="#4C8DFF"/><circle cx="13" cy="15.5" r="1.9" fill="#E9EDF3"/></svg>NAVigator</a><nav class="tabs"><a href="/">Swap guard</a><a href="/usage" class="on">Usage</a><a href="/paid-calls">Paid calls</a></nav></div></header>
<main>
  <h1 style="font:650 24px/1.25 var(--f-sans);margin:16px 0 8px">Own usage log</h1>
  <p class="sub" id="note">Loading…</p>
  <div class="kpis" id="kpis"></div>
  <div class="card">
    <h2 style="font:var(--t-h1);margin:0 0 8px">Last 7 days</h2>
    <p class="cap" id="week"></p>
    <div id="tools"></div>
  </div>
  <div class="card">
    <h2 style="font:var(--t-h1);margin:0 0 8px">Per day</h2>
    <table><thead><tr><th>Day (UTC)</th><th class="r">Requests</th><th class="r">Handshake</th><th class="r">Tool calls</th><th class="r">Likely real</th><th class="r">Bots</th><th class="r">Callers</th></tr></thead><tbody id="days"></tbody></table>
  </div>
  <p class="cap" style="margin-top:24px">No raw IPs. Bot = known directory scanners, crawlers and uptime probes (by User-Agent). JSON: <a href="/api/usage">/api/usage</a></p>
</main>
<script src="/ui.js"></script>
<script>
fetch("/api/usage").then(r => r.json()).then(d => {
  $("note").textContent = (d.persist?.ok ? "Persisted on the Railway volume." : "In-memory only: " + (d.persist?.note || "not writable")) + " " + (d.note || "");
  const t = d.today || {};
  $("kpis").innerHTML = [
    ["Today", t.requests ?? 0, "requests"],
    ["Tool calls", t.toolCalls ?? 0, "MCP tools/call"],
    ["Likely real", t.likelyReal ?? 0, "not a known crawler UA"],
    ["Distinct callers", t.distinctCallers ?? 0, "hashed IP, today"],
  ].map(([k,v,s]) => \`<div class="kpi"><div class="cap">\${k}</div><div class="v">\${v}</div><div class="cap">\${s}</div></div>\`).join("");
  const w = d.week || {};
  $("week").textContent = \`\${w.requests ?? 0} requests · \${w.toolCalls ?? 0} tool calls · \${w.distinctCallers ?? 0} callers · \${w.repeatCallers ?? 0} came back on 2+ days · \${w.bots ?? 0} bot/crawler hits\`;
  const tools = Object.entries(w.byTool || {}).sort((a,b) => b[1]-a[1]);
  $("tools").innerHTML = tools.length
    ? \`<table><thead><tr><th>MCP tool</th><th class="r">Calls (7d)</th></tr></thead><tbody>\${tools.map(([n,c]) => \`<tr><td><code>\${esc(n)}</code></td><td class="r">\${c}</td></tr>\`).join("")}</tbody></table>\`
    : \`<p class="sub">No MCP tool calls in the last 7 days.</p>\`;
  $("days").innerHTML = (d.days || []).slice().reverse().map(x => \`<tr><td>\${esc(x.day)}</td><td class="r">\${x.requests}</td><td class="r">\${x.handshake}</td><td class="r">\${x.toolCalls}</td><td class="r">\${x.likelyReal}</td><td class="r">\${x.bots}</td><td class="r">\${x.distinctCallers}</td></tr>\`).join("") || \`<tr><td colspan="7" class="sub">No rows yet.</td></tr>\`;
}).catch(() => { $("note").textContent = "Could not load /api/usage."; });
</script>
</body></html>`;
}
