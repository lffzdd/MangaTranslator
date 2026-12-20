import React, { useCallback, useEffect, useRef, useState } from "react";
import { useSettings } from "@/context/SettingsContext";
import { isExternalCliProvider, needsManagedKey } from "@/config";
import type { TranslatorKey } from "@/types";
import {
  activateKeyProfile,
  backendHeaders,
  downloadLocalModel,
  fetchLocalModelStatus,
  saveKeyProfile,
  type BackendState,
  type LocalModelStatus,
} from "@/utils/backend";
import { createTranslationJob, fetchPageBlob, removePage, streamJobEvents, uploadPage } from "@/api/client";
import { friendlyTranslationError } from "@/utils/errorMessages";
import { Button } from "@/ui/Button";
import { fetchMachineMemory, gb, machineFit } from "@/utils/machine";

type ReadyBackend = Extract<BackendState, { status: "ready" }>;
type Step = 1 | 2 | 3;

export interface OnboardingProps {
  backend: BackendState;
  /** Where to begin; the engine card in the side bar reopens step 1. */
  initialStep?: Step;
  /** `importNext` is true when the user asked to import a first work. */
  onDone: (importNext: boolean) => void;
}

interface SystemInfo {
  cudaAvailable?: boolean;
  cudaDeviceName?: string | null;
  vramTotalFormatted?: string | null;
  mpsAvailable?: boolean;
}

const PROVIDERS: Array<{ key: TranslatorKey; name: string; note: string }> = [
  { key: "deepseek", name: "DeepSeek", note: "中文质量好，价格低" },
  { key: "custom_openai", name: "OpenAI 兼容", note: "自己的地址或中转服务" },
  { key: "gemini", name: "Gemini", note: "Google 的模型，有免费额度" },
  { key: "antigravity", name: "Antigravity CLI", note: "复用本机 agy 订阅，不用填 Key" },
  { key: "offline", name: "离线引擎", note: "不需要 Key，质量较低" },
];

const STEPS: Array<{ n: Step; title: string; sub: string }> = [
  { n: 1, title: "准备翻译引擎", sub: "检查本地模型和显卡" },
  { n: 2, title: "选一个翻译服务", sub: "在线服务要 API Key，离线引擎不用" },
  { n: 3, title: "试翻一页", sub: "用一张图走通整条流程" },
];

/** Groups engine phases into the four steps a reader cares about. */
const PHASE_GROUPS: Array<{ label: string; phases: string[] }> = [
  { label: "找字", phases: ["preprocessing", "detection", "ocr", "text_merge"] },
  { label: "翻译", phases: ["translation"] },
  { label: "去字", phases: ["mask", "inpainting"] },
  { label: "排版", phases: ["rendering"] },
];

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} 秒`;

export const Onboarding: React.FC<OnboardingProps> = ({ backend, initialStep = 1, onDone }) => {
  const [step, setStep] = useState<Step>(initialStep);
  const ready = backend.status === "ready" ? backend : null;

  return (
    <div className="flex min-h-0 flex-1">
      <aside className="flex w-[340px] shrink-0 flex-col gap-7 border-r border-line bg-side px-8 py-10">
        <div>
          <div className="font-serif text-[26px] font-bold text-main">漫译</div>
          <p className="mt-1.5 text-[15px] leading-relaxed text-ink2">三步跑通第一页，大约需要 3 分钟。</p>
        </div>
        <ol className="flex flex-col gap-5">
          {STEPS.map((s) => {
            const state = s.n < step ? "done" : s.n === step ? "now" : "todo";
            return (
              <li key={s.n}>
                <button
                  onClick={() => setStep(s.n)}
                  aria-current={state === "now" ? "step" : undefined}
                  className="flex items-start gap-3.5 text-left"
                >
                  <span
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
                      state === "done" ? "bg-ok text-on-main" : state === "now" ? "bg-main text-on-main" : "border border-line text-ink2"
                    }`}
                  >
                    {state === "done" ? "✓" : s.n}
                  </span>
                  <span className="flex flex-col gap-1">
                    <span className={`text-base font-bold ${state === "todo" ? "text-ink2" : "text-ink"}`}>{s.title}</span>
                    <span className="text-sm leading-relaxed text-ink2">{s.sub}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-auto flex flex-col gap-3 text-[13px] leading-relaxed text-ink2">
          <span>以后可以在「翻译参数」里随时更改。</span>
          <button onClick={() => onDone(false)} className="self-start font-bold text-main hover:underline">
            跳过引导
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col gap-6 overflow-auto px-14 py-12">
        {step === 1 && <EngineStep backend={backend} ready={ready} onNext={() => setStep(2)} />}
        {step === 2 && <ProviderStep ready={ready} onNext={() => setStep(3)} />}
        {step === 3 && <TrialStep ready={ready} onImport={() => onDone(true)} onBack={() => setStep(2)} />}
      </div>
    </div>
  );
};

const Card: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = "" }) => (
  <div className={`flex flex-col gap-3.5 rounded-xl border border-line bg-panel px-6 py-5 ${className}`}>{children}</div>
);

const Heading: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <>
    <h2 className="font-serif text-[26px] font-bold">{title}</h2>
    <p className="-mt-2 max-w-[640px] text-base leading-relaxed text-ink2">{children}</p>
  </>
);

/* ---------- Step 1 ---------- */

/** Set once settings were sized to this machine; never applied twice. */
const MACHINE_FIT_KEY = "mt.machineFit.v1";

const EngineStep: React.FC<{ backend: BackendState; ready: ReadyBackend | null; onNext: () => void }> = ({ backend, ready, onNext }) => {
  const { textDetector, ocrModel, inpainter, setDetectionResolution, setInpaintingSize } = useSettings();
  const [fit, setFit] = useState<{ text: string; why: string } | null>(null);
  // Once per machine: settings sized to it, so a first run neither crawls nor runs out of memory.
  useEffect(() => {
    if (!ready || localStorage.getItem(MACHINE_FIT_KEY)) return;
    void fetchMachineMemory(ready).then((load) => {
      if (!load || localStorage.getItem(MACHINE_FIT_KEY)) return;
      const chosen = machineFit(load.memoryTotal, load.vramTotal ?? null, inpainter);
      setDetectionResolution(chosen.detectionResolution);
      setInpaintingSize(chosen.inpaintingSize);
      localStorage.setItem(MACHINE_FIT_KEY, JSON.stringify({ at: Date.now(), memoryTotal: load.memoryTotal, chosen }));
      setFit({
        text: `${load.vramTotal ? `显存 ${gb(load.vramTotal, 0)}` : `内存 ${gb(load.memoryTotal, 0)}`} · 检测 ${chosen.detectionResolution} · 修图 ${chosen.inpaintingSize} px`,
        why: `${chosen.why}。之后可以在「设置 › 运行速度」里看这台电脑的推荐和现在的设置要多少内存。`,
      });
    });
    // Setters are stable; run once when the engine is ready.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);
  const [models, setModels] = useState<LocalModelStatus[] | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [progress, setProgress] = useState<string>("");

  const refresh = useCallback(async () => {
    if (!ready) return;
    try {
      setModelError(null);
      setModels(await fetchLocalModelStatus(ready, { detector: textDetector, ocr: ocrModel, inpainter }));
    } catch (error) {
      setModelError(error instanceof Error ? error.message : String(error));
    }
  }, [ready, textDetector, ocrModel, inpainter]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!ready) return;
    fetch(`${ready.baseUrl}/v1/system/info`, { headers: backendHeaders(ready) })
      .then((res) => (res.ok ? res.json() : null))
      .then(setSystem)
      .catch(() => setSystem(null));
  }, [ready]);

  const download = async (model: LocalModelStatus) => {
    if (!ready) return;
    setDownloading(model.key);
    setProgress("");
    try {
      await downloadLocalModel(ready, model.component, model.key, setProgress);
      await refresh();
    } catch (error) {
      setModelError(error instanceof Error ? error.message : String(error));
    } finally {
      setDownloading(null);
    }
  };

  const readyCount = models?.filter((m) => m.downloaded).length ?? 0;
  const total = models?.length ?? 0;
  const gpu = !system
    ? "正在检查…"
    : system.cudaAvailable
      ? `${system.cudaDeviceName ?? "NVIDIA 显卡"}${system.vramTotalFormatted ? ` · ${system.vramTotalFormatted}` : ""}`
      : system.mpsAvailable
        ? "Apple 芯片（Metal 加速）"
        : "没有可用的显卡，会用 CPU 处理，慢一些";

  return (
    <>
      <Heading title="准备翻译引擎">本地引擎负责找字、去字和排版。模型下载一次，之后离线也能用；原图不会离开这台电脑。</Heading>
      <Card className="max-w-[640px]">
        <Row label="本地引擎">
          {backend.status === "ready" ? (
            <span className="font-bold text-ok">已连上</span>
          ) : backend.status === "checking" ? (
            <span className="text-ink2">正在启动…</span>
          ) : (
            <span className="font-bold text-accent-ink">{backend.message}</span>
          )}
        </Row>
        {models?.map((m) => (
          <Row key={`${m.component}-${m.key}`} label={m.label}>
            {m.downloaded ? (
              <span className="font-bold text-ok">已就绪</span>
            ) : downloading === m.key ? (
              <span className="text-ink2">{progress || "正在下载…"}</span>
            ) : (
              <span className="flex items-center gap-3">
                <span className="text-warn">还没下载</span>
                <Button size="sm" variant="outline" onClick={() => void download(m)} disabled={downloading !== null}>
                  下载
                </Button>
              </span>
            )}
          </Row>
        ))}
        {modelError && <p className="select-text text-sm text-accent-ink">{modelError}</p>}
        <Row label="显卡">
          <span>{gpu}</span>
        </Row>
        {fit && (
          <>
            <Row label="按这台电脑设好了">
              <span className="text-right">{fit.text}</span>
            </Row>
            <p className="text-sm text-ink2">{fit.why}</p>
          </>
        )}
        {total > 0 && (
          <div
            className="h-2 rounded-full bg-ok-soft"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={readyCount}
            aria-label="模型准备进度"
          >
            <div className="h-2 rounded-full bg-ok transition-all" style={{ width: `${(readyCount / total) * 100}%` }} />
          </div>
        )}
        {total > 0 && readyCount < total && (
          <p className="text-sm text-ink2">不下载也可以继续：第一次翻译时会自动下载，只是那一次会慢一些。</p>
        )}
      </Card>
      <Button variant="primary" size="lg" className="self-start" onClick={onNext}>
        下一步：选翻译服务
      </Button>
    </>
  );
};

const Row: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="flex items-center justify-between gap-4 text-[15px]">
    <span>{label}</span>
    {children}
  </div>
);

/* ---------- Step 2 ---------- */

interface CheckResult {
  ok: boolean;
  text: string;
}

const ProviderStep: React.FC<{ ready: ReadyBackend | null; onNext: () => void }> = ({ ready, onNext }) => {
  const { translator, setTranslator, activeBinding, onUseKey, buildTranslationConfig, cliRuntimeStatus, refreshCliRuntimeStatus } = useSettings();
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const provider = PROVIDERS.find((p) => p.key === translator) ?? null;
  const managed = needsManagedKey(translator);
  const externalCli = isExternalCliProvider(translator);
  const cliStatus = externalCli ? cliRuntimeStatus[translator] ?? null : null;
  const connected = managed && activeBinding?.provider === translator ? activeBinding : null;

  useEffect(() => {
    setCheck(null);
    setSecret("");
    if (externalCli && ready) {
      void refreshCliRuntimeStatus(translator, false).catch(() => undefined);
    }
  }, [translator, externalCli, ready, refreshCliRuntimeStatus]);

  const runCheck = async (handle: string | null) => {
    if (!ready) {
      setCheck({ ok: false, text: "本地引擎还没连上。" });
      return;
    }
    setBusy("正在测试…");
    try {
      const config = JSON.parse(buildTranslationConfig({ translator }));
      const res = await fetch(`${ready.baseUrl}/v1/translators/check`, {
        method: "POST",
        headers: { ...backendHeaders(ready), "Content-Type": "application/json" },
        body: JSON.stringify({ config, credentialHandle: handle }),
      });
      const data = await res.json();
      if (!res.ok) {
        setCheck({ ok: false, text: String(data.detail ?? `HTTP ${res.status}`) });
      } else if (data.ok) {
        setCheck({
          ok: true,
          text: `连接成功 · 响应 ${data.latencyMs} 毫秒 · 试译「${data.sample.source}」→「${data.sample.translation}」`,
        });
      } else {
        setCheck({ ok: false, text: friendlyTranslationError(String(data.error ?? "连接失败")) });
      }
    } catch (error) {
      setCheck({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(null);
    }
  };

  const saveAndCheck = async () => {
    if (!provider || !secret.trim()) return;
    setBusy("正在保存…");
    setCheck(null);
    let handle: string;
    try {
      const saved = await saveKeyProfile({ provider: translator, label: `${provider.name} Key`, secret: secret.trim() });
      handle = await activateKeyProfile(saved.id);
      onUseKey({ profileId: saved.id, provider: saved.provider, label: saved.label, handle: handle as never });
      setSecret("");
    } catch (error) {
      setBusy(null);
      const message = error instanceof Error ? error.message : String(error);
      setCheck({
        ok: false,
        text: /invoke|tauri|__TAURI/i.test(message)
          ? "Key 只能在桌面应用里保存（会放进系统钥匙串）。现在是浏览器预览，可以先用离线引擎。"
          : `保存 Key 失败：${message}`,
      });
      return;
    }
    await runCheck(handle);
  };

  return (
    <>
      <Heading title="选一个翻译服务">在线服务翻得更好，需要 API Key；本机已登录 Antigravity CLI 或离线引擎可免填 Key。</Heading>
      <div className="grid max-w-[760px] grid-cols-2 gap-3 sm:grid-cols-3">
        {PROVIDERS.map((p) => {
          const active = translator === p.key;
          return (
            <button
              key={p.key}
              aria-pressed={active}
              onClick={() => setTranslator(p.key)}
              className={`flex flex-col items-start gap-1.5 rounded-xl px-4 py-3.5 text-left ${
                active ? "border-2 border-main bg-main-soft" : "border border-line bg-panel hover:border-main"
              }`}
            >
              <span className="text-base font-bold">{p.name}</span>
              <span className="text-[13px] leading-relaxed text-ink2">{p.note}</span>
            </button>
          );
        })}
      </div>

      {managed && provider ? (
        <Card className="max-w-[760px]">
          {connected ? (
            <div className="flex items-center gap-3 text-[15px]">
              <span className="flex-1">
                已连接 <b>{connected.label}</b>
              </span>
              <Button variant="outline" onClick={() => void runCheck(connected.handle)} disabled={!!busy}>
                {busy ?? "测试连接"}
              </Button>
            </div>
          ) : (
            <>
              <label htmlFor="ob-key" className="text-[15px] font-bold">
                {provider.name} API Key
              </label>
              <div className="flex gap-2.5">
                <input
                  id="ob-key"
                  type="password"
                  autoComplete="off"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void saveAndCheck()}
                  placeholder="sk-…"
                  className="h-11 min-w-0 flex-1 rounded-[10px] border border-line bg-bg px-3.5 text-[15px] text-ink"
                />
                <Button variant="outline" size="lg" onClick={() => void saveAndCheck()} disabled={!secret.trim() || !!busy}>
                  {busy ?? "保存并测试"}
                </Button>
              </div>
            </>
          )}
          {check && (
            <div
              role={check.ok ? "status" : "alert"}
              className={`select-text rounded-[10px] px-3.5 py-3 text-[15px] ${
                check.ok ? "bg-ok-soft font-medium text-ok" : "bg-accent-soft text-accent-ink"
              }`}
            >
              {check.text}
            </div>
          )}
          <p className="text-sm leading-relaxed text-ink2">Key 保存在系统钥匙串里，只在本机使用。</p>
        </Card>
      ) : externalCli ? (
        <Card className="max-w-[760px]">
          <div className="flex flex-wrap items-center gap-3 text-[15px]">
            <span className="min-w-0 flex-1">
              {cliStatus === null
                ? "正在检测本机 Antigravity CLI（agy）…"
                : cliStatus.loggedIn
                  ? `已检测到本机 agy CLI（${cliStatus.models.length} 个模型，默认 ${cliStatus.defaultModel ?? cliStatus.models[0] ?? "gemini-helium-low"}）`
                  : cliStatus.hint ?? "本机 Antigravity CLI 尚未就绪"}
            </span>
            <Button
              variant="outline"
              onClick={() => void refreshCliRuntimeStatus(translator, true).catch(() => undefined)}
              disabled={!ready || !!busy}
            >
              刷新检测
            </Button>
            <Button
              variant="outline"
              onClick={() => void runCheck(null)}
              disabled={!ready || !!busy || (cliStatus ? !cliStatus.loggedIn : false)}
            >
              {busy ?? "测试连接"}
            </Button>
          </div>
          {check && (
            <div
              role={check.ok ? "status" : "alert"}
              className={`select-text rounded-[10px] px-3.5 py-3 text-[15px] ${
                check.ok ? "bg-ok-soft font-medium text-ok" : "bg-accent-soft text-accent-ink"
              }`}
            >
              {check.text}
            </div>
          )}
          <p className="text-sm leading-relaxed text-ink2">
            复用你本机已登录的 <code>agy</code> 订阅会话，不会读取明文密钥或修改 CLI 配置。
          </p>
        </Card>
      ) : translator === "offline" ? (
        <Card className="max-w-[760px]">
          <p className="text-[15px]">离线引擎在本机翻译，不需要 Key。第一次用时会下载翻译模型（约 1–2 GB）。</p>
        </Card>
      ) : null}

      <div className="flex items-center gap-4">
        <Button variant="primary" size="lg" onClick={onNext}>
          下一步：试翻一页
        </Button>
        {translator !== "offline" && (
          <button
            onClick={() => {
              setTranslator("offline");
              onNext();
            }}
            className="text-[15px] text-ink2 underline hover:text-ink"
          >
            没有 Key，先用离线引擎跑通
          </button>
        )}
      </div>
    </>
  );
};

/* ---------- Step 3 ---------- */

interface TrialResult {
  originalUrl: string;
  resultUrl: string | null;
  totalMs: number;
  phases: Record<string, number>;
}

const TrialStep: React.FC<{ ready: ReadyBackend | null; onImport: () => void; onBack: () => void }> = ({ ready, onImport, onBack }) => {
  const { buildTranslationConfig, translationReadiness, credentialFor, translator } = useSettings();
  const [original, setOriginal] = useState<string | null>(null);
  const [trial, setTrial] = useState<TrialResult | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      urls.current.forEach((u) => URL.revokeObjectURL(u));
    },
    [],
  );

  const track = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    urls.current.push(url);
    return url;
  };

  const run = async (file: File) => {
    setTrial(null);
    setError(null);
    const originalUrl = track(file);
    setOriginal(originalUrl);
    if (!ready) {
      setError("本地引擎还没连上。");
      return;
    }
    if (!translationReadiness.canStart) {
      setError(translationReadiness.blockedReason ?? "翻译服务还没准备好。");
      return;
    }
    const pageId = `trial-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const started = Date.now();
    const controller = new AbortController();
    abortRef.current = controller;
    let uploaded = false;
    setRunning("正在上传…");
    try {
      await uploadPage(ready, { id: pageId, projectId: null, volumeId: null, pageIndex: 0, name: file.name }, file);
      uploaded = true;
      const job = await createTranslationJob(ready, {
        projectId: null,
        pageIds: [pageId],
        config: JSON.parse(buildTranslationConfig()),
        credentialHandle: credentialFor(translator) ?? undefined,
      });
      let durationMs = 0;
      let phases: Record<string, number> = {};
      let failure: string | null = null;
      await streamJobEvents(
        ready,
        job.id,
        (event) => {
          if (event.phase === "translation") setRunning("正在翻译…");
          else if (event.phase === "inpainting" || event.phase === "mask") setRunning("正在去字…");
          else if (event.phase === "rendering") setRunning("正在排版…");
          else if (event.phase === "detection" || event.phase === "ocr") setRunning("正在找字…");
          else if (event.phase === "queued" || event.phase === "preprocessing") setRunning("正在准备模型…");
          if (event.phase === "completed" || event.phase === "failed") {
            if (event.durationMs) durationMs = event.durationMs;
            if (event.phaseBreakdown) phases = event.phaseBreakdown;
          }
          if (["failed", "canceled", "interrupted"].includes(event.phase)) failure = event.error || "试翻没有完成";
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (failure) throw new Error(failure);
      const result = await fetchPageBlob(ready, pageId, "result");
      setTrial({ originalUrl, resultUrl: track(result), totalMs: durationMs || Date.now() - started, phases });
    } catch (err) {
      if (!controller.signal.aborted) setError(friendlyTranslationError(err instanceof Error ? err.message : String(err)));
    } finally {
      setRunning(null);
      // The trial page is never part of the library.
      if (uploaded) void removePage(ready, pageId).catch(() => undefined);
    }
  };

  const breakdown = trial
    ? PHASE_GROUPS.map((g) => ({ label: g.label, ms: g.phases.reduce((n, p) => n + (trial.phases[p] ?? 0), 0) })).filter((g) => g.ms > 0)
    : [];

  return (
    <>
      <Heading title="试翻一页">选一张漫画页，确认整条流程能走通。这一页不会存进作品库。</Heading>
      <div className="flex flex-wrap items-start gap-6">
        <Frame label="原图">
          {original ? (
            <img src={original} alt="原图" className="h-full w-full object-contain" />
          ) : (
            <span className="text-sm text-ink2">还没有选图</span>
          )}
        </Frame>
        <Frame label="成品">
          {trial?.resultUrl ? (
            <img src={trial.resultUrl} alt="译后" className="h-full w-full object-contain" />
          ) : (
            <span className="px-4 text-center text-sm text-ink2">{running ?? "成品会出现在这里"}</span>
          )}
        </Frame>
        <div className="flex min-w-[240px] flex-1 flex-col gap-3">
          {trial ? (
            <>
              <div className="text-lg font-bold text-ok">跑通了，用时 {seconds(trial.totalMs)}</div>
              {breakdown.length > 0 && (
                <div className="text-sm leading-loose text-ink2">{breakdown.map((g) => `${g.label} ${seconds(g.ms)}`).join(" · ")}</div>
              )}
              <p className="text-sm leading-relaxed text-ink2">第一次会慢一些，因为要加载模型；之后每页会快很多。</p>
              <Button variant="primary" size="lg" className="self-start" onClick={onImport}>
                导入第一部作品
              </Button>
              <button onClick={() => inputRef.current?.click()} className="self-start text-sm text-ink2 underline">
                再试一张
              </button>
            </>
          ) : (
            <>
              <Button variant="primary" size="lg" className="self-start" onClick={() => inputRef.current?.click()} disabled={!!running}>
                {running ?? "选一张图试翻…"}
              </Button>
              {error && (
                <div role="alert" className="select-text rounded-[10px] bg-accent-soft px-3.5 py-3 text-sm leading-relaxed text-accent-ink">
                  {error}
                  <div className="mt-2 flex gap-4">
                    <button onClick={onBack} className="font-bold underline">
                      换个翻译服务
                    </button>
                  </div>
                </div>
              )}
              <button onClick={onImport} className="self-start text-sm text-ink2 underline">
                跳过试翻，直接导入作品
              </button>
            </>
          )}
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void run(file);
        }}
      />
    </>
  );
};

const Frame: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <figure className="flex flex-col items-center gap-2">
    <div className="flex h-[320px] w-[240px] items-center justify-center overflow-hidden rounded-md border border-line bg-paper">
      {children}
    </div>
    <figcaption className="text-sm text-ink2">{label}</figcaption>
  </figure>
);
