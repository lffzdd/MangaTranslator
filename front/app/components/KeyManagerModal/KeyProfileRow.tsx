import React, { useState } from "react";
import {
  ArrowPathIcon,
  BoltIcon,
  CheckBadgeIcon,
  CheckIcon,
  ExclamationTriangleIcon,
  KeyIcon,
  PencilSquareIcon,
  TrashIcon,
} from "@heroicons/react/20/solid";
import type { KeyProfile } from "@/utils/backend";
import type { KeyProvider, TestResult } from "./types";

interface KeyProfileRowProps {
  profile: KeyProfile;
  provider: KeyProvider;
  isActive: boolean;
  isLoading: boolean;
  isTesting: boolean;
  testResult?: TestResult | null;
  disabled: boolean;
  onUse: () => void;
  onTest: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

export const KeyProfileRow: React.FC<KeyProfileRowProps> = ({
  profile,
  provider,
  isActive,
  isLoading,
  isTesting,
  testResult,
  disabled,
  onUse,
  onTest,
  onEdit,
  onDelete,
}) => {
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <div
      className={`group relative flex flex-col rounded-xl border transition-all duration-150 ${
        isActive
          ? "border-indigo-300 bg-indigo-50/70 shadow-xs ring-1 ring-indigo-200/80"
          : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/60"
      }`}
    >
      {/* ── Main row ── */}
      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
        {/* ── Left side: Key info (Click to Edit) ── */}
        <div
          onClick={onEdit}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onEdit();
            }
          }}
          title="点击直接编辑名称或替换密钥"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
        >
          <div
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition ${
              isActive
                ? "bg-indigo-600 text-white shadow-xs"
                : "bg-slate-100 text-slate-500 group-hover:bg-indigo-100 group-hover:text-indigo-600"
            }`}
          >
            <KeyIcon className="h-4 w-4" />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="truncate text-sm font-semibold text-slate-800 group-hover:text-indigo-900 transition">
                {profile.label}
              </span>

              {/* Active badge */}
              {isActive && (
                <span className="inline-flex items-center gap-1 rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                  <CheckBadgeIcon className="h-3 w-3" />
                  当前生效
                </span>
              )}

              {/* Inline test result status badge */}
              {testResult && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium border ${
                    testResult.ok
                      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                      : "border-rose-200 bg-rose-50 text-rose-700"
                  }`}
                >
                  {testResult.ok ? (
                    <>
                      <CheckIcon className="h-2.5 w-2.5" />
                      验证有效
                    </>
                  ) : (
                    <>
                      <ExclamationTriangleIcon className="h-2.5 w-2.5" />
                      验证失败
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-1">
              <span>加密存于系统钥匙串</span>
              <span className="opacity-0 group-hover:opacity-100 text-indigo-500 transition text-[10px]">
                · 点击编辑
              </span>
            </p>
          </div>
        </div>

        {/* ── Right side: Action buttons ── */}
        <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          {confirmDelete ? (
            /* Inline delete confirmation */
            <div className="flex items-center gap-1 bg-rose-50 border border-rose-200 rounded-lg p-1 animate-in fade-in zoom-in duration-100">
              <span className="text-[10px] text-rose-700 font-medium px-1.5">确认删除？</span>
              <button
                type="button"
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete();
                }}
                className="rounded bg-rose-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-rose-700 transition"
              >
                删除
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="rounded bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100 transition border border-slate-200"
              >
                取消
              </button>
            </div>
          ) : (
            <>
              {/* Test button */}
              {provider !== "custom_openai" && (
                <button
                  type="button"
                  disabled={disabled || isTesting || isLoading}
                  onClick={onTest}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 shadow-2xs hover:bg-slate-50 hover:text-indigo-600 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-40 transition"
                >
                  {isTesting ? (
                    <>
                      <ArrowPathIcon className="h-3 w-3 animate-spin text-indigo-600" />
                      <span>测试中</span>
                    </>
                  ) : (
                    <>
                      <BoltIcon className="h-3 w-3 text-slate-400 group-hover:text-indigo-500 transition" />
                      <span>测试</span>
                    </>
                  )}
                </button>
              )}

              {/* Use / Active button */}
              <button
                type="button"
                disabled={disabled || isLoading || isTesting || isActive}
                onClick={onUse}
                className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold shadow-2xs transition focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:cursor-default ${
                  isActive
                    ? "border border-indigo-200 bg-indigo-100/70 text-indigo-800"
                    : "bg-indigo-600 text-white hover:bg-indigo-700 active:bg-indigo-800 disabled:opacity-40"
                }`}
              >
                {isLoading ? (
                  <>
                    <ArrowPathIcon className="h-3 w-3 animate-spin" />
                    <span>加载中</span>
                  </>
                ) : isActive ? (
                  <>
                    <CheckIcon className="h-3 w-3" />
                    <span>生效中</span>
                  </>
                ) : (
                  "使用此 Key"
                )}
              </button>

              {/* Edit button */}
              <button
                type="button"
                disabled={disabled || isLoading || isTesting}
                onClick={onEdit}
                aria-label={`编辑 ${profile.label}`}
                title="编辑 Key 名称或密钥"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-indigo-50 hover:text-indigo-600 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-40 transition"
              >
                <PencilSquareIcon className="h-4 w-4" />
              </button>

              {/* Delete button */}
              <button
                type="button"
                disabled={disabled || isLoading || isTesting}
                onClick={() => setConfirmDelete(true)}
                aria-label={`删除 ${profile.label}`}
                title="从钥匙串删除此 Key"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 focus:outline-none focus:ring-1 focus:ring-rose-500 disabled:opacity-40 transition"
              >
                <TrashIcon className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* ── Inline error alert when test fails or key cannot be loaded ── */}
      {testResult && !testResult.ok && (
        <div className="border-t border-rose-200/80 bg-rose-50/90 px-3.5 py-2 flex items-start gap-2 text-xs text-rose-700 rounded-b-xl animate-in fade-in duration-150">
          <ExclamationTriangleIcon className="h-4 w-4 shrink-0 mt-0.5 text-rose-600" />
          <div className="flex-1 min-w-0 leading-relaxed">
            <span className="font-semibold block text-[11px] text-rose-800 mb-0.5">测试未通过</span>
            <span className="break-words">{testResult.message}</span>
          </div>
        </div>
      )}
    </div>
  );
};
