import React, { useCallback, useEffect, useRef, useState } from "react";
import { LanguageIcon } from "@heroicons/react/20/solid";
import { useSettings } from "@/context/SettingsContext";
import { isExternalCliProvider, needsManagedKey } from "@/config";
import { localePreferenceLabel, nextLocalePreference, useI18n, type LocalizedText } from "@/i18n";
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

const PROVIDERS: Array<{ key: TranslatorKey; name: LocalizedText; note: LocalizedText }> = [
  {
    key: "deepseek",
    name: { "zh-CN": "DeepSeek", en: "DeepSeek" },
    note: { "zh-CN": "中文质量好，价格低", en: "High quality, very affordable" },
  },
  {
    key: "custom_openai",
    name: { "zh-CN": "OpenAI 兼容", en: "OpenAI-Compatible" },
    note: { "zh-CN": "自己的地址或中转服务", en: "Custom endpoint or proxy" },
  },
  {
    key: "gemini",
    name: { "zh-CN": "Gemini", en: "Gemini" },
    note: { "zh-CN": "Google 的模型，有免费额度", en: "Google's models with free tier" },
  },
  {
    key: "antigravity",
    name: { "zh-CN": "Antigravity CLI", en: "Antigravity CLI" },
    note: { "zh-CN": "复用本机 agy 订阅，不用填 Key", en: "Local agy subscription, no key needed" },
  },
  {
    key: "offline",
    name: { "zh-CN": "离线引擎", en: "Offline Engine" },
    note: { "zh-CN": "不需要 Key，质量较低", en: "No key needed; lower quality" },
  },
];

const STEPS: Array<{ n: Step; title: LocalizedText; sub: LocalizedText }> = [
  {
    n: 1,
    title: { "zh-CN": "准备翻译引擎", en: "Prepare Local Engine" },
    sub: { "zh-CN": "检查本地模型和显卡", en: "Check local models and GPU" },
  },
  {
    n: 2,
    title: { "zh-CN": "选一个翻译服务", en: "Choose a Translator" },
    sub: { "zh-CN": "在线服务要 API Key，离线引擎不用", en: "Online services need a key; offline works locally" },
  },
  {
    n: 3,
    title: { "zh-CN": "试翻一页", en: "Test One Page" },
    sub: { "zh-CN": "用一张图走通整条流程", en: "Verify the full pipeline on a sample page" },
  },
];

/** Groups engine phases into the four steps a reader cares about. */
const PHASE_GROUPS: Array<{ label: LocalizedText; phases: string[] }> = [
  { label: { "zh-CN": "找字", en: "Detect" }, phases: ["preprocessing", "detection", "ocr", "text_merge"] },
  { label: { "zh-CN": "翻译", en: "Translate" }, phases: ["translation"] },
  { label: { "zh-CN": "去字", en: "Inpaint" }, phases: ["mask", "inpainting"] },
  { label: { "zh-CN": "排版", en: "Typeset" }, phases: ["rendering"] },
];

export const Onboarding: React.FC<OnboardingProps> = ({ backend, initialStep = 1, onDone }) => {
  const { locale, preference, setPreference, l, pick } = useI18n();
  const [step, setStep] = useState<Step>(initialStep);
  const ready = backend.status === "ready" ? backend : null;
  const currentLocaleText = localePreferenceLabel(preference, locale);

  return (
    <div className="flex min-h-0 flex-1">
      <aside className="flex w-[340px] shrink-0 flex-col gap-7 border-r border-line bg-side px-8 py-10">
        <div>
          <div className="font-serif text-[26px] font-bold text-main">{l("漫译", "MangaStudio")}</div>
          <p className="mt-1.5 text-[15px] leading-relaxed text-ink2">
            {l("三步跑通第一页，大约需要 3 分钟。", "Translate your first page in 3 steps — about 3 minutes.")}
          </p>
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
                    <span className={`text-base font-bold ${state === "todo" ? "text-ink2" : "text-ink"}`}>{pick(s.title)}</span>
                    <span className="text-sm leading-relaxed text-ink2">{pick(s.sub)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-auto flex flex-col gap-3 text-[13px] leading-relaxed text-ink2">
          <span>{l("以后可以在「翻译参数」里随时更改。", "You can change any of these anytime in Settings.")}</span>
          <button onClick={() => onDone(false)} className="self-start font-bold text-main hover:underline">
            {l("跳过引导", "Skip setup")}
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col gap-6 overflow-auto px-14 py-12">
        <div className="-mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => setPreference(nextLocalePreference(preference))}
            title={l(
              "切换界面语言（跟随系统 / 简体中文 / English）",
              "Switch UI language (System / 简体中文 / English)",
            )}
            aria-label={l("切换界面语言", "Switch UI language")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel px-3 py-1.5 text-[13px] text-ink2 transition hover:border-main hover:text-ink"
          >
            <LanguageIcon className="h-4 w-4 shrink-0" />
            <span>{l("语言：{label}", "Language: {label}", { label: currentLocaleText })}</span>
          </button>
        </div>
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

interface FitRecord {
  memoryTotal: number | null;
  vramTotal: number | null;
  inpainter: string;
}

const EngineStep: React.FC<{ backend: BackendState; ready: ReadyBackend | null; onNext: () => void }> = ({ backend, ready, onNext }) => {
  const { l } = useI18n();
  const { textDetector, ocrModel, inpainter, setDetectionResolution, setInpaintingSize } = useSettings();
  const [fitRecord, setFitRecord] = useState<FitRecord | null>(null);
  // Once per machine: settings sized to it, so a first run neither crawls nor runs out of memory.
  useEffect(() => {
    if (!ready || localStorage.getItem(MACHINE_FIT_KEY)) return;
    void fetchMachineMemory(ready).then((load) => {
      if (!load || localStorage.getItem(MACHINE_FIT_KEY)) return;
      const chosen = machineFit(load.memoryTotal, load.vramTotal ?? null, inpainter);
      setDetectionResolution(chosen.detectionResolution);
      setInpaintingSize(chosen.inpaintingSize);
      localStorage.setItem(MACHINE_FIT_KEY, JSON.stringify({ at: Date.now(), memoryTotal: load.memoryTotal, chosen }));
      setFitRecord({
        memoryTotal: load.memoryTotal,
        vramTotal: load.vramTotal ?? null,
        inpainter,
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

  const fit = fitRecord
    ? (() => {
        const chosen = machineFit(fitRecord.memoryTotal, fitRecord.vramTotal, fitRecord.inpainter);
        const memLabel = fitRecord.vramTotal
          ? l("显存 {mem}", "VRAM {mem}", { mem: gb(fitRecord.vramTotal, 0) })
          : l("内存 {mem}", "RAM {mem}", { mem: gb(fitRecord.memoryTotal, 0) });
        return {
          text: l(
            "{mem} · 检测 {det} · 修图 {inp} px",
            "{mem} · detect {det} · inpaint {inp} px",
            { mem: memLabel, det: chosen.detectionResolution, inp: chosen.inpaintingSize },
          ),
          why: l(
            "{why}。之后可以在「设置 › 运行速度」里看这台电脑的推荐和现在的设置要多少内存。",
            "{why}. You can inspect machine recommendations and memory estimates anytime in Settings -> Performance.",
            { why: chosen.why },
          ),
        };
      })()
    : null;

  const readyCount = models?.filter((m) => m.downloaded).length ?? 0;
  const total = models?.length ?? 0;
  const gpu = !system
    ? l("正在检查…", "Checking…")
    : system.cudaAvailable
      ? `${system.cudaDeviceName ?? l("NVIDIA 显卡", "NVIDIA GPU")}${system.vramTotalFormatted ? ` · ${system.vramTotalFormatted}` : ""}`
      : system.mpsAvailable
        ? l("Apple 芯片（Metal 加速）", "Apple Silicon (Metal acceleration)")
        : l("没有可用的显卡，会用 CPU 处理，慢一些", "No GPU detected — will run on CPU (slower)");

  return (
    <>
      <Heading title={l("准备翻译引擎", "Prepare Local Engine")}>
        {l(
          "本地引擎负责找字、去字和排版。模型下载一次，之后离线也能用；原图不会离开这台电脑。",
          "The local engine handles text detection, inpainting, and typesetting. Models download once and run offline; your images never leave your computer.",
        )}
      </Heading>
      <Card className="max-w-[640px]">
        <Row label={l("本地引擎", "Local engine")}>
          {backend.status === "ready" ? (
            <span className="font-bold text-ok">{l("已连上", "Connected")}</span>
          ) : backend.status === "checking" ? (
            <span className="text-ink2">{l("正在启动…", "Starting…")}</span>
          ) : (
            <span className="font-bold text-accent-ink">{backend.message}</span>
          )}
        </Row>
        {models?.map((m) => (
          <Row key={`${m.component}-${m.key}`} label={m.label}>
            {m.downloaded ? (
              <span className="font-bold text-ok">{l("已就绪", "Ready")}</span>
            ) : downloading === m.key ? (
              <span className="text-ink2">{progress || l("正在下载…", "Downloading…")}</span>
            ) : (
              <span className="flex items-center gap-3">
                <span className="text-warn">{l("还没下载", "Not downloaded")}</span>
                <Button size="sm" variant="outline" onClick={() => void download(m)} disabled={downloading !== null}>
                  {l("下载", "Download")}
                </Button>
              </span>
            )}
          </Row>
        ))}
        {modelError && <p className="select-text text-sm text-accent-ink">{modelError}</p>}
        <Row label={l("显卡", "GPU")}>
          <span>{gpu}</span>
        </Row>
        {fit && (
          <>
            <Row label={l("按这台电脑设好了", "Auto-tuned for this machine")}>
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
            aria-label={l("模型准备进度", "Model readiness progress")}
          >
            <div className="h-2 rounded-full bg-ok transition-all" style={{ width: `${(readyCount / total) * 100}%` }} />
          </div>
        )}
        {total > 0 && readyCount < total && (
          <p className="text-sm text-ink2">
            {l(
              "不下载也可以继续：第一次翻译时会自动下载，只是那一次会慢一些。",
              "You can continue without downloading now — missing models download automatically on your first run.",
            )}
          </p>
        )}
      </Card>
      <Button variant="primary" size="lg" className="self-start" onClick={onNext}>
        {l("下一步：选翻译服务", "Next: Choose Translator")}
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
  const { l, pick } = useI18n();
  const { translator, setTranslator, activeBinding, onUseKey, buildTranslationConfig, cliRuntimeStatus, refreshCliRuntimeStatus } = useSettings();
  const [secret, setSecret] = useState("");
  const [busyState, setBusyState] = useState<"saving" | "testing" | null>(null);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const provider = PROVIDERS.find((p) => p.key === translator) ?? null;
  const managed = needsManagedKey(translator);
  const externalCli = isExternalCliProvider(translator);
  const cliStatus = externalCli ? cliRuntimeStatus[translator] ?? null : null;
  const connected = managed && activeBinding?.provider === translator ? activeBinding : null;

  const busyLabel =
    busyState === "saving"
      ? l("正在保存…", "Saving…")
      : busyState === "testing"
        ? l("正在测试…", "Testing…")
        : null;

  useEffect(() => {
    setCheck(null);
    setSecret("");
    if (externalCli && ready) {
      void refreshCliRuntimeStatus(translator, false).catch(() => undefined);
    }
  }, [translator, externalCli, ready, refreshCliRuntimeStatus]);

  const runCheck = async (handle: string | null) => {
    if (!ready) {
      setCheck({ ok: false, text: l("本地引擎还没连上。", "Local engine is not connected yet.") });
      return;
    }
    setBusyState("testing");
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
          text: l(
            "连接成功 · 响应 {ms} 毫秒 · 试译「{src}」→「{dst}」",
            'Connected · {ms} ms · Sample "{src}" -> "{dst}"',
            { ms: data.latencyMs, src: data.sample.source, dst: data.sample.translation },
          ),
        });
      } else {
        setCheck({
          ok: false,
          text: friendlyTranslationError(String(data.error ?? l("连接失败", "Connection failed"))),
        });
      }
    } catch (error) {
      setCheck({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusyState(null);
    }
  };

  const saveAndCheck = async () => {
    if (!provider || !secret.trim()) return;
    setBusyState("saving");
    setCheck(null);
    let handle: string;
    try {
      const saved = await saveKeyProfile({ provider: translator, label: `${pick(provider.name)} Key`, secret: secret.trim() });
      handle = await activateKeyProfile(saved.id);
      onUseKey({ profileId: saved.id, provider: saved.provider, label: saved.label, handle: handle as never });
      setSecret("");
    } catch (error) {
      setBusyState(null);
      const message = error instanceof Error ? error.message : String(error);
      setCheck({
        ok: false,
        text: /invoke|tauri|__TAURI/i.test(message)
          ? l(
              "Key 只能在桌面应用里保存（会放进系统钥匙串）。现在是浏览器预览，可以先用离线引擎。",
              "API keys can only be saved in the desktop app (stored in OS Keychain). In browser preview, try the offline engine first.",
            )
          : l("保存 Key 失败：{msg}", "Failed to save key: {msg}", { msg: message }),
      });
      return;
    }
    await runCheck(handle);
  };

  return (
    <>
      <Heading title={l("选一个翻译服务", "Choose a Translator")}>
        {l(
          "在线服务翻得更好，需要 API Key；本机已登录 Antigravity CLI 或离线引擎可免填 Key。",
          "Online LLMs give the best translations and require an API key; signed-in Antigravity CLI and the offline engine require no key.",
        )}
      </Heading>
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
              <span className="text-base font-bold">{pick(p.name)}</span>
              <span className="text-[13px] leading-relaxed text-ink2">{pick(p.note)}</span>
            </button>
          );
        })}
      </div>

      {managed && provider ? (
        <Card className="max-w-[760px]">
          {connected ? (
            <div className="flex items-center gap-3 text-[15px]">
              <span className="flex-1">
                {l("已连接 ", "Connected ")}
                <b>{connected.label}</b>
              </span>
              <Button variant="outline" onClick={() => void runCheck(connected.handle)} disabled={!!busyState}>
                {busyLabel ?? l("测试连接", "Test connection")}
              </Button>
            </div>
          ) : (
            <>
              <label htmlFor="ob-key" className="text-[15px] font-bold">
                {pick(provider.name)} API Key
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
                <Button variant="outline" size="lg" onClick={() => void saveAndCheck()} disabled={!secret.trim() || !!busyState}>
                  {busyLabel ?? l("保存并测试", "Save & test")}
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
          <p className="text-sm leading-relaxed text-ink2">
            {l("Key 保存在系统钥匙串里，只在本机使用。", "Keys are encrypted in your OS Keychain and stay local.")}
          </p>
        </Card>
      ) : externalCli ? (
        <Card className="max-w-[760px]">
          <div className="flex flex-wrap items-center gap-3 text-[15px]">
            <span className="min-w-0 flex-1">
              {cliStatus === null
                ? l("正在检测本机 Antigravity CLI（agy）…", "Detecting local Antigravity CLI (agy)…")
                : cliStatus.loggedIn
                  ? l(
                      "已检测到本机 agy CLI（{count} 个模型，默认 {model}）",
                      "Detected local agy CLI ({count} models, default {model})",
                      {
                        count: cliStatus.models.length,
                        model: cliStatus.defaultModel ?? cliStatus.models[0] ?? "gemini-helium-low",
                      },
                    )
                  : cliStatus.hint ?? l("本机 Antigravity CLI 尚未就绪", "Local Antigravity CLI is not ready yet")}
            </span>
            <Button
              variant="outline"
              onClick={() => void refreshCliRuntimeStatus(translator, true).catch(() => undefined)}
              disabled={!ready || !!busyState}
            >
              {l("刷新检测", "Re-check")}
            </Button>
            <Button
              variant="outline"
              onClick={() => void runCheck(null)}
              disabled={!ready || !!busyState || (cliStatus ? !cliStatus.loggedIn : false)}
            >
              {busyLabel ?? l("测试连接", "Test connection")}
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
            {l(
              "复用你本机已登录的 agy 订阅会话，不会读取明文密钥或修改 CLI 配置。",
              "Reuses your signed-in local agy session without reading plaintext secrets or changing CLI config.",
            )}
          </p>
        </Card>
      ) : translator === "offline" ? (
        <Card className="max-w-[760px]">
          <p className="text-[15px]">
            {l(
              "离线引擎在本机翻译，不需要 Key。第一次用时会下载翻译模型（约 1–2 GB）。",
              "The offline engine runs locally with no key required. The first run downloads translation weights (~1–2 GB).",
            )}
          </p>
        </Card>
      ) : null}

      <div className="flex items-center gap-4">
        <Button variant="primary" size="lg" onClick={onNext}>
          {l("下一步：试翻一页", "Next: Test One Page")}
        </Button>
        {translator !== "offline" && (
          <button
            onClick={() => {
              setTranslator("offline");
              onNext();
            }}
            className="text-[15px] text-ink2 underline hover:text-ink"
          >
            {l("没有 Key，先用离线引擎跑通", "No key? Try the offline engine first")}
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

type TrialPhaseState = "uploading" | "preparing" | "detecting" | "translating" | "inpainting" | "rendering";

const TRIAL_PHASE_LABELS: Record<TrialPhaseState, LocalizedText> = {
  uploading: { "zh-CN": "正在上传…", en: "Uploading…" },
  preparing: { "zh-CN": "正在准备模型…", en: "Preparing models…" },
  detecting: { "zh-CN": "正在找字…", en: "Detecting text…" },
  translating: { "zh-CN": "正在翻译…", en: "Translating…" },
  inpainting: { "zh-CN": "正在去字…", en: "Inpainting…" },
  rendering: { "zh-CN": "正在排版…", en: "Typesetting…" },
};

const TrialStep: React.FC<{ ready: ReadyBackend | null; onImport: () => void; onBack: () => void }> = ({ ready, onImport, onBack }) => {
  const { l, pick } = useI18n();
  const { buildTranslationConfig, translationReadiness, credentialFor, translator } = useSettings();
  const [original, setOriginal] = useState<string | null>(null);
  const [trial, setTrial] = useState<TrialResult | null>(null);
  const [runningPhase, setRunningPhase] = useState<TrialPhaseState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);
  const abortRef = useRef<AbortController | null>(null);

  const runningText = runningPhase ? pick(TRIAL_PHASE_LABELS[runningPhase]) : null;
  const formatSeconds = (ms: number) => l("{sec} 秒", "{sec}s", { sec: (ms / 1000).toFixed(1) });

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
      setError(l("本地引擎还没连上。", "Local engine is not connected yet."));
      return;
    }
    if (!translationReadiness.canStart) {
      setError(translationReadiness.blockedReason ?? l("翻译服务还没准备好。", "Translator is not ready yet."));
      return;
    }
    const pageId = `trial-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const started = Date.now();
    const controller = new AbortController();
    abortRef.current = controller;
    let uploaded = false;
    setRunningPhase("uploading");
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
          if (event.phase === "translation") setRunningPhase("translating");
          else if (event.phase === "inpainting" || event.phase === "mask") setRunningPhase("inpainting");
          else if (event.phase === "rendering") setRunningPhase("rendering");
          else if (event.phase === "detection" || event.phase === "ocr") setRunningPhase("detecting");
          else if (event.phase === "queued" || event.phase === "preprocessing") setRunningPhase("preparing");
          if (event.phase === "completed" || event.phase === "failed") {
            if (event.durationMs) durationMs = event.durationMs;
            if (event.phaseBreakdown) phases = event.phaseBreakdown;
          }
          if (["failed", "canceled", "interrupted"].includes(event.phase)) {
            failure = event.error || l("试翻没有完成", "Trial translation did not finish");
          }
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
      setRunningPhase(null);
      // The trial page is never part of the library.
      if (uploaded) void removePage(ready, pageId).catch(() => undefined);
    }
  };

  const breakdown = trial
    ? PHASE_GROUPS.map((g) => ({ label: pick(g.label), ms: g.phases.reduce((n, p) => n + (trial.phases[p] ?? 0), 0) })).filter((g) => g.ms > 0)
    : [];

  return (
    <>
      <Heading title={l("试翻一页", "Test One Page")}>
        {l(
          "选一张漫画页，确认整条流程能走通。这一页不会存进作品库。",
          "Pick a sample manga page to confirm the full pipeline works. It won't be saved to your library.",
        )}
      </Heading>
      <div className="flex flex-wrap items-start gap-6">
        <Frame label={l("原图", "Original")}>
          {original ? (
            <img src={original} alt={l("原图", "Original")} className="h-full w-full object-contain" />
          ) : (
            <span className="text-sm text-ink2">{l("还没有选图", "No image selected")}</span>
          )}
        </Frame>
        <Frame label={l("成品", "Result")}>
          {trial?.resultUrl ? (
            <img src={trial.resultUrl} alt={l("译后", "Translated")} className="h-full w-full object-contain" />
          ) : (
            <span className="px-4 text-center text-sm text-ink2">
              {runningText ?? l("成品会出现在这里", "Translated page appears here")}
            </span>
          )}
        </Frame>
        <div className="flex min-w-[240px] flex-1 flex-col gap-3">
          {trial ? (
            <>
              <div className="text-lg font-bold text-ok">
                {l("跑通了，用时 {time}", "Done in {time}", { time: formatSeconds(trial.totalMs) })}
              </div>
              {breakdown.length > 0 && (
                <div className="text-sm leading-loose text-ink2">
                  {breakdown.map((g) => `${g.label} ${formatSeconds(g.ms)}`).join(" · ")}
                </div>
              )}
              <p className="text-sm leading-relaxed text-ink2">
                {l(
                  "第一次会慢一些，因为要加载模型；之后每页会快很多。",
                  "The first page is slower while models load into memory; subsequent pages are much faster.",
                )}
              </p>
              <Button variant="primary" size="lg" className="self-start" onClick={onImport}>
                {l("导入第一部作品", "Import Your First Work")}
              </Button>
              <button onClick={() => inputRef.current?.click()} className="self-start text-sm text-ink2 underline">
                {l("再试一张", "Try another page")}
              </button>
            </>
          ) : (
            <>
              <Button variant="primary" size="lg" className="self-start" onClick={() => inputRef.current?.click()} disabled={!!runningPhase}>
                {runningText ?? l("选一张图试翻…", "Pick an image to test…")}
              </Button>
              {error && (
                <div role="alert" className="select-text rounded-[10px] bg-accent-soft px-3.5 py-3 text-sm leading-relaxed text-accent-ink">
                  {error}
                  <div className="mt-2 flex gap-4">
                    <button onClick={onBack} className="font-bold underline">
                      {l("换个翻译服务", "Switch translator")}
                    </button>
                  </div>
                </div>
              )}
              <button onClick={onImport} className="self-start text-sm text-ink2 underline">
                {l("跳过试翻，直接导入作品", "Skip test and import a work")}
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
