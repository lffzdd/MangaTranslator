import { L } from "@/i18n";

export type ErrorCategory =
  "auth" | "rate_limit" | "vram_oom" | "model_missing" | "network" | "corrupt_image" | "busy" | "empty_output" | "unknown";

export type ErrorRecoveryAction = "open-keys" | "low-vram" | "open-models" | "switch-model" | null;

export interface ClassifiedError {
  category: ErrorCategory;
  title: string;
  message: string;
  hint: string;
  action: ErrorRecoveryAction;
  actionLabel?: string;
}

export interface BatchErrorSummary {
  primary: ClassifiedError;
  affectedCount: number;
  totalCount: number;
}

function extractModelName(raw: string): string | null {
  const match = raw.match(/\bmodels\/([a-zA-Z0-9_.-]+)/i) || raw.match(/\bmodel\s*[:=]\s*['"]?([a-zA-Z0-9_.-]+)['"]?/i);
  return match ? match[1] : null;
}

/**
 * Classifies raw engine / provider / network error strings into concise localized
 * explanations plus an optional one-click remediation action.
 */
export function classifyTranslationError(rawMessage: string | null | undefined): ClassifiedError {
  const message = (rawMessage || "").trim();
  if (!message) {
    return {
      category: "unknown",
      title: L("翻译未完成", "Translation incomplete"),
      message: L(
        "未收到具体错误详情，请重试该页或查看运行日志。",
        "No error details were returned. Retry this page or check the runtime logs.",
      ),
      hint: L(
        "可先尝试单页重试；若反复失败，请打开底部运行日志排查。",
        "Try retrying this page first; if it keeps failing, open the runtime logs in the footer to investigate.",
      ),
      action: null,
    };
  }

  const normalized = message.toLowerCase();

  // 1. Busy / concurrent engine execution
  if (
    normalized.includes("some method is already being executed") ||
    normalized.includes("service busy") ||
    normalized.includes("engine is busy") ||
    normalized.includes("引擎正在处理其他任务")
  ) {
    return {
      category: "busy",
      title: L("本地引擎繁忙", "Local engine busy"),
      message: L(
        "本地翻译引擎正在处理其他任务，请稍后重试此页。",
        "The local translation engine is busy with another task. Please retry this page shortly.",
      ),
      hint: L(
        "等待当前任务结束后点击一键重试即可。",
        "Wait for the current task to finish, then click retry.",
      ),
      action: null,
    };
  }

  // 1b. Local external CLI (Antigravity `agy`) missing or not signed in
  if (
    normalized.includes("antigravity cli") ||
    normalized.includes("agy login") ||
    normalized.includes("未在本机检测到 antigravity") ||
    normalized.includes("未在本机找到 `agy`")
  ) {
    const isRateLimit =
      normalized.includes("429") || normalized.includes("rate limit") || normalized.includes("quota") || normalized.includes("限流");
    if (!isRateLimit) {
      const isMissing =
        normalized.includes("未在本机检测到") ||
        normalized.includes("未在本机找到") ||
        normalized.includes("not found") ||
        normalized.includes("not detected");
      return {
        category: "auth",
        title: isMissing
          ? L("未检测到本机 Antigravity CLI", "Antigravity CLI not detected")
          : L("本机 Antigravity CLI 未登录", "Antigravity CLI not signed in"),
        message: isMissing
          ? L(
              "未在本机找到 `agy` 命令，无法使用 Antigravity CLI 翻译。",
              "The `agy` command was not found on this machine, so Antigravity CLI cannot be used.",
            )
          : L(
              "本机 Antigravity CLI 尚未登录或会话已失效，请先在终端完成登录。",
              "Antigravity CLI is not signed in or its session has expired. Sign in via your terminal first.",
            ),
        hint: isMissing
          ? L(
              "请先安装 Antigravity CLI 并在终端执行 `agy login`，再到「翻译参数」点击刷新检测。",
              "Install Antigravity CLI, run `agy login` in your terminal, then click Refresh in Settings.",
            )
          : L(
              "请在终端运行 `agy login` 登录账号后，再重试失败页或点击测试连接。",
              "Run `agy login` in your terminal, then retry failed pages or test the connection.",
            ),
        action: null,
      };
    }
  }

  // 2. Authentication / API key / credential handle mismatch or expiry
  if (
    normalized.includes("401") ||
    normalized.includes("403") ||
    normalized.includes("invalid api key") ||
    normalized.includes("api_key_invalid") ||
    normalized.includes("api key not valid") ||
    normalized.includes("authenticationerror") ||
    normalized.includes("incorrect api key") ||
    normalized.includes("unauthorized") ||
    normalized.includes("permission denied") ||
    normalized.includes("credential handle is unknown or expired") ||
    normalized.includes("credential handle has expired") ||
    normalized.includes("credential was mounted for provider") ||
    normalized.includes("no api key") ||
    normalized.includes("missing api key") ||
    normalized.includes("api key 无效") ||
    normalized.includes("api key 鉴权失败") ||
    normalized.includes("鉴权失败")
  ) {
    const isHandleMismatch = normalized.includes("credential handle") || normalized.includes("credential was mounted");
    return {
      category: "auth",
      title: isHandleMismatch
        ? L("API Key 凭据已失效或引擎不匹配", "API key credential expired or mismatched")
        : L("API Key 鉴权失败", "API key authentication failed"),
      message: isHandleMismatch
        ? L(
            "当前挂载的密钥凭据已过期或与所选翻译引擎不匹配，请重新在 Key 密码箱选择对应密钥。",
            "The active credential handle has expired or does not match the selected provider. Re-select a key in the Key Vault.",
          )
        : L(
            "云端服务拒绝了当前 API Key（401/403），请检查密钥是否正确、是否欠费或已被吊销。",
            "The cloud provider rejected your API key (401/403). Check that the key is valid, funded, and not revoked.",
          ),
      hint: L(
        "打开「Key 密码箱」测试或重新选择对应服务商的有效密钥，然后重试失败页。",
        "Open the Key Vault to test or select a valid key for this provider, then retry failed pages.",
      ),
      action: "open-keys",
      actionLabel: L("打开 Key 密码箱", "Open Key Vault"),
    };
  }

  // 3. Rate limit / quota exhausted (429)
  if (
    normalized.includes("429") ||
    normalized.includes("rate limit") ||
    normalized.includes("rate-limited") ||
    normalized.includes("resource_exhausted") ||
    normalized.includes("quota") ||
    normalized.includes("too many requests") ||
    normalized.includes("insufficient_quota") ||
    normalized.includes("翻译服务限流")
  ) {
    const modelName = extractModelName(message);
    const isDaily =
      normalized.includes("generaterequestsperday") ||
      normalized.includes("per day") ||
      normalized.includes("daily free quota") ||
      normalized.includes("每日配额");
    const detailZh = modelName ? `当前模型 [${modelName}] ` : "";
    const reasonZh = isDaily ? "免费每日配额已耗尽" : "请求过于频繁或账户额度不足";
    const detailEn = modelName ? `model [${modelName}] ` : "";
    const reasonEn = isDaily ? "daily free quota exhausted" : "too many requests or insufficient quota";
    return {
      category: "rate_limit",
      title: L("翻译服务限流 (429)", "Provider rate limit (429)"),
      message: L(
        `翻译服务限流（429）：${detailZh}${reasonZh}。`,
        `Translation provider rate-limited (429): ${detailEn}${reasonEn}.`,
      ),
      hint: L(
        "引擎已经自动减少同时请求并重试过了。可以在「运行速度」里调低翻译同时请求数、换一个模型，或稍后再重试失败页。",
        "The engine already reduced concurrency and retried automatically. Try lowering concurrent translation requests under Performance, switching models, or retrying later.",
      ),
      action: "switch-model",
      actionLabel: L("调整模型 / 并发", "Adjust Model / Concurrency"),
    };
  }

  // 4. GPU VRAM / system Out-Of-Memory
  if (
    normalized.includes("out of memory") ||
    normalized.includes("cuda error: out of memory") ||
    normalized.includes("cudnn") ||
    normalized.includes("mps backend out of memory") ||
    normalized.includes("cublas_status_alloc_failed") ||
    normalized.includes("显存不足")
  ) {
    return {
      category: "vram_oom",
      title: L("显存不足 (OOM)", "Out of GPU Memory (OOM)"),
      message: L(
        "GPU 显存不足，当前画页推理被中止。",
        "GPU out of memory; inference for this page was aborted.",
      ),
      hint: L(
        "建议一键切换为「低显存防爆」模式（单页串行 + FP16 + 自动回收显存），再重试失败页。",
        "Switch to Low-VRAM Safe Mode (1 page at a time + FP16 + automatic memory release), then retry failed pages.",
      ),
      action: "low-vram",
      actionLabel: L("切换低显存防爆模式", "Enable Low-VRAM Mode"),
    };
  }

  // 5. Local model missing / verification / download failure
  if (
    normalized.includes("modelverificationexception") ||
    normalized.includes("checksum") ||
    normalized.includes("couldn't resolve") ||
    normalized.includes("model not found") ||
    normalized.includes("no such file or directory") ||
    normalized.includes("failed to download") ||
    normalized.includes("huggingface") ||
    normalized.includes("模型文件") ||
    normalized.includes("模型下载失败")
  ) {
    return {
      category: "model_missing",
      title: L("本地模型缺失或下载失败", "Local model missing or download failed"),
      message: L(
        "所需的本地视觉/推理模型未就绪或下载校验失败。",
        "Required local vision/inference model not found or failed to download/verify.",
      ),
      hint: L(
        "请检查网络代理后，点左下角引擎状态，在「准备翻译引擎」里手动下载模型。",
        "Check your network/proxy, click the Engine status card at the bottom-left, and manually download models in Engine Setup.",
      ),
      action: "open-models",
      actionLabel: L("检查本地模型", "Check Local Models"),
    };
  }

  // 6. Network / timeout / upstream unreachable
  if (
    normalized.includes("timed out") ||
    normalized.includes("timeout") ||
    normalized.includes("apiconnectionerror") ||
    normalized.includes("connectionerror") ||
    normalized.includes("connection refused") ||
    normalized.includes("connection reset") ||
    normalized.includes("did not respond quickly enough") ||
    normalized.includes("failed to fetch") ||
    normalized.includes("network") ||
    normalized.includes("ssl") ||
    normalized.includes("proxy") ||
    normalized.includes("502") ||
    normalized.includes("503") ||
    normalized.includes("504") ||
    normalized.includes("连接超时") ||
    normalized.includes("网络异常")
  ) {
    return {
      category: "network",
      title: L("网络连接异常或超时", "Network error or timeout"),
      message: L(
        "连接翻译接口或本地引擎时发生超时/断连，请检查网络或代理设置后重试。",
        "Connection to the translation API or local engine timed out or dropped. Check your network or proxy settings and retry.",
      ),
      hint: L(
        "如使用 Gemini / 自定义接口，请确认本机代理正常且接口地址可访问。",
        "For Gemini or custom endpoints, verify your local proxy and that the endpoint URL is reachable.",
      ),
      action: null,
    };
  }

  // 7. Corrupted or unsupported image input
  if (
    normalized.includes("cannot identify image file") ||
    normalized.includes("unidentifiedimageerror") ||
    normalized.includes("image file is truncated") ||
    normalized.includes("decompressionbomb") ||
    normalized.includes("corrupt") ||
    normalized.includes("图片损坏") ||
    normalized.includes("无法读取图片")
  ) {
    return {
      category: "corrupt_image",
      title: L("图片文件损坏或格式不受支持", "Corrupted or unsupported image"),
      message: L(
        "无法解析该漫画图片（文件可能已损坏、被截断或分辨率超限）。",
        "Unable to decode this manga image (the file may be corrupt, truncated, or exceed resolution limits).",
      ),
      hint: L(
        "请先查看原图确认文件完好，或将图片另存为标准 PNG/JPG 后重新导入。",
        "Check the original file to ensure it is intact, or re-save it as a standard PNG/JPG and re-import.",
      ),
      action: null,
    };
  }

  // 8. Empty / mismatched LLM translation output
  if (
    normalized.includes("empty translation") ||
    normalized.includes("returned empty") ||
    normalized.includes("translation mismatch") ||
    normalized.includes("content filter") ||
    normalized.includes("safety") ||
    normalized.includes("blocked")
  ) {
    return {
      category: "empty_output",
      title: L("模型返回空结果或触发安全拦截", "Empty output or safety block"),
      message: L(
        "大语言模型未返回有效译文（可能触发内容安全策略或响应被截断）。",
        "The LLM returned an empty translation (possibly blocked by a safety filter or truncated).",
      ),
      hint: L(
        "可尝试单页重试，或在参数面板切换其他模型 / 翻译引擎。",
        "Retry this page, or switch to another model or provider in Settings.",
      ),
      action: "switch-model",
      actionLabel: L("切换模型重试", "Switch Model & Retry"),
    };
  }

  return {
    category: "unknown",
    title: L("翻译失败", "Translation failed"),
    message,
    hint: L(
      "可先尝试重新翻译此页；若持续报错，请点击底部状态栏打开运行日志定位详细原因。",
      "Try retrying this page; if the error persists, open the runtime logs from the bottom status bar to inspect details.",
    ),
    action: null,
  };
}

/**
 * Returns a single concise Chinese string suitable for storing on a page status
 * record and rendering in compact spaces (cards, list rows).
 */
export function friendlyTranslationError(rawMessage: string): string {
  const classified = classifyTranslationError(rawMessage);
  if (classified.category === "unknown") {
    return classified.message;
  }
  return classified.message;
}

const ACTION_PRIORITY: Record<ErrorCategory, number> = {
  auth: 100,
  vram_oom: 90,
  rate_limit: 80,
  model_missing: 70,
  empty_output: 50,
  network: 40,
  corrupt_image: 30,
  busy: 20,
  unknown: 10,
};

/**
 * Aggregates all failed page errors into the most actionable primary cause for
 * the workspace batch error banner.
 */
export function summarizeBatchErrors(errors: Array<string | null | undefined>): BatchErrorSummary | null {
  if (errors.length === 0) return null;

  const grouped = new Map<ErrorCategory, { count: number; sample: ClassifiedError }>();

  for (const raw of errors) {
    const classified = classifyTranslationError(raw);
    const existing = grouped.get(classified.category);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(classified.category, { count: 1, sample: classified });
    }
  }

  let best: { count: number; sample: ClassifiedError } | null = null;
  for (const entry of grouped.values()) {
    if (!best) {
      best = entry;
      continue;
    }
    const bestHasAction = best.sample.action !== null ? 1 : 0;
    const entryHasAction = entry.sample.action !== null ? 1 : 0;
    if (entryHasAction !== bestHasAction) {
      if (entryHasAction > bestHasAction) best = entry;
      continue;
    }
    if (entry.count !== best.count) {
      if (entry.count > best.count) best = entry;
      continue;
    }
    if (ACTION_PRIORITY[entry.sample.category] > ACTION_PRIORITY[best.sample.category]) {
      best = entry;
    }
  }

  if (!best) return null;
  return {
    primary: best.sample,
    affectedCount: best.count,
    totalCount: errors.length,
  };
}
