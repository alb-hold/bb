// @vitest-environment jsdom

import { act, cleanup, waitFor } from "@testing-library/react";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { makeChromiumTempDir } from "../vitest.chromium.js";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import type {
  PluginBrowserBbSdk,
  PluginProvidersState,
  PluginSidebarThread,
  PluginThreadActionEntry,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import {
  loadPluginApp,
  renderSlot,
  type TestThreadActionsResolver,
} from "@get-bb/plugin-sdk/testing/app";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { withChromiumTouchPage } from "./chromiumTouchHarness.js";
import { SidebarSectionRow } from "./list/SidebarSectionRow.js";
import {
  makePluginProject,
  makeSidebarEnvironment,
  makeSidebarThread,
} from "./model/fixtures.js";
import {
  resetPreferencesSyncForTest,
  setPreferencesMirrorStorageForTest,
} from "./preferences/preferences-sync.js";
import {
  threadListPullRequestRpcContract,
  type ThreadListPullRequest,
} from "./rows/pull-request-query.js";
import {
  defaultPreferences,
  type PreferenceValues,
} from "../shared/preferences.js";

const execFileAsync = promisify(execFile);
const chromiumPath = inject("threadListChromiumPath");
const pluginCss = inject("threadListPluginCss");

const app = await loadPluginApp(() => import("../app"));
const registration = app.threadLists[0];
if (!registration) {
  throw new Error("thread-list slot not registered");
}
const SlotComponent = registration.component;

function WindowedSlot(props: PluginThreadListProps) {
  return (
    <div data-sidebar="content">
      <SlotComponent {...props} />
    </div>
  );
}

const PALLIUM_PROJECT = makePluginProject({
  id: "proj_pallium",
  name: "pallium",
});
const SEAHAVEN_PROJECT = makePluginProject({
  id: "proj_seahaven",
  name: "seahaven",
});

const PALLIUM_PARENT = makeSidebarThread({
  id: "thr_pallium",
  projectId: PALLIUM_PROJECT.id,
  providerId: "claude",
  title: "Pallium orchestrator",
  displayTitle: "Pallium orchestrator",
  status: "active",
  runtimeStatus: "active",
  updatedAt: 100_000,
  createdAt: 100_000,
  latestAttentionAt: 100_000,
  environment: makeSidebarEnvironment({
    id: "env_pallium",
    branchName: "feat/pallium-cls",
  }),
});

const PALLIUM_CHILD_1 = makeSidebarThread({
  id: "thr_pallium_child_1",
  parentThreadId: PALLIUM_PARENT.id,
  projectId: PALLIUM_PROJECT.id,
  providerId: "claude",
  title: "Pallium worker 1",
  displayTitle: "Pallium worker 1",
  updatedAt: 90_000,
  createdAt: 90_000,
  latestAttentionAt: 90_000,
});

const PALLIUM_CHILD_2 = makeSidebarThread({
  id: "thr_pallium_child_2",
  parentThreadId: PALLIUM_PARENT.id,
  projectId: PALLIUM_PROJECT.id,
  providerId: "claude",
  title: "Pallium worker 2",
  displayTitle: "Pallium worker 2",
  updatedAt: 80_000,
  createdAt: 80_000,
  latestAttentionAt: 80_000,
});

const SEAHAVEN_THREAD = makeSidebarThread({
  id: "thr_seahaven",
  projectId: SEAHAVEN_PROJECT.id,
  providerId: "claude",
  title: "Verify delivery status of Guilherme",
  displayTitle: "Verify delivery status of Guilherme",
  updatedAt: 70_000,
  createdAt: 70_000,
  latestAttentionAt: 70_000,
  environment: makeSidebarEnvironment({
    id: "env_seahaven",
    branchName: "fix/seahaven-delivery",
  }),
});

const ROW_STATE_THREAD = makeSidebarThread({
  id: "thr_row_state",
  projectId: SEAHAVEN_PROJECT.id,
  providerId: "claude",
  title: "Archive long row-state phone thread without tapping first",
  displayTitle: "Archive long row-state phone thread without tapping first",
  status: "active",
  runtimeStatus: "active",
  updatedAt: 65_000,
  createdAt: 65_000,
  latestAttentionAt: 65_000,
  environment: makeSidebarEnvironment({
    id: "env_row_state",
    branchName: "fix/phone-row-state",
  }),
  experimental_rowState: {
    statuses: { task: { value: "Running checks" } },
    progress: { value: 0.6 },
  },
});

const CLAUDE_PROVIDER: PluginProvidersState["providers"][number] = {
  id: "claude",
  pluginId: "claude-code",
  displayName: "Claude Code",
  logoUrl:
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3C/svg%3E",
  available: true,
  maintenance: { health: false, usage: false, installation: false },
  capabilities: {
    supportsThreadArchive: true,
    supportsThreadRename: true,
    supportsServiceTier: false,
    supportsNativeUserQuestion: false,
    supportsFork: true,
    supportsSessionRewind: false,
    modelCatalogScope: "workspace",
    permissionModes: ["accept-edits", "auto", "full"],
  },
  composerActions: [],
  completedTurnDisplay: "collapse",
};

const PALLIUM_PR: ThreadListPullRequest = {
  number: 2925,
  title: "Pallium orchestrator PR",
  url: "https://github.com/albrand/bb/pull/2925",
  state: "open",
};

const WIDE_PALLIUM_PR: ThreadListPullRequest = {
  number: 123_456_789,
  title: "Wide Pallium orchestrator PR",
  url: "https://github.com/albrand/bb/pull/123456789",
  state: "open",
};

const SEAHAVEN_PR: ThreadListPullRequest = {
  number: 649,
  title: "Seahaven delivery PR",
  url: "https://github.com/albrand/bb/pull/649",
  state: "open",
};

const ROW_STATE_PR: ThreadListPullRequest = {
  number: 812,
  title: "Phone row-state PR",
  url: "https://github.com/albrand/bb/pull/812",
  state: "open",
};

interface RanPhoneThreadAction {
  key: string;
  threadId: string;
}

function createPhoneThreadActions(
  threads: readonly PluginSidebarThread[],
  ran: RanPhoneThreadAction[] = [],
): TestThreadActionsResolver {
  const threadsById = new Map(threads.map((item) => [item.id, item]));
  return ({ id }, { requestRename }) => {
    const thread = threadsById.get(id);
    if (thread === undefined) return [];
    const entry = (
      key: string,
      label: string,
      icon: string,
      run: () => Promise<void> = async () => {
        ran.push({ key, threadId: thread.id });
      },
    ): PluginThreadActionEntry => ({
      key,
      pluginId: "bb--core",
      group: "2_organize",
      action: { label, icon, run },
    });
    const isArchived = thread.archivedAt !== null;
    return [
      entry("bb--core/copyLink", "Copy link", "Copy"),
      entry(
        "bb--core/pin",
        thread.pinnedAt === null ? "Pin" : "Unpin",
        thread.pinnedAt === null ? "Pin" : "PinOff",
      ),
      entry("bb--core/rename", "Rename", "Edit", async () => {
        requestRename(thread.id);
      }),
      entry(
        "bb--core/archive",
        isArchived ? "Unarchive" : "Archive",
        isArchived ? "ArchiveRestore" : "Archive",
      ),
    ];
  };
}

interface MockIntersectionObserverInstance {
  callback: IntersectionObserverCallback;
  observed: Set<Element>;
}

const intersectionObservers: MockIntersectionObserverInstance[] = [];

function realizeObservedWindowedItems() {
  for (const instance of [...intersectionObservers]) {
    const entries = Array.from(
      instance.observed,
      (target) =>
        ({
          target,
          isIntersecting: true,
          intersectionRatio: 1,
          boundingClientRect: new DOMRect(0, 0, 258, 52),
          intersectionRect: new DOMRect(0, 0, 258, 52),
          rootBounds: new DOMRect(0, 0, 258, 844),
          time: 0,
        }) satisfies IntersectionObserverEntry,
    );
    if (entries.length > 0) {
      instance.callback(entries, {} as IntersectionObserver);
    }
  }
}

type EnvironmentPullRequestOutcome =
  | { outcome: "available"; pullRequest: ThreadListPullRequest }
  | { outcome: "absent" };

function createDeferredPullRequestRpc(
  pullRequestsByEnv: Record<string, ThreadListPullRequest> = {
    env_pallium: PALLIUM_PR,
    env_seahaven: SEAHAVEN_PR,
    env_row_state: ROW_STATE_PR,
  },
) {
  let resolved = false;
  const pending: Array<{
    keys: string[];
    resolve: (value: Record<string, EnvironmentPullRequestOutcome>) => void;
  }> = [];
  const buildResponse = (keys: string[]) =>
    Object.fromEntries(
      keys.map((key) => {
        const pullRequest = pullRequestsByEnv[key];
        return [
          key,
          pullRequest
            ? ({ outcome: "available", pullRequest } as const)
            : ({ outcome: "absent" } as const),
        ];
      }),
    );

  return {
    pullRequests(input: unknown) {
      const { keys } =
        threadListPullRequestRpcContract.pullRequests.input.parse(input);
      if (resolved) {
        return Promise.resolve(buildResponse(keys));
      }
      return new Promise<Record<string, EnvironmentPullRequestOutcome>>(
        (resolve) => {
          pending.push({ keys, resolve });
        },
      );
    },
    resolveAll() {
      resolved = true;
      for (const entry of pending.splice(0)) {
        entry.resolve(buildResponse(entry.keys));
      }
    },
  };
}

function phoneHomePreferences(): PreferenceValues {
  return {
    ...defaultPreferences(),
    organizationMode: "project",
    groupByReadStatus: false,
    environmentGrouping: false,
  };
}

async function renderPhoneHomeSidebar({
  providers,
  pullRequestsByEnv,
  isCompactViewport = true,
  extraThreads = [],
}: {
  providers: Partial<PluginProvidersState>;
  pullRequestsByEnv?: Record<string, ThreadListPullRequest>;
  isCompactViewport?: boolean;
  extraThreads?: PluginSidebarThread[];
}) {
  setPreferencesMirrorStorageForTest(null);
  const deferredPr = createDeferredPullRequestRpc(pullRequestsByEnv);
  const preferences = phoneHomePreferences();
  const threads = [
    PALLIUM_PARENT,
    PALLIUM_CHILD_1,
    PALLIUM_CHILD_2,
    SEAHAVEN_THREAD,
    ...extraThreads,
  ];
  const ranActions: RanPhoneThreadAction[] = [];
  const threadActions = createPhoneThreadActions(threads, ranActions);
  const callRpc = vi.fn().mockResolvedValue({
    automations: [],
  }) as PluginBrowserBbSdk["plugins"]["callRpc"];

  const slot = await act(async () =>
    renderSlot(
      { component: WindowedSlot },
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport,
        experimental_isVisible: true,
        experimental_scrollElement: document.createElement("div"),
        onNavigate: vi.fn(),
        searchQuery: "",
      },
      {
        providers,
        sidebarThreads: {
          projects: [PALLIUM_PROJECT, SEAHAVEN_PROJECT],
          threads,
        },
        threadActions,
        sdk: { plugins: { callRpc } },
        rpc: {
          listPreferences: () => ({ preferences }),
          setPreference: (input: unknown) => input,
          pullRequests: deferredPr.pullRequests,
        },
      },
    ),
  );

  await waitFor(() => {
    expect(
      slot.container.querySelectorAll("[data-sidebar-windowed-item]"),
    ).toHaveLength(2 + extraThreads.length);
  });

  return { slot, deferredPr, ranActions };
}

function findThreadRow(container: HTMLElement, threadId: string): HTMLElement {
  const link = container.querySelector<HTMLElement>(
    `[data-sidebar-thread-id="${threadId}"]`,
  );
  const row = link?.closest<HTMLElement>("[data-sidebar-rename-row]");
  if (!row) {
    throw new Error(`Missing rendered ThreadRow for ${threadId}`);
  }
  return row;
}

function withHostThreadTitleMarkup(html: string): string {
  return html.replaceAll(
    "<span data-thread-title=",
    '<span class="inline-block max-w-full truncate whitespace-pre" data-thread-title=',
  );
}

type TestPointerMode = "coarse" | "fine" | "none";

const BLINK_POINTER_SETTINGS: Record<TestPointerMode, string> = {
  coarse:
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  fine: "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
  none: "--blink-settings=primaryPointerType=1,availablePointerTypes=1,primaryHoverType=1,availableHoverTypes=1",
};

function stubPointerMatchMedia(pointerMode: TestPointerMode) {
  vi.stubGlobal("matchMedia", (query: string): MediaQueryList => {
    const matches =
      (query === "(pointer: coarse)" && pointerMode === "coarse") ||
      (query === "(pointer: fine)" && pointerMode === "fine") ||
      (query === "(pointer: none)" && pointerMode === "none") ||
      (query === "(hover: hover)" && pointerMode === "fine") ||
      (query === "(hover: none)" && pointerMode !== "fine");
    return {
      matches,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    };
  });
}

beforeEach(() => {
  intersectionObservers.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      readonly observed = new Set<Element>();
      readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
        intersectionObservers.push(this);
      }
      observe(element: Element) {
        this.observed.add(element);
      }
      unobserve(element: Element) {
        this.observed.delete(element);
      }
      disconnect() {
        this.observed.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  resetPreferencesSyncForTest();
  setPreferencesMirrorStorageForTest(undefined);
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("phone home sidebar reserved geometry", () => {
  it("reserves final mobile row heights, leading icon slots, and status-slot widths before late data arrives", async () => {
    stubPointerMatchMedia("coarse");
    const { slot, deferredPr } = await renderPhoneHomeSidebar({
      providers: { status: "loading", providers: [] },
    });
    const { container } = slot;

    const placeholders = Array.from(
      container.querySelectorAll<HTMLElement>("[data-sidebar-windowed-item]"),
    );
    expect(placeholders).toHaveLength(2);
    expect(placeholders[0]?.getAttribute("style")).toBe("height: 156px;");
    expect(placeholders[1]?.getAttribute("style")).toBe("height: 52px;");

    await act(async () => {
      realizeObservedWindowedItems();
    });
    await act(async () => {
      realizeObservedWindowedItems();
    });

    const palliumRow = findThreadRow(container, "thr_pallium");
    const seahavenRow = findThreadRow(container, "thr_seahaven");

    for (const row of [palliumRow, seahavenRow]) {
      expect(
        row.classList.contains("[--bb-sidebar-mobile-row-height:3.25rem]"),
      ).toBe(true);
      expect(
        row.classList.contains(
          "max-md:pointer-coarse:h-(--bb-sidebar-mobile-row-height)",
        ),
      ).toBe(true);
      expect(row.classList.contains("max-md:h-auto")).toBe(true);

      const leading = row.querySelector<HTMLElement>(
        "[data-sidebar-thread-leading]",
      );
      expect(leading).not.toBeNull();
      expect(leading?.classList.contains("size-4")).toBe(true);
      expect(leading?.classList.contains("max-md:mr-1.5")).toBe(true);

      const statusSlot = row.querySelector<HTMLElement>(
        "[data-sidebar-thread-trailing-badges]",
      );
      expect(statusSlot).not.toBeNull();
      expect(statusSlot?.classList.contains("max-md:w-18")).toBe(true);
      expect(statusSlot?.classList.contains("max-md:justify-end")).toBe(true);
      expect(statusSlot?.classList.contains("max-md:overflow-hidden")).toBe(
        true,
      );
    }

    await act(async () => {
      deferredPr.resolveAll();
    });
    await waitFor(() => {
      expect(
        palliumRow.querySelector("[data-sidebar-thread-pull-request]")
          ?.textContent,
      ).toBe("#2925");
      expect(
        seahavenRow.querySelector("[data-sidebar-thread-pull-request]")
          ?.textContent,
      ).toBe("#649");
    });

    const palliumChip = palliumRow.querySelector<HTMLElement>(
      "[data-sidebar-thread-pull-request]",
    );
    expect(palliumChip?.classList.contains("max-md:shrink")).toBe(true);
    expect(palliumChip?.classList.contains("max-md:overflow-hidden")).toBe(
      true,
    );
    expect(
      palliumChip?.firstElementChild?.classList.contains("truncate"),
    ).toBe(true);
  });
});

interface BoxSnapshot {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface TitleSnapshot extends BoxSnapshot {
  clientWidth: number;
  scrollWidth: number;
  textOverflow: string;
  overflowX: string;
}

interface PrChipSnapshot extends BoxSnapshot {
  labelClientWidth: number;
  labelScrollWidth: number;
}

interface ActionControlSnapshot {
  label: string | null;
  actionKey: string | null;
  isTrigger: boolean;
  box: BoxSnapshot;
  opacity: string;
  pointerEvents: string;
  visibility: string;
  hitSelf: boolean;
}

interface PhoneRowSnapshot {
  row: BoxSnapshot;
  leadingWidth: number;
  title: TitleSnapshot;
  titleLeft: number;
  titleWidth: number;
  statusSlot: BoxSnapshot | null;
  statusSlotWidth: number;
  trailingLeft: number;
  trailingWidth: number;
  prChip: PrChipSnapshot | null;
  statusIndicator: BoxSnapshot | null;
  rowStateChip: BoxSnapshot | null;
  actions: ActionsSnapshot | null;
  metadataText: string;
  metadataOverflowing: boolean;
}

interface ActionsSnapshot {
  mobileAttribute: string | null;
  position: string;
  restingOpacity: string;
  restingPointerEvents: string;
  restingWidth: number;
  controls: ActionControlSnapshot[];
  focusedOpacity: string;
  focusedPointerEvents: string;
  focusedWidth: number;
}

interface PhoneSidebarSnapshot {
  name: string;
  coarse: boolean;
  fine: boolean;
  pointerNone: boolean;
  hoverNone: boolean;
  hoverHover: boolean;
  seahavenSectionTop: number;
  placeholderHeights: number[];
  pallium: PhoneRowSnapshot | null;
  seahaven: PhoneRowSnapshot | null;
  rowState: PhoneRowSnapshot | null;
}

const PHONE_MEASURE_SCRIPT = `
const box = (el) => {
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
};
const measureSection = (section) => {
  const originTop = section.getBoundingClientRect().top;
  const rowSnapshot = (threadId) => {
    const link = section.querySelector('[data-sidebar-thread-id="' + threadId + '"]');
    if (!link) return null;
    const row = link.closest('[data-sidebar-rename-row]');
    const leading = row.querySelector('[data-sidebar-thread-leading]');
    const title = row.querySelector('.bb-thread-title');
    const titleTextEl = row.querySelector('[data-thread-title]') || title;
    const titleStyle = getComputedStyle(titleTextEl);
    const statusSlot = row.querySelector('[data-sidebar-thread-trailing-badges]');
    const trailing = row.querySelector('[data-sidebar-thread-trailing]');
    const prChipEl = row.querySelector('[data-sidebar-thread-pull-request]');
    const prLabelEl = prChipEl ? (prChipEl.firstElementChild || prChipEl) : null;
    const statusSlotEl = row.querySelector('[data-sidebar-status-slot]');
    const statusWrapperEl = statusSlotEl ? statusSlotEl.parentElement : null;
    const rowStateChipEl = row.querySelector('[data-sidebar-thread-status-chip]');
    const actionsEl = row.querySelector('[data-sidebar-thread-trailing] .bb-sidebar-hover-actions');
    let actions = null;
    if (actionsEl) {
      const resting = getComputedStyle(actionsEl);
      const restingOpacity = resting.opacity;
      const restingPointerEvents = resting.pointerEvents;
      const restingWidth = box(actionsEl).width;
      const controls = [...actionsEl.querySelectorAll('button')].map((btn) => {
        const btnBox = box(btn);
        const btnStyle = getComputedStyle(btn);
        const hit =
          btnBox.width > 0 && btnBox.height > 0
            ? document.elementFromPoint(
                btnBox.left + btnBox.width / 2,
                btnBox.top + btnBox.height / 2,
              )
            : null;
        return {
          label: btn.getAttribute('aria-label'),
          actionKey: btn.getAttribute('data-thread-action'),
          isTrigger: btn.hasAttribute('data-thread-actions-trigger'),
          box: btnBox,
          opacity: btnStyle.opacity,
          pointerEvents: btnStyle.pointerEvents,
          visibility: btnStyle.visibility,
          hitSelf: hit !== null && btn.contains(hit),
        };
      });
      const focusable = actionsEl.querySelector('button');
      focusable.focus();
      const focused = getComputedStyle(actionsEl);
      actions = {
        mobileAttribute: actionsEl.getAttribute('data-sidebar-hover-actions-mobile'),
        position: resting.position,
        restingOpacity,
        restingPointerEvents,
        restingWidth,
        controls,
        focusedOpacity: focused.opacity,
        focusedPointerEvents: focused.pointerEvents,
        focusedWidth: box(actionsEl).width,
      };
      focusable.blur();
    }
    const contextEl = row.querySelector('[data-sidebar-thread-context]');
    const metadataOverflowing = contextEl
      ? [contextEl, ...contextEl.querySelectorAll('*')].some((el) => el.scrollWidth > el.clientWidth + 1)
      : false;
    const titleBox = box(title);
    return {
      actions,
      metadataText: contextEl ? contextEl.textContent : '',
      metadataOverflowing,
      row: box(row),
      leadingWidth: leading ? box(leading).width : 0,
      title: {
        ...titleBox,
        clientWidth: titleTextEl.clientWidth,
        scrollWidth: titleTextEl.scrollWidth,
        textOverflow: titleStyle.textOverflow,
        overflowX: titleStyle.overflowX,
      },
      titleLeft: titleBox.left,
      titleWidth: titleBox.width,
      statusSlot: statusSlot ? box(statusSlot) : null,
      statusSlotWidth: statusSlot ? box(statusSlot).width : 0,
      trailingLeft: box(trailing).left,
      trailingWidth: box(trailing).width,
      prChip: prChipEl
        ? {
            ...box(prChipEl),
            labelClientWidth: prLabelEl.clientWidth,
            labelScrollWidth: prLabelEl.scrollWidth,
          }
        : null,
      statusIndicator: statusWrapperEl ? box(statusWrapperEl) : null,
      rowStateChip: rowStateChipEl ? box(rowStateChipEl) : null,
    };
  };
  const seahavenSection = section.querySelector('[data-sidebar-sticky-project-item][data-sidebar-project-id="proj_seahaven"]');
  const placeholders = [...section.querySelectorAll('[data-sidebar-windowed-item]:empty')].map((el) => box(el).height);
  return {
    name: section.getAttribute('data-snapshot'),
    coarse: matchMedia('(pointer: coarse)').matches,
    fine: matchMedia('(pointer: fine)').matches,
    pointerNone: matchMedia('(pointer: none)').matches,
    hoverNone: matchMedia('(hover: none)').matches,
    hoverHover: matchMedia('(hover: hover)').matches,
    seahavenSectionTop: box(seahavenSection).top - originTop,
    placeholderHeights: placeholders,
    pallium: rowSnapshot('thr_pallium'),
    seahaven: rowSnapshot('thr_seahaven'),
    rowState: rowSnapshot('thr_row_state'),
  };
};
const sections = [...document.querySelectorAll('section[data-snapshot]')];
for (const section of sections) {
  section.style.display = 'none';
}
const results = {};
for (const section of sections) {
  section.style.display = 'block';
  const measured = measureSection(section);
  results[measured.name] = measured;
  section.style.display = 'none';
}
document.getElementById('layout').textContent = JSON.stringify(results);
`;

async function measurePhoneSidebarSnapshots(
  snapshots: Record<string, string>,
  sidebarWidth: number,
  pointerMode: TestPointerMode = "coarse",
  viewportWidth = 390,
): Promise<Record<string, PhoneSidebarSnapshot>> {
  const { dir, env } = await makeChromiumTempDir("bb-phone-cls-");
  try {
    const page = join(dir, "phone-home.html");
    const themeCss = await readFile(
      join(process.cwd(), "../../apps/app/src/components/ui/theme.css"),
      "utf8",
    );
    const sections = Object.entries(snapshots)
      .map(
        ([name, html]) =>
          `<section data-snapshot="${name}"><div data-bb-plugin-root style="width:${sidebarWidth}px">${withHostThreadTitleMarkup(html)}</div></section>`,
      )
      .join("\n");
    await writeFile(
      page,
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>
@layer theme, base, components, utilities;
:root{--bb-sidebar-row-height:1.75rem;--bb-sidebar-row-height-coarse:2.5rem;--sidebar:#fafafa;--sidebar-accent:#e4e4e7;--timeline-accent:#2563eb}
*,::before,::after{box-sizing:border-box}
body{margin:0}
[data-thread-status-glyph]{display:inline-block;width:16px;height:16px}
${pluginCss ?? ""}
${themeCss}
</style></head><body>
${sections}
<pre id="layout"></pre>
<script>addEventListener("load", () => setTimeout(() => {${PHONE_MEASURE_SCRIPT}}, 30));</script>
</body></html>`,
    );
    const args = [
      "--headless",
      `--user-data-dir=${join(dir, "profile")}`,
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--no-first-run",
      "--hide-scrollbars",
      BLINK_POINTER_SETTINGS[pointerMode],
      `--window-size=${viewportWidth},844`,
      "--virtual-time-budget=2000",
      "--dump-dom",
      `file://${page}`,
    ];
    const { stdout } = await execFileAsync(chromiumPath ?? "", args, {
      env,
      timeout: 30_000,
    });
    const match = /<pre id="layout">([^<]*)<\/pre>/.exec(stdout);
    if (match?.[1] === undefined) {
      throw new Error(stdout.slice(0, 500));
    }
    return JSON.parse(
      match[1].replaceAll("&quot;", '"'),
    ) as Record<string, PhoneSidebarSnapshot>;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(
  pluginCss === null || (chromiumPath === null && !process.env.CI),
)("phone home sidebar reserved geometry in Chromium 390x844", () => {
  it.each([335, 390])(
    "shows Archive and Thread actions without a tap while truncating title and keeping metadata whole at %spx drawer width",
    async (sidebarWidth) => {
      stubPointerMatchMedia("coarse");
      const { slot, deferredPr, ranActions } = await renderPhoneHomeSidebar({
        providers: { status: "ready", providers: [CLAUDE_PROVIDER] },
        extraThreads: [ROW_STATE_THREAD],
      });
      await act(async () => {
        realizeObservedWindowedItems();
      });
      await act(async () => {
        realizeObservedWindowedItems();
      });
      await act(async () => {
        deferredPr.resolveAll();
      });
      await waitFor(() => {
        expect(
          slot.container.querySelectorAll("[data-sidebar-thread-pull-request]"),
        ).toHaveLength(3);
      });
      expect(ranActions).toEqual([]);

      const measured = await measurePhoneSidebarSnapshots(
        { phone: slot.container.innerHTML },
        sidebarWidth,
        "coarse",
      );
      const phone = measured.phone!;
      expect(phone.coarse).toBe(true);
      expect(phone.hoverNone).toBe(true);
      expect(phone.hoverHover).toBe(false);

      for (const row of [phone.pallium!, phone.seahaven!, phone.rowState!]) {
        expect(row.actions).not.toBeNull();
        expect(row.actions!.mobileAttribute).toBe("always");
        expect(row.actions!.position).toBe("static");
        expect(row.actions!.restingOpacity).toBe("1");
        expect(row.actions!.restingPointerEvents).toBe("auto");
        expect(row.actions!.restingWidth).toBeGreaterThanOrEqual(72);

        const controls = row.actions!.controls;
        expect(controls.map((control) => control.label)).toEqual([
          "Archive",
          "Thread actions",
        ]);
        expect(controls[0]?.actionKey).toBe("bb--core/archive");
        expect(controls[1]?.isTrigger).toBe(true);
        for (const control of controls) {
          expect(control.opacity).toBe("1");
          expect(control.pointerEvents).toBe("auto");
          expect(control.visibility).toBe("visible");
          expect(control.box.width).toBeGreaterThanOrEqual(24);
          expect(control.box.height).toBeGreaterThanOrEqual(24);
          expect(control.hitSelf).toBe(true);
        }
        expect(controls[0]!.box.right).toBeLessThanOrEqual(
          controls[1]!.box.left + 0.5,
        );

        expect(row.titleWidth).toBeGreaterThanOrEqual(
          sidebarWidth >= 390 ? 160 : 105,
        );
        expect(row.title.right).toBeLessThanOrEqual(row.trailingLeft + 0.5);
        expect(row.statusSlot).not.toBeNull();
        expect(row.statusSlot!.right).toBeLessThanOrEqual(
          controls[0]!.box.left + 0.5,
        );
        expect(row.metadataOverflowing).toBe(false);
        expect(row.metadataText).not.toContain("…");
        expect(row.metadataText).not.toMatch(/feat\/|fix\//);
      }

      for (const truncatedRow of [phone.seahaven!, phone.rowState!]) {
        expect(truncatedRow.title.scrollWidth).toBeGreaterThan(
          truncatedRow.title.clientWidth,
        );
        expect(truncatedRow.title.textOverflow).toBe("ellipsis");
        expect(truncatedRow.title.overflowX).toBe("hidden");
      }

      const rowStateChip = phone.rowState!.rowStateChip;
      expect(rowStateChip).not.toBeNull();
      expect(rowStateChip!.width).toBeGreaterThan(0);
      expect(rowStateChip!.height).toBeGreaterThan(0);
      expect(rowStateChip!.top).toBeGreaterThanOrEqual(
        phone.rowState!.actions!.controls[0]!.box.bottom - 2,
      );
    },
    40_000,
  );

  it("keeps 1440px fine-pointer rows on the md:static hover-reveal actions with the mobile-always attribute", async () => {
    stubPointerMatchMedia("fine");
    const { slot } = await renderPhoneHomeSidebar({
      providers: { status: "ready", providers: [CLAUDE_PROVIDER] },
      isCompactViewport: false,
    });
    await act(async () => {
      realizeObservedWindowedItems();
    });
    await act(async () => {
      realizeObservedWindowedItems();
    });
    const measured = await measurePhoneSidebarSnapshots(
      { desktop: slot.container.innerHTML },
      360,
      "fine",
      1440,
    );
    const desktop = measured.desktop!;
    expect(desktop.hoverHover).toBe(true);
    for (const row of [desktop.pallium!, desktop.seahaven!]) {
      expect(row.actions).not.toBeNull();
      expect(row.actions!.mobileAttribute).toBe("always");
      expect(row.actions!.position).toBe("static");
      expect(row.actions!.restingOpacity).toBe("0");
      expect(row.actions!.restingPointerEvents).toBe("none");
      expect(row.actions!.controls.map((control) => control.label)).toEqual([
        "Archive",
        "Thread actions",
      ]);
      expect(row.statusSlotWidth).not.toBe(72);
      expect(row.statusSlotWidth).not.toBe(84);
    }
  }, 40_000);

  it.each([258, 320, 390])(
    "keeps row height, section position, icon slot, and status-slot width unchanged across late arrivals and wide PR chips at %spx sidebar width",
    async (sidebarWidth) => {
      stubPointerMatchMedia("coarse");
      const { slot: loadingSlot, deferredPr: deferredLoading } =
        await renderPhoneHomeSidebar({
          providers: { status: "loading", providers: [] },
        });

      const beforeRealizeHtml = loadingSlot.container.innerHTML;
      await act(async () => {
        realizeObservedWindowedItems();
      });
      const afterTopRealizeHtml = loadingSlot.container.innerHTML;
      await act(async () => {
        realizeObservedWindowedItems();
      });
      const beforeLateDataHtml = loadingSlot.container.innerHTML;

      await act(async () => {
        deferredLoading.resolveAll();
      });
      await waitFor(() => {
        expect(
          loadingSlot.container.querySelectorAll(
            "[data-sidebar-thread-pull-request]",
          ),
        ).toHaveLength(2);
      });
      const afterPrOnlyHtml = loadingSlot.container.innerHTML;
      loadingSlot.lifecycle.unmount();

      intersectionObservers.length = 0;
      resetPreferencesSyncForTest();
      const { slot: readySlot, deferredPr: deferredReady } =
        await renderPhoneHomeSidebar({
          providers: { status: "ready", providers: [CLAUDE_PROVIDER] },
        });
      await act(async () => {
        realizeObservedWindowedItems();
      });
      await act(async () => {
        realizeObservedWindowedItems();
      });
      await act(async () => {
        deferredReady.resolveAll();
      });
      await waitFor(() => {
        expect(
          readySlot.container.querySelectorAll(
            "[data-sidebar-thread-pull-request]",
          ),
        ).toHaveLength(2);
      });
      expect(
        readySlot.container.querySelectorAll(
          '[data-sidebar-thread-provider="claude"]',
        ).length,
      ).toBeGreaterThanOrEqual(2);
      const afterIconsAndPrHtml = readySlot.container.innerHTML;
      readySlot.lifecycle.unmount();

      intersectionObservers.length = 0;
      resetPreferencesSyncForTest();
      const { slot: widePrSlot, deferredPr: deferredWidePr } =
        await renderPhoneHomeSidebar({
          providers: { status: "ready", providers: [CLAUDE_PROVIDER] },
          pullRequestsByEnv: {
            env_pallium: WIDE_PALLIUM_PR,
            env_seahaven: SEAHAVEN_PR,
          },
        });
      await act(async () => {
        realizeObservedWindowedItems();
      });
      await act(async () => {
        realizeObservedWindowedItems();
      });
      await act(async () => {
        deferredWidePr.resolveAll();
      });
      await waitFor(() => {
        expect(
          widePrSlot.container.querySelector(
            "[data-sidebar-thread-pull-request]",
          )?.textContent,
        ).toBe("#123456789");
      });
      const afterWidePrHtml = widePrSlot.container.innerHTML;

      const measured = await measurePhoneSidebarSnapshots(
        {
          beforeRealize: beforeRealizeHtml,
          afterTopRealize: afterTopRealizeHtml,
          beforeLateData: beforeLateDataHtml,
          afterPrOnly: afterPrOnlyHtml,
          afterIconsAndPr: afterIconsAndPrHtml,
          afterWidePr: afterWidePrHtml,
        },
        sidebarWidth,
        "coarse",
      );

      const beforeRealize = measured.beforeRealize!;
      const afterTopRealize = measured.afterTopRealize!;
      const beforeLateData = measured.beforeLateData!;
      const afterPrOnly = measured.afterPrOnly!;
      const afterIconsAndPr = measured.afterIconsAndPr!;
      const afterWidePr = measured.afterWidePr!;

      expect(beforeRealize.coarse).toBe(true);
      expect(beforeRealize.fine).toBe(false);
      expect(beforeRealize.pointerNone).toBe(false);
      expect(beforeLateData.coarse).toBe(true);
      expect(beforeLateData.fine).toBe(false);
      expect(beforeLateData.pointerNone).toBe(false);
      expect(afterIconsAndPr.coarse).toBe(true);
      expect(afterWidePr.coarse).toBe(true);
      expect(beforeLateData.pallium).not.toBeNull();
      expect(beforeLateData.seahaven).not.toBeNull();
      expect(afterIconsAndPr.pallium).not.toBeNull();
      expect(afterIconsAndPr.seahaven).not.toBeNull();
      expect(afterWidePr.pallium).not.toBeNull();

      expect(beforeRealize.placeholderHeights).toEqual([156, 52]);
      expect(afterTopRealize.seahavenSectionTop).toBe(
        beforeRealize.seahavenSectionTop,
      );
      expect(beforeLateData.seahavenSectionTop).toBe(
        beforeRealize.seahavenSectionTop,
      );
      expect(afterPrOnly.seahavenSectionTop).toBe(
        beforeRealize.seahavenSectionTop,
      );
      expect(afterIconsAndPr.seahavenSectionTop).toBe(
        beforeRealize.seahavenSectionTop,
      );
      expect(afterWidePr.seahavenSectionTop).toBe(
        beforeRealize.seahavenSectionTop,
      );

      expect(beforeLateData.pallium!.row.height).toBe(52);
      expect(beforeLateData.seahaven!.row.height).toBe(52);
      expect(afterPrOnly.pallium!.row.height).toBe(52);
      expect(afterIconsAndPr.pallium!.row.height).toBe(52);
      expect(afterIconsAndPr.seahaven!.row.height).toBe(52);
      expect(afterWidePr.pallium!.row.height).toBe(52);

      expect(beforeLateData.pallium!.leadingWidth).toBe(16);
      expect(afterIconsAndPr.pallium!.leadingWidth).toBe(16);
      expect(afterIconsAndPr.pallium!.titleLeft).toBe(
        beforeLateData.pallium!.titleLeft,
      );

      expect(beforeLateData.pallium!.statusSlotWidth).toBe(72);
      expect(afterPrOnly.pallium!.statusSlotWidth).toBe(72);
      expect(afterIconsAndPr.pallium!.statusSlotWidth).toBe(72);
      expect(afterWidePr.pallium!.statusSlotWidth).toBe(72);
      expect(afterIconsAndPr.seahaven!.statusSlotWidth).toBe(72);

      expect(beforeLateData.pallium!.trailingWidth).toBeGreaterThanOrEqual(72);
      expect(afterIconsAndPr.pallium!.trailingWidth).toBe(
        beforeLateData.pallium!.trailingWidth,
      );
      expect(afterWidePr.pallium!.trailingWidth).toBe(
        beforeLateData.pallium!.trailingWidth,
      );
      expect(afterIconsAndPr.pallium!.trailingLeft).toBe(
        beforeLateData.pallium!.trailingLeft,
      );
      expect(afterWidePr.pallium!.trailingLeft).toBe(
        beforeLateData.pallium!.trailingLeft,
      );
      expect(afterIconsAndPr.pallium!.titleWidth).toBe(
        beforeLateData.pallium!.titleWidth,
      );
      expect(afterWidePr.pallium!.titleWidth).toBe(
        beforeLateData.pallium!.titleWidth,
      );
      expect(afterIconsAndPr.seahaven!.titleWidth).toBe(
        beforeLateData.seahaven!.titleWidth,
      );

      const normalSlot = afterIconsAndPr.pallium!.statusSlot!;
      const normalPr = afterIconsAndPr.pallium!.prChip!;
      const normalStatus = afterIconsAndPr.pallium!.statusIndicator!;
      expect(normalPr.labelScrollWidth).toBeLessThanOrEqual(
        normalPr.labelClientWidth + 1,
      );
      expect(normalPr.left).toBeGreaterThanOrEqual(normalSlot.left - 0.5);
      expect(normalPr.right).toBeLessThanOrEqual(normalStatus.left + 0.5);
      expect(normalStatus.right).toBeLessThanOrEqual(normalSlot.right + 0.5);

      const wideSlot = afterWidePr.pallium!.statusSlot!;
      const widePr = afterWidePr.pallium!.prChip!;
      const wideStatus = afterWidePr.pallium!.statusIndicator!;
      expect(widePr.labelScrollWidth).toBeGreaterThan(widePr.labelClientWidth);
      expect(widePr.left).toBeGreaterThanOrEqual(wideSlot.left - 0.5);
      expect(widePr.right).toBeLessThanOrEqual(wideStatus.left + 0.5);
      expect(wideStatus.right).toBeLessThanOrEqual(wideSlot.right + 0.5);
    },
    40_000,
  );

  it.each<TestPointerMode>(["fine", "none"])(
    "keeps compact %s-pointer no-state rows under 45px while matching non-coarse windowed placeholders",
    async (pointerMode) => {
      stubPointerMatchMedia(pointerMode);
      const { slot } = await renderPhoneHomeSidebar({
        providers: { status: "ready", providers: [CLAUDE_PROVIDER] },
      });

      const placeholders = Array.from(
        slot.container.querySelectorAll<HTMLElement>(
          "[data-sidebar-windowed-item]",
        ),
      );
      expect(placeholders[0]?.getAttribute("style")).toBe("height: 132px;");
      expect(placeholders[1]?.getAttribute("style")).toBe("height: 44px;");

      const beforeRealizeHtml = slot.container.innerHTML;
      await act(async () => {
        realizeObservedWindowedItems();
      });
      await act(async () => {
        realizeObservedWindowedItems();
      });
      const afterRealizeHtml = slot.container.innerHTML;

      const measured = await measurePhoneSidebarSnapshots(
        {
          beforeRealize: beforeRealizeHtml,
          afterRealize: afterRealizeHtml,
        },
        390,
        pointerMode,
      );

      const beforeRealize = measured.beforeRealize!;
      const afterRealize = measured.afterRealize!;
      expect(afterRealize.coarse).toBe(false);
      expect(afterRealize.fine).toBe(pointerMode === "fine");
      expect(afterRealize.pointerNone).toBe(pointerMode === "none");
      expect(beforeRealize.placeholderHeights).toEqual([132, 44]);
      expect(afterRealize.pallium!.row.height).toBeLessThan(45);
      expect(afterRealize.seahaven!.row.height).toBeLessThan(45);
      expect(afterRealize.seahavenSectionTop).toBe(
        beforeRealize.seahavenSectionTop,
      );
    },
    40_000,
  );
});

const TOUCH_PAGE_SCRIPT = `
window.__clicks = [];
document.addEventListener("click", (event) => {
  const target = event.target;
  const link = target.closest("a[href]");
  window.__clicks.push({
    tag: target.tagName,
    label: target.closest("[aria-label]")?.getAttribute("aria-label") ?? null,
    inActions: target.closest(".bb-sidebar-hover-actions") !== null,
    link: link !== null,
    toggle: target.closest("[aria-hidden='true'][tabindex='-1']") !== null,
  });
  if (link !== null) event.preventDefault();
}, true);
`;

interface TouchClick {
  tag: string;
  label: string | null;
  inActions: boolean;
  link: boolean;
  toggle: boolean;
}

async function buildTouchPageHtml(
  html: string,
  sidebarWidth = 335,
): Promise<string> {
  const themeCss = await readFile(
    join(process.cwd(), "../../apps/app/src/components/ui/theme.css"),
    "utf8",
  );
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>
@layer theme, base, components, utilities;
:root{--bb-sidebar-row-height:1.75rem;--bb-sidebar-row-height-coarse:2.5rem;--sidebar:#fafafa;--sidebar-accent:#e4e4e7;--timeline-accent:#2563eb}
*,::before,::after{box-sizing:border-box}
body{margin:0}
[data-thread-status-glyph]{display:inline-block;width:16px;height:16px}
${pluginCss ?? ""}
${themeCss}
</style></head><body><div data-bb-plugin-root style="width:${sidebarWidth}px">${withHostThreadTitleMarkup(html)}</div></body></html>`;
}

const THREAD_ROW_CONTROL_LABELS = ["Archive", "Thread actions"];

const SECTION_CONTROL_LABELS = [
  "New thread in Nested work section",
  "Nested work section actions",
];

async function renderRealizedPhoneHomeHtml({
  pointerMode = "coarse",
  isCompactViewport = true,
}: {
  pointerMode?: TestPointerMode;
  isCompactViewport?: boolean;
} = {}): Promise<string> {
  stubPointerMatchMedia(pointerMode);
  const { slot, deferredPr } = await renderPhoneHomeSidebar({
    providers: { status: "ready", providers: [CLAUDE_PROVIDER] },
    isCompactViewport,
  });
  await act(async () => {
    realizeObservedWindowedItems();
  });
  await act(async () => {
    realizeObservedWindowedItems();
  });
  await act(async () => {
    deferredPr.resolveAll();
  });
  await waitFor(() => {
    expect(
      slot.container.querySelectorAll("[data-sidebar-thread-pull-request]"),
    ).toHaveLength(2);
  });
  return slot.container.innerHTML;
}

async function renderPhoneSectionRowHtml(): Promise<string> {
  stubPointerMatchMedia("coarse");
  const slot = await act(async () =>
    renderSlot(
      {
        component: (props: Parameters<typeof SidebarSectionRow>[0]) => (
          <CompactViewportOverrideProvider isCompactViewport>
            <TooltipProvider>
              <SidebarSectionRow {...props} />
            </TooltipProvider>
          </CompactViewportOverrideProvider>
        ),
      },
      {
        name: "Nested work",
        label: "Nested work",
        sectionId: "section:nested",
        depth: 1,
        collapsedThreads: [],
        isCollapsed: false,
        onToggleCollapsed: vi.fn(),
        onCreateThread: vi.fn(),
        onRename: vi.fn(),
        onRemove: vi.fn(),
      },
      { sidebarRowStatuses: {} },
    ),
  );
  return slot.container.innerHTML;
}

describe.skipIf(
  pluginCss === null || (chromiumPath === null && !process.env.CI),
)("phone drawer row actions with real touch and keyboard input in Chromium 390px", () => {
  it("lands real touch taps on Archive and Thread actions without a prior tap, instead of the row link, and keeps keyboard access", async () => {
    const html = await buildTouchPageHtml(await renderRealizedPhoneHomeHtml());
    await withChromiumTouchPage(
      {
        chromiumPath: chromiumPath ?? "",
        html,
        blinkSettings: BLINK_POINTER_SETTINGS.coarse,
        windowWidth: 390,
      },
      async (page) => {
        await page.evaluate<void>(TOUCH_PAGE_SCRIPT);
        const rowAnchorSelector = '[data-sidebar-thread-id="thr_pallium"]';
        const controls = await page.evaluate<
          {
            label: string | null;
            x: number;
            y: number;
            width: number;
            height: number;
            opacity: string;
            pointerEvents: string;
            hitSelf: boolean;
          }[]
        >(`(() => {
          const row = document.querySelector(${JSON.stringify(rowAnchorSelector)}).closest("[data-sidebar-rename-row]");
          return [...row.querySelectorAll("[data-sidebar-thread-trailing] .bb-sidebar-hover-actions button")].map((el) => {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const hit = document.elementFromPoint(x, y);
            return {
              label: el.getAttribute("aria-label"),
              x,
              y,
              width: r.width,
              height: r.height,
              opacity: s.opacity,
              pointerEvents: s.pointerEvents,
              hitSelf: hit !== null && el.contains(hit),
            };
          });
        })()`);
        expect(controls.map((control) => control.label)).toEqual(
          THREAD_ROW_CONTROL_LABELS,
        );
        expect(controls[0]?.x).not.toBe(controls[1]?.x);
        const evidenceDir = process.env.BB_PHONE_ROW_EVIDENCE_DIR;
        if (evidenceDir) {
          const domMeasurement = await page.evaluate<Record<string, unknown>>(`(() => {
            const row = document.querySelector('[data-sidebar-thread-id="thr_pallium"]').closest("[data-sidebar-rename-row]");
            const title = row.querySelector("[data-sidebar-thread-title]");
            const pr = row.querySelector("[data-sidebar-thread-pull-request]");
            const glyph = row.querySelector("[data-thread-status-glyph]");
            const actions = row.querySelector("[data-sidebar-thread-trailing] .bb-sidebar-hover-actions");
            const rect = (el) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
            };
            return {
              viewport: { width: window.innerWidth, height: window.innerHeight },
              media: {
                hoverNone: matchMedia("(hover: none)").matches,
                pointerCoarse: matchMedia("(pointer: coarse)").matches,
              },
              row: rect(row),
              title: {
                ...rect(title),
                clientWidth: title?.clientWidth ?? null,
                scrollWidth: title?.scrollWidth ?? null,
                truncated: title ? title.scrollWidth > title.clientWidth : false,
              },
              prChip: { ...rect(pr), text: pr?.textContent ?? null },
              statusGlyph: rect(glyph),
              actionsContainer: {
                ...rect(actions),
                mobileAttr: actions?.getAttribute("data-sidebar-hover-actions-mobile") ?? null,
                opacity: actions ? getComputedStyle(actions).opacity : null,
                pointerEvents: actions ? getComputedStyle(actions).pointerEvents : null,
              },
            };
          })()`);
          await mkdir(evidenceDir, { recursive: true });
          const pngBase64 = await page.screenshotPng();
          await writeFile(
            join(evidenceDir, "phone-row-actions-390x844.png"),
            Buffer.from(pngBase64, "base64"),
          );
          await writeFile(
            join(evidenceDir, "phone-row-actions-390x844.json"),
            JSON.stringify({ ...domMeasurement, controls }, null, 2),
          );
        }
        for (const control of controls) {
          expect(control.opacity).toBe("1");
          expect(control.pointerEvents).toBe("auto");
          expect(control.width).toBeGreaterThanOrEqual(24);
          expect(control.height).toBeGreaterThanOrEqual(24);
          expect(control.hitSelf).toBe(true);
          await page.tap(control.x, control.y);
        }
        const taps = await page.evaluate<TouchClick[]>("window.__clicks");
        expect(taps.map((click) => click.label)).toEqual(
          THREAD_ROW_CONTROL_LABELS,
        );
        for (const click of taps) {
          expect(click.inActions).toBe(true);
          expect(click.link).toBe(false);
        }

        await page.evaluate<void>(
          `document.querySelector(${JSON.stringify(rowAnchorSelector)}).focus();`,
        );
        for (const expectedLabel of THREAD_ROW_CONTROL_LABELS) {
          await page.evaluate<void>("window.__clicks.length = 0");
          let reached = false;
          for (let presses = 0; presses < 8 && !reached; presses++) {
            await page.key("Tab");
            reached = await page.evaluate<boolean>(
              `document.activeElement?.getAttribute("aria-label") === ${JSON.stringify(expectedLabel)}`,
            );
          }
          expect(reached).toBe(true);
          expect(
            await page.evaluate<string>(
              'getComputedStyle(document.activeElement.closest(".bb-sidebar-hover-actions")).opacity',
            ),
          ).toBe("1");
          await page.key("Enter");
          await page.key(" ");
          const keyed = await page.evaluate<TouchClick[]>("window.__clicks");
          expect(keyed.map((click) => click.label)).toEqual([
            expectedLabel,
            expectedLabel,
          ]);
          for (const click of keyed) {
            expect(click.inActions).toBe(true);
            expect(click.link).toBe(false);
          }
        }
      },
    );
  }, 60_000);

  it("keeps Archive and Thread actions visible and hit-testable at rest on an 820px coarse/no-hover tablet (>= md)", async () => {
    const html = await buildTouchPageHtml(
      await renderRealizedPhoneHomeHtml({
        pointerMode: "coarse",
        isCompactViewport: false,
      }),
      360,
    );
    await withChromiumTouchPage(
      {
        chromiumPath: chromiumPath ?? "",
        html,
        blinkSettings: BLINK_POINTER_SETTINGS.coarse,
        windowWidth: 820,
      },
      async (page) => {
        const state = await page.evaluate<{
          hoverNone: boolean;
          hoverHover: boolean;
          actionsWidth: number;
          opacity: string;
          pointerEvents: string;
          controls: {
            label: string | null;
            width: number;
            height: number;
            opacity: string;
            pointerEvents: string;
            hitSelf: boolean;
          }[];
        }>(`(() => {
          const row = document.querySelector('[data-sidebar-thread-id="thr_pallium"]').closest("[data-sidebar-rename-row]");
          const actions = row.querySelector("[data-sidebar-thread-trailing] .bb-sidebar-hover-actions");
          const as = getComputedStyle(actions);
          const ar = actions.getBoundingClientRect();
          const controls = [...actions.querySelectorAll("button")].map((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
              label: el.getAttribute("aria-label"),
              width: r.width,
              height: r.height,
              opacity: cs.opacity,
              pointerEvents: cs.pointerEvents,
              hitSelf: hit !== null && el.contains(hit),
            };
          });
          return {
            hoverNone: matchMedia("(hover: none)").matches,
            hoverHover: matchMedia("(hover: hover)").matches,
            actionsWidth: ar.width,
            opacity: as.opacity,
            pointerEvents: as.pointerEvents,
            controls,
          };
        })()`);
        expect(state.hoverNone).toBe(true);
        expect(state.hoverHover).toBe(false);
        expect(state.opacity).toBe("1");
        expect(state.pointerEvents).toBe("auto");
        expect(state.actionsWidth).toBeGreaterThanOrEqual(56);
        expect(state.controls.map((control) => control.label)).toEqual(
          THREAD_ROW_CONTROL_LABELS,
        );
        for (const control of state.controls) {
          expect(control.opacity).toBe("1");
          expect(control.pointerEvents).toBe("auto");
          expect(control.width).toBeGreaterThanOrEqual(24);
          expect(control.height).toBeGreaterThanOrEqual(24);
          expect(control.hitSelf).toBe(true);
        }
      },
    );
  }, 60_000);

    it("keeps fine-pointer (@media(hover:hover)) hover and focus-visible reveal unchanged while hiding actions at rest", async () => {
    const html = await buildTouchPageHtml(
      await renderRealizedPhoneHomeHtml({
        pointerMode: "fine",
        isCompactViewport: false,
      }),
      360,
    );
    await withChromiumTouchPage(
      {
        chromiumPath: chromiumPath ?? "",
        html,
        blinkSettings: BLINK_POINTER_SETTINGS.fine,
        windowWidth: 1440,
        touchEmulation: false,
      },
      async (page) => {
        const rowAnchorSelector = '[data-sidebar-thread-id="thr_pallium"]';

        const readActionsState = () =>
          page.evaluate<{
            hoverHover: boolean;
            opacity: string;
            pointerEvents: string;
            width: number;
            rowCenter: { x: number; y: number };
            controls: {
              label: string | null;
              width: number;
              height: number;
              hitSelf: boolean;
            }[];
          }>(`(() => {
            const row = document.querySelector(${JSON.stringify(rowAnchorSelector)}).closest("[data-sidebar-rename-row]");
            const rr = row.getBoundingClientRect();
            const el = row.querySelector("[data-sidebar-thread-trailing] .bb-sidebar-hover-actions");
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const controls = [...el.querySelectorAll("button")].map((btn) => {
              const br = btn.getBoundingClientRect();
              const hit =
                br.width > 0 && br.height > 0
                  ? document.elementFromPoint(
                      br.left + br.width / 2,
                      br.top + br.height / 2,
                    )
                  : null;
              return {
                label: btn.getAttribute("aria-label"),
                width: br.width,
                height: br.height,
                hitSelf: hit !== null && btn.contains(hit),
              };
            });
            return {
              hoverHover: matchMedia("(hover: hover)").matches,
              opacity: s.opacity,
              pointerEvents: s.pointerEvents,
              width: r.width,
              rowCenter: { x: rr.left + rr.width / 2, y: rr.top + rr.height / 2 },
              controls,
            };
          })()`);

        const resting = await readActionsState();
        expect(resting.hoverHover).toBe(true);
        expect(resting.opacity).toBe("0");
        expect(resting.pointerEvents).toBe("none");
        expect(resting.width).toBe(0);
        expect(resting.controls.map((c) => c.label)).toEqual(
          THREAD_ROW_CONTROL_LABELS,
        );

        await page.hover(resting.rowCenter.x, resting.rowCenter.y);
        const hovered = await readActionsState();
        expect(hovered.opacity).toBe("1");
        expect(hovered.pointerEvents).toBe("auto");
        expect(hovered.width).toBeGreaterThanOrEqual(56);
        for (const control of hovered.controls) {
          expect(control.width).toBeGreaterThanOrEqual(24);
          expect(control.height).toBeGreaterThanOrEqual(24);
          expect(control.hitSelf).toBe(true);
        }

        await page.hover(10, 820);
        const unhovered = await readActionsState();
        expect(unhovered.opacity).toBe("0");
        expect(unhovered.pointerEvents).toBe("none");

        await page.evaluate<void>(
          `document.querySelector(${JSON.stringify(rowAnchorSelector)}).focus();`,
        );
        await page.key("Tab");
        const focused = await readActionsState();
        expect(focused.opacity).toBe("1");
        expect(focused.pointerEvents).toBe("auto");
        expect(focused.width).toBeGreaterThanOrEqual(56);
      },
    );
  }, 60_000);

  it("lands real touch taps on the section-row + and … controls instead of the row toggle, and keeps keyboard access", async () => {
    const html = await buildTouchPageHtml(await renderPhoneSectionRowHtml());
    await withChromiumTouchPage(
      {
        chromiumPath: chromiumPath ?? "",
        html,
        blinkSettings: BLINK_POINTER_SETTINGS.coarse,
        windowWidth: 390,
      },
      async (page) => {
        await page.evaluate<void>(TOUCH_PAGE_SCRIPT);
        const controls = await page.evaluate<
          { label: string; x: number; y: number }[]
        >(`[...document.querySelectorAll(".bb-sidebar-hover-actions button")].map((el) => {
          const r = el.getBoundingClientRect();
          return { label: el.getAttribute("aria-label") ?? el.textContent, x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })`);
        expect(controls.map((control) => control.label)).toEqual(
          SECTION_CONTROL_LABELS,
        );
        expect(controls[0]?.x).not.toBe(controls[1]?.x);
        for (const control of controls) {
          await page.tap(control.x, control.y);
        }
        const taps = await page.evaluate<TouchClick[]>("window.__clicks");
        expect(taps.map((click) => click.label)).toEqual(
          SECTION_CONTROL_LABELS,
        );
        for (const click of taps) {
          expect(click.inActions).toBe(true);
          expect(click.toggle).toBe(false);
        }

        await page.evaluate<void>(
          'document.querySelector("button[aria-label^=\'Collapse\']").focus();',
        );
        for (const expectedLabel of SECTION_CONTROL_LABELS) {
          await page.evaluate<void>("window.__clicks.length = 0");
          let reached = false;
          for (let presses = 0; presses < 8 && !reached; presses++) {
            await page.key("Tab");
            reached = await page.evaluate<boolean>(
              `document.activeElement?.getAttribute("aria-label") === ${JSON.stringify(expectedLabel)}`,
            );
          }
          expect(reached).toBe(true);
          expect(
            await page.evaluate<string>(
              'getComputedStyle(document.activeElement.closest(".bb-sidebar-hover-actions")).opacity',
            ),
          ).toBe("1");
          await page.key("Enter");
          await page.key(" ");
          const keyed = await page.evaluate<TouchClick[]>("window.__clicks");
          expect(keyed.map((click) => click.label)).toEqual([
            expectedLabel,
            expectedLabel,
          ]);
          for (const click of keyed) {
            expect(click.inActions).toBe(true);
            expect(click.toggle).toBe(false);
          }
        }
      },
    );
  }, 60_000);
});
