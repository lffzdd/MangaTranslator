import React, { useEffect, useState, useCallback, useRef } from "react";
import {
  KeyIcon,
  PlusIcon,
  ShieldCheckIcon,
  XMarkIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/20/solid";
import type { KeyProfile } from "@/utils/backend";
import {
  deleteKeyProfile,
  listKeyProfiles,
  activateKeyProfile,
  saveKeyProfile,
  testSavedCredential,
  testCredential,
} from "@/utils/backend";
import {
  type KeyManagerModalProps,
  type EditorMode,
  type TestResult,
  type Notice,
  PROVIDER_CONFIGS,
} from "./KeyManagerModal/types";
import { KeyProfileRow } from "./KeyManagerModal/KeyProfileRow";
import { KeyEditorCard } from "./KeyManagerModal/KeyEditorCard";
import { trapFocus } from "@/utils/focusTrap";

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error;
  return error instanceof Error && error.message ? error.message : fallback;
}

export function KeyManagerModal({
  provider,
  backend,
  activeProfileId,
  onUse,
  onClose,
}: KeyManagerModalProps) {
  const [profiles, setProfiles] = useState<KeyProfile[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);

  // Per-profile busy tracking
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});

  // Editor mode state: 'none' | 'add' | 'edit' (with profile)
  const [editorMode, setEditorMode] = useState<EditorMode>({ type: "none" });
  const dialogRef = useRef<HTMLDivElement>(null);

  const providerMeta = PROVIDER_CONFIGS[provider];

  const refresh = useCallback(async () => {
    const list = await listKeyProfiles(provider);
    setProfiles(list);
  }, [provider]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Global Escape key handler
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (editorMode.type !== "none") {
          setEditorMode({ type: "none" });
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [editorMode, onClose]);

  // ── Key Actions ────────────────────────────────────────────────────────────

  const handleUse = async (profile: KeyProfile) => {
    setLoadingId(profile.id);
    // "Use" mounts a saved credential into the local engine; it is not an
    // external provider test, so do not leave a stale test verdict visible.
    setTestResults((prev) => {
      if (!prev[profile.id]) return prev;
      const next = { ...prev };
      delete next[profile.id];
      return next;
    });
    try {
      const handle = await activateKeyProfile(profile.id);
      onUse({ profileId: profile.id, provider: profile.provider, label: profile.label, handle });
      setNotice({ text: `已选择"${profile.label}"作为当前翻译密钥`, ok: true });
    } catch (err) {
      const msg = errorMessage(err, "无法启用此 Key");
      setNotice({
        text: `已保存的 Key 无法挂载到本地引擎：${msg}`,
        ok: false,
      });
    } finally {
      setLoadingId(null);
    }
  };

  const handleTestSaved = async (profile: KeyProfile) => {
    setTestingId(profile.id);
    setNotice(null);
    try {
      const result = await testSavedCredential(profile.id);
      setTestResults((prev) => ({
        ...prev,
        [profile.id]: { ok: result.ok, message: result.message },
      }));
      setNotice({ text: result.message, ok: result.ok });
    } catch (err) {
      const failMsg = errorMessage(err, "无法从系统钥匙串读取此 Key");
      setTestResults((prev) => ({
        ...prev,
        [profile.id]: { ok: false, message: failMsg },
      }));
      setNotice({ text: failMsg, ok: false });
    } finally {
      setTestingId(null);
    }
  };

  const handleTestSecret = async (
    secret: string
  ): Promise<{ ok: boolean; message: string }> => {
    return testCredential(backend, provider, secret);
  };

  const handleDelete = async (profile: KeyProfile) => {
    setLoadingId(profile.id);
    try {
      await deleteKeyProfile(profile.id);
      // If deleted active key, clear from current session
      if (profile.id === activeProfileId) {
        onUse(null);
      }
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[profile.id];
        return next;
      });
      await refresh();
      setNotice({ text: `已从系统钥匙串中永久删除"${profile.label}"`, ok: true });
    } catch (err) {
      setNotice({
        text: errorMessage(err, "删除失败"),
        ok: false,
      });
    } finally {
      setLoadingId(null);
    }
  };

  const handleSaveForm = async (label: string, secret?: string) => {
    let saved: KeyProfile;
    let activationWarning: string | null = null;
    if (editorMode.type === "edit") {
      saved = await saveKeyProfile({
        id: editorMode.profile.id,
        provider,
        label,
        secret: secret || undefined,
      });
      // If the currently active key's secret was modified, update memory
      if (editorMode.profile.id === activeProfileId && secret) {
        try {
          onUse({ profileId: saved.id, provider: saved.provider, label: saved.label, handle: await activateKeyProfile(saved.id) });
        } catch (error) {
          activationWarning = error instanceof Error ? error.message : "本地引擎尚未就绪";
        }
      }
    } else {
      saved = await saveKeyProfile({
        provider,
        label,
        secret,
      });
      // If there was no active key, automatically select this new key
      if (!activeProfileId && secret) {
        try {
          onUse({ profileId: saved.id, provider: saved.provider, label: saved.label, handle: await activateKeyProfile(saved.id) });
        } catch (error) {
          activationWarning = error instanceof Error ? error.message : "本地引擎尚未就绪";
        }
      }
    }

    setEditorMode({ type: "none" });
    await refresh();
    const action = editorMode.type === "edit" ? "已更新" : "已添加";
    setNotice({
      text: activationWarning
        ? `${action}"${saved.label}"到系统钥匙串；尚未自动启用：${activationWarning}`
        : `${action}"${saved.label}"到系统钥匙串`,
      ok: true,
    });
  };

  const anyBusy = loadingId !== null || testingId !== null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-xs transition-opacity duration-200"
      role="dialog"
      aria-modal="true"
      aria-label={`${providerMeta.name} API Key 管理`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(event) => trapFocus(event, dialogRef.current)}
    >
      <div
        ref={dialogRef}
        className="flex w-full max-w-[500px] flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-2xl animate-in fade-in zoom-in-95 duration-150"
        style={{ maxHeight: "min(88vh, 660px)" }}
      >
        {/* ── Header ── */}
        <div className="flex items-center justify-between border-b border-slate-200/80 px-5 py-3.5 shrink-0 bg-slate-50/50">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-50 border border-indigo-100 text-indigo-600">
              <ShieldCheckIcon className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="font-semibold text-slate-900 text-sm truncate">
                  {providerMeta.name}
                </h2>
                <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 border border-slate-200/60">
                  Key 管理
                </span>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                明文 Key 加密存入系统钥匙串 (Keychain) · 仅本地存储
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        {/* ── Body (Scrollable) ── */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {/* List Header & Quick Add */}
          {profiles.length > 0 && (
            <div className="flex items-center justify-between px-1">
              <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                已保存密钥 ({profiles.length})
              </span>
              {editorMode.type !== "add" && (
                <button
                  type="button"
                  onClick={() => {
                    setNotice(null);
                    setEditorMode({ type: "add" });
                  }}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-700 transition"
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                  <span>添加新 Key</span>
                </button>
              )}
            </div>
          )}

          {/* Key Profiles List */}
          <div className="space-y-2">
            {profiles.map((profile) => {
              const isEditingThis =
                editorMode.type === "edit" && editorMode.profile.id === profile.id;

              if (isEditingThis) {
                return (
                  <KeyEditorCard
                    key={profile.id}
                    profile={profile}
                    provider={provider}
                    onSave={handleSaveForm}
                    onCancel={() => setEditorMode({ type: "none" })}
                    onTestSecret={handleTestSecret}
                  />
                );
              }

              return (
                <KeyProfileRow
                  key={profile.id}
                  profile={profile}
                  provider={provider}
                  isActive={profile.id === activeProfileId}
                  isLoading={loadingId === profile.id}
                  isTesting={testingId === profile.id}
                  testResult={testResults[profile.id]}
                  disabled={anyBusy}
                  onUse={() => void handleUse(profile)}
                  onTest={() => void handleTestSaved(profile)}
                  onEdit={() => {
                    setNotice(null);
                    setEditorMode({ type: "edit", profile });
                  }}
                  onDelete={() => void handleDelete(profile)}
                />
              );
            })}
          </div>

          {/* Add Form (When user is adding a key) */}
          {editorMode.type === "add" && (
            <div className="pt-1">
              <KeyEditorCard
                provider={provider}
                onSave={handleSaveForm}
                onCancel={() => setEditorMode({ type: "none" })}
                onTestSecret={handleTestSecret}
              />
            </div>
          )}

          {/* Empty state (when 0 profiles saved) */}
          {profiles.length === 0 && editorMode.type !== "add" && (
            <div className="flex flex-col items-center justify-center py-10 px-4 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 border border-indigo-100/80 mb-3 text-indigo-600">
                <KeyIcon className="h-6 w-6" />
              </div>
              <h3 className="text-sm font-semibold text-slate-800">尚未保存任何 API Key</h3>
              <p className="text-xs text-slate-400 mt-1 max-w-[280px]">
                添加后可一键切换不同账户，密钥安全存放于 macOS 钥匙串中。
              </p>
              <button
                type="button"
                onClick={() => {
                  setNotice(null);
                  setEditorMode({ type: "add" });
                }}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-indigo-700 transition"
              >
                <PlusIcon className="h-4 w-4" />
                <span>立即添加首个 Key</span>
              </button>
            </div>
          )}

          {/* Bottom "+ 添加新 Key" dashed button when keys exist and not already adding */}
          {profiles.length > 0 && editorMode.type !== "add" && (
            <button
              type="button"
              onClick={() => {
                setNotice(null);
                setEditorMode({ type: "add" });
              }}
              className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-dashed border-slate-300 py-2.5 text-xs font-medium text-slate-600 hover:border-indigo-400 hover:text-indigo-600 hover:bg-indigo-50/40 transition"
            >
              <PlusIcon className="h-4 w-4 text-slate-400" />
              <span>添加新 Key</span>
            </button>
          )}
        </div>

        {/* ── Footer Notice Banner ── */}
        {notice && (
          <div
            role="status"
            className={`shrink-0 border-t flex items-center gap-2 px-4 py-2.5 text-xs transition-colors ${
              notice.ok
                ? "border-emerald-200 bg-emerald-50/90 text-emerald-800"
                : "border-amber-200 bg-amber-50/90 text-amber-800"
            }`}
          >
            {notice.ok ? (
              <CheckCircleIcon className="h-4 w-4 shrink-0 text-emerald-600" />
            ) : (
              <ExclamationTriangleIcon className="h-4 w-4 shrink-0 text-amber-600" />
            )}
            <span className="flex-1 truncate">{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="关闭提示"
              className="shrink-0 text-slate-400 hover:text-slate-600 p-0.5 rounded transition"
            >
              <XMarkIcon className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
