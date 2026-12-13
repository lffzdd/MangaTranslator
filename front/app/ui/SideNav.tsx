import React from "react";
import type { BackendState } from "@/utils/backend";
import type { ThemePreference } from "./theme";

export type NavTarget = "library" | "work" | "todo" | "lab" | "settings";

export interface SideNavProps {
  current: NavTarget;
  /** Title of the open work; its entry only shows while one is open. */
  workTitle: string | null;
  failedCount: number;
  backend: BackendState;
  themePreference: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  onNavigate: (target: NavTarget) => void;
  /** Opens the engine check (the first step of the setup guide). */
  onOpenEngine?: () => void;
}

const THEME_LABEL: Record<ThemePreference, string> = { system: "跟随系统", light: "浅色", dark: "深色" };
const NEXT_THEME: Record<ThemePreference, ThemePreference> = { system: "light", light: "dark", dark: "system" };

function engineLine(backend: BackendState): { label: string; dot: string; detail: string } {
  if (backend.status === "ready") return { label: "引擎就绪", dot: "bg-ok", detail: "本地运行，原图不出本机" };
  if (backend.status === "checking") return { label: "正在连接引擎", dot: "bg-warn animate-pulse", detail: backend.message };
  return { label: "引擎未就绪", dot: "bg-accent", detail: backend.message };
}

export const SideNav: React.FC<SideNavProps> = ({
  current,
  workTitle,
  failedCount,
  backend,
  themePreference,
  onThemeChange,
  onNavigate,
  onOpenEngine,
}) => {
  const items: { key: NavTarget; label: string; badge?: string }[] = [
    { key: "library", label: "作品库" },
    ...(workTitle ? [{ key: "work" as const, label: workTitle }] : []),
    ...(workTitle && failedCount > 0 ? [{ key: "todo" as const, label: "待处理", badge: `${failedCount} 失败` }] : []),
    { key: "lab", label: "预设与实验" },
    { key: "settings", label: "翻译参数" },
  ];
  const engine = engineLine(backend);

  return (
    <nav aria-label="主导航" className="flex w-[220px] flex-none flex-col gap-1 border-r border-line bg-side px-3 py-5">
      <div className="px-3 pb-4 font-serif text-[22px] font-bold text-main">漫译</div>
      {items.map((item) => {
        const active = item.key === current;
        return (
          <button
            key={item.key}
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => onNavigate(item.key)}
            title={item.label}
            className={`flex h-10 items-center justify-between gap-2 rounded-lg px-3 text-left text-[15px] text-ink transition ${
              active ? "bg-main-soft font-bold" : "hover:bg-sunk"
            } ${item.key === "work" ? "pl-6" : ""}`}
          >
            <span className="truncate">{item.label}</span>
            {item.badge && (
              <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-xs font-bold text-accent-ink">
                {item.badge}
              </span>
            )}
          </button>
        );
      })}

      <div className="mt-auto flex flex-col gap-2">
        <button
          type="button"
          onClick={() => onThemeChange(NEXT_THEME[themePreference])}
          className="flex h-9 items-center justify-between rounded-lg px-3 text-[13px] text-ink2 hover:bg-sunk hover:text-ink"
          title="切换浅色 / 深色"
        >
          <span>外观</span>
          <span className="font-bold">{THEME_LABEL[themePreference]}</span>
        </button>
        <button
          onClick={onOpenEngine}
          className="flex flex-col gap-1 rounded-[10px] border border-line bg-panel p-3 text-left hover:border-main"
          title={`${engine.detail}（点开检查模型和翻译服务）`}
        >
          <div className="flex items-center gap-2 text-sm font-bold">
            <span className={`h-2 w-2 rounded-full ${engine.dot}`} />
            {engine.label}
          </div>
          <div className="truncate text-[13px] text-ink2">{engine.detail}</div>
        </button>
      </div>
    </nav>
  );
};
