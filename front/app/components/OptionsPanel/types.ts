import type { BackendState, LocalModelStatus } from "@/utils/backend";

export type { LocalModelStatus };


export interface OptionsPanelProps {
  backend: BackendState | null;
}

export interface FontItem {
  name: string;
  filename: string;
  path: string;
  is_default?: boolean;
}
