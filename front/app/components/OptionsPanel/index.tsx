import React, { useState, useEffect, useRef } from "react";
import { useSettings } from "@/context/SettingsContext";
import { KeyManagerModal } from "../KeyManagerModal";
import { PipelineGuideModal } from "../PipelineGuideModal";
import { RulesManagerModal } from "../RulesManagerModal";
import { useModelManager } from "@/hooks/useModelManager";
import { DEFAULT_RECOMMENDED_SETTINGS, needsManagedKey } from "@/config";
import type { BackendState } from "@/utils/backend";

import { OptionsPanelHeader } from "./OptionsPanelHeader";
import { PipelineModeSelector } from "./PipelineModeSelector";
import { PresetSelector } from "./PresetSelector";
import { TranslationSection } from "./TranslationSection";
import { TypographySection } from "./TypographySection";
import { EnhanceSection } from "./EnhanceSection";
import { VisionSection } from "./VisionSection";
import { PerformanceSection } from "./PerformanceSection";

const SECTIONS_STORAGE_KEY = "manga_studio_inspector_sections";

export interface InspectorIntent {
  nonce: number;
  sections?: Array<"translation" | "typography" | "enhance" | "vision" | "performance">;
  openKeyManager?: boolean;
}

export interface OptionsPanelProps {
  backend?: BackendState | null;
  inspectorIntent?: InspectorIntent | null;
  onClose?: () => void;
}

export const OptionsPanel: React.FC<OptionsPanelProps> = ({
  backend = null,
  inspectorIntent = null,
  onClose,
}) => {
  const {
    pipelineMode,
    setPipelineMode,
    translator,
    textDetector,
    ocrModel,
    inpainter,
    upscaler,
    colorizer,
    credentialFor,
    setLlmModel,
    activeKeyProfileId,
    onUseKey,
    currentSettings,
    applyPreset,
  } = useSettings();

  // Resizable Panel Width (280px ~ 560px, default 330px)
  const [panelWidth, setPanelWidth] = useState<number>(() => {
    const saved = localStorage.getItem("manga_studio_inspector_width");
    return saved ? Math.min(560, Math.max(280, Number(saved))) : 330;
  });
  const isDraggingRef = useRef(false);

  // Modals
  const [isKeyManagerOpen, setIsKeyManagerOpen] = useState(false);
  const [isRulesManagerOpen, setIsRulesManagerOpen] = useState(false);
  const [isPipelineGuideOpen, setIsPipelineGuideOpen] = useState(false);

  // Contextual progressive disclosure per pipeline mode. Which sections the
  // user opened is remembered, so closing and reopening the panel (or
  // switching volumes) does not fold everything back.
  const defaultSections = (mode: string) => ({
    translation: mode === "translate",
    typography: false,
    enhance: mode === "upscale" || mode === "colorize",
    vision: mode === "raw",
    performance: false,
  });
  const [openSection, setOpenSection] = useState<{ [key: string]: boolean }>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(SECTIONS_STORAGE_KEY) || "null");
      if (saved && saved.mode === pipelineMode && saved.sections) return saved.sections;
    } catch {
      // fall through to defaults
    }
    return defaultSections(pipelineMode);
  });
  const sectionsModeRef = useRef(pipelineMode);

  useEffect(() => {
    if (sectionsModeRef.current === pipelineMode) return;
    sectionsModeRef.current = pipelineMode;
    setOpenSection(defaultSections(pipelineMode));
  }, [pipelineMode]);

  useEffect(() => {
    try {
      localStorage.setItem(
        SECTIONS_STORAGE_KEY,
        JSON.stringify({ mode: sectionsModeRef.current, sections: openSection })
      );
    } catch {
      // ignore
    }
  }, [openSection]);

  useEffect(() => {
    if (!inspectorIntent) return;
    if (inspectorIntent.sections && inspectorIntent.sections.length > 0) {
      setOpenSection((prev) => {
        const next = { ...prev };
        for (const section of inspectorIntent.sections!) {
          next[section] = true;
        }
        return next;
      });
    }
    if (inspectorIntent.openKeyManager && needsManagedKey(translator)) {
      setIsKeyManagerOpen(true);
    }
  }, [inspectorIntent, translator]);

  const toggleSection = (key: string) => {
    setOpenSection((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingRef.current = true;
    const startX = e.clientX;
    const startW = panelWidth;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isDraggingRef.current) return;
      const nextW = Math.min(560, Math.max(280, startW + (startX - moveEvent.clientX)));
      setPanelWidth(nextW);
    };

    const onMouseUp = () => {
      isDraggingRef.current = false;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      setPanelWidth((w) => {
        localStorage.setItem("manga_studio_inspector_width", String(w));
        return w;
      });
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const modelManager = useModelManager({
    backend,
    translator,
    credentialHandle: credentialFor(translator),
    activeKeyProfileId,
    setLlmModel,
    textDetector,
    ocrModel,
    inpainter,
    upscaler,
    colorizer,
  });

  const enhanceSectionEl = (
    <EnhanceSection
      isOpen={openSection.enhance}
      onToggle={() => toggleSection("enhance")}
      backend={backend}
      downloadingModel={modelManager.downloadingModel}
      modelDownloadProgress={modelManager.modelDownloadProgress}
      modelDownloadError={modelManager.modelDownloadError}
      clearModelDownloadError={modelManager.clearModelDownloadError}
      localModelStatusError={modelManager.localModelStatusError}
      refreshLocalModelStatus={modelManager.refreshLocalModelStatus}
      isCheckingLocalModels={modelManager.isCheckingLocalModels}
      downloadModel={modelManager.downloadModel}
      getLocalModelStatus={modelManager.getLocalModelStatus}
    />
  );

  const visionSectionEl = (
    <VisionSection
      isOpen={openSection.vision}
      onToggle={() => toggleSection("vision")}
      backend={backend}
      localModelStatuses={modelManager.localModelStatuses}
      downloadingModel={modelManager.downloadingModel}
      modelDownloadProgress={modelManager.modelDownloadProgress}
      modelDownloadError={modelManager.modelDownloadError}
      clearModelDownloadError={modelManager.clearModelDownloadError}
      isCheckingLocalModels={modelManager.isCheckingLocalModels}
      localModelStatusError={modelManager.localModelStatusError}
      refreshLocalModelStatus={modelManager.refreshLocalModelStatus}
      downloadModel={modelManager.downloadModel}
      getLocalModelStatus={modelManager.getLocalModelStatus}
    />
  );

  return (
    <div
      style={{ width: `${panelWidth}px` }}
      className="relative bg-white border-l border-slate-200 h-full flex flex-col select-none shrink-0 overflow-hidden text-xs"
    >
      <div
        onMouseDown={handleMouseDown}
        onDoubleClick={() => {
          setPanelWidth(330);
          localStorage.setItem("manga_studio_inspector_width", "330");
        }}
        title="按住向左/向右拖拽调整面板宽度，双击复位"
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-indigo-400 active:bg-indigo-600 transition z-20 group"
      >
        <div className="w-full h-full group-hover:opacity-100 opacity-0 bg-indigo-400" />
      </div>

      <OptionsPanelHeader
        onOpenPipelineGuide={() => setIsPipelineGuideOpen(true)}
        onResetDefaults={() => applyPreset(DEFAULT_RECOMMENDED_SETTINGS)}
        onClose={onClose}
      />

      <div className="p-3 bg-slate-50/50 border-b border-slate-200/80 space-y-2.5 shrink-0">
        <PresetSelector currentSettings={currentSettings} onApplyPreset={applyPreset} />
        <PipelineModeSelector mode={pipelineMode} onChange={setPipelineMode} />
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {pipelineMode === "translate" && (
          <>
            <TranslationSection
              isOpen={openSection.translation}
              onToggle={() => toggleSection("translation")}
              backend={backend}
              onOpenKeyManager={() => setIsKeyManagerOpen(true)}
              onOpenRulesManager={() => setIsRulesManagerOpen(true)}
              availableModels={modelManager.availableModels}
              isRefreshingModels={modelManager.isRefreshingModels}
              refreshModels={modelManager.refreshModels}
              modelNotice={modelManager.modelNotice}
            />
            <TypographySection isOpen={openSection.typography} onToggle={() => toggleSection("typography")} backend={backend} />
            {enhanceSectionEl}
            {visionSectionEl}
          </>
        )}

        {pipelineMode === "raw" && visionSectionEl}

        {(pipelineMode === "upscale" || pipelineMode === "colorize") && enhanceSectionEl}

        <PerformanceSection isOpen={openSection.performance} onToggle={() => toggleSection("performance")} />
      </div>

      {isKeyManagerOpen && needsManagedKey(translator) && (
        <KeyManagerModal
          provider={translator}
          backend={backend && backend.status === "ready" ? backend : null}
          activeProfileId={activeKeyProfileId}
          onUse={onUseKey}
          onClose={() => setIsKeyManagerOpen(false)}
        />
      )}
      {isRulesManagerOpen && <RulesManagerModal isOpen={isRulesManagerOpen} onClose={() => setIsRulesManagerOpen(false)} />}
      {isPipelineGuideOpen && <PipelineGuideModal onClose={() => setIsPipelineGuideOpen(false)} />}
    </div>
  );
};

export default OptionsPanel;
