import React from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";
import { detectionResolutions, textDetectorOptions, inpaintingSizes, inpainterOptions, ocrModelOptions } from "@/config";
import type { LocalModelComponent, LocalModelStatus, BackendState } from "@/utils/backend";
import { fetchStatusText } from "@/utils/fetchStatusText";
import { AdvancedDetectionDrawer } from "./AdvancedDetectionDrawer";

interface VisionSectionProps {
  isOpen: boolean;
  onToggle: () => void;
  backend: BackendState | null;
  localModelStatuses: LocalModelStatus[];
  downloadingModel: string | null;
  modelDownloadProgress: string;
  modelDownloadError: string | null;
  clearModelDownloadError: () => void;
  isCheckingLocalModels: boolean;
  localModelStatusError: string | null;
  refreshLocalModelStatus: () => Promise<void>;
  downloadModel: (component: LocalModelComponent, key: string) => Promise<void>;
  getLocalModelStatus: (component: LocalModelComponent, key: string) => LocalModelStatus | undefined;
}

export const VisionSection: React.FC<VisionSectionProps> = ({
  isOpen,
  onToggle,
  backend,
  downloadingModel,
  modelDownloadProgress,
  modelDownloadError,
  clearModelDownloadError,
  isCheckingLocalModels,
  localModelStatusError,
  refreshLocalModelStatus,
  downloadModel,
  getLocalModelStatus,
}) => {
  const {
    pipelineMode,
    textDetector,
    setTextDetector,
    detectionResolution,
    setDetectionResolution,
    ocrModel,
    setOcrModel,
    inpainter,
    setInpainter,
    inpaintingSize,
    setInpaintingSize,
    maskDilationOffset,
    setMaskDilationOffset,
  } = useSettings();

  const isRaw = pipelineMode === "raw";
  const defDilation = isRaw ? 15 : 30;

  const isModified =
    textDetector !== "default" ||
    detectionResolution !== "1536" ||
    (!isRaw && ocrModel !== "48px") ||
    inpainter !== "lama_large" ||
    inpaintingSize !== "2048" ||
    maskDilationOffset !== defDilation;

  const handleReset = () => {
    setTextDetector("default");
    setDetectionResolution("1536");
    if (!isRaw) setOcrModel("48px");
    setInpainter("lama_large");
    setInpaintingSize("2048");
    setMaskDilationOffset(defDilation);
  };

  const renderBadge = (component: LocalModelComponent, keyName: string) => {
    const status = getLocalModelStatus(component, keyName);
    const downloadKey = `${component}:${keyName}`;
    if (downloadingModel === downloadKey) return <span className="shrink-0 text-[11px] text-indigo-600">下载中</span>;
    if (status?.downloaded) return <span className="shrink-0 text-[11px] font-medium text-emerald-700">已就绪</span>;
    return (
      <button
        type="button"
        onClick={() => void downloadModel(component, keyName)}
        disabled={!backend || isCheckingLocalModels}
        className="shrink-0 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
      >
        下载
      </button>
    );
  };

  return (
    <div className="border border-slate-200 rounded-xl overflow-hidden bg-white shadow-2xs">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="w-full px-3.5 py-2.5 bg-slate-50/80 hover:bg-slate-100 flex items-center justify-between font-semibold text-sm text-slate-800 transition"
      >
        <span className="flex items-center gap-2">
          <Icon icon="carbon:flow" className="w-4 h-4 text-amber-600" />
          {isRaw ? "文字检测与背景擦除 (去字模式)" : "文字检测、OCR与背景擦除"}
        </span>
        <Icon icon="carbon:chevron-down" className={`w-3.5 h-3.5 text-slate-500 transition-transform ${isOpen ? "rotate-180" : ""}`} />
      </button>

      {isOpen && (
        <div className="p-3.5 space-y-3.5">
          {downloadingModel && modelDownloadProgress && (
            <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-[11px] text-indigo-700">
              <div className="font-semibold">正在下载本地模型</div>
              <div className="mt-0.5 break-all">{fetchStatusText("model_download", modelDownloadProgress, null, null)}</div>
            </div>
          )}

          {modelDownloadError && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-800 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-semibold text-rose-900">本地模型下载失败</div>
                <div className="mt-0.5 break-words">{modelDownloadError}</div>
              </div>
              <button
                type="button"
                onClick={clearModelDownloadError}
                aria-label="关闭模型下载报错"
                className="shrink-0 rounded p-0.5 text-rose-600 hover:bg-rose-100"
              >
                <Icon icon="carbon:close" className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {localModelStatusError && (
            <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 flex items-center justify-between gap-2">
              <span className="break-words">模型状态检测失败：{localModelStatusError}</span>
              <button
                type="button"
                disabled={isCheckingLocalModels}
                onClick={() => void refreshLocalModelStatus()}
                className="shrink-0 rounded border border-amber-300 bg-white px-2 py-0.5 font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
              >
                重试
              </button>
            </div>
          )}

          {isModified && (
            <div className="flex items-center justify-between pb-1 border-b border-slate-100">
              <span className="text-[11px] text-slate-500">检测与擦除已自定义</span>
              <button type="button" onClick={handleReset} className="text-[10px] text-amber-700 hover:text-amber-900 font-semibold">
                恢复推荐检测与擦除
              </button>
            </div>
          )}

          {/* Text Detector */}
          <div>
            <label className="block text-slate-700 mb-1 font-semibold text-xs">文本检测模型 (Detector)</label>
            <div className="flex items-center gap-2">
              <select value={textDetector} onChange={(e) => setTextDetector(e.target.value)} className="flex-1 bg-slate-50 border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
                {textDetectorOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              {renderBadge("detector", textDetector)}
            </div>
          </div>

          {/* Detection Resolution */}
          <div>
            <label className="block text-slate-700 mb-1 font-semibold text-xs">检测基准分辨率</label>
            <select value={detectionResolution} onChange={(e) => setDetectionResolution(e.target.value)} className="w-full bg-slate-50 border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
              {detectionResolutions.map((r) => <option key={r} value={String(r)}>{r}px</option>)}
            </select>
          </div>

          {/* OCR */}
          {!isRaw && (
            <div>
              <label className="block text-slate-700 mb-1 font-semibold text-xs">文字识别模型 (OCR)</label>
              <div className="flex items-center gap-2">
                <select value={ocrModel} onChange={(e) => setOcrModel(e.target.value)} className="flex-1 bg-slate-50 border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
                  {ocrModelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                {renderBadge("ocr", ocrModel)}
              </div>
            </div>
          )}

          {/* Inpainter */}
          <div>
            <label className="block text-slate-700 mb-1 font-semibold text-xs">背景擦除修复模型 (Inpainter)</label>
            <div className="flex items-center gap-2">
              <select value={inpainter} onChange={(e) => setInpainter(e.target.value)} className="flex-1 bg-slate-50 border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
                {inpainterOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              {renderBadge("inpainter", inpainter)}
            </div>
          </div>

          {/* Inpaint Resolution */}
          <div>
            <label className="block text-slate-700 mb-1 font-semibold text-xs">擦除推理基准分辨率</label>
            <select value={inpaintingSize} onChange={(e) => setInpaintingSize(e.target.value)} className="w-full bg-slate-50 border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
              {inpaintingSizes.map((s) => <option key={s} value={String(s)}>{s}px</option>)}
            </select>
          </div>

          {/* Mask Dilation Offset */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="text-slate-700 font-semibold text-xs">选区向外微扩 (Mask Dilation)</label>
              <div className="flex items-center gap-1.5">
                {maskDilationOffset !== defDilation && (
                  <button type="button" onClick={() => setMaskDilationOffset(defDilation)} className="text-[10px] text-amber-700 hover:text-amber-900 font-medium">
                    恢复默认 {defDilation}px
                  </button>
                )}
                <span className="font-mono text-xs text-slate-600">{maskDilationOffset}px</span>
              </div>
            </div>
            <input type="range" min={0} max={60} step={1} value={maskDilationOffset} onChange={(e) => setMaskDilationOffset(Number(e.target.value))} className="w-full accent-amber-600" />
          </div>

          {/* Advanced Detection Drawer */}
          <AdvancedDetectionDrawer />
        </div>
      )}
    </div>
  );
};

export default VisionSection;
