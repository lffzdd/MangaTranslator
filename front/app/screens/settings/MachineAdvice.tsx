import React, { useEffect, useState } from "react";
import type { ReadyBackend } from "@/api/client";
import { useI18n } from "@/i18n";
import type { TranslationSettings } from "@/types";
import { fetchMachineMemory } from "@/utils/machine";
import {
  engineShare,
  estimateMemory,
  recommendSettings,
  type MachineMemory,
} from "@/utils/recommend";

const gbText = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/**
 * At the top of 「运行速度」: what suits this machine, worked out from measured
 * memory per page, and how much the settings being edited would take.
 */
export const MachineAdvice: React.FC<{
  backend: ReadyBackend;
  draft: TranslationSettings;
  onApply: (patch: Partial<TranslationSettings>) => void;
}> = ({ backend, draft, onApply }) => {
  const { l } = useI18n();
  const [machine, setMachine] = useState<MachineMemory | null>(null);
  useEffect(() => {
    void fetchMachineMemory(backend).then(setMachine);
  }, [backend]);
  if (!machine) return null;

  const inpainter = String(draft.inpainter ?? "lama_large");
  const rec = recommendSettings(machine, inpainter);
  const now = estimateMemory(
    {
      detectionResolution: String(draft.detectionResolution),
      inpaintingSize: String(draft.inpaintingSize),
    },
    machine,
    inpainter,
    engineShare(draft.vramProfile as string | undefined),
  );
  const same =
    String(draft.detectionResolution) === rec.detectionResolution &&
    String(draft.inpaintingSize) === rec.inpaintingSize;
  const over = now != null && (!now.fits || now.peak > now.budget);

  return (
    <div className="mt-2 space-y-1.5 rounded-lg border border-line bg-side px-3 py-2.5 text-[13px]">
      <div className="flex items-center gap-2">
        <span className="font-bold text-ink">
          {l(
            "这台电脑推荐：检测 {det} · 修图 {inp} px",
            "Recommended for this machine: detect {det} · inpaint {inp} px",
            { det: rec.detectionResolution, inp: rec.inpaintingSize },
          )}
        </span>
        <span className="flex-1" />
        {same ? (
          <span className="shrink-0 text-xs text-ok">{l("现在用的就是", "Already active")}</span>
        ) : (
          <button
            type="button"
            onClick={() =>
              onApply({
                detectionResolution: rec.detectionResolution,
                inpaintingSize: rec.inpaintingSize,
              } as Partial<TranslationSettings>)
            }
            className="shrink-0 rounded-md border border-line px-2 py-0.5 text-xs font-semibold text-main hover:border-main"
          >
            {l("用推荐的", "Apply recommended")}
          </button>
        )}
      </div>
      <p className="m-0 text-xs leading-relaxed text-ink2">{l("{why}。", "{why}.", { why: rec.why })}</p>
      {now && !same && (
        <p
          className={`m-0 text-xs leading-relaxed ${over ? "font-semibold text-warn" : "text-ink2"}`}
        >
          {over
            ? l(
                "现在这组设置：引擎最多约 {peak}，能用约 {budget}。超出了：引擎会少放几页进来、显卡一批少算几页，但单页就超出时可能会挤到交换空间、变慢。",
                "Current settings: engine peak ~{peak}, budget ~{budget}. Over budget: the engine will admit fewer pages and shrink GPU batches, though a single oversized page may swap to disk and slow down.",
                { peak: gbText(now.peak), budget: gbText(now.budget) },
              )
            : l(
                "现在这组设置：引擎最多约 {peak}，能用约 {budget}，够用。同时有几页在处理由引擎按内存自己决定。",
                "Current settings: engine peak ~{peak}, budget ~{budget} — fits comfortably. Concurrency is tuned automatically from available memory.",
                { peak: gbText(now.peak), budget: gbText(now.budget) },
              )}
        </p>
      )}
    </div>
  );
};
