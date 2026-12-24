import * as React from "react";
import { observeSharedResize } from "@/lib/shared-resize-observer";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { stickyOffsetCss, useStickyOffset } from "./stickyOffset.js";

export const SIDEBAR_CONTENT_SELECTOR = '[data-sidebar="content"]';

const SIDEBAR_GROUP_LABEL_BASE_CLASS =
  "duration-200 flex shrink-0 items-center rounded-md px-1 text-xs font-medium text-sidebar-foreground/75 outline-none ring-sidebar-ring transition-[margin,opa] ease-linear focus-visible:ring-2 [&>[data-icon-root]]:size-4 [&>[data-icon-root]]:shrink-0";

export type SidebarScrollArea =
  | { kind: "sidebar"; element: HTMLElement }
  | { kind: "overflow" };

const OVERFLOW_SCROLL_AREA: SidebarScrollArea = { kind: "overflow" };

const SidebarScrollAreaContext = React.createContext<
  SidebarScrollArea | undefined
>(undefined);

export const SidebarContentElementContext =
  React.createContext<React.RefObject<HTMLElement | null> | null>(null);

export function useSidebarContentElement(
  anchorRef: React.RefObject<HTMLElement | null>,
): HTMLElement | null {
  const [element, setElement] = React.useState<HTMLElement | null>(null);
  React.useLayoutEffect(() => {
    const next =
      anchorRef.current?.closest<HTMLElement>(SIDEBAR_CONTENT_SELECTOR) ?? null;
    setElement((current) => (current === next ? current : next));
  }, [anchorRef]);
  return element;
}

export function useSidebarContentElementRef(): React.RefObject<HTMLElement | null> | null {
  return React.useContext(SidebarContentElementContext);
}

function useSidebarMoreBelowCue(
  element: HTMLElement | null,
  anchorRef: React.RefObject<HTMLDivElement | null>,
) {
  React.useLayoutEffect(() => {
    if (!element) return;
    const update = () =>
      element.toggleAttribute(
        "data-more-below",
        element.scrollTop + element.clientHeight < element.scrollHeight - 1,
      );
    update();
    element.addEventListener("scroll", update, { passive: true });
    const anchor = anchorRef.current;
    const targets = anchor ? [element, ...anchor.children] : [element];
    const unobserve = observeSharedResize(targets, {
      read: () => undefined,
      write: update,
    });
    return () => {
      element.removeEventListener("scroll", update);
      unobserve();
      element.removeAttribute("data-more-below");
    };
  }, [element, anchorRef]);
}

export function useSidebarScrollArea(): SidebarScrollArea {
  const scrollArea = React.useContext(SidebarScrollAreaContext);
  const legacyRef = React.useContext(SidebarContentElementContext);
  if (scrollArea !== undefined) {
    return scrollArea;
  }
  const legacyElement = legacyRef?.current ?? null;
  return legacyElement
    ? { kind: "sidebar", element: legacyElement }
    : OVERFLOW_SCROLL_AREA;
}

export function SidebarScrollAreaProvider({
  scrollElement,
  children,
}: {
  scrollElement: HTMLElement;
  children: React.ReactNode;
}) {
  const anchorRef = React.useRef<HTMLDivElement>(null);
  useSidebarMoreBelowCue(scrollElement, anchorRef);
  const area = React.useMemo<SidebarScrollArea>(
    () => ({ kind: "sidebar", element: scrollElement }),
    [scrollElement],
  );
  return (
    <SidebarScrollAreaContext.Provider value={area}>
      <div ref={anchorRef} className="contents">
        {children}
      </div>
    </SidebarScrollAreaContext.Provider>
  );
}

export function SidebarContentElementProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const anchorRef = React.useRef<HTMLDivElement>(null);
  const element = useSidebarContentElement(anchorRef);
  const contentRef = React.useMemo(() => ({ current: element }), [element]);
  useSidebarMoreBelowCue(element, anchorRef);
  const area = React.useMemo<SidebarScrollArea | undefined>(
    () => (element ? { kind: "sidebar", element } : undefined),
    [element],
  );
  return (
    <SidebarContentElementContext.Provider value={contentRef}>
      <SidebarScrollAreaContext.Provider value={area}>
        <div ref={anchorRef} className="contents">
          {children}
        </div>
      </SidebarScrollAreaContext.Provider>
    </SidebarContentElementContext.Provider>
  );
}

export function SidebarOverflowScrollArea({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <SidebarScrollAreaContext.Provider value={OVERFLOW_SCROLL_AREA}>
      {children}
    </SidebarScrollAreaContext.Provider>
  );
}

type SidebarStickyTierKind = "label" | "project" | "parent";

type SidebarStickyStackProps = React.ComponentProps<"div">;

interface SidebarStickyTierProps extends React.ComponentProps<"div"> {
  tier: SidebarStickyTierKind;
  level?: number;
}

type SidebarStickyParentLevelStyle = React.CSSProperties & {
  "--bb-sidebar-sticky-parent-level": number;
  "--bb-sidebar-sticky-parent-offset": string;
};

export const SidebarStickyStack = React.forwardRef<
  HTMLDivElement,
  SidebarStickyStackProps
>(({ className, ...props }, ref) => {
  return (
    <div
      ref={ref}
      data-sidebar="group"
      data-sidebar-sticky-stack=""
      className={cn("relative flex w-full min-w-0 flex-col", className)}
      {...props}
    />
  );
});
SidebarStickyStack.displayName = "SidebarStickyStack";

export const SidebarStickyTier = React.forwardRef<
  HTMLDivElement,
  SidebarStickyTierProps
>(({ children, className, tier, level, style, ...props }, ref) => {
  const stickyOffset = useStickyOffset();
  const tierStyle =
    tier === "parent" && level !== undefined
      ? ({
          ...style,
          "--bb-sidebar-sticky-parent-level": level,
          "--bb-sidebar-sticky-parent-offset": stickyOffsetCss(stickyOffset),
        } satisfies SidebarStickyParentLevelStyle)
      : style;
  return (
    <div
      ref={ref}
      {...props}
      style={tierStyle}
      data-sidebar={tier === "label" ? "group-label" : undefined}
      data-sidebar-sticky-tier={tier}
      className={cn(
        tier === "label" && SIDEBAR_GROUP_LABEL_BASE_CLASS,
        "bg-sidebar",
        className,
      )}
    >
      {children}
    </div>
  );
});
SidebarStickyTier.displayName = "SidebarStickyTier";

type SidebarStickyGroupProps = React.ComponentProps<"div">;

export const SidebarStickyGroup = React.forwardRef<
  HTMLDivElement,
  SidebarStickyGroupProps
>(({ className, ...props }, ref) => {
  return (
    <div
      ref={ref}
      data-sidebar-sticky-group=""
      className={cn(className)}
      {...props}
    />
  );
});
SidebarStickyGroup.displayName = "SidebarStickyGroup";

export const SidebarGroupContent = React.forwardRef<
  HTMLDivElement,
  React.ComponentProps<"div">
>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    data-sidebar="group-content"
    className={cn("w-full text-sm", className)}
    {...props}
  />
));
SidebarGroupContent.displayName = "SidebarGroupContent";

type SkeletonWidthStyle = React.CSSProperties & { "--skeleton-width": string };

export const SidebarMenuSkeleton = React.forwardRef<
  HTMLDivElement,
  React.ComponentProps<"div">
>(({ className, ...props }, ref) => {
  const skeletonId = React.useId();

  const width = React.useMemo(() => {
    let hash = 0;
    for (let index = 0; index < skeletonId.length; index += 1) {
      hash = (hash + skeletonId.charCodeAt(index) * (index + 1)) % 40;
    }
    return `${hash + 50}%`;
  }, [skeletonId]);
  const skeletonStyle: SkeletonWidthStyle = { "--skeleton-width": width };

  return (
    <div
      ref={ref}
      data-sidebar="menu-skeleton"
      className={cn("rounded-md h-8 flex gap-2 px-2 items-center", className)}
      {...props}
    >
      <Skeleton
        className="h-4 flex-1 max-w-[--skeleton-width]"
        data-sidebar="menu-skeleton-text"
        style={skeletonStyle}
      />
    </div>
  );
});
SidebarMenuSkeleton.displayName = "SidebarMenuSkeleton";
