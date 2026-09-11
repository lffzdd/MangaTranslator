import React, { useState } from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";
import type { VramProfile, InpaintPrecision } from "@/types";

interface PerformanceSectionProps {
  isOpen: boolean;
  onToggle: () => void;
}

export const PerformanceSection: React.FC<PerformanceSectionProps> = ({
  isOpen,
  onToggle,
}) => {
  const {
    maxConcurrency,
    setMaxConcurrency,
    vramProfile,
    setVramProfile,
    batchSize,
    setBatchSize,
    inpaintingPrecision,
    setInpaintingPrecision,
  } = useSettings();

  const [showAdvanced, setShowAdvanced] = useState(false);

  const VRAM_PROFILES: Array<{ id: VramProfile; label: string; icon: string }> = [
    { id: "auto", label: "智能自动", icon: "carbon:machine-learning-model" },
    { id: "high", label: "极速并发", icon: "carbon:flash" },
    { id: "low", label: "低显存防爆", icon: "carbon:security" },
  ];

  const PRECISION_OPTIONS: InpaintPrecision[] = ["fp16", "bf16", "fp32"];

  const isModified = vramProfile !== "auto" || batchSize !== 1 || inpaintingPrecision !== "fp16" || maxConcurrency !== 1;

  const handleReset = () => {
    setVramProfile("auto");
    setBatchSize(1);
    setInpaintingPrecision("fp16");
    setMaxConcurrency(1);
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
          <Icon icon="carbon:meter-alt" className="w-4 h-4 text-sky-600" />
          显存负载与并发调度
        </span>
        <Icon icon="carbon:chevron-down" className={`w-3.5 h-3.5 text-slate-500 transition-transform ${isOpen ? "rotate-180" : ""}`} />
      </button>

      {isOpen && (
        <div className="p-3.5 space-y-3.5">
          {isModified && (
            <div className="flex items-center justify-between pb-1 border-b border-slate-100">
              <span className="text-[11px] text-slate-500">硬件参数已自定义</span>
              <button type="button" onClick={handleReset} className="text-[10px] text-sky-700 hover:text-sky-900 font-semibold">
                恢复默认硬件配置
              </button>
            </div>
          )}

          {/* VRAM Profile Segment */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-slate-700 font-semibold text-[13px]">GPU 显存工作模式</label>
              {vramProfile === "low" && (
                <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded flex items-center gap-0.5">
                  <Icon icon="carbon:shield-check" className="w-3 h-3" />
                  防爆保护生效中
                </span>
              )}
            </div>
            <div className="grid grid-cols-3 gap-1.5 bg-slate-100 p-1 rounded-lg border border-slate-200/80">
              {VRAM_PROFILES.map((prof) => (
                <button
                  key={prof.id}
                  type="button"
                  onClick={() => setVramProfile(prof.id)}
                  className={`flex flex-col items-center justify-center py-2 px-1 rounded-md transition ${
                    vramProfile === prof.id ? "bg-white text-sky-700 font-semibold shadow-xs" : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  <Icon icon={prof.icon} className="w-4 h-4 mb-1" />
                  <span className="text-xs">{prof.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Max Concurrency */}
          <div>
            <div className="flex justify-between items-center mb-1.5">
              <label className="text-slate-700 font-semibold text-[13px]">最大并行处理画页数</label>
              {vramProfile === "low" && <span className="text-[11px] text-slate-400 font-medium">低显存模式下锁定单页串行</span>}
            </div>
            {vramProfile === "low" ? (
              <div className="p-2 bg-amber-50/70 border border-amber-200 rounded-lg text-xs text-amber-800 flex items-center gap-2">
                <Icon icon="carbon:information" className="w-4 h-4 shrink-0 text-amber-600" />
                <span>为防止显存 OOM，已锁定为单页串行模式并开启垃圾回收缓冲。</span>
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-2">
                {[1, 2, 3, 4].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setMaxConcurrency(n)}
                    className={`py-1.5 rounded-lg border text-center font-mono font-semibold text-sm transition ${
                      maxConcurrency === n ? "bg-sky-600 text-white border-sky-600 shadow-2xs" : "bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Advanced Micro-tunes Toggle */}
          <div className="pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="text-xs text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1"
            >
              <Icon icon="carbon:chevron-right" className={`w-3.5 h-3.5 transition-transform ${showAdvanced ? "rotate-90" : ""}`} />
              {showAdvanced ? "收起计算精度与分批参数" : "展开计算精度与分批参数"}
            </button>

            {showAdvanced && (
              <div className="mt-2 p-3 bg-slate-50 rounded-lg border border-slate-200/80 space-y-3">
                {/* Inpainting Precision */}
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="text-xs font-semibold text-slate-700">擦除背景模型计算精度</label>
                    <span className="text-[10px] text-slate-400 font-mono">{inpaintingPrecision === "fp16" ? "省 50% 显存" : "标准精度"}</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1 bg-white p-1 rounded-md border border-slate-200">
                    {PRECISION_OPTIONS.map((prec) => (
                      <button
                        key={prec}
                        type="button"
                        onClick={() => setInpaintingPrecision(prec)}
                        className={`py-1 text-xs font-mono font-semibold rounded transition ${
                          inpaintingPrecision === prec ? "bg-sky-50 text-sky-700 border border-sky-200" : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        {prec.toUpperCase()}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Batch size */}
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="text-xs font-semibold text-slate-700">批处理切片大小 (Batch Size)</label>
                    <div className="flex items-center gap-1.5">
                      {batchSize !== 1 && (
                        <button type="button" onClick={() => setBatchSize(1)} className="text-[10px] text-sky-700 hover:text-sky-900 font-medium">
                          恢复 1
                        </button>
                      )}
                      <span className="text-xs font-mono text-slate-700">{batchSize} 张/批</span>
                    </div>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={10}
                    step={1}
                    value={batchSize}
                    onChange={(e) => setBatchSize(parseInt(e.target.value, 10))}
                    className="w-full accent-sky-600 h-1.5 bg-slate-200 rounded-lg cursor-pointer"
                  />
                  <div className="flex justify-between text-[10px] text-slate-400 mt-0.5">
                    <span>1 (极低负载)</span>
                    <span>5 (平衡)</span>
                    <span>10 (大显存)</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default PerformanceSection;
