import type { ThreadOpenSplit } from "@bb/server-contract";
import { getThreadLocationPath } from "@/lib/route-paths";
import { applyThreadOpenToLayout } from "@/views/thread-detail/splitThreadNavigation";
import { splitLayoutAtom } from "./atoms";
import { isAtPaneLimit, type SplitOpenResult } from "./paneLimit";
import {
  findPaneByThread,
  setFocus,
  splitPane,
  type SplitLayout,
  type SplitSide,
} from "./index";

interface SplitLayoutStore {
  get(atom: typeof splitLayoutAtom): SplitLayout | null;
  set(atom: typeof splitLayoutAtom, value: SplitLayout): void;
}

export interface OpenThreadSplit {
  zone: ThreadOpenSplit | SplitSide;
  store: SplitLayoutStore;
  isCompact: boolean;
}

export interface OpenThreadArgs {
  navigate: (
    route: string,
    options?: { replace?: boolean; state?: Record<string, unknown> },
  ) => void | Promise<void>;
  projectId: string;
  threadId: string;
  split?: OpenThreadSplit;
  messageSeq?: number;
  replace?: boolean;
  state?: Record<string, unknown>;
}

export function openThread({
  navigate,
  projectId,
  threadId,
  split,
  messageSeq,
  replace,
  state,
}: OpenThreadArgs): SplitOpenResult {
  const route = getThreadLocationPath({
    projectId,
    threadId,
    ...(messageSeq === undefined ? {} : { messageSeq }),
  });
  const go = (options?: { replace?: boolean }) => {
    const merged = {
      ...options,
      ...(replace === true ? { replace: true } : {}),
      ...(state === undefined ? {} : { state }),
    };
    if (Object.keys(merged).length === 0) {
      void navigate(route);
      return;
    }
    void navigate(route, merged);
  };
  const layout = split?.store.get(splitLayoutAtom) ?? null;
  if (split === undefined || layout === null) {
    go();
    return "navigated";
  }
  const existing = findPaneByThread(layout.root, projectId, threadId);
  if (split.isCompact) {
    go(existing !== null ? { replace: true } : undefined);
    return "navigated";
  }
  if (existing !== null) {
    const next =
      layout.focusedPaneId === existing.paneId
        ? layout
        : setFocus(layout, existing.paneId);
    if (next !== layout) {
      split.store.set(splitLayoutAtom, next);
    }
    go({ replace: true });
    return "focused-existing";
  }
  if (split.zone !== "replace" && isAtPaneLimit(layout)) {
    return "at-pane-limit";
  }
  const next =
    split.zone === "replace" ||
    split.zone === "right" ||
    split.zone === "down"
      ? applyThreadOpenToLayout(layout, { projectId, threadId }, split.zone)
      : splitPane(layout, layout.focusedPaneId, split.zone, {
          kind: "thread",
          projectId,
          threadId,
        });
  if (next !== layout) {
    split.store.set(splitLayoutAtom, next);
  }
  go();
  return "opened";
}
