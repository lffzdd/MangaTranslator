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
 * Classifies raw engine / provider / network error strings into concise Chinese
 * explanations plus an optional one-click remediation action.
 */
export function classifyTranslationError(rawMessage: string | null | undefined): ClassifiedError {
  const message = (rawMessage || "").trim();
  if (!message) {
    return {
      category: "unknown",
      title: "翻译未完成",
      message: "未收到具体错误详情，请重试该页或查看运行日志。",
      hint: "可先尝试单页重试；若反复失败，请打开底部运行日志排查。",
      action: null,
    };
  }

  const normalized = message.toLowerCase();

  // 1. Busy / concurrent engine execution
  if (
    normalized.includes("some method is already being executed") ||
    normalized.includes("service busy") ||
    normalized.includes("引擎正在处理其他任务")
  ) {
    return {
      category: "busy",
      title: "本地引擎繁忙",
      message: "本地翻译引擎正在处理其他任务，请稍后重试此页。",
      hint: "等待当前任务结束后点击一键重试即可。",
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
      const isMissing = normalized.includes("未在本机检测到") || normalized.includes("未在本机找到");
      return {
        category: "auth",
        title: isMissing ? "未检测到本机 Antigravity CLI" : "本机 Antigravity CLI 未登录",
        message: isMissing
          ? "未在本机找到 `agy` 命令，无法使用 Antigravity CLI 翻译。"
          : "本机 Antigravity CLI 尚未登录或会话已失效，请先在终端完成登录。",
        hint: isMissing
          ? "请先安装 Antigravity CLI 并在终端执行 `agy login`，再到「翻译参数」点击刷新检测。"
          : "请在终端运行 `agy login` 登录账号后，再重试失败页或点击测试连接。",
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
      title: isHandleMismatch ? "API Key 凭据已失效或引擎不匹配" : "API Key 鉴权失败",
      message: isHandleMismatch
        ? "当前挂载的密钥凭据已过期或与所选翻译引擎不匹配，请重新在 Key 密码箱选择对应密钥。"
        : "云端服务拒绝了当前 API Key（401/403），请检查密钥是否正确、是否欠费或已被吊销。",
      hint: "打开「Key 密码箱」测试或重新选择对应服务商的有效密钥，然后重试失败页。",
      action: "open-keys",
      actionLabel: "打开 Key 密码箱",
    };
  }

  // 3. Rate limit / quota exhausted (429)
  if (
    normalized.includes("429") ||
    normalized.includes("rate limit") ||
    normalized.includes("resource_exhausted") ||
    normalized.includes("quota") ||
    normalized.includes("too many requests") ||
    normalized.includes("insufficient_quota") ||
    normalized.includes("翻译服务限流")
  ) {
    const modelName = extractModelName(message);
    const isDaily = normalized.includes("generaterequestsperday") || normalized.includes("per day") || normalized.includes("每日配额");
    const detail = modelName ? `当前模型 [${modelName}] ` : "";
    const reason = isDaily ? "免费每日配额已耗尽" : "请求过于频繁或账户额度不足";
    return {
      category: "rate_limit",
      title: "翻译服务限流 (429)",
      message: `翻译服务限流（429）：${detail}${reason}。`,
      hint: "引擎已经自动减少同时请求并重试过了。可以在「运行速度」里调低翻译同时请求数、换一个模型，或稍后再重试失败页。",
      action: "switch-model",
      actionLabel: "调整模型 / 并发",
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
      title: "显存不足 (OOM)",
      message: "GPU 显存不足，当前画页推理被中止。",
      hint: "建议一键切换为「低显存防爆」模式（单页串行 + FP16 + 自动回收显存），再重试失败页。",
      action: "low-vram",
      actionLabel: "切换低显存防爆模式",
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
      title: "本地模型缺失或下载失败",
      message: "所需的本地视觉/推理模型未就绪或下载校验失败。",
      hint: "请检查网络代理后，点左下角引擎状态，在「准备翻译引擎」里手动下载模型。",
      action: "open-models",
      actionLabel: "检查本地模型",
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
      title: "网络连接异常或超时",
      message: "连接翻译接口或本地引擎时发生超时/断连，请检查网络或代理设置后重试。",
      hint: "如使用 Gemini / 自定义接口，请确认本机代理正常且接口地址可访问。",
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
      title: "图片文件损坏或格式不受支持",
      message: "无法解析该漫画图片（文件可能已损坏、被截断或分辨率超限）。",
      hint: "请先查看原图确认文件完好，或将图片另存为标准 PNG/JPG 后重新导入。",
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
      title: "模型返回空结果或触发安全拦截",
      message: "大语言模型未返回有效译文（可能触发内容安全策略或响应被截断）。",
      hint: "可尝试单页重试，或在参数面板切换其他模型 / 翻译引擎。",
      action: "switch-model",
      actionLabel: "切换模型重试",
    };
  }

  return {
    category: "unknown",
    title: "翻译失败",
    message,
    hint: "可先尝试重新翻译此页；若持续报错，请点击底部状态栏打开运行日志定位详细原因。",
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
