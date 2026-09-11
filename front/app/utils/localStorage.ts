import type { TranslationSettings, FinishedImage } from "@/types";
import {
  saveFinishedImageDB,
  loadFinishedImagesDB,
  clearFinishedImagesDB,
} from "./indexedDb";

const SETTINGS_KEY = "manga-translator-settings";
const LEGACY_FINISHED_IMAGES_KEY = "manga-translator-finished-images";

// Clean up legacy broken localStorage data that causes TypeError on Blobs
try {
  if (typeof window !== "undefined" && window.localStorage) {
    localStorage.removeItem(LEGACY_FINISHED_IMAGES_KEY);
  }
} catch (e) {
  // Ignore localStorage access errors
}

export const loadSettings = (): Partial<TranslationSettings> => {
  if (typeof window === "undefined" || !window.localStorage) return {};
  try {
    const stored = localStorage.getItem(SETTINGS_KEY);
    return stored ? JSON.parse(stored) : {};
  } catch (error) {
    console.warn("Failed to load settings from localStorage:", error);
    return {};
  }
};

export const saveSettings = (settings: TranslationSettings): void => {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (error) {
    console.warn("Failed to save settings to localStorage:", error);
  }
};

// Proxies to IndexedDB for safe Blob persistence
export const loadFinishedImages = async (): Promise<FinishedImage[]> => {
  return await loadFinishedImagesDB();
};

export const addFinishedImage = async (image: FinishedImage): Promise<void> => {
  await saveFinishedImageDB(image);
};

export const clearFinishedImages = async (): Promise<void> => {
  await clearFinishedImagesDB();
};
