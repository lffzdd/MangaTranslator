import React from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";
import { summarizeSettings } from "@/utils/projectSettings";

export interface ProjectSettingsSummaryProps {
  onEdit: () => void;
  /** Panel already open: the button only needs to say where to look. */
  isEditing?: boolean;
}

/** The open project's settings in one line, with the way to change them. */
export const ProjectSettingsSummary: React.FC<ProjectSettingsSummaryProps> = ({ onEdit, isEditing = false }) => {
  const { currentSettings, translationReadiness } = useSettings();
  const summary = summarizeSettings(currentSettings);
  const blocked = !translationReadiness.canStart;

  return (
    <button
      type="button"
      onClick={onEdit}
      title={blocked ? translationReadiness.blockedReason ?? "参数未配置完整" : `本项目参数：${summary}`}
      className={`flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
        blocked
          ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
          : isEditing
          ? "border-indigo-200 bg-indigo-50 text-indigo-900"
          : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-white hover:border-slate-300"
      }`}
    >
      <Icon
        icon={blocked ? "carbon:warning-alt" : "carbon:settings-adjust"}
        className={`h-3.5 w-3.5 shrink-0 ${blocked ? "text-amber-600" : "text-slate-500"}`}
      />
      <span className="shrink-0 font-semibold">本项目参数</span>
      <span className="truncate text-slate-600">{blocked ? translationReadiness.blockedReason : summary}</span>
      {!isEditing && <span className="shrink-0 font-semibold text-indigo-700">修改</span>}
    </button>
  );
};

export default ProjectSettingsSummary;
