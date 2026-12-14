import React, { useEffect, useRef, useState } from "react";
import type { BackendState } from "@/utils/backend";
import { fetchSystemLoad, gb, releaseEngineMemory, setModelIdleSeconds, type SystemLoad } from "@/utils/machine";

/** The user's choice of how long unused models stay loaded; absent means the engine's own default. */
const IDLE_KEY = "mt.modelIdleMinutes";
const IDLE_CHOICES = [1, 5, 15, 30, 60];

const PRESSURE: Record<string, { dot: string; label: string }> = {
  normal: { dot: "bg-ok", label: "内存够用" },
  warn: { dot: "bg-warn", label: "内存紧张，引擎会先让出缓存" },
  critical: { dot: "bg-accent", label: "内存很紧张，引擎会卸下闲着的模型" },
};

/**
 * The engine's memory in the task bar: how much it holds, and a panel to give
 * it back by hand or choose how long unused models stay loaded. Releasing
 * happens on its own too; this is for seeing it and for the rare manual case.
 */
export const EngineMemory: React.FC<{ backend: BackendState }> = ({ backend }) => {
  const ready = backend.status === "ready" ? backend : null;
  const [load, setLoad] = useState<SystemLoad | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [idleMinutes, setIdleMinutes] = useState<number | null>(() => {
    const saved = typeof window !== "undefined" ? Number(localStorage.getItem(IDLE_KEY)) : 0;
    return saved > 0 ? saved : null;
  });
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ready) return;
    const check = () => void fetchSystemLoad(ready).then((next) => next && setLoad(next));
    check();
    const timer = window.setInterval(check, open ? 3000 : 10000);
    return () => window.clearInterval(timer);
  }, [ready, open]);

  // The engine forgets the choice when it restarts: tell it again.
  useEffect(() => {
    if (ready && idleMinutes) void setModelIdleSeconds(ready, idleMinutes * 60);
  }, [ready, idleMinutes]);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const engine = load?.engine;
  if (!ready || !engine || engine.total == null) return null;
  const pressure = PRESSURE[engine.pressure] ?? PRESSURE.normal;
  const engineDefault = load?.modelIdleDefaultSeconds ? Math.round(load.modelIdleDefaultSeconds / 60) : 15;

  const release = async (models: boolean) => {
    setBusy(true);
    setNote(null);
    const result = await releaseEngineMemory(ready, models);
    setBusy(false);
    if (!result?.before || !result.after) {
      setNote("没能释放，引擎可能是旧版本。");
      return;
    }
    const freed = (result.before.total ?? 0) - (result.after.total ?? 0);
    setNote(
      `释放了 ${gb(Math.max(0, freed))}${result.unloaded.length > 0 ? `，卸下 ${result.unloaded.length} 个模型（下次用时会重新载入，慢几秒）` : ""}。`,
    );
    void fetchSystemLoad(ready).then((next) => next && setLoad(next));
  };

  return (
    <div ref={box} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={`${pressure.label}。点开看详情`}
        className="flex h-[26px] items-center gap-1.5 rounded-md px-2 text-ink2 tabular-nums hover:bg-line/60 hover:text-ink"
      >
        <span className={`h-2 w-2 rounded-full ${pressure.dot}`} />
        引擎占 {gb(engine.total)}
      </button>
      {open && (
        <div className="absolute right-0 bottom-full z-50 mb-2 w-[300px] space-y-3 rounded-xl border border-line bg-panel p-3 text-[13px] shadow-lg">
          <div className="flex items-center gap-1.5 font-bold text-ink">
            <span className={`h-2 w-2 rounded-full ${pressure.dot}`} />
            {pressure.label}
          </div>
          <dl className="m-0 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
            <dt className="text-ink2">引擎一共</dt>
            <dd className="m-0 text-right font-semibold tabular-nums text-ink">{gb(engine.total)}</dd>
            <dt className="text-ink2">· 程序和模型</dt>
            <dd className="m-0 text-right tabular-nums text-ink">{gb((engine.process ?? 0) + (engine.gpuInUse ?? 0))}</dd>
            <dt className="text-ink2">· 显卡缓存（大部分能放）</dt>
            <dd className="m-0 text-right tabular-nums text-ink">{gb(engine.gpuCached)}</dd>
            <dt className="text-ink2">电脑可用内存</dt>
            <dd className="m-0 text-right tabular-nums text-ink">
              {gb(load?.memoryAvailable ?? null)} / {gb(load?.memoryTotal ?? null, 0)}
            </dd>
            <dt className="text-ink2">交换空间</dt>
            <dd className="m-0 text-right tabular-nums text-ink">
              {gb(load?.swapUsed ?? null)} / {gb(load?.swapTotal ?? null, 0)}
            </dd>
          </dl>
          <p className="m-0 text-xs leading-relaxed text-ink2">
            引擎会自己让出内存：任务结束时放掉缓存，电脑内存紧张时先放缓存、再卸下闲着的模型。
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void release(false)}
              className="flex-1 rounded-lg border border-line px-2 py-1.5 text-xs font-semibold text-ink hover:border-ink2 disabled:opacity-50"
            >
              放掉缓存
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void release(true)}
              className="flex-1 rounded-lg border border-line px-2 py-1.5 text-xs font-semibold text-ink hover:border-ink2 disabled:opacity-50"
            >
              连模型一起放掉
            </button>
          </div>
          {note && <p className="m-0 text-xs text-ok">{note}</p>}
          <label className="flex items-center justify-between gap-2 text-xs text-ink">
            模型闲置多久后卸下
            <select
              value={idleMinutes ?? ""}
              onChange={(event) => {
                const value = Number(event.target.value) || null;
                setIdleMinutes(value);
                if (value) localStorage.setItem(IDLE_KEY, String(value));
                else localStorage.removeItem(IDLE_KEY);
                if (ready) void setModelIdleSeconds(ready, (value ?? engineDefault) * 60);
              }}
              className="rounded-md border border-line bg-panel px-1.5 py-1 text-xs"
            >
              <option value="">按这台电脑（{engineDefault} 分钟）</option>
              {IDLE_CHOICES.map((m) => (
                <option key={m} value={m}>
                  {m} 分钟
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
    </div>
  );
};
