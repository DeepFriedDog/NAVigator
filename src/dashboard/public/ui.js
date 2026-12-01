/* NAVigator shared UI helpers (plain JS, no framework). */
const $ = (id) => document.getElementById(id);
const fmt = (x, d = 2) => x == null || Number.isNaN(x) ? "–" : Number(x).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (x, d = 2) => x == null || Number.isNaN(x) ? "–" : (x < 0 ? "-$" : "$") + fmt(Math.abs(x), d);
/* direction: is the POOL below/above fair (side-agnostic). Never colour alone: arrow + word + number. */
const dirTxt = (b) => b == null ? "–" : Math.abs(b) < 1 ? "● at fair" : b < 0 ? `▼ ${fmt(-b, 1)} bps below fair` : `▲ ${fmt(b, 1)} bps above fair`;
const dirWord = (b) => b == null ? "–" : Math.abs(b) < 1 ? "● at fair" : b < 0 ? "▼ below fair" : "▲ above fair";
const dirCls = (b) => b == null || Math.abs(b) < 1 ? "at" : b < 0 ? "below" : "above";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* header status chip: short text, detail in title; amber when data is older than 60 s */
function setStatus(text, title, tsMs, staleMs = 60_000) {
  const st = $("status"); if (!st) return;
  const stale = tsMs != null && Date.now() - tsMs > staleMs;
  st.innerHTML = `<i></i>${stale ? `Data delayed · ${Math.max(1, Math.round((Date.now() - tsMs) / 60000))} min` : esc(text)}`;
  st.title = title || ""; st.classList.toggle("stale", stale);
}
const sessionShort = (s) => (s?.sessionLabel || "").split(" (")[0] || (s?.marketOpen ? "US market open" : "US off-hours");
