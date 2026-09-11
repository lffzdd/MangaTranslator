import React, { useState, useRef, useEffect } from "react";
import {
  ArrowPathIcon,
  BoltIcon,
  CheckCircleIcon,
  ExclamationCircleIcon,
  LockClosedIcon,
  XMarkIcon,
} from "@heroicons/react/20/solid";
import type { KeyProfile } from "@/utils/backend";
import type { KeyProvider, TestResult } from "./types";

interface KeyEditorCardProps {
  profile?: KeyProfile;
  provider: KeyProvider;
  onSave: (label: string, secret?: string) => Promise<void>;
  onCancel: () => void;
  onTestSecret?: (secret: string) => Promise<{ ok: boolean; message: string }>;
}

export const KeyEditorCard: React.FC<KeyEditorCardProps> = ({
  profile,
  provider,
  onSave,
  onCancel,
  onTestSecret,
}) => {
  const isEditing = Boolean(profile);
  const [label, setLabel] = useState(profile?.label ?? "");
  const [secret, setSecret] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const labelInputRef = useRef<HTMLInputElement>(null);
  const secretInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditing && label) {
      secretInputRef.current?.focus();
    } else {
      labelInputRef.current?.focus();
    }
  }, [isEditing, label]);

  const handleSave = async () => {
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setErrorMsg("请填写 Key 的名称标签");
      labelInputRef.current?.focus();
      return;
    }
    const trimmedSecret = secret.trim();
    if (!isEditing && !trimmedSecret) {
      setErrorMsg("请填写 API Key 密钥");
      secretInputRef.current?.focus();
      return;
    }

    setErrorMsg(null);
    setIsSaving(true);
    try {
      await onSave(trimmedLabel, trimmedSecret || undefined);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存密钥失败");
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    const trimmedSecret = secret.trim();
    if (!trimmedSecret) {
      setErrorMsg("请先输入 API Key 密钥再进行测试");
      return;
    }
    if (!onTestSecret) return;

    setErrorMsg(null);
    setIsTesting(true);
    setTestResult(null);
    try {
      const res = await onTestSecret(trimmedSecret);
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : "测试请求失败",
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSave();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      className="rounded-xl border border-indigo-300 bg-indigo-50/40 p-3.5 shadow-sm ring-2 ring-indigo-500/10 transition"
      onKeyDown={handleKeyDown}
    >
      {/* Header */}
      <div className="flex items-center justify-between pb-2.5 mb-2.5 border-b border-indigo-100/80">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-950">
          <LockClosedIcon className="h-3.5 w-3.5 text-indigo-600" />
          <span>{isEditing ? `编辑密钥 · ${profile?.label}` : "添加新 API Key"}</span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={isSaving || isTesting}
          className="rounded p-1 text-slate-400 hover:text-slate-600 hover:bg-white/60 transition"
          aria-label="取消编辑"
        >
          <XMarkIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Inputs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            名称标签 <span className="text-rose-500">*</span>
          </label>
          <input
            ref={labelInputRef}
            type="text"
            value={label}
            onChange={(e) => {
              setLabel(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            placeholder="例如：个人主号、备用 Key"
            disabled={isSaving}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-60 transition"
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            API Key {isEditing ? <span className="text-slate-400 font-normal">（留空保留原值）</span> : <span className="text-rose-500">*</span>}
          </label>
          <input
            ref={secretInputRef}
            type="password"
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
              if (errorMsg) setErrorMsg(null);
              if (testResult) setTestResult(null);
            }}
            placeholder={isEditing ? "•••••••••••••••• (留空不覆盖)" : "粘贴完整 API Key"}
            disabled={isSaving}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-800 placeholder-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-60 transition"
          />
        </div>
      </div>

      {/* Validation or test feedback */}
      {errorMsg && (
        <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
          <ExclamationCircleIcon className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {testResult && (
        <div
          className={`mt-2.5 flex items-center gap-1.5 text-[11px] rounded-lg px-2.5 py-1.5 border ${
            testResult.ok
              ? "bg-emerald-50 text-emerald-700 border-emerald-200"
              : "bg-rose-50 text-rose-700 border-rose-200"
          }`}
        >
          {testResult.ok ? (
            <CheckCircleIcon className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
          ) : (
            <ExclamationCircleIcon className="h-3.5 w-3.5 shrink-0 text-rose-600" />
          )}
          <span>{testResult.message}</span>
        </div>
      )}

      {/* Actions */}
      <div className="mt-3 flex items-center justify-between pt-1">
        <span className="text-[11px] text-slate-400 hidden sm:inline">
          {isEditing ? "修改将同步存入系统钥匙串" : "明文密钥加密安全存入系统钥匙串"}
        </span>
        <div className="flex items-center gap-1.5 ml-auto">
          <button
            type="button"
            onClick={onCancel}
            disabled={isSaving || isTesting}
            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 transition"
          >
            取消
          </button>

          {provider !== "custom_openai" && secret.trim() && (
            <button
              type="button"
              disabled={isSaving || isTesting}
              onClick={() => void handleTest()}
              className="flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50/80 transition disabled:opacity-50"
            >
              {isTesting ? (
                <>
                  <ArrowPathIcon className="h-3 w-3 animate-spin" />
                  <span>测试中…</span>
                </>
              ) : (
                <>
                  <BoltIcon className="h-3 w-3 text-indigo-500" />
                  <span>临时测试</span>
                </>
              )}
            </button>
          )}

          <button
            type="button"
            disabled={isSaving || isTesting}
            onClick={() => void handleSave()}
            className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 transition disabled:opacity-50"
          >
            {isSaving ? (
              <>
                <ArrowPathIcon className="h-3 w-3 animate-spin" />
                <span>保存中…</span>
              </>
            ) : isEditing ? (
              "保存修改"
            ) : (
              "保存 Key"
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
