// @vitest-environment jsdom

import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPACT_VIEWPORT_QUERY } from "@bb/shared-ui/hooks/use-compact-viewport";
import { AppCommandProvider } from "@/components/commands/AppCommandProvider";
import { makeTerminalSession } from "@/test/fixtures/terminal-sessions";
import { ThreadTerminalView } from "./ThreadTerminalView";

const testState = vi.hoisted(() => ({
  clearAttention: vi.fn(),
  output: vi.fn(),
  screen: vi.fn(),
  toastError: vi.fn(),
  touchEnabled: false,
}));

vi.mock("@/lib/sdk", () => ({
  sdk: {
    terminals: {
      experimental_setDefaultColors: vi.fn().mockResolvedValue(undefined),
      experimental_screen: testState.screen,
      output: testState.output,
      experimental_attention: {
        clear: testState.clearAttention,
      },
    },
  },
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: { error: testState.toastError },
}));

vi.mock("@bb/shared-ui/hooks/use-media-query", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@bb/shared-ui/hooks/use-media-query")
    >();
  return {
    ...actual,
    useMediaQuery: (query: string) =>
      query === "(pointer: coarse)"
        ? testState.touchEnabled
        : actual.useMediaQuery(query),
  };
});

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({
    data: {
      generalSettings: { showKeyboardHints: false },
      keybindings: [],
    },
  }),
}));

vi.mock("@/hooks/usePluginCommandBindings", () => ({
  usePluginCommandBindings: () => ({
    commands: [],
    defaults: [],
    keybindings: [],
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  testState.clearAttention.mockReset();
  testState.output.mockReset();
  testState.screen.mockReset();
  testState.toastError.mockReset();
  testState.touchEnabled = false;
});

function stubViewportLayout({
  viewportWidth,
  containerWidth,
  containerHeight,
  cellWidth,
  fittedCols,
  fittedRows,
  touch,
  getTerminal,
}: {
  viewportWidth: number;
  containerWidth: number;
  containerHeight: number;
  cellWidth: number;
  fittedCols: number;
  fittedRows: number;
  touch: boolean;
  getTerminal: () => Terminal | null;
}) {
  testState.touchEnabled = touch;
  vi.stubGlobal("innerWidth", viewportWidth);
  const baseMatchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    ...baseMatchMedia(query),
    media: query,
    matches:
      query === COMPACT_VIEWPORT_QUERY
        ? viewportWidth <= 767
        : query === "(pointer: coarse)"
          ? touch
          : false,
  }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    measureText: (text: string) => ({ width: text.length * cellWidth }),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(
    containerWidth,
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(
    containerHeight,
  );
  const baseGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const computed = baseGetComputedStyle(element, pseudo);
    if (element instanceof HTMLElement && element.classList.contains("xterm")) {
      return new Proxy(computed, {
        get(target, prop, receiver) {
          if (prop === "paddingLeft") return "8px";
          if (prop === "paddingRight") return "14px";
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    return computed;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.classList.contains("xterm-screen")) {
        const cols = getTerminal()?.cols ?? fittedCols;
        const naturalWidth = cols * cellWidth;
        const surface = this.closest<HTMLElement>(".xterm");
        const transform = surface?.style.transform ?? "";
        const width = transform.includes("100cqw")
          ? Math.min(naturalWidth, containerWidth)
          : naturalWidth;
        return new DOMRect(0, 0, width, containerHeight);
      }
      return new DOMRect(0, 0, containerWidth, containerHeight);
    },
  );
  vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({
    cols: fittedCols,
    rows: fittedRows,
  });
}

describe("ended native terminal transcript rendering", () => {
  it("reveals and reflows an ended native terminal transcript on 1440px desktop when recorded cols exceed DOM fit", async () => {
    let activeTerminal: Terminal | null = null;
    const open = Terminal.prototype.open;
    vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
      this: Terminal,
      element: HTMLElement,
    ) {
      activeTerminal = this;
      open.call(this, element);
    });
    stubViewportLayout({
      viewportWidth: 1440,
      containerWidth: 1140,
      containerHeight: 720,
      cellWidth: 8.5,
      fittedCols: 130,
      fittedRows: 38,
      touch: false,
      getTerminal: () => activeTerminal,
    });
    testState.output.mockResolvedValue({
      chunks: [
        {
          seq: 0,
          dataBase64: btoa("\x1b]7791;bb-grid;135;41\x07delta\r\nepsilon\r\n"),
        },
      ],
      nextSeq: 1,
    });

    const view = render(
      <MemoryRouter>
        <AppCommandProvider>
          <ThreadTerminalView
            autoFocus={false}
            isPanelOpen
            retainNativeOutput
            session={makeTerminalSession({
              status: "exited",
              exitCode: 0,
              cols: 135,
              rows: 41,
            })}
          />
        </AppCommandProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const host = view.container.querySelector<HTMLElement>(
        "[data-terminal-renderer]",
      );
      expect(host?.style.opacity).toBe("");
      expect(host?.dataset.renderGridCols).toBe("130");
      expect(host?.dataset.renderGridRows).toBe("38");
    });

    await act(async () => {
      await new Promise<void>((resolve) => activeTerminal!.write("", resolve));
    });

    const host = view.container.querySelector<HTMLElement>(
      "[data-terminal-renderer]",
    )!;
    const surface = host.querySelector<HTMLElement>(".xterm")!;
    expect(view.container.querySelector(".xterm-rows")?.textContent).toContain(
      "delta",
    );
    expect(view.container.querySelector(".xterm-rows")?.textContent).toContain(
      "epsilon",
    );
    expect(surface.style.transform).toBe("scale(1)");
    expect(host.style.overflowX).toBe("");
    expect(host.style.overflowY).toBe("");
  });

  it("reflows an ended native terminal transcript to 390px phone width and renders no terminal key rows", async () => {
    let activeTerminal: Terminal | null = null;
    const open = Terminal.prototype.open;
    vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
      this: Terminal,
      element: HTMLElement,
    ) {
      activeTerminal = this;
      open.call(this, element);
    });
    stubViewportLayout({
      viewportWidth: 390,
      containerWidth: 390,
      containerHeight: 520,
      cellWidth: 7.8,
      fittedCols: 46,
      fittedRows: 28,
      touch: true,
      getTerminal: () => activeTerminal,
    });
    const longLine = `ALPHA-${"w".repeat(80)}-OMEGA`;
    testState.output.mockResolvedValue({
      chunks: [
        {
          seq: 0,
          dataBase64: btoa(`\x1b]7791;bb-grid;135;41\x07${longLine}\r\n`),
        },
      ],
      nextSeq: 1,
    });

    const view = render(
      <MemoryRouter>
        <AppCommandProvider>
          <ThreadTerminalView
            autoFocus={false}
            isPanelOpen
            retainNativeOutput
            session={makeTerminalSession({
              status: "exited",
              exitCode: 0,
              cols: 135,
              rows: 41,
            })}
          />
        </AppCommandProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const host = view.container.querySelector<HTMLElement>(
        "[data-terminal-renderer]",
      );
      expect(host?.style.opacity).toBe("");
      expect(host?.dataset.renderGridCols).toBe("46");
      expect(host?.dataset.renderGridRows).toBe("28");
    });

    await act(async () => {
      await new Promise<void>((resolve) => activeTerminal!.write("", resolve));
    });

    const host = view.container.querySelector<HTMLElement>(
      "[data-terminal-renderer]",
    )!;
    expect(host.style.overflowX).toBe("");
    expect(host.style.overflowY).toBe("");
    expect(host.style.touchAction).toBe("");
    expect(host.parentElement?.classList.contains("touch-pan-x")).toBe(false);
    expect(host.parentElement?.classList.contains("touch-pan-y")).toBe(true);
    const controls = screen.getByRole("group", {
      name: "Terminal keyboard controls",
    });
    expect(controls.children).toHaveLength(1);
    for (const label of [
      "Interrupt (Control C)",
      "Escape",
      "Tab",
      "Enter",
      "Shift Arrow left",
      "Control for next key",
      "Arrow left",
      "Arrow right",
      "Arrow up",
      "Arrow down",
      "More terminal keys",
    ]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
    for (const label of [
      "Previous prompt",
      "Next prompt",
      "Select terminal text",
    ]) {
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: label }).disabled,
      ).toBe(false);
    }

    const buffer = activeTerminal!.buffer.active;
    const lines = Array.from(
      { length: buffer.length },
      (_, index) => buffer.getLine(index)?.translateToString(true) ?? "",
    );
    expect(lines.every((line) => line.length <= 46)).toBe(true);
    expect(lines.join("")).toContain(longLine);
  });

  it("keeps an ended alternate-screen frame at its PTY width on a 390px phone without the stale spinner", async () => {
    let activeTerminal: Terminal | null = null;
    const open = Terminal.prototype.open;
    vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
      this: Terminal,
      element: HTMLElement,
    ) {
      activeTerminal = this;
      open.call(this, element);
    });
    stubViewportLayout({
      viewportWidth: 390,
      containerWidth: 390,
      containerHeight: 520,
      cellWidth: 7.8,
      fittedCols: 46,
      fittedRows: 28,
      touch: true,
      getTerminal: () => activeTerminal,
    });
    const wide = `FRAME-${"w".repeat(100)}-END`;
    testState.output.mockResolvedValue({
      chunks: [
        {
          seq: 0,
          dataBase64: btoa(
            String.fromCharCode(
              ...new TextEncoder().encode(
                `\x1b]7791;bb-grid;135;41\x07\x1b[?1049h\x1b[2J\x1b[H${wide}\r\n\u2736 Germinating... (1s \u00b7 esc to interrupt)\r\x1b[2K\u273b Germinating... (2s \u00b7 esc to interrupt)\r\n`,
              ),
            ),
          ),
        },
      ],
      nextSeq: 1,
    });

    const view = render(
      <MemoryRouter>
        <AppCommandProvider>
          <ThreadTerminalView
            autoFocus={false}
            isPanelOpen
            retainNativeOutput
            session={makeTerminalSession({
              status: "exited",
              exitCode: 0,
              cols: 135,
              rows: 41,
            })}
          />
        </AppCommandProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const host = view.container.querySelector<HTMLElement>(
        "[data-terminal-renderer]",
      );
      expect(host?.style.opacity).toBe("");
      expect(host?.dataset.renderGridCols).toBe("135");
    });

    await act(async () => {
      await new Promise<void>((resolve) => activeTerminal!.write("", resolve));
    });

    expect(activeTerminal!.cols).toBe(135);
    const buffer = activeTerminal!.buffer.active;
    const lines = Array.from(
      { length: buffer.length },
      (_, index) => buffer.getLine(index)?.translateToString(true) ?? "",
    );
    expect(lines).toContain(wide);
    const text = lines.join("\n");
    expect(text).not.toContain("Germinating");
    expect(text).toContain("Terminal exited with code 0");
  });

  it("keeps read-only controls enabled and renders no typing-key rows on an ended terminal at 390px phone width", async () => {
    let activeTerminal: Terminal | null = null;
    const open = Terminal.prototype.open;
    vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
      this: Terminal,
      element: HTMLElement,
    ) {
      activeTerminal = this;
      open.call(this, element);
    });
    stubViewportLayout({
      viewportWidth: 390,
      containerWidth: 390,
      containerHeight: 520,
      cellWidth: 7.8,
      fittedCols: 46,
      fittedRows: 28,
      touch: true,
      getTerminal: () => activeTerminal,
    });
    testState.output.mockResolvedValue({
      chunks: [{ seq: 0, dataBase64: btoa("done\r\n") }],
      nextSeq: 1,
    });

    const view = render(
      <MemoryRouter>
        <AppCommandProvider>
          <ThreadTerminalView
            autoFocus={false}
            isPanelOpen
            retainNativeOutput
            session={makeTerminalSession({
              status: "exited",
              exitCode: 0,
              cols: 46,
              rows: 28,
            })}
          />
        </AppCommandProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const host = view.container.querySelector<HTMLElement>(
        "[data-terminal-renderer]",
      );
      expect(host?.style.opacity).toBe("");
    });

    const controls = screen.getByRole("group", {
      name: "Terminal keyboard controls",
    });
    expect(controls.children).toHaveLength(1);
    for (const label of [
      "Interrupt (Control C)",
      "Escape",
      "Tab",
      "Enter",
      "Shift Arrow left",
      "Control for next key",
      "Arrow left",
      "Arrow right",
      "Arrow up",
      "Arrow down",
      "More terminal keys",
    ]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
    for (const label of [
      "Previous prompt",
      "Next prompt",
      "Select terminal text",
    ]) {
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: label }).disabled,
      ).toBe(false);
    }
  });

  it.each(["normal", "alternate"] as const)(
    "preserves first and last transcript markers across 135-to-49 phone and desktop reflows when exiting from %s buffer",
    async (exitBuffer) => {
      const readLogicalBufferText = (terminal: Terminal) => {
        const buffer = terminal.buffer.active;
        const lines: string[] = [];
        for (let index = 0; index < buffer.length; index += 1) {
          const line = buffer.getLine(index);
          if (!line) continue;
          const content = line.translateToString(true);
          if (line.isWrapped && lines.length > 0) {
            lines[lines.length - 1] += content;
          } else {
            lines.push(content);
          }
        }
        return lines.join("\n");
      };

      const bodyLines = Array.from(
        { length: 4_500 },
        (_, index) =>
          index === 0
            ? `FIRST-TRANSCRIPT-MARKER-${"a".repeat(108)}`
            : `ROW-${String(index).padStart(4, "0")}-${"b".repeat(123)}`,
      );
      const lastLine = `LAST-TRANSCRIPT-MARKER-${"z".repeat(109)}`;
      const payload =
        exitBuffer === "alternate"
          ? `\x1b]7791;bb-grid;135;41\x07${bodyLines.join("\r\n")}\r\n\x1b[?1049h\x1b[2J\x1b[H${lastLine}\r\n`
          : `\x1b]7791;bb-grid;135;41\x07${bodyLines.join("\r\n")}\r\n${lastLine}\r\n`;
      const dataBase64 = Buffer.from(payload, "utf8").toString("base64");

      const viewports = [
        {
          viewportWidth: 390,
          containerWidth: 390,
          containerHeight: 520,
          cellWidth: 7.4,
          fittedCols: 49,
          fittedRows: 28,
          touch: true,
        },
        {
          viewportWidth: 1440,
          containerWidth: 1140,
          containerHeight: 720,
          cellWidth: 8.5,
          fittedCols: 130,
          fittedRows: 38,
          touch: false,
        },
      ];

      for (const viewport of viewports) {
        let activeTerminal: Terminal | null = null;
        let initialScrollback = 0;
        const open = Terminal.prototype.open;
        vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
          this: Terminal,
          element: HTMLElement,
        ) {
          activeTerminal = this;
          initialScrollback = this.options.scrollback ?? 0;
          open.call(this, element);
        });
        stubViewportLayout({
          ...viewport,
          getTerminal: () => activeTerminal,
        });
        testState.output.mockResolvedValue({
          chunks: [{ seq: 0, dataBase64 }],
          nextSeq: 1,
        });

        const view = render(
          <MemoryRouter>
            <AppCommandProvider>
              <ThreadTerminalView
                autoFocus={false}
                isPanelOpen
                retainNativeOutput
                session={makeTerminalSession({
                  status: "exited",
                  exitCode: 0,
                  cols: 135,
                  rows: 41,
                })}
              />
            </AppCommandProvider>
          </MemoryRouter>,
        );

        await waitFor(() => {
          const host = view.container.querySelector<HTMLElement>(
            "[data-terminal-renderer]",
          );
          expect(host?.style.opacity).toBe("");
          expect(host?.dataset.renderGridCols).toBe(
            exitBuffer === "alternate" ? "135" : String(viewport.fittedCols),
          );
        });

        await act(async () => {
          await new Promise<void>((resolve) =>
            activeTerminal!.write("", resolve),
          );
        });

        const transcript = readLogicalBufferText(activeTerminal!);
        expect(transcript).toContain("FIRST-TRANSCRIPT-MARKER-");
        expect(transcript).toContain("LAST-TRANSCRIPT-MARKER-");

        if (viewport.fittedCols === 49 && exitBuffer === "normal") {
          expect(initialScrollback).toBeGreaterThan(0);
          expect(activeTerminal!.buffer.active.length).toBeGreaterThan(
            initialScrollback,
          );
          expect(activeTerminal!.options.scrollback).toBeGreaterThan(
            initialScrollback,
          );
        }

        view.unmount();
        vi.restoreAllMocks();
      }
    },
  );

  it("keeps the recorded column grid with horizontal scroll when reflow would exceed the scrollback cap", async () => {
    let activeTerminal: Terminal | null = null;
    let initialScrollback = 0;
    const open = Terminal.prototype.open;
    vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
      this: Terminal,
      element: HTMLElement,
    ) {
      activeTerminal = this;
      initialScrollback = this.options.scrollback ?? 0;
      open.call(this, element);
    });
    stubViewportLayout({
      viewportWidth: 390,
      containerWidth: 390,
      containerHeight: 520,
      cellWidth: 7.4,
      fittedCols: 40,
      fittedRows: 28,
      touch: true,
      getTerminal: () => activeTerminal,
    });
    const lines = Array.from({ length: 10_000 }, (_, index) =>
      index === 0
        ? "FIRST-CAP-MARKER"
        : index === 9_999
          ? "LAST-CAP-MARKER"
          : `L${index}`,
    );
    const payload = `\x1b]7791;bb-grid;250;41\x07${lines.join("\r\n")}\r\n`;
    testState.output.mockResolvedValue({
      chunks: [
        { seq: 0, dataBase64: Buffer.from(payload, "utf8").toString("base64") },
      ],
      nextSeq: 1,
    });

    const view = render(
      <MemoryRouter>
        <AppCommandProvider>
          <ThreadTerminalView
            autoFocus={false}
            isPanelOpen
            retainNativeOutput
            session={makeTerminalSession({
              status: "exited",
              exitCode: 0,
              cols: 250,
              rows: 41,
            })}
          />
        </AppCommandProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const host = view.container.querySelector<HTMLElement>(
        "[data-terminal-renderer]",
      );
      expect(host?.style.opacity).toBe("");
      expect(host?.dataset.renderGridCols).toBe("250");
    });

    await act(async () => {
      await new Promise<void>((resolve) => activeTerminal!.write("", resolve));
    });

    const host = view.container.querySelector<HTMLElement>(
      "[data-terminal-renderer]",
    )!;
    expect(host.style.overflowX).toBe("auto");
    expect(host.style.overflowY).toBe("auto");
    expect(host.style.touchAction).toBe("pan-x pan-y");
    expect(host.parentElement?.classList.contains("touch-pan-x")).toBe(true);
    expect(activeTerminal!.options.scrollback).toBe(initialScrollback);

    const buffer = activeTerminal!.buffer.active;
    const text = Array.from(
      { length: buffer.length },
      (_, index) => buffer.getLine(index)?.translateToString(true) ?? "",
    ).join("\n");
    expect(text).toContain("FIRST-CAP-MARKER");
    expect(text).toContain("LAST-CAP-MARKER");
  });
});
