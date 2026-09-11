import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { getBlobUrl, retryBlobUrl } from "@/utils/blobUrlCache";

interface PreviewImageProps {
  file: File;
  result: File | Blob | null;
}

const ImagePreview = React.memo(({ file, result }: PreviewImageProps) => {
  const activeBlob = result || file;

  // Initialize URL synchronously from cache to eliminate 1st-frame blank flashing in virtual grid
  const [imageUrl, setImageUrl] = useState<string | null>(() => getBlobUrl(activeBlob));
  const [hasError, setHasError] = useState(false);
  const [hasRetried, setHasRetried] = useState(false);

  useEffect(() => {
    setImageUrl(getBlobUrl(activeBlob));
    setHasError(false);
    setHasRetried(false);
  }, [activeBlob]);

  const handleImageError = () => {
    if (!hasRetried) {
      setHasRetried(true);
      const freshUrl = retryBlobUrl(activeBlob);
      if (freshUrl) {
        setImageUrl(freshUrl);
        return;
      }
    }
    setHasError(true);
  };

  if (hasError || !imageUrl) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center bg-slate-100/90 text-slate-400 p-2 text-center rounded-lg border border-slate-200 select-none">
        <Icon icon="carbon:image-reference" className="w-6 h-6 mb-1 text-slate-400" />
        <span className="text-[10px] text-slate-500 font-medium">预览加载异常</span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setHasError(false);
            setHasRetried(false);
            const retriedUrl = retryBlobUrl(activeBlob);
            if (retriedUrl) setImageUrl(retriedUrl);
          }}
          className="mt-1 text-[10px] text-indigo-600 hover:text-indigo-800 underline font-semibold"
        >
          点击重试
        </button>
      </div>
    );
  }

  return (
    <img
      src={imageUrl}
      alt={file.name}
      onError={handleImageError}
      className="w-full h-full object-contain rounded-lg border border-gray-200"
      loading="lazy"
    />
  );
});

export default ImagePreview;
