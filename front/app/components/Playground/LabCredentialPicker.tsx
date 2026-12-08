import React, { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import type { CredentialBinding, KeyProfileId } from "@/types";
import type { KeyProfile } from "@/utils/backend";
import { activateKeyProfile, listKeyProfiles } from "@/utils/backend";
import { normalizeProvider } from "@/utils/credentials";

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
        <label className="text-[11px] text-slate-600 font-medium">本次试跑使用的 API Key：</label>
        <button
          type="button"
          onClick={() => setReloadToken((token) => token + 1)}
          className="text-[10px] text-indigo-600 hover:text-indigo-800 font-medium"
        >
          重新读取
        </button>
      </div>

      <select
        value={selectedId}
        disabled={disabled || isLoading || busyId !== null}
        onChange={(e) => {
          const profile = profiles.find((item) => item.id === e.target.value);
          if (!profile) {
            onChange(null);
            setNotice(null);
            return;
          }
          void mount(profile);
        }}
        className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 disabled:opacity-60"
      >
        <option value="">
          {isLoading ? "正在读取钥匙串…" : profiles.length === 0 ? "该引擎暂无已保存的 Key" : "（未选择 Key）"}
        </option>
        {profiles.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.label}
          </option>
        ))}
      </select>

      {value && selectedId ? (
        <div className="flex items-center gap-1.5 text-[10px] text-emerald-700">
          <Icon icon="carbon:checkmark-filled" className="w-3 h-3 shrink-0" />
          <span className="truncate">已挂载 {value.label}（仅本次试跑）</span>
        </div>
      ) : (
        <div className="text-[10px] text-slate-500">
          实验室凭据独立于主界面，不会改动当前项目设置。
          {profiles.length === 0 && !isLoading ? "请先前往「批量工作区」右侧参数面板的「Key 密码箱」中添加。" : ""}
        </div>
      )}

      {notice && <div className="text-[10px] text-rose-600">挂载失败: {notice}</div>}
    </div>
  );
};
