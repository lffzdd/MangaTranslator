import React, { useEffect, useRef } from "react";
import { Button } from "./Button";
import { useI18n } from "@/i18n";

export interface ConfirmDialogProps {
  title: string;
  body: React.ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({ title, body, confirmLabel, danger, onConfirm, onCancel }) => {
  const { l } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onCancel();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onMouseDown={onCancel}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        onMouseDown={(e) => e.stopPropagation()}
        className="flex w-[420px] flex-col gap-3 rounded-2xl border border-line bg-panel p-6 text-ink shadow-2xl"
      >
        <h2 id="confirm-title" className="m-0 text-lg font-bold">
          {title}
        </h2>
        <div className="text-sm leading-relaxed text-ink2">{body}</div>
        <div className="mt-2 flex justify-end gap-2">
          <Button ref={cancelRef} onClick={onCancel}>
            {l("取消", "Cancel")}
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
};
