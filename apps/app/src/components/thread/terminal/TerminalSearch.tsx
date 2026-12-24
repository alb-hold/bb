import { createPortal } from "react-dom";
import { useSecondaryPanelActionsTarget } from "@/components/secondary-panel/SecondaryPanelActions";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "@bb/shared-ui/icon";
import { isNonImeKey } from "@bb/shared-ui/lib/ime-keyboard";
import { cn } from "@bb/shared-ui/lib/utils";
import { browserPlatform } from "@/lib/app-keybindings";
import type { Terminal } from "@xterm/xterm";
import type { TerminalSearchAddonInstance } from "./terminal-search-addon";
import { cssColorToHex } from "./terminal-search-color";
import { getTerminalSearchShortcut } from "./terminal-search-shortcuts";
import {
  createTerminalSearchController,
  type TerminalSearchState,
} from "./terminal-search-controller";

const initialState: TerminalSearchState = {
  query: "",
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  resultIndex: 0,
  resultCount: 0,
  error: null,
};

function readSearchDecorations() {
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  document.body.appendChild(probe);
  const read = (name: string) => {
    probe.style.backgroundColor = `var(${name})`;
    return cssColorToHex(getComputedStyle(probe).backgroundColor);
  };
  const decorations = {
    matchBackground: read("--sidebar-search-match"),
    matchBorder: read("--sidebar-search-match-border"),
    matchOverviewRuler: read("--sidebar-search-match-border"),
    activeMatchBackground: read("--sidebar-search-match-border"),
    activeMatchBorder: read("--sidebar-search-match-border"),
    activeMatchColorOverviewRuler: read("--sidebar-search-match-border"),
  };
  probe.remove();
  return decorations;
}

export function TerminalSearch({
  addon,
  terminalRef,
  hasTerminal,
  terminal,
  touch = false,
  hideTrigger = false,
  terminalId,
  open,
  focusRequest = 0,
  onOpenChange,
}: {
  addon: TerminalSearchAddonInstance | null;
  terminalRef?: RefObject<Terminal | null>;
  hasTerminal?: boolean;
  terminal?: Terminal | null;
  touch?: boolean;
  hideTrigger?: boolean;
  terminalId?: string;
  open: boolean;
  focusRequest?: number | null;
  onOpenChange: (open: boolean) => void;
}) {
  const getActiveTerminal = useCallback(
    () => terminalRef?.current ?? terminal ?? null,
    [terminal, terminalRef],
  );
  const terminalAvailable =
    hasTerminal ?? (terminalRef !== undefined || terminal != null);
  const panelActions = useSecondaryPanelActionsTarget();
  const actionsTarget = panelActions?.target;
  const showTrigger =
    panelActions === null ||
    (actionsTarget != null && panelActions.activeTerminalId === terminalId);
  const [state, setState] = useState(initialState);
  const setOpen = useCallback(
    (nextOpen: boolean) => onOpenChange(nextOpen),
    [onOpenChange],
  );
  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchRootRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<ReturnType<
    typeof createTerminalSearchController
  > | null>(null);

  const close = useCallback(() => {
    controllerRef.current?.close();
    controllerRef.current = null;
    setOpen(false);
    setState(initialState);
  }, [setOpen]);

  useEffect(() => {
    const currentTerminal = getActiveTerminal();
    if (!currentTerminal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const activeElement = document.activeElement;
      const focusWithinSearch =
        searchRootRef.current?.contains(activeElement) ?? false;
      const focusWithinTerminal = currentTerminal.textarea === activeElement;
      const shortcut = getTerminalSearchShortcut(
        event,
        browserPlatform(),
        open && (focusWithinSearch || focusWithinTerminal),
      );
      if (
        shortcut === "open" &&
        addon &&
        currentTerminal.textarea === document.activeElement
      ) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(true);
      } else if (shortcut === "next" || shortcut === "previous") {
        event.preventDefault();
        event.stopPropagation();
        if (shortcut === "previous") controllerRef.current?.previous();
        else controllerRef.current?.next();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [addon, close, terminalAvailable, open, setOpen, getActiveTerminal]);

  useEffect(() => {
    const currentTerminal = getActiveTerminal();
    if (focusRequest === null) {
      inputRef.current?.blur();
      return;
    }
    if (!open || !addon || !currentTerminal) return;
    const controller = createTerminalSearchController(
      addon,
      setState,
      () => currentTerminal.focus(),
      readSearchDecorations(),
    );
    controllerRef.current = controller;
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => {
      controller.close(false);
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [addon, focusRequest, terminalAvailable, open, getActiveTerminal]);

  const toggleOption = (option: "caseSensitive" | "wholeWord" | "regex") => {
    const value = !state[option];
    setState((current) => ({ ...current, [option]: value }));
    controllerRef.current?.setOption(option, value);
  };

  const trigger = (
    <button
      type="button"
      aria-label="Search terminal output"
      disabled={!addon || !terminalAvailable}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => setOpen(true)}
      className={cn(
        "pointer-events-auto inline-flex size-7 items-center justify-center rounded-md bg-transparent text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
        touch && "hidden",
        actionsTarget &&
          "pointer-events-auto size-7 border-0 bg-transparent opacity-100 shadow-none",
      )}
    >
      <Icon name="Search" className="size-4" />
    </button>
  );

  return (
    <div className={cn("z-20 flex justify-end", open ? "pointer-events-none absolute inset-x-2 top-2" : "shrink-0 empty:hidden")}>
      {!open && !hideTrigger && showTrigger ? (
        actionsTarget ? (
          createPortal(trigger, actionsTarget)
        ) : (
          trigger
        )
      ) : open ? (
        <div
          role="search"
          aria-label="Search terminal output"
          ref={searchRootRef}
          onKeyDown={(event) => {
            if (isNonImeKey(event, "Escape")) {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
          className="pointer-events-auto w-full max-w-xl rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              ref={inputRef}
              type="search"
              value={state.query}
              onChange={(event) => {
                const query = event.currentTarget.value;
                setState((current) => ({ ...current, query }));
                controllerRef.current?.setQuery(query);
              }}
              onKeyDown={(event) => {
                if (isNonImeKey(event, "Enter")) {
                  event.preventDefault();
                  if (event.shiftKey) controllerRef.current?.previous();
                  else controllerRef.current?.next();
                }
              }}
              placeholder="Find in terminal"
              aria-label="Find in terminal"
              aria-invalid={state.error !== null}
              className="h-11 min-w-24 flex-1 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <output
              aria-live="polite"
              className="min-w-12 text-center text-xs text-muted-foreground"
            >
              {state.resultCount === 0
                ? "0 / 0"
                : `${state.resultIndex} / ${state.resultCount}`}
            </output>
            <button
              type="button"
              aria-label="Previous match"
              onClick={() => controllerRef.current?.previous()}
              className="inline-flex size-11 items-center justify-center rounded-md hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="ChevronUp" className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Next match"
              onClick={() => controllerRef.current?.next()}
              className="inline-flex size-11 items-center justify-center rounded-md hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="ChevronDown" className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Close search"
              onClick={close}
              className="inline-flex size-11 items-center justify-center rounded-md hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="X" className="size-4" />
            </button>
          </div>
          <div className="mt-1 flex flex-wrap gap-1">
            {(
              [
                ["caseSensitive", "Match case"],
                ["wholeWord", "Whole word"],
                ["regex", "Regex"],
              ] as const
            ).map(([option, label]) => (
              <button
                key={option}
                type="button"
                aria-pressed={state[option]}
                onClick={() => toggleOption(option)}
                className={cn(
                  "rounded px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover",
                  state[option] && "bg-state-active text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {state.error ? (
            <p role="alert" className="mt-1 text-xs text-destructive">
              {state.error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export { readSearchDecorations };
