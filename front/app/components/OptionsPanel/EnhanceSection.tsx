import React from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";
import type { BackendState, LocalModelComponent, LocalModelStatus } from "@/utils/backend";
import { fetchStatusText } from "@/utils/fetchStatusText";

const ENHANCE_BADGE_THEMES = {
  purple: {
    downloading: "shrink-0 text-[11px] text-purple-600",
    button: "shrink-0 rounded-md border border-purple-200 bg-purple-50 px-2 py-1 text-[11px] font-semibold text-purple-700 hover:bg-purple-100 disabled:opacity-50",
  },
  pink: {
    downloading: "shrink-0 text-[11px] text-pink-600",
    button: "shrink-0 rounded-md border border-pink-200 bg-pink-50 px-2 py-1 text-[11px] font-semibold text-pink-700 hover:bg-pink-100 disabled:opacity-50",
  },
} as const;

interface EnhanceSectionProps {
  isOpen: boolean;
  onToggle: () => void;
  backend?: BackendState | null;
  downloadingModel?: string | null;
  modelDownloadProgress?: string;
  modelDownloadError?: string | null;
  clearModelDownloadError?: () => void;
  localModelStatusError?: string | null;
  refreshLocalModelStatus?: () => Promise<void>;
  isCheckingLocalModels?: boolean;
  downloadModel?: (component: LocalModelComponent, key: string) => Promise<void>;
  getLocalModelStatus?: (component: LocalModelComponent, key: string) => LocalModelStatus | undefined;
}

export const EnhanceSection: React.FC<EnhanceSectionProps> = ({
  isOpen,
  onToggle,
  backend,
  downloadingModel,
  modelDownloadProgress,
  modelDownloadError,
  clearModelDownloadError,
  localModelStatusError,
  refreshLocalModelStatus,
  isCheckingLocalModels,
  downloadModel,
  getLocalModelStatus,
}) => {
  const {
    pipelineMode,
    enableUpscale, setEnableUpscale,
    upscaler, setUpscaler,
    upscaleRatio, setUpscaleRatio,
    revertUpscaling, setRevertUpscaling,
    enableColorize, setEnableColorize,
    colorizer,
    colorizationSize, setColorizationSize,
    denoiseSigma, setDenoiseSigma,
  } = useSettings();

  const isUpscaleOnly = pipelineMode === "upscale";
  const isColorizeOnly = pipelineMode === "colorize";

  const isModified =
    (!isUpscaleOnly && enableUpscale) || (!isColorizeOnly && enableColorize) ||
    upscaleRatio !== 2 || revertUpscaling !== true || upscaler !== "esrgan" ||
    colorizationSize !== 576 || denoiseSigma !== 30;

  const handleReset = () => {
    if (!isUpscaleOnly) setEnableUpscale(false);
    if (!isColorizeOnly) setEnableColorize(false);
    setUpscaler("esrgan"); setUpscaleRatio(2); setRevertUpscaling(true);
    setColorizationSize(576); setDenoiseSigma(30);
  };

  const renderBadge = (component: LocalModelComponent, keyName: string, theme: "purple" | "pink") => {
    const status = getLocalModelStatus?.(component, keyName);
    const downloadKey = `${component}:${keyName}`;
    const themeClasses = ENHANCE_BADGE_THEMES[theme];
    if (downloadingModel === downloadKey) return <span className={themeClasses.downloading}>下载中</span>;
    if (status?.downloaded) return <span className="shrink-0 text-[11px] font-medium text-emerald-700">已就绪</span>;
    return (
      <button
        type="button"
        onClick={() => void downloadModel?.(component, keyName)}
        disabled={!backend || isCheckingLocalModels}
        className={themeClasses.button}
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
          <Icon icon="carbon:growth" className="w-4 h-4 text-purple-600" />
          {isUpscaleOnly ? "超分辨率放大参数" : isColorizeOnly ? "AI 自动上色参数" : "画面增强 (超分与上色)"}
        </span>
        <Icon icon="carbon:chevron-down" className={`w-3.5 h-3.5 text-slate-500 transition-transform ${isOpen ? "rotate-180" : ""}`} />
      </button>

      {isOpen && (
        <div className="p-3.5 space-y-4">
          {downloadingModel && modelDownloadProgress && (
            <div className="rounded-lg border border-purple-200 bg-purple-50 px-3 py-2 text-[11px] text-purple-800">
              <div className="font-semibold">正在下载增强模型</div>
              <div className="mt-0.5 break-all">{fetchStatusText("model_download", modelDownloadProgress, null, null)}</div>
            </div>
          )}

          {modelDownloadError && (
            <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-800 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-semibold text-rose-900">增强模型下载失败</div>
                <div className="mt-0.5 break-words">{modelDownloadError}</div>
              </div>
              {clearModelDownloadError && (
                <button
                  type="button"
                  onClick={clearModelDownloadError}
                  aria-label="关闭模型下载报错"
                  className="shrink-0 rounded p-0.5 text-rose-600 hover:bg-rose-100"
                >
                  <Icon icon="carbon:close" className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {localModelStatusError && (
            <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 flex items-center justify-between gap-2">
              <span className="break-words">模型状态检测失败：{localModelStatusError}</span>
              {refreshLocalModelStatus && (
                <button
                  type="button"
                  disabled={isCheckingLocalModels}
                  onClick={() => void refreshLocalModelStatus()}
                  className="shrink-0 rounded border border-amber-300 bg-white px-2 py-0.5 font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                >
                  重试
                </button>
              )}
            </div>
          )}

          {isModified && (
            <div className="flex items-center justify-between pb-1 border-b border-slate-100">
              <span className="text-[11px] text-slate-500">增强参数已修改</span>
              <button type="button" onClick={handleReset} className="text-[10px] text-purple-700 hover:text-purple-900 font-semibold">
                恢复默认增强参数
              </button>
            </div>
          )}

          {/* Upscale Block */}
          {!isColorizeOnly && (
            <div className={`space-y-3 ${!isUpscaleOnly ? "p-3 rounded-lg border border-slate-200/80 bg-slate-50/60" : ""}`}>
              {!isUpscaleOnly ? (
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-semibold text-[13px] text-slate-800 block">AI 画质超分辨率 (RealESRGAN)</span>
                    <span className="text-xs text-slate-500">提高微小文字辨识度或高清画质输出</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input type="checkbox" checked={enableUpscale} onChange={(e) => setEnableUpscale(e.target.checked)} className="sr-only peer" />
                    <div className="w-9 h-5 bg-slate-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 peer-checked:bg-purple-600"></div>
                  </label>
                </div>
              ) : (
                <div className="p-2.5 rounded-lg bg-indigo-50/80 border border-indigo-200/80 text-xs text-indigo-900">
                  💡 <strong>纯超分模式</strong>：对全书或当前页直接应用 AI 超分辨率放大，保持画面整洁无字框破坏。
                </div>
              )}

              {(isUpscaleOnly || enableUpscale) && (
                <div className="space-y-3 pt-2">
                  <div>
                    <label className="block text-slate-700 mb-1 font-semibold text-xs">超分辨率模型</label>
                    <div className="flex items-center gap-2">
                      <select value={upscaler} onChange={(e) => setUpscaler(e.target.value)} className="flex-1 bg-white border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
                        <option value="esrgan">RealESRGAN (推荐动漫，线条锐利)</option>
                        <option value="waifu2x">Waifu2x (抗噪平滑，日系风格)</option>
                        <option value="4xultrasharp">4xUltraSharp (极致细节重建)</option>
                      </select>
                      {renderBadge("upscaler", upscaler, "purple")}
                    </div>
                  </div>

                  <div>
                    <label className="block text-slate-700 mb-1 font-semibold text-xs">放大倍率</label>
                    <div className="grid grid-cols-4 gap-2">
                      {[2, 3, 4, ...(isUpscaleOnly ? [8] : [])].map((r) => (
                        <button key={r} type="button" onClick={() => setUpscaleRatio(r)} className={`py-1.5 rounded border text-xs font-mono font-semibold transition ${upscaleRatio === r ? "bg-purple-600 text-white border-purple-600 shadow-2xs" : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"}`}>
                          {r}x
                        </button>
                      ))}
                    </div>
                  </div>

                  {!isUpscaleOnly && (
                    <label className="flex items-start gap-2 cursor-pointer pt-1">
                      <input type="checkbox" checked={revertUpscaling} onChange={(e) => setRevertUpscaling(e.target.checked)} className="mt-0.5 rounded text-purple-600 focus:ring-purple-500 w-4 h-4" />
                      <div className="text-xs">
                        <span className="font-semibold text-slate-800 block">识别后还原原图尺寸 (Revert Upscale)</span>
                        <span className="text-slate-500 text-[11px]">先放大提高小字识别精度，排版完成后等比缩回原分辨率。</span>
                      </div>
                    </label>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Colorize Block */}
          {!isUpscaleOnly && (
            <div className={`space-y-3 ${!isColorizeOnly ? "p-3 rounded-lg border border-slate-200/80 bg-slate-50/60" : ""}`}>
              {!isColorizeOnly ? (
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-semibold text-[13px] text-slate-800 block">AI 自动黑白上色 (MangaColorize)</span>
                    <span className="text-xs text-slate-500">深度学习模型自动为黑白线稿全彩化</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input type="checkbox" checked={enableColorize} onChange={(e) => setEnableColorize(e.target.checked)} className="sr-only peer" />
                    <div className="w-9 h-5 bg-slate-200 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 peer-checked:bg-pink-600"></div>
                  </label>
                </div>
              ) : (
                <div className="p-2.5 rounded-lg bg-pink-50/80 border border-pink-200/80 text-xs text-pink-900">
                  💡 <strong>黑白上色模式</strong>：直接将黑白漫画线稿批量转为自然全彩漫画，保留原文字气泡。
                </div>
              )}

              {(isColorizeOnly || enableColorize) && (
                <div className="space-y-3 pt-2">
                  <div>
                    <label className="block text-slate-700 mb-1 font-semibold text-xs">AI 上色模型与状态</label>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 bg-white border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
                        MangaColorization V2 (MC2 专精模型)
                      </div>
                      {renderBadge("colorizer", colorizer || "mc2", "pink")}
                    </div>
                  </div>

                  <div>
                    <label className="block text-slate-700 mb-1 font-semibold text-xs">上色推理分辨率 (Size)</label>
                    <select value={colorizationSize} onChange={(e) => setColorizationSize(Number(e.target.value))} className="w-full bg-white border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-800 font-medium">
                      <option value={576}>576px (标准速度，显存更省)</option>
                      <option value={1024}>1024px (高清细节，需充足显存)</option>
                    </select>
                  </div>

                  <div>
                    <div className="flex justify-between items-center mb-1">
                      <label className="text-xs text-slate-700 font-semibold">去噪与色彩融合强度 (Denoise)</label>
                      <div className="flex items-center gap-1.5">
                        {denoiseSigma !== 30 && (
                          <button type="button" onClick={() => setDenoiseSigma(30)} className="text-[10px] text-pink-700 hover:text-pink-900 font-medium">
                            恢复 30
                          </button>
                        )}
                        <span className="font-mono text-xs text-slate-600">{denoiseSigma}</span>
                      </div>
                    </div>
                    <input type="range" min={0} max={100} step={5} value={denoiseSigma} onChange={(e) => setDenoiseSigma(Number(e.target.value))} className="w-full accent-pink-600" />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default EnhanceSection;
