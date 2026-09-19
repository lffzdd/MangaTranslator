import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { getBlobUrl, retryBlobUrl } from "@/utils/blobUrlCache";

interface PreviewImageProps {
  file?: File;
  result?: File | Blob | null;
  thumbnail?: Blob | null;
  thumbnailUrl?: string | null;
}

const ImagePreview = React.memo(({ file, result, thumbnail, thumbnailUrl }: PreviewImageProps) => {
  const previewBlob = thumbnail || null;
  const fallbackBlob = result || (file && file.size > 0 ? file : null);
  const activeBlob = previewBlob || fallbackBlob;

  const resolveInitialUrl = (): string | null => {
    if (previewBlob) return getBlobUrl(previewBlob);
    if (thumbnailUrl) return thumbnailUrl;
    if (fallbackBlob) return getBlobUrl(fallbackBlob);
    return null;
  };

  const [imageUrl, setImageUrl] = useState<string | null>(resolveInitialUrl);
  const [isLoaded, setIsLoaded] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const imgRef = React.useRef<HTMLImageElement>(null);

  useEffect(() => {
    let nextUrl: string | null = null;
    if (previewBlob) {
      nextUrl = getBlobUrl(previewBlob);
    } else if (thumbnailUrl) {
      nextUrl = thumbnailUrl;
    } else if (fallbackBlob) {
      nextUrl = getBlobUrl(fallbackBlob);
    }

    if (nextUrl !== imageUrl) {
      setImageUrl(nextUrl);
      setIsLoaded(false);
      setHasError(false);
    }
  }, [previewBlob, fallbackBlob, thumbnailUrl, retryCount, imageUrl]);

  // Check if browser already has image in cache
  useEffect(() => {
    if (imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      setIsLoaded(true);
    }
  }, [imageUrl]);

  const handleImageError = () => {
    if (activeBlob && retryCount === 0) {
      const freshUrl = retryBlobUrl(activeBlob);
      if (freshUrl) {
        setImageUrl(freshUrl);
        return;
      }
    }
    setHasError(true);
  };

  const handleRetry = (e: React.MouseEvent) => {
    e.stopPropagation();
    setHasError(false);
    setRetryCount((c) => c + 1);
    if (activeBlob) {
      const retriedUrl = retryBlobUrl(activeBlob);
      if (retriedUrl) setImageUrl(retriedUrl);
    } else if (thumbnailUrl) {
      const sep = thumbnailUrl.includes("?") ? "&" : "?";
      setImageUrl(`${thumbnailUrl}${sep}_retry=${Date.now()}`);
    }
  };

  if (hasError || !imageUrl) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center bg-slate-100/90 text-slate-400 p-2 text-center rounded-lg border border-slate-200 select-none">
        <Icon icon="carbon:image-reference" className="w-6 h-6 mb-1 text-slate-400" />
        <span className="text-[10px] text-slate-500 font-medium">预览加载异常</span>
        <button
          type="button"
          onClick={handleRetry}
          className="mt-1 text-[10px] text-indigo-600 hover:text-indigo-800 underline font-semibold cursor-pointer"
        >
          点击重试
        </button>
      </div>
    );
  }

  return (
    <div className="w-full h-full relative overflow-hidden rounded-lg">
      {!isLoaded && (
        <div className="absolute inset-0 bg-gradient-to-b from-slate-100 via-slate-50 to-slate-200/70 animate-pulse flex flex-col items-center justify-center p-3 select-none">
          <div className="w-9 h-9 rounded-xl bg-slate-200/70 flex items-center justify-center text-slate-400/60 mb-2 shadow-2xs">
            <Icon icon="carbon:document-blank" className="w-5 h-5 opacity-60" />
          </div>
          <div className="w-14 h-1.5 rounded-full bg-slate-200/80" />
        </div>
      )}
      <img
        ref={imgRef}
        src={imageUrl}
        alt={file?.name || "page"}
        onLoad={() => {
          setIsLoaded(true);
          setHasError(false);
        }}
        onError={handleImageError}
        className={`w-full h-full object-contain rounded-lg border border-gray-200 transition-opacity duration-300 ease-out ${
          isLoaded ? "opacity-100" : "opacity-0"
        }`}
        loading="lazy"
        decoding="async"
      />
    </div>
  );
});

export default ImagePreview;
