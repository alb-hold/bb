import { splitLayoutAtom } from "./atoms";
import { isAtPaneLimit, type SplitOpenResult } from "./paneLimit";
import {
  findPaneByContent,
  findReusablePaneByContent,
  setFocus,
  splitPane,
  type PaneContent,
  type SplitLayout,
  type SplitSide,
} from "./index";

interface SplitLayoutStore {
  get(atom: typeof splitLayoutAtom): SplitLayout | null;
  set(atom: typeof splitLayoutAtom, value: SplitLayout): void;
}

export interface OpenPaneContentInSplitArgs {
  store: SplitLayoutStore;
  navigate: (
    route: string,
    options?: { replace?: boolean },
  ) => void | Promise<void>;
  content: PaneContent;
  route: string;
  enabled: boolean;
  side?: SplitSide;
}

export function openPaneContentInSplit({
  store,
  navigate,
  content,
  route,
  enabled,
  side = "right",
}: OpenPaneContentInSplitArgs): SplitOpenResult {
  const layout = store.get(splitLayoutAtom);
  if (!enabled || layout === null) {
    void navigate(route);
    return "navigated";
  }
  const placed = placePaneContentInSplit(layout, content, side);
  if (placed.result === "at-pane-limit") {
    return "at-pane-limit";
  }
  if (placed.layout !== layout) store.set(splitLayoutAtom, placed.layout);
  void navigate(route, placed.alreadyOpen ? { replace: true } : undefined);
  return placed.result;
}

export function placePaneContentInSplit(
  layout: SplitLayout,
  content: PaneContent,
  side: SplitSide = "right",
): {
  layout: SplitLayout;
  alreadyOpen: boolean;
  result: Exclude<SplitOpenResult, "navigated">;
} {
  const existing = findReusablePaneByContent(layout.root, content);
  if (existing !== null) {
    return {
      layout:
        layout.focusedPaneId === existing.paneId
          ? layout
          : setFocus(layout, existing.paneId),
      alreadyOpen: true,
      result: "focused-existing",
    };
  }
  if (isAtPaneLimit(layout)) {
    return {
      layout,
      alreadyOpen: false,
      result: "at-pane-limit",
    };
  }
  return {
    layout: splitPane(layout, layout.focusedPaneId, side, content),
    alreadyOpen: false,
    result: "opened",
  };
}

export function holdsPluginDetailPane(
  layout: SplitLayout | null,
  pluginId: string,
): boolean {
  if (layout === null) return false;
  return (
    findPaneByContent(layout.root, { kind: "plugin-detail", pluginId }) !== null
  );
}
