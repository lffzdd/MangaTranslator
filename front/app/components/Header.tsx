import React from "react";
import { Icon } from "@iconify/react";
import type { BackendState } from "@/utils/backend";

interface HeaderProps {
  activeTab: "workspace" | "lab" | "archive";
  setActiveTab: (tab: "workspace" | "lab" | "archive") => void;
  workspaceCount: number;
  archiveCount: number;
  isInspectorOpen: boolean;
  setIsInspectorOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  onExportCbz?: () => void;
  onExportZip?: () => void;
  canExport?: boolean;
  backend: BackendState;
  showInspectorToggle?: boolean;
  onOpenLogDrawer?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  setActiveTab,
  workspaceCount,
  archiveCount,
  isInspectorOpen,
  setIsInspectorOpen,
  onExportCbz,
  onExportZip,
  canExport = false,
  backend,
  showInspectorToggle = true,
  onOpenLogDrawer,
}) => {
  return (
    <header className="h-12 bg-white border-b border-slate-200 px-4 flex items-center justify-between select-none shrink-0 z-30">
      {/* Left: App Brand & Mode Switcher */}
      <div className="flex items-center gap-4">
        {/* Brand */}
        <div className="flex items-center gap-2 pr-3 border-r border-slate-200">
          <div className="w-6 h-6 rounded-md bg-slate-900 flex items-center justify-center text-white">
            <Icon icon="carbon:book" className="w-3.5 h-3.5" />
          </div>
          <span className="font-bold text-sm tracking-tight text-slate-900">
            Manga Studio
          </span>
          <span className="text-[11px] font-mono font-semibold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200/60">
            v0.3.0-alpha.1
          </span>
        </div>

        {/* Segmented View Switcher */}
        <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/60 text-xs">
          <button
            type="button"
            onClick={() => setActiveTab("workspace")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              activeTab === "workspace"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Icon icon="carbon:workspace" className="w-3.5 h-3.5" />
            批量工作区
            {workspaceCount > 0 && (
              <span className="ml-0.5 px-1.5 py-0.2 text-[11px] rounded-full bg-slate-200 text-slate-700 font-mono font-medium">
                {workspaceCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("lab")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              activeTab === "lab"
                ? "bg-white text-indigo-700 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Icon icon="carbon:chemistry" className="w-3.5 h-3.5" />
            调参实验室
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("archive")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              activeTab === "archive"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Icon icon="carbon:inventory-management" className="w-3.5 h-3.5" />
            成果归档库
            {archiveCount > 0 && (
              <span className="ml-0.5 px-1.5 py-0.2 text-[11px] rounded-full bg-indigo-100 text-indigo-700 font-mono font-semibold">
                {archiveCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Right: Status Pill & Toolbar Actions */}
      <div className="flex items-center gap-3">
        {/* Backend status indicator */}
        <div
          className="flex items-center gap-1.5 px-2.5 py-1 bg-slate-50 border border-slate-200/80 rounded-full text-xs text-slate-700 font-mono font-medium"
          title={backend.status === "error" ? backend.message : "本地翻译引擎状态"}
        >
          <span
            className={`w-2 h-2 rounded-full shadow-xs ${
              backend.status === "ready"
                ? "bg-emerald-500"
                : backend.status === "checking"
                ? "bg-amber-400 animate-pulse"
                : "bg-red-500"
            }`}
          />
          <span>
            {backend.status === "ready"
              ? "本地引擎已就绪"
              : backend.status === "checking"
              ? "正在连接引擎"
              : "本地引擎未就绪"}
          </span>
        </div>

        {/* Live Log Drawer Button */}
        {onOpenLogDrawer && (
          <button
            type="button"
            onClick={onOpenLogDrawer}
            className="flex items-center gap-1.5 px-2.5 py-1 bg-white hover:bg-slate-50 border border-slate-200 hover:border-slate-300 rounded-lg text-xs font-semibold text-slate-700 shadow-2xs transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
            title="打开实时运行日志与诊断面板"
          >
            <Icon icon="carbon:terminal" className="w-3.5 h-3.5 text-slate-600" />
            <span>运行日志</span>
          </button>
        )}

        {/* Global Export quick menu */}
        {canExport && (onExportCbz || onExportZip) && (
          <div className="flex items-center gap-1">
            {onExportCbz && (
              <button
                type="button"
                onClick={onExportCbz}
                className="flex items-center gap-1 px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-semibold rounded-lg shadow-xs transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
                title="按当前作品默认输出格式直接导出已完成页面"
              >
                <Icon icon="carbon:box" className="w-3.5 h-3.5" />
                导出完成作品
              </button>
            )}
            {onExportZip && (
              <button
                type="button"
                onClick={onExportZip}
                className="flex items-center gap-1 px-2.5 py-1 bg-white hover:bg-slate-50 active:scale-95 text-slate-700 border border-slate-200 text-xs font-semibold rounded-lg shadow-xs transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
                title="前往成果归档库，自由选择 CBZ、EPUB 或 ZIP 重新打包"
              >
                <Icon icon="carbon:zip" className="w-3.5 h-3.5" />
                重新打包
              </button>
            )}
          </div>
        )}

        {/* Inspector Sidebar Toggle */}
        {showInspectorToggle && (
          <button
            type="button"
            onClick={() => setIsInspectorOpen((prev) => !prev)}
            aria-expanded={isInspectorOpen}
            className={`p-1.5 rounded-lg border transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500 ${
              isInspectorOpen
                ? "bg-slate-100 border-slate-300 text-slate-900"
                : "bg-white border-slate-200 text-slate-600 hover:text-slate-900"
            }`}
            title={isInspectorOpen ? "隐藏参数检查器" : "展开参数检查器"}
            aria-label={isInspectorOpen ? "隐藏参数检查器" : "展开参数检查器"}
          >
            <Icon icon="carbon:settings-adjust" className="w-4 h-4" />
          </button>
        )}
      </div>
    </header>
  );
};

export default Header;
