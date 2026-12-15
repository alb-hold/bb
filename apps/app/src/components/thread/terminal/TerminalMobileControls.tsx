import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { observeSharedResize } from "@bb/shared-ui/lib/shared-resize-observer";
import { Icon } from "@bb/shared-ui/icon";
import { cn } from "@bb/shared-ui/lib/utils";
import { getNativeShell } from "@/lib/native-shell/native-shell";
import type { TerminalNavigationKey } from "./terminal-mobile-input";

interface TerminalMobileControlsProps {
  className?: string;
  controlActive: boolean;
  disabled: boolean;
  readOnlyDisabled?: boolean;
  typingKeys?: boolean;
  onArrow: (key: TerminalNavigationKey) => void;
  onControlChange: (active: boolean) => void;
  onInput: (data: string) => void;
  onKeyboardToggle: () => void;
  onPaste: () => void;
  onPreviousPrompt?: () => void;
  onNextPrompt?: () => void;
  onSearch: () => void;
  searchAvailable?: boolean;
  onSelectText: () => void;
}

function Key({
  label,
  children,
  onPress,
  active = false,
  toggle = false,
  disabled,
  className,
}: {
  label: string;
  children: ReactNode;
  onPress: () => void;
  active?: boolean;
  toggle?: boolean;
  disabled: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={toggle ? active : undefined}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        const shell = getNativeShell();
        if (shell?.has("haptic"))
          shell.post({ type: "haptic", kind: "selection" });
        onPress();
      }}
      className={cn(
        "flex h-11 touch-manipulation items-center justify-center gap-1 rounded-full bg-[image:var(--pill-surface)] font-mono font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground active:bg-none active:bg-state-active active:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40",
        "w-max min-w-11 flex-none shrink-0 whitespace-nowrap px-1 text-xs",
        active && "bg-none bg-state-active text-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function TerminalMobileControls({
  className,
  controlActive,
  disabled,
  readOnlyDisabled = disabled,
  typingKeys = true,
  onArrow,
  onControlChange,
  onInput,
  onKeyboardToggle,
  onPaste,
  onPreviousPrompt,
  onNextPrompt,
  onSearch,
  searchAvailable = true,
  onSelectText,
}: TerminalMobileControlsProps) {
  const [expanded, setExpanded] = useState(false);
  const [secondaryKeysInline, setSecondaryKeysInline] = useState(false);
  const [primaryKeyCount, setPrimaryKeyCount] = useState(0);
  const controlsRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const updateOverflow = useCallback(() => {
    const width = controlsRef.current?.clientWidth ?? 0;
    let remaining = width - 16 - 80 - 48;
    let count = 0;
    for (const keyWidth of [44, 44, 44, 56, 44, 44]) {
      remaining -= keyWidth + 4;
      if (remaining < 0) break;
      count++;
    }
    setPrimaryKeyCount(count);
    setSecondaryKeysInline(width >= (searchAvailable ? 636 : 588));
  }, [searchAvailable]);
  useLayoutEffect(() => {
    if (!typingKeys) return;
    updateOverflow();
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const controls = controlsRef.current;
    return observeSharedResize(controls ? [scroller, controls] : [scroller], {
      read: () => undefined,
      write: updateOverflow,
    });
  }, [typingKeys, updateOverflow]);
  const keyProps = { disabled };
  const readOnlyKeyProps = { disabled: readOnlyDisabled };
  const readOnlyExited = disabled && !readOnlyDisabled;
  const secondaryKeys = (
    <>
      {searchAvailable ? (
        <Key
          {...readOnlyKeyProps}
          label="Search terminal output"
          onPress={onSearch}
        >
          <Icon name="Search" className="size-4" />
        </Key>
      ) : null}
      <Key
        {...keyProps}
        label="Control for next key"
        toggle
        active={controlActive}
        onPress={() => onControlChange(!controlActive)}
      >
        Ctrl
      </Key>
      <div className="flex flex-none gap-1">
        <Key {...keyProps} label="Arrow left" onPress={() => onArrow("left")}>
          <Icon name="ArrowLeft" className="size-4" />
        </Key>
        <Key {...keyProps} label="Arrow right" onPress={() => onArrow("right")}>
          <Icon name="ArrowRight" className="size-4" />
        </Key>
      </div>
    </>
  );
  const primaryKeys = [
    <Key
      key="interrupt"
      {...keyProps}
      label="Interrupt (Control C)"
      className="w-11"
      onPress={() => onInput("\x03")}
    >
      ^C
    </Key>,
    <Key
      key="escape"
      {...keyProps}
      label="Escape"
      className="w-11"
      onPress={() => onInput("\x1b")}
    >
      Esc
    </Key>,
    <Key
      key="tab"
      {...keyProps}
      label="Tab"
      className="w-11"
      onPress={() => onInput("\t")}
    >
      Tab
    </Key>,
    <Key
      key="enter"
      {...keyProps}
      label="Enter"
      className="w-14"
      onPress={() => onInput("\r")}
    >
      Enter
    </Key>,
    <Key
      key="up"
      {...keyProps}
      label="Arrow up"
      className="w-11"
      onPress={() => onArrow("up")}
    >
      <Icon name="ArrowUp" className="size-4" />
    </Key>,
    <Key
      key="down"
      {...keyProps}
      label="Arrow down"
      className="w-11"
      onPress={() => onArrow("down")}
    >
      <Icon name="ArrowDown" className="size-4" />
    </Key>,
  ];
  const shiftLeftKey = (
    <Key
      {...keyProps}
      label="Shift Arrow left"
      className="w-11"
      onPress={() => onInput("\x1b[1;2D")}
    >
      ⇧←
    </Key>
  );
  const moreKey = (
    <Key
      {...keyProps}
      label="More terminal keys"
      toggle
      active={expanded}
      className="w-20"
      onPress={() => setExpanded(!expanded)}
    >
      <Icon name="MoreHorizontal" className="size-4 shrink-0" />
      Keys
      <Icon
        name={expanded ? "ChevronUp" : "ChevronDown"}
        className="size-3 shrink-0"
      />
    </Key>
  );
  if (!typingKeys) {
    return (
      <div
        role="group"
        aria-label="Terminal keyboard controls"
        data-terminal-mobile-controls=""
        ref={controlsRef}
        className={cn(
          "shrink-0 border-t border-border/50 bg-sidebar px-2 pt-0 pb-1",
          className,
        )}
      >
        <div className="flex flex-wrap gap-1 pt-1.5">
          {searchAvailable ? (
            <Key
              {...readOnlyKeyProps}
              label="Search terminal output"
              onPress={onSearch}
            >
              <Icon name="Search" className="size-4" />
            </Key>
          ) : null}
          {onPreviousPrompt ? (
            <Key
              {...readOnlyKeyProps}
              label="Previous prompt"
              onPress={onPreviousPrompt}
            >
              ↑ Prompt
            </Key>
          ) : null}
          {onNextPrompt ? (
            <Key
              {...readOnlyKeyProps}
              label="Next prompt"
              onPress={onNextPrompt}
            >
              ↓ Prompt
            </Key>
          ) : null}
          <Key
            {...readOnlyKeyProps}
            label="Select terminal text"
            onPress={onSelectText}
          >
            Select
          </Key>
        </div>
      </div>
    );
  }
  return (
    <div
      role="group"
      aria-label="Terminal keyboard controls"
      data-terminal-mobile-controls=""
      ref={controlsRef}
      className={cn(
        "shrink-0 border-t border-border/50 bg-sidebar px-2 pt-0 pb-1",
        className,
      )}
    >
      {readOnlyExited && !secondaryKeysInline ? (
        <div className="mb-1 flex flex-wrap gap-1">{secondaryKeys}</div>
      ) : null}
      {expanded ? (
        <div className="mb-1 flex flex-wrap gap-1">
          {primaryKeys.slice(primaryKeyCount)}
          {!secondaryKeysInline && !readOnlyExited ? secondaryKeys : null}
          {onPreviousPrompt ? (
            <Key
              {...readOnlyKeyProps}
              label="Previous prompt"
              onPress={onPreviousPrompt}
            >
              ↑ Prompt
            </Key>
          ) : null}
          {onNextPrompt ? (
            <Key
              {...readOnlyKeyProps}
              label="Next prompt"
              onPress={onNextPrompt}
            >
              ↓ Prompt
            </Key>
          ) : null}
          <Key
            {...keyProps}
            label="Shift Tab"
            onPress={() => onInput("\x1b[Z")}
          >
            ⇧Tab
          </Key>
          <Key
            {...keyProps}
            label="Function key F2"
            onPress={() => onInput("\x1bOQ")}
          >
            F2
          </Key>
          <Key
            {...keyProps}
            label="End of input (Control D)"
            onPress={() => onInput("\x04")}
          >
            ^D
          </Key>
          <Key {...keyProps} label="Page up" onPress={() => onInput("\x1b[5~")}>
            PgUp
          </Key>
          <Key
            {...keyProps}
            label="Page down"
            onPress={() => onInput("\x1b[6~")}
          >
            PgDn
          </Key>
        </div>
      ) : readOnlyExited && (onPreviousPrompt || onNextPrompt) ? (
        <div className="mb-1 flex flex-wrap gap-1">
          {onPreviousPrompt ? (
            <Key
              {...readOnlyKeyProps}
              label="Previous prompt"
              onPress={onPreviousPrompt}
            >
              ↑ Prompt
            </Key>
          ) : null}
          {onNextPrompt ? (
            <Key
              {...readOnlyKeyProps}
              label="Next prompt"
              onPress={onNextPrompt}
            >
              ↓ Prompt
            </Key>
          ) : null}
        </div>
      ) : null}
      {expanded ? (
        <div className="mb-1 flex flex-wrap gap-1">
          <Key {...keyProps} label="Home" onPress={() => onInput("\x1b[H")}>
            Home
          </Key>
          <Key {...keyProps} label="End" onPress={() => onInput("\x1b[F")}>
            End
          </Key>
          <Key {...keyProps} label="Paste" onPress={onPaste}>
            Paste
          </Key>
          <Key
            {...readOnlyKeyProps}
            label="Select terminal text"
            onPress={onSelectText}
          >
            Select
          </Key>
          <Key
            {...keyProps}
            label="Show or hide keyboard"
            onPress={onKeyboardToggle}
          >
            <Icon name="Keyboard" className="size-4" />
          </Key>
        </div>
      ) : readOnlyExited ? (
        <div className="mb-1 flex gap-1">
          <Key
            {...readOnlyKeyProps}
            label="Select terminal text"
            onPress={onSelectText}
          >
            Select
          </Key>
        </div>
      ) : null}
      <div
        ref={scrollerRef}
        data-terminal-key-scroller=""
        className="flex min-w-0 flex-nowrap gap-1 pt-1.5"
      >
        {primaryKeys.slice(0, Math.min(primaryKeyCount, 4))}
        {shiftLeftKey}
        {primaryKeys.slice(4, primaryKeyCount)}
        {secondaryKeysInline ? secondaryKeys : null}
        {moreKey}
      </div>
    </div>
  );
}
