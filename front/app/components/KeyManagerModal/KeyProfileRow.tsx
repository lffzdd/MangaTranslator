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
import { useI18n } from "@/i18n";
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
  const { l } = useI18n();
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <div
      className={`group relative flex flex-col rounded-xl border transition-all duration-150 ${
        isActive
          ? "border-main bg-main-soft/70 shadow-xs ring-1 ring-main/30"
          : "border-line bg-panel hover:border-line hover:bg-sunk/60"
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
          title={l("点击直接编辑名称或替换密钥", "Click to edit label or replace key")}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-main"
        >
          <div
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition ${
              isActive
                ? "bg-main text-white shadow-xs"
                : "bg-sunk text-ink2 group-hover:bg-main-soft group-hover:text-main"
            }`}
          >
            <KeyIcon className="h-4 w-4" />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="truncate text-sm font-semibold text-ink group-hover:text-main transition">
                {profile.label}
              </span>

              {/* Active badge */}
              {isActive && (
                <span className="inline-flex items-center gap-1 rounded-full bg-main-soft px-2 py-0.5 text-[10px] font-semibold text-main">
                  <CheckBadgeIcon className="h-3 w-3" />
                  {l("当前生效", "Active")}
                </span>
              )}

              {/* Inline test result status badge */}
              {testResult && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium border ${
                    testResult.ok
                      ? "border-ok/30 bg-ok-soft text-ok"
                      : "border-accent/30 bg-accent-soft text-accent-ink"
                  }`}
                >
                  {testResult.ok ? (
                    <>
                      <CheckIcon className="h-2.5 w-2.5" />
                      {l("验证有效", "Valid")}
                    </>
                  ) : (
                    <>
                      <ExclamationTriangleIcon className="h-2.5 w-2.5" />
                      {l("验证失败", "Invalid")}
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="text-[11px] text-ink2 mt-0.5 flex items-center gap-1">
              <span>{l("加密存于系统钥匙串", "Encrypted in OS Keychain")}</span>
              <span className="opacity-0 group-hover:opacity-100 text-main transition text-[10px]">
                {l("· 点击编辑", "· Click to edit")}
              </span>
            </p>
          </div>
        </div>

        {/* ── Right side: Action buttons ── */}
        <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          {confirmDelete ? (
            /* Inline delete confirmation */
            <div className="flex items-center gap-1 bg-accent-soft border border-accent/30 rounded-lg p-1 animate-in fade-in zoom-in duration-100">
              <span className="text-[10px] text-accent-ink font-medium px-1.5">{l("确认删除？", "Delete?")}</span>
              <button
                type="button"
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete();
                }}
                className="rounded bg-accent px-2 py-0.5 text-[11px] font-medium text-white hover:bg-accent transition"
              >
                {l("删除", "Delete")}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="rounded bg-panel px-2 py-0.5 text-[11px] font-medium text-ink hover:bg-sunk transition border border-line"
              >
                {l("取消", "Cancel")}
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
                  className="inline-flex items-center gap-1 rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs font-medium text-ink shadow-2xs hover:bg-sunk hover:text-main focus:outline-none focus:ring-1 focus:ring-main disabled:opacity-40 transition"
                >
                  {isTesting ? (
                    <>
                      <ArrowPathIcon className="h-3 w-3 animate-spin text-main" />
                      <span>{l("测试中", "Testing")}</span>
                    </>
                  ) : (
                    <>
                      <BoltIcon className="h-3 w-3 text-ink2 group-hover:text-main transition" />
                      <span>{l("测试", "Test")}</span>
                    </>
                  )}
                </button>
              )}

              {/* Use / Active button */}
              <button
                type="button"
                disabled={disabled || isLoading || isTesting || isActive}
                onClick={onUse}
                className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold shadow-2xs transition focus:outline-none focus:ring-2 focus:ring-main disabled:cursor-default ${
                  isActive
                    ? "border border-main/30 bg-main-soft/70 text-main"
                    : "bg-main text-white hover:bg-main active:bg-main disabled:opacity-40"
                }`}
              >
                {isLoading ? (
                  <>
                    <ArrowPathIcon className="h-3 w-3 animate-spin" />
                    <span>{l("加载中", "Loading")}</span>
                  </>
                ) : isActive ? (
                  <>
                    <CheckIcon className="h-3 w-3" />
                    <span>{l("生效中", "Active")}</span>
                  </>
                ) : (
                  l("使用此 Key", "Use key")
                )}
              </button>

              {/* Edit button */}
              <button
                type="button"
                disabled={disabled || isLoading || isTesting}
                onClick={onEdit}
                aria-label={l("编辑 {label}", "Edit {label}", { label: profile.label })}
                title={l("编辑 Key 名称或密钥", "Edit key label or secret")}
                className="rounded-lg p-1.5 text-ink2 hover:bg-main-soft hover:text-main focus:outline-none focus:ring-1 focus:ring-main disabled:opacity-40 transition"
              >
                <PencilSquareIcon className="h-4 w-4" />
              </button>

              {/* Delete button */}
              <button
                type="button"
                disabled={disabled || isLoading || isTesting}
                onClick={() => setConfirmDelete(true)}
                aria-label={l("删除 {label}", "Delete {label}", { label: profile.label })}
                title={l("从钥匙串删除此 Key", "Delete key from keychain")}
                className="rounded-lg p-1.5 text-ink2 hover:bg-accent-soft hover:text-accent-ink focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-40 transition"
              >
                <TrashIcon className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* ── Inline error alert when test fails or key cannot be loaded ── */}
      {testResult && !testResult.ok && (
        <div className="border-t border-accent/30 bg-accent-soft/90 px-3.5 py-2 flex items-start gap-2 text-xs text-accent-ink rounded-b-xl animate-in fade-in duration-150">
          <ExclamationTriangleIcon className="h-4 w-4 shrink-0 mt-0.5 text-accent-ink" />
          <div className="flex-1 min-w-0 leading-relaxed">
            <span className="font-semibold block text-[11px] text-accent-ink mb-0.5">{l("测试未通过", "Verification failed")}</span>
            <span className="break-words">{testResult.message}</span>
          </div>
        </div>
      )}
    </div>
  );
};
