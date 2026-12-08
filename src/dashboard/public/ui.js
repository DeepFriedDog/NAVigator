/* NAVigator shared UI helpers (plain JS, no framework). */
const $ = (id) => document.getElementById(id);
const fmt = (x, d = 2) => x == null || Number.isNaN(x) ? "–" : Number(x).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (x, d = 2) => x == null || Number.isNaN(x) ? "–" : (x < 0 ? "-$" : "$") + fmt(Math.abs(x), d);
/* direction: is the POOL below/above fair (side-agnostic). Never colour alone: arrow + word + number. */
const dirTxt = (b) => b == null ? "–" : Math.abs(b) < 1 ? "● at fair" : b < 0 ? `▼ ${fmt(-b, 1)} bps below fair` : `▲ ${fmt(b, 1)} bps above fair`;
const dirWord = (b) => b == null ? "–" : Math.abs(b) < 1 ? "● at fair" : b < 0 ? "▼ below fair" : "▲ above fair";
/* thin pool: the pool mid is not an executable price (one side is thin) -> label it instead of showing the mid gap */
const thinOf = (n) => !!(n && (n.thinPool || n.executable?.thinPool));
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
/* session badge (every page): markets open / off-hours / closed, next to the live chip; links to the after-hours board */
async function sessionBadge() {
  try {
    const s = await fetch("/api/session").then(r => r.json()); const st = $("status"); if (!st || !s?.phase) return;
    let b = $("sessBadge"); if (!b) { b = document.createElement("a"); b.id = "sessBadge"; b.href = "/afterhours"; b.style.marginRight = "8px"; st.parentNode.insertBefore(b, st); }
    b.className = `pill ${s.phase === "open" ? "ok" : "warn"} hide-sm`; b.textContent = s.phase === "open" ? "● US market open" : s.phase === "closed" ? "◐ Markets closed · Fair Swap open" : "◐ US off-hours · Fair Swap open"; b.title = s.why || "";
  } catch { }
}
sessionBadge(); setInterval(sessionBadge, 300_000);
