import React from "react";
import { ResizeEdge, useResizablePanel } from "./resizable";
import {
  AdjustmentsHorizontalIcon,
  BeakerIcon,
  BookOpenIcon,
  ComputerDesktopIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
  MoonIcon,
  SunIcon,
} from "@heroicons/react/20/solid";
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


const ITEM_ICON: Record<NavTarget, React.ComponentType<{ className?: string }>> = {
  library: BookOpenIcon,
  work: DocumentTextIcon,
  todo: ExclamationTriangleIcon,
  lab: BeakerIcon,
  settings: AdjustmentsHorizontalIcon,
};
const THEME_ICON: Record<ThemePreference, React.ComponentType<{ className?: string }>> = {
  system: ComputerDesktopIcon,
  light: SunIcon,
  dark: MoonIcon,
};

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
  // Drag the edge to widen it for long work titles; drag it narrow, or press «, to fold it to icons.
  const panel = useResizablePanel({
    storageKey: "manga_studio_nav",
    defaultWidth: 220,
    min: 180,
    max: 320,
    edge: "right",
    collapseBelow: 130,
  });
  const collapsed = panel.collapsed;
  const setCollapsed = panel.setCollapsed;

  const items: { key: NavTarget; label: string; badge?: string }[] = [
    { key: "library", label: "作品库" },
    ...(workTitle ? [{ key: "work" as const, label: workTitle }] : []),
    ...(workTitle && failedCount > 0 ? [{ key: "todo" as const, label: "待处理", badge: `${failedCount} 失败` }] : []),
    { key: "lab", label: "预设与实验" },
    { key: "settings", label: "翻译参数" },
  ];
  const engine = engineLine(backend);
  const ThemeIcon = THEME_ICON[themePreference];

  if (collapsed) {
    return (
      <nav aria-label="主导航" className="relative flex w-[60px] flex-none flex-col items-center gap-1 border-r border-line bg-side py-5">
        {/* Dragging the edge out opens the nav again. */}
        <ResizeEdge {...panel.edgeProps} label="拖出导航" />
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          title="展开导航"
          aria-label="展开导航"
          className="mb-3 flex h-9 w-9 items-center justify-center rounded-lg font-serif text-lg font-bold text-main hover:bg-line/70"
        >
          译
        </button>
        {items.map((item) => {
          const active = item.key === current;
          const Icon = ITEM_ICON[item.key];
          return (
            <button
              key={item.key}
              type="button"
              aria-current={active ? "page" : undefined}
              aria-label={item.badge ? `${item.label}（${item.badge}）` : item.label}
              onClick={() => onNavigate(item.key)}
              title={item.badge ? `${item.label} · ${item.badge}` : item.label}
              className={`relative flex h-10 w-10 items-center justify-center rounded-lg text-ink transition ${
                active ? "bg-main-soft" : "text-ink2 hover:bg-line/70 hover:text-ink"
              }`}
            >
              <Icon className="h-5 w-5" />
              {item.badge && <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent" />}
            </button>
          );
        })}
        <div className="mt-auto flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={() => onThemeChange(NEXT_THEME[themePreference])}
            title={`外观：${THEME_LABEL[themePreference]}（点击切换）`}
            aria-label="切换浅色 / 深色"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-ink2 hover:bg-line/70 hover:text-ink"
          >
            <ThemeIcon className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={onOpenEngine}
            title={`${engine.label}：${engine.detail}（点开检查模型和翻译服务）`}
            aria-label={engine.label}
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-panel hover:border-main"
          >
            <span className={`h-2.5 w-2.5 rounded-full ${engine.dot}`} />
          </button>
        </div>
      </nav>
    );
  }

  return (
    <nav
      aria-label="主导航"
      style={{ width: panel.width }}
      className={`relative flex flex-none flex-col gap-1 border-r border-line bg-side px-3 py-5 ${panel.resizing ? "select-none" : ""}`}
    >
      <ResizeEdge {...panel.edgeProps} label="调整导航宽度" />
      <div className="flex items-center justify-between px-3 pb-4">
        <span className="font-serif text-[22px] font-bold text-main">漫译</span>
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          title="收起导航"
          aria-label="收起导航"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink2 hover:bg-line/70 hover:text-ink"
        >
          «
        </button>
      </div>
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
              active ? "bg-main-soft font-bold" : "hover:bg-line/70"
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
          className="flex h-9 items-center justify-between rounded-lg px-3 text-[13px] text-ink2 hover:bg-line/70 hover:text-ink"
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
