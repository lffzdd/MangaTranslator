import { useEffect, useState, useCallback, useRef } from "react";
import {
  KeyIcon,
  PlusIcon,
  ShieldCheckIcon,
  XMarkIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/20/solid";
import { useI18n } from "@/i18n";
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
  localizedProviderName,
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
  const { locale, l } = useI18n();
  const [profiles, setProfiles] = useState<KeyProfile[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);

  // Per-profile busy tracking
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});

  // Editor mode state: 'none' | 'add' | 'edit' (with profile)
  const [editorMode, setEditorMode] = useState<EditorMode>({ type: "none" });
  const dialogRef = useRef<HTMLDivElement>(null);

  const providerName = localizedProviderName(provider, locale);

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
      setNotice({
        text: l(
          '已选择"{label}"作为当前翻译密钥',
          'Selected "{label}" as the active translation key',
          { label: profile.label },
        ),
        ok: true,
      });
    } catch (err) {
      const msg = errorMessage(err, l("无法启用此 Key", "Could not activate this key"));
      setNotice({
        text: l(
          "已保存的 Key 无法挂载到本地引擎：{msg}",
          "Could not mount saved key to the local engine: {msg}",
          { msg },
        ),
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
      const failMsg = errorMessage(
        err,
        l("无法从系统钥匙串读取此 Key", "Could not read this key from the system keychain"),
      );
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
      setNotice({
        text: l(
          '已从系统钥匙串中永久删除"{label}"',
          'Permanently deleted "{label}" from the system keychain',
          { label: profile.label },
        ),
        ok: true,
      });
    } catch (err) {
      setNotice({
        text: errorMessage(err, l("删除失败", "Failed to delete key")),
        ok: false,
      });
    } finally {
      setLoadingId(null);
    }
  };

  const handleSaveForm = async (label: string, secret?: string) => {
    let saved: KeyProfile;
    let activationWarning: string | null = null;
    const isEdit = editorMode.type === "edit";
    if (isEdit) {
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
          activationWarning = error instanceof Error ? error.message : l("本地引擎尚未就绪", "Local engine is not ready yet");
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
          activationWarning = error instanceof Error ? error.message : l("本地引擎尚未就绪", "Local engine is not ready yet");
        }
      }
    }

    setEditorMode({ type: "none" });
    await refresh();
    setNotice({
      text: isEdit
        ? activationWarning
          ? l(
              '已更新"{label}"到系统钥匙串；尚未自动启用：{warning}',
              'Updated "{label}" in the system keychain; not activated automatically: {warning}',
              { label: saved.label, warning: activationWarning },
            )
          : l(
              '已更新"{label}"到系统钥匙串',
              'Updated "{label}" in the system keychain',
              { label: saved.label },
            )
        : activationWarning
          ? l(
              '已添加"{label}"到系统钥匙串；尚未自动启用：{warning}',
              'Added "{label}" to the system keychain; not activated automatically: {warning}',
              { label: saved.label, warning: activationWarning },
            )
          : l(
              '已添加"{label}"到系统钥匙串',
              'Added "{label}" to the system keychain',
              { label: saved.label },
            ),
      ok: true,
    });
  };

  const anyBusy = loadingId !== null || testingId !== null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs transition-opacity duration-200"
      role="dialog"
      aria-modal="true"
      aria-label={l("{provider} API Key 管理", "{provider} API Key Manager", { provider: providerName })}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(event) => trapFocus(event, dialogRef.current)}
    >
      <div
        ref={dialogRef}
        className="flex w-full max-w-[500px] flex-col overflow-hidden rounded-2xl border border-line/90 bg-panel shadow-2xl animate-in fade-in zoom-in-95 duration-150"
        style={{ maxHeight: "min(88vh, 660px)" }}
      >
        {/* ── Header ── */}
        <div className="flex items-center justify-between border-b border-line/80 px-5 py-3.5 shrink-0 bg-sunk/50">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-main-soft border border-main/30 text-main">
              <ShieldCheckIcon className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="font-semibold text-ink text-sm truncate">
                  {providerName}
                </h2>
                <span className="rounded-md bg-sunk px-1.5 py-0.5 text-[10px] font-medium text-ink border border-line/60">
                  {l("Key 管理", "Key Manager")}
                </span>
              </div>
              <p className="text-[11px] text-ink2 mt-0.5 truncate">
                {l("明文 Key 加密存入系统钥匙串 (Keychain) · 仅本地存储", "Encrypted in your OS Keychain · stored locally only")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={l("关闭", "Close")}
            className="shrink-0 rounded-lg p-1.5 text-ink2 hover:bg-sunk hover:text-ink transition"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>

        {/* ── Body (Scrollable) ── */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {/* List Header & Quick Add */}
          {profiles.length > 0 && (
            <div className="flex items-center justify-between px-1">
              <span className="text-[11px] font-semibold text-ink2 uppercase tracking-wider">
                {l("已保存密钥 ({count})", "Saved Keys ({count})", { count: profiles.length })}
              </span>
              {editorMode.type !== "add" && (
                <button
                  type="button"
                  onClick={() => {
                    setNotice(null);
                    setEditorMode({ type: "add" });
                  }}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-main hover:text-main transition"
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                  <span>{l("添加新 Key", "Add new key")}</span>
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
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-main-soft border border-main/30 mb-3 text-main">
                <KeyIcon className="h-6 w-6" />
              </div>
              <h3 className="text-sm font-semibold text-ink">{l("尚未保存任何 API Key", "No API keys saved yet")}</h3>
              <p className="text-xs text-ink2 mt-1 max-w-[280px]">
                {l(
                  "添加后可一键切换不同账户，密钥安全存放于系统钥匙串中。",
                  "Add keys to switch accounts in one click. Secrets stay encrypted in your OS Keychain.",
                )}
              </p>
              <button
                type="button"
                onClick={() => {
                  setNotice(null);
                  setEditorMode({ type: "add" });
                }}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-main px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-main transition"
              >
                <PlusIcon className="h-4 w-4" />
                <span>{l("立即添加首个 Key", "Add your first key")}</span>
              </button>
            </div>
          )}

          {/* Bottom "+ Add new key" dashed button when keys exist and not already adding */}
          {profiles.length > 0 && editorMode.type !== "add" && (
            <button
              type="button"
              onClick={() => {
                setNotice(null);
                setEditorMode({ type: "add" });
              }}
              className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-dashed border-line py-2.5 text-xs font-medium text-ink hover:border-main hover:text-main hover:bg-main-soft/40 transition"
            >
              <PlusIcon className="h-4 w-4 text-ink2" />
              <span>{l("添加新 Key", "Add new key")}</span>
            </button>
          )}
        </div>

        {/* ── Footer Notice Banner ── */}
        {notice && (
          <div
            role="status"
            className={`shrink-0 border-t flex items-center gap-2 px-4 py-2.5 text-xs transition-colors ${
              notice.ok
                ? "border-ok/30 bg-ok-soft/90 text-ok"
                : "border-warn/30 bg-warn-soft/90 text-warn"
            }`}
          >
            {notice.ok ? (
              <CheckCircleIcon className="h-4 w-4 shrink-0 text-ok" />
            ) : (
              <ExclamationTriangleIcon className="h-4 w-4 shrink-0 text-warn" />
            )}
            <span className="flex-1 truncate">{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label={l("关闭提示", "Dismiss notice")}
              className="shrink-0 text-ink2 hover:text-ink p-0.5 rounded transition"
            >
              <XMarkIcon className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
