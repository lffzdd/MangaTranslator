import React, { useState, useRef, useEffect } from "react";
import {
  ArrowPathIcon,
  BoltIcon,
  CheckCircleIcon,
  ExclamationCircleIcon,
  LockClosedIcon,
  XMarkIcon,
} from "@heroicons/react/20/solid";
import { useI18n } from "@/i18n";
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
  const { l } = useI18n();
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
      setErrorMsg(l("请填写 Key 的名称标签", "Please enter a label for this key"));
      labelInputRef.current?.focus();
      return;
    }
    const trimmedSecret = secret.trim();
    if (!isEditing && !trimmedSecret) {
      setErrorMsg(l("请填写 API Key 密钥", "Please enter the API key"));
      secretInputRef.current?.focus();
      return;
    }

    setErrorMsg(null);
    setIsSaving(true);
    try {
      await onSave(trimmedLabel, trimmedSecret || undefined);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : l("保存密钥失败", "Failed to save key"));
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    const trimmedSecret = secret.trim();
    if (!trimmedSecret) {
      setErrorMsg(l("请先输入 API Key 密钥再进行测试", "Enter an API key first before testing"));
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
        message: err instanceof Error ? err.message : l("测试请求失败", "Test request failed"),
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
      className="rounded-xl border border-main bg-main-soft/40 p-3.5 shadow-sm ring-2 ring-main/10 transition"
      onKeyDown={handleKeyDown}
    >
      {/* Header */}
      <div className="flex items-center justify-between pb-2.5 mb-2.5 border-b border-main/30">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-main">
          <LockClosedIcon className="h-3.5 w-3.5 text-main" />
          <span>
            {isEditing
              ? l("编辑密钥 · {label}", "Edit key · {label}", { label: profile?.label ?? "" })
              : l("添加新 API Key", "Add new API key")}
          </span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={isSaving || isTesting}
          className="rounded p-1 text-ink2 hover:text-ink hover:bg-panel/60 transition"
          aria-label={l("取消编辑", "Cancel editing")}
        >
          <XMarkIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Inputs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label className="block text-[11px] font-medium text-ink mb-1">
            {l("名称标签", "Label")} <span className="text-accent-ink">*</span>
          </label>
          <input
            ref={labelInputRef}
            type="text"
            value={label}
            onChange={(e) => {
              setLabel(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            placeholder={l("例如：个人主号、备用 Key", "e.g. Personal, Backup key")}
            disabled={isSaving}
            className="w-full rounded-lg border border-line bg-panel px-3 py-1.5 text-xs text-ink placeholder-ink2 focus:border-main focus:outline-none focus:ring-1 focus:ring-main disabled:opacity-60 transition"
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-ink mb-1">
            API Key{" "}
            {isEditing ? (
              <span className="text-ink2 font-normal">{l("（留空保留原值）", "(leave blank to keep)")}</span>
            ) : (
              <span className="text-accent-ink">*</span>
            )}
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
            placeholder={
              isEditing
                ? l("•••••••••••••••• (留空不覆盖)", "•••••••••••••••• (leave blank to keep)")
                : l("粘贴完整 API Key", "Paste full API key")
            }
            disabled={isSaving}
            className="w-full rounded-lg border border-line bg-panel px-3 py-1.5 font-mono text-xs text-ink placeholder-ink2 focus:border-main focus:outline-none focus:ring-1 focus:ring-main disabled:opacity-60 transition"
          />
        </div>
      </div>

      {/* Validation or test feedback */}
      {errorMsg && (
        <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-accent-ink bg-accent-soft border border-accent/30 rounded-lg px-2.5 py-1.5">
          <ExclamationCircleIcon className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {testResult && (
        <div
          className={`mt-2.5 flex items-center gap-1.5 text-[11px] rounded-lg px-2.5 py-1.5 border ${
            testResult.ok
              ? "bg-ok-soft text-ok border-ok/30"
              : "bg-accent-soft text-accent-ink border-accent/30"
          }`}
        >
          {testResult.ok ? (
            <CheckCircleIcon className="h-3.5 w-3.5 shrink-0 text-ok" />
          ) : (
            <ExclamationCircleIcon className="h-3.5 w-3.5 shrink-0 text-accent-ink" />
          )}
          <span>{testResult.message}</span>
        </div>
      )}

      {/* Actions */}
      <div className="mt-3 flex items-center justify-between pt-1">
        <span className="text-[11px] text-ink2 hidden sm:inline">
          {isEditing
            ? l("修改将同步存入系统钥匙串", "Changes will be saved to your OS Keychain")
            : l("明文密钥加密安全存入系统钥匙串", "API key is encrypted in your OS Keychain")}
        </span>
        <div className="flex items-center gap-1.5 ml-auto">
          <button
            type="button"
            onClick={onCancel}
            disabled={isSaving || isTesting}
            className="rounded-lg border border-line bg-panel px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-sunk transition"
          >
            {l("取消", "Cancel")}
          </button>

          {provider !== "custom_openai" && secret.trim() && (
            <button
              type="button"
              disabled={isSaving || isTesting}
              onClick={() => void handleTest()}
              className="flex items-center gap-1 rounded-lg border border-main/30 bg-panel px-2.5 py-1.5 text-xs font-medium text-main hover:bg-main-soft/80 transition disabled:opacity-50"
            >
              {isTesting ? (
                <>
                  <ArrowPathIcon className="h-3 w-3 animate-spin" />
                  <span>{l("测试中…", "Testing…")}</span>
                </>
              ) : (
                <>
                  <BoltIcon className="h-3 w-3 text-main" />
                  <span>{l("临时测试", "Test key")}</span>
                </>
              )}
            </button>
          )}

          <button
            type="button"
            disabled={isSaving || isTesting}
            onClick={() => void handleSave()}
            className="flex items-center gap-1 rounded-lg bg-main px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-main transition disabled:opacity-50"
          >
            {isSaving ? (
              <>
                <ArrowPathIcon className="h-3 w-3 animate-spin" />
                <span>{l("保存中…", "Saving…")}</span>
              </>
            ) : isEditing ? (
              l("保存修改", "Save changes")
            ) : (
              l("保存 Key", "Save key")
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
