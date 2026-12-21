import React, { useCallback, useEffect, useRef, useState } from "react";
import { Select } from "@/ui/Select";
import { Icon } from "@iconify/react";
import type { CredentialBinding, KeyProfileId } from "@/types";
import type { KeyProfile } from "@/utils/backend";
import { activateKeyProfile, listKeyProfiles } from "@/utils/backend";
import { normalizeProvider } from "@/utils/credentials";
import { useI18n } from "@/i18n";

interface LabCredentialPickerProps {
  /** Engine the trial will run with. Only this provider's saved keys are offered. */
  provider: string;
  value: CredentialBinding | null;
  /** Must be stable (a setState function) so the preselect effect cannot loop. */
  onChange: (binding: CredentialBinding | null) => void;
  /** Profile to mount automatically, e.g. the workspace's currently active key. */
  preferredProfileId?: KeyProfileId | null;
  disabled?: boolean;
}

/**
 * Mounts a key for a lab trial without touching the workspace's active
 * credential: the engine handle is minted here and handed back to the caller.
 */
export const LabCredentialPicker: React.FC<LabCredentialPickerProps> = ({
  provider,
  value,
  onChange,
  preferredProfileId = null,
  disabled = false,
}) => {
  const { l } = useI18n();
  const [profiles, setProfiles] = useState<KeyProfile[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // Auto-preselect runs once per provider; afterwards the user's choice wins.
  const autoSelectedFor = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    void listKeyProfiles(provider)
      .then((list) => {
        if (!active) return;
        setProfiles(list);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [provider, reloadToken]);

  const mount = useCallback(
    async (profile: KeyProfile) => {
      setBusyId(profile.id);
      setNotice(null);
      try {
        const handle = await activateKeyProfile(profile.id);
        onChange({ profileId: profile.id, provider: profile.provider, label: profile.label, handle });
      } catch (error) {
        onChange(null);
        setNotice(error instanceof Error ? error.message : String(error));
      } finally {
        setBusyId(null);
      }
    },
    [onChange],
  );

  // Keep the selection honest: a binding from another provider (or from a
  // deleted profile) must never survive into a trial.
  useEffect(() => {
    if (isLoading) return;
    const belongsHere = value !== null && normalizeProvider(value.provider) === normalizeProvider(provider);
    if (belongsHere && profiles.some((profile) => profile.id === value.profileId)) return;
    if (belongsHere) {
      onChange(null);
      return;
    }
    if (autoSelectedFor.current === provider) return;
    autoSelectedFor.current = provider;
    const preferred = (preferredProfileId
      ? profiles.find((profile) => profile.id === preferredProfileId)
      : undefined) || profiles[0];
    if (preferred) void mount(preferred);
  }, [isLoading, profiles, provider, preferredProfileId, value, onChange, mount]);

  const selectedId = value && normalizeProvider(value.provider) === normalizeProvider(provider) ? value.profileId : "";

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-ink2">API Key</span>
        <button
          type="button"
          onClick={() => setReloadToken((token) => token + 1)}
          title={l("在「翻译参数」里加了 Key 后，点这里重新读取", "Reload after adding a key in Settings")}
          className="text-xs text-main hover:underline"
        >
          {l("重新读取", "Reload")}
        </button>
      </div>

      <Select
        size="sm"
        aria-label={l("试跑用的 API Key", "API Key for lab trial")}
        value={selectedId}
        disabled={disabled || isLoading || busyId !== null}
        placeholder={
          isLoading
            ? l("正在读取钥匙串…", "Loading keychain…")
            : profiles.length === 0
              ? l("这个服务还没有保存的 Key", "No saved keys for this provider")
              : l("不使用 Key", "No Key")
        }
        onChange={(next) => {
          const profile = profiles.find((item) => item.id === next);
          if (!profile) {
            onChange(null);
            setNotice(null);
            return;
          }
          void mount(profile);
        }}
        options={[
          ...(profiles.length > 0 ? [{ value: "", label: l("不使用 Key", "No Key") }] : []),
          ...profiles.map((profile) => ({ value: profile.id, label: profile.label })),
        ]}
      />

      {value && selectedId ? (
        <div className="flex items-center gap-1.5 text-xs text-ok">
          <Icon icon="carbon:checkmark-filled" className="w-3 h-3 shrink-0" />
          <span className="truncate">{l("试跑会用「{label}」", "Trial will use \"{label}\"", { label: value.label })}</span>
        </div>
      ) : (
        <div className="text-xs text-ink2">
          {profiles.length === 0 && !isLoading
            ? l("先在「翻译参数」里给这个服务加一个 Key。", "Add a key for this provider in Settings first.")
            : l("只用于试跑，不改作品的设置。", "Used for lab trials only; project settings stay unchanged.")}
        </div>
      )}

      {notice && (
        <div className="text-xs text-accent-ink">{l("这个 Key 读取失败：{notice}", "Failed to load key: {notice}", { notice })}</div>
      )}
    </div>
  );
};
