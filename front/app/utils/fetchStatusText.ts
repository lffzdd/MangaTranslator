import type { StatusKey } from "@/types";

const formatBytes = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

export const fetchStatusText = (
  status: StatusKey | null,
  progress: string | null,
  queuePos: string | null,
  error: string | null
) => {
  switch (status) {
    case "upload":
      return progress ? `上传中（${progress}）` : "上传中";
    case "pending":
      return queuePos ? `排队中，当前位置：${queuePos}` : "处理中";
    case "running_pre_translation_hooks":
      return "准备本地模型";
    case "model_download": {
      const [kind, component, filename, currentRaw, totalRaw] = (progress || "").split("|");
      if (kind !== "model_download") return "下载模型";
      const current = Number(currentRaw);
      const total = Number(totalRaw);
      const progressText = total > 0
        ? `${formatBytes(current)} / ${formatBytes(total)}（${Math.min(100, Math.round((current / total) * 100))}%）`
        : formatBytes(current);
      return `下载${component || "模型"}：${filename || "模型文件"} · ${progressText}`;
    }
    case "detection":
      return "文本检测";
    case "ocr":
      return "文字识别";
    case "textline_merge":
      return "文本行合并";
    case "mask-generation":
      return "生成遮罩";
    case "inpainting":
      return "背景修复";
    case "upscaling":
      return "图像放大";
    case "translating":
      return "翻译中";
    case "rendering":
      return "渲染排版";
    case "finished":
      return "下载图片";
    case "interrupted":
      return "上次运行被中断，可恢复或重试";
    case "error":
      return error || "发生错误，请重试";
    case "error-upload":
      return "上传失败，请重试";
    case "error-lang":
      return "所选翻译器不支持目标语言";
    case "error-translating":
      return "翻译服务未返回文字结果";
    case "error-too-large":
      return "图片分辨率过大（超过 8000×8000 px）";
    case "error-disconnect":
      return "与服务器连接已断开";
    default:
      return "";
  }
};
