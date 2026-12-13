import { useEffect, useRef } from "react";
import { useSettings } from "@/context/SettingsContext";
import {
  loadProjectSettings,
  saveProjectSettings,
  settingsMatchSnapshot,
  type ProjectSettings,
} from "@/utils/projectSettings";

/**
 * Makes translation settings belong to the open project.
 *
 * Opening a project applies its saved settings; a project opened for the first
 * time adopts the current ones. While a project is open, edits are saved back
 * to it, so changing project A never changes project B.
 *
 * `isActive` is false outside the workspace (e.g. in the tuning lab), so
 * nothing done there is saved into a project; returning re-applies the
 * project's own settings.
 */
export function useProjectScopedSettings(projectId: string | null, isActive: boolean): void {
  const { currentSettings, applyPreset } = useSettings();
  // Set while an applied snapshot has not reached currentSettings yet; saving
  // in that window would write the previous project's values into this one.
  const pendingRef = useRef<ProjectSettings | null>(null);
  // Some settings are normalised after being applied (e.g. a model the
  // provider no longer offers). Never let that block saving for long.
  const pendingUntilRef = useRef(0);
  const currentRef = useRef(currentSettings);
  currentRef.current = currentSettings;

  useEffect(() => {
    if (!projectId || !isActive) return;
    const saved = loadProjectSettings(projectId);
    if (!saved) {
      saveProjectSettings(projectId, currentRef.current);
      pendingRef.current = null;
      return;
    }
    if (settingsMatchSnapshot(currentRef.current, saved)) {
      pendingRef.current = null;
      return;
    }
    pendingRef.current = saved;
    pendingUntilRef.current = Date.now() + 800;
    applyPreset(saved);
  }, [projectId, isActive, applyPreset]);

  useEffect(() => {
    if (!projectId || !isActive) return;
    const pending = pendingRef.current;
    if (pending) {
      const settled = settingsMatchSnapshot(currentSettings, pending);
      if (settled || Date.now() >= pendingUntilRef.current) pendingRef.current = null;
      if (settled || Date.now() < pendingUntilRef.current) return;
    }
    saveProjectSettings(projectId, currentSettings);
  }, [projectId, isActive, currentSettings]);
}
