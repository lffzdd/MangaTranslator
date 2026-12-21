import type { StatusKey } from "@/types";
import { L } from "@/i18n";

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
      return progress ? L("上传中（{progress}）", "Uploading ({progress})", { progress }) : L("上传中", "Uploading");
    case "pending":
      return queuePos ? L("排队中，当前位置：{queuePos}", "Queued (position {queuePos})", { queuePos }) : L("排队中", "Queued");
    case "running_pre_translation_hooks":
      return L("准备中", "Preparing");
    case "model_download": {
      const [kind, component, filename, currentRaw, totalRaw] = (progress || "").split("|");
      if (kind !== "model_download") return L("下载模型", "Downloading model");
      const current = Number(currentRaw);
      const total = Number(totalRaw);
      const progressText = total > 0
        ? L("{cur} / {tot}（{pct}%）", "{cur} / {tot} ({pct}%)", {
            cur: formatBytes(current),
            tot: formatBytes(total),
            pct: Math.min(100, Math.round((current / total) * 100)),
          })
        : formatBytes(current);
      return L("下载{comp}：{file} · {progress}", "Downloading {comp}: {file} · {progress}", {
        comp: component || L("模型", "model"),
        file: filename || L("模型文件", "model file"),
        progress: progressText,
      });
    }
    case "detection":
      return L("文本检测", "Text detection");
    case "ocr":
      return L("文字识别", "OCR");
    case "textline_merge":
      return L("文本行合并", "Merging text lines");
    case "mask-generation":
      return L("生成遮罩", "Generating mask");
    case "inpainting":
      return L("背景修复", "Inpainting");
    case "upscaling":
      return L("图像放大", "Upscaling");
    case "translating":
      return L("翻译中", "Translating");
    case "rendering":
      return L("渲染排版", "Rendering");
    case "finished":
      return L("下载图片", "Downloading image");
    case "interrupted":
      return L("上次运行被中断，可恢复或重试", "Previous run was interrupted; resume or retry");
    case "error":
      return error || L("发生错误，请重试", "An error occurred. Please retry.");
    case "error-upload":
      return L("上传失败，请重试", "Upload failed. Please retry.");
    case "error-lang":
      return L("所选翻译器不支持目标语言", "Selected provider does not support the target language");
    case "error-translating":
      return L("翻译服务未返回文字结果", "Provider returned no translated text");
    case "error-too-large":
      return L("图片分辨率过大（超过 8000×8000 px）", "Image resolution too large (exceeds 8000×8000 px)");
    case "error-disconnect":
      return L("与服务器连接已断开", "Disconnected from engine");
    default:
      return "";
  }
};
