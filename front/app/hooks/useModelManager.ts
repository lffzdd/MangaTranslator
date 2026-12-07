import { useState, useEffect, useCallback, useRef } from "react";
import type { BackendState, LocalModelComponent, LocalModelStatus } from "@/utils/backend";
import type { CredentialHandle, KeyProfileId } from "@/types";
import { fetchLocalModelStatus, downloadLocalModel } from "@/utils/backend";
import { getAvailableModels, refreshProviderModels } from "@/utils/modelService";

interface UseModelManagerOptions {
  backend?: BackendState | null;
  translator: string;
  /** Handle bound to `translator`, or null when the bound key belongs to another provider. */
  credentialHandle: CredentialHandle | null;
  activeKeyProfileId: KeyProfileId | null;
  setLlmModel: React.Dispatch<React.SetStateAction<string>>;
  textDetector: string;
  ocrModel: string;
  inpainter: string;
  upscaler: string;
  colorizer: string;
}

export function useModelManager({
  backend = null,
  translator,
  credentialHandle,
  activeKeyProfileId,
  setLlmModel,
  textDetector,
  ocrModel,
  inpainter,
  upscaler,
  colorizer,
}: UseModelManagerOptions) {
  // Cloud LLM Model list state
  const [availableModels, setAvailableModels] = useState<string[]>(() => {
    return getAvailableModels(translator).models;
  });
  const [isRefreshingModels, setIsRefreshingModels] = useState(false);
  const [modelNotice, setModelNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const modelRequestId = useRef(0);

  // Local model status state
  const [localModelStatuses, setLocalModelStatuses] = useState<LocalModelStatus[]>([]);
  const [isCheckingLocalModels, setIsCheckingLocalModels] = useState(false);
  const [localModelStatusError, setLocalModelStatusError] = useState<string | null>(null);
  const [downloadingModel, setDownloadingModel] = useState<string | null>(null);
  const [modelDownloadProgress, setModelDownloadProgress] = useState("");
  const [modelDownloadError, setModelDownloadError] = useState<string | null>(null);
  const localModelRequestId = useRef(0);
  const autoFetchedKeyRef = useRef<string | null>(null);

  const refreshModels = useCallback(async (announce = true) => {
    if (!credentialHandle) {
      if (announce) setModelNotice({ type: "error", text: "请先配置并选择有效 API Key" });
      return;
    }

    const requestId = ++modelRequestId.current;
    setIsRefreshingModels(true);
    if (announce) setModelNotice(null);

    try {
      if (!activeKeyProfileId) throw new Error("请先选择已保存的 API Key");
      const models = await refreshProviderModels(translator, activeKeyProfileId);
      if (requestId !== modelRequestId.current) return;
      setAvailableModels(models);
      setLlmModel((current) => (models.includes(current) ? current : models[0] || ""));
      if (announce) {
        setModelNotice({ type: "success", text: `已从云端更新 ${models.length} 个可用模型` });
        window.setTimeout(() => setModelNotice(null), 4000);
      }
    } catch (err) {
      if (requestId !== modelRequestId.current) return;
      setModelNotice({
        type: "error",
        text: err instanceof Error ? err.message : "获取模型列表失败",
      });
    } finally {
      if (requestId === modelRequestId.current) setIsRefreshingModels(false);
    }
  }, [activeKeyProfileId, credentialHandle, setLlmModel, translator]);

  useEffect(() => {
    modelRequestId.current += 1;
    const { models } = getAvailableModels(translator);
    setAvailableModels(models);
    setModelNotice(null);
    // Keep llmModel aligned with cached provider models so the dropdown never
    // visually shows models[0] while React state remains "".
    if (models.length > 0) {
      setLlmModel((current) => (current && models.includes(current) ? current : models[0]));
    }
  }, [translator, setLlmModel]);

  // When a managed key becomes active and no cached models exist for this
  // translator yet, fetch once automatically so the user does not hit a
  // hidden extra click before starting translation.
  useEffect(() => {
    if (!credentialHandle || !activeKeyProfileId) return;
    if (availableModels.length > 0) return;
    const fetchKey = `${translator}|${activeKeyProfileId}`;
    if (autoFetchedKeyRef.current === fetchKey) return;
    autoFetchedKeyRef.current = fetchKey;
    void refreshModels(false);
  }, [translator, credentialHandle, activeKeyProfileId, availableModels.length, refreshModels]);

  const refreshLocalModelStatus = useCallback(async () => {
    if (!backend || backend.status !== "ready") {
      setLocalModelStatuses([]);
      setLocalModelStatusError(null);
      return;
    }

    const requestId = ++localModelRequestId.current;
    setIsCheckingLocalModels(true);
    setLocalModelStatusError(null);

    try {
      const statuses = await fetchLocalModelStatus(backend, {
        detector: textDetector,
        ocr: ocrModel,
        inpainter: inpainter,
        upscaler: upscaler,
        colorizer: colorizer,
      });
      if (requestId !== localModelRequestId.current) return;
      setLocalModelStatuses(statuses);
    } catch (err) {
      if (requestId !== localModelRequestId.current) return;
      setLocalModelStatusError(err instanceof Error ? err.message : "检查本地模型状态失败");
    } finally {
      if (requestId === localModelRequestId.current) setIsCheckingLocalModels(false);
    }
  }, [backend, textDetector, ocrModel, inpainter, upscaler, colorizer]);

  useEffect(() => {
    void refreshLocalModelStatus();
  }, [refreshLocalModelStatus]);

  const getLocalModelStatus = useCallback(
    (component: LocalModelComponent, key: string) => {
      return localModelStatuses.find((item) => item.component === component && item.key === key);
    },
    [localModelStatuses]
  );

  const downloadModel = useCallback(
    async (component: LocalModelComponent, key: string) => {
      if (!backend || backend.status !== "ready") return;
      const downloadKey = `${component}:${key}`;
      setDownloadingModel(downloadKey);
      setModelDownloadError(null);
      setModelDownloadProgress("准备下载…");
      try {
        await downloadLocalModel(backend, component, key, (progress) =>
          setModelDownloadProgress(progress)
        );
        setModelDownloadProgress("");
        await refreshLocalModelStatus();
      } catch (error) {
        const msg = error instanceof Error ? error.message : "模型下载失败";
        setModelDownloadError(msg);
        setModelDownloadProgress("");
      } finally {
        setDownloadingModel(null);
      }
    },
    [backend, refreshLocalModelStatus]
  );

  const clearModelDownloadError = useCallback(() => {
    setModelDownloadError(null);
  }, []);

  return {
    availableModels,
    isRefreshingModels,
    modelNotice,
    refreshModels,
    localModelStatuses,
    isCheckingLocalModels,
    localModelStatusError,
    downloadingModel,
    modelDownloadProgress,
    modelDownloadError,
    clearModelDownloadError,
    refreshLocalModelStatus,
    getLocalModelStatus,
    downloadModel,
  };
}
