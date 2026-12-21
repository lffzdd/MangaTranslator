import { getLocale, intlLocale, L } from "@/i18n";

/** "3 分钟" / "1 小时 20 分" for an estimate in seconds. */
export function formatEta(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return L("约 {m} 分钟", "~{m}m", { m: minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? L("约 {h} 小时", "~{h}h", { h: hours })
    : L("约 {h} 小时 {m} 分", "~{h}h {m}m", { h: hours, m: rest });
}

/** Wall-clock duration as 12:34 or 1:02:03. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => n.toString().padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

export function formatDate(ms: number): string {
  const d = new Date(ms);
  if (getLocale() === "en") {
    return new Intl.DateTimeFormat(intlLocale("en"), { month: "short", day: "numeric" }).format(d);
  }
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/** 12.3 秒, or 2 分 10 秒. */
export function duration(ms: number | null | undefined): string {
  if (ms == null || !isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return L("{s} 秒", "{s}s", { s: s.toFixed(1) });
  const seconds = Math.round(s);
  const m = Math.floor(seconds / 60);
  return L("{m} 分 {s} 秒", "{m}m {s}s", { m, s: seconds % 60 });
}
