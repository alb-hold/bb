import type { splitLayoutAtom } from "./atoms";
import type { SplitLayout, SplitSide } from "./index";
import { openThread } from "./openThread";
import type { SplitOpenResult } from "./paneLimit";

interface SplitLayoutStore {
  get(atom: typeof splitLayoutAtom): SplitLayout | null;
  set(atom: typeof splitLayoutAtom, value: SplitLayout): void;
}

export interface OpenThreadInSplitArgs {
  store: SplitLayoutStore;
  navigate: (
    route: string,
    options?: { replace?: boolean; state?: Record<string, unknown> },
  ) => void | Promise<void>;
  projectId: string;
  threadId: string;
  isCompact: boolean;
  side?: SplitSide;
  state?: Record<string, unknown>;
}

export function openThreadInSplit({
  store,
  navigate,
  projectId,
  threadId,
  isCompact,
  side = "right",
  state,
}: OpenThreadInSplitArgs): SplitOpenResult {
  return openThread({
    navigate,
    projectId,
    threadId,
    split: {
      zone: side,
      store,
      isCompact,
    },
    ...(state === undefined ? {} : { state }),
  });
}
