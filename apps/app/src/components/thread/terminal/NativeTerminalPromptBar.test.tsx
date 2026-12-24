// @vitest-environment jsdom

import { CompactViewportOverrideProvider } from "@bb/shared-ui/hooks/use-compact-viewport";

import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  WritingAssistanceView,
  WritingCorrectionResponse,
  WritingEdit,
} from "@bb/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializePromptDraftStorage } from "@bb/client-core";
import { writingAssistanceQueryKey } from "@/hooks/queries/query-keys";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { NativeTerminalPromptBar } from "./NativeTerminalPromptBar";

const send = vi.hoisted(() => vi.fn());
const upload = vi.hoisted(() => vi.fn());
const correct = vi.hoisted(() => vi.fn());
const writingView = vi.hoisted(() => vi.fn());
const dictationHook = vi.hoisted(() => ({
  options: null as null | {
    onText(text: string): void;
    onFinished?(): void;
  },
  phase: "idle" as "idle" | "recording" | "finalizing",
  start: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("@/lib/sdk", async () => ({
  BbHttpError: (await import("@bb/sdk/browser")).BbHttpError,
  sdk: {
    threads: { send },
    projects: { attachments: { upload } },
    writingAssistance: {
      view: writingView,
      correct,
      transcribeDictationSegment: vi.fn(),
    },
  },
}));

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({ data: { voiceTranscriptionEnabled: true } }),
}));

vi.mock("@/hooks/useSegmentedDictation", () => ({
  useSegmentedDictation: (options: typeof dictationHook.options) => {
    dictationHook.options = options;
    return {
      phase: dictationHook.phase,
      pending: 0,
      failure: null,
      speaking: false,
      startedAt: null,
      stream: null,
      start: dictationHook.start,
      stop: dictationHook.stop,
      cancel: dictationHook.cancel,
      retry: vi.fn(),
      discardFailed: vi.fn(),
    };
  },
}));

function view(
  overrides: Partial<WritingAssistanceView["settings"]> = {},
): WritingAssistanceView {
  return {
    settings: {
      mode: "prompt",
      typingCorrection: "automatic",
      dictationFormatting: true,
      vocabulary: [],
      dailyCorrectionLimit: 300,
      dailyDictationMinutes: 120,
      ...overrides,
    },
    usage: {
      day: "2026-10-16",
      corrections: 0,
      formattings: 0,
      dictationSegments: 0,
      audioSeconds: 0,
      inputChars: 0,
      outputChars: 0,
      estimatedCostMicros: 0,
    },
    correctionAvailable: true,
  };
}

vi.mock("@/lib/attachment-local-previews", () => ({
  registerLocalAttachmentPreview: vi.fn(),
}));

function renderBar(
  executionLabel = "Native CLI · GPT-5 · Full access",
  modelLabel: string | undefined = "GPT-5",
  providerLabel = "Native CLI",
  compact = false,
) {
  const { wrapper: Wrapper, queryClient } = createQueryClientTestHarness();
  render(
    <Wrapper>
      <CompactViewportOverrideProvider isCompactViewport={compact}>
        <NativeTerminalPromptBar
          projectId="proj-n"
          providerLabel={providerLabel}
          executionLabel={executionLabel}
          modelLabel={modelLabel}
          threadId="thr-n"
        />
      </CompactViewportOverrideProvider>
    </Wrapper>,
  );
  return {
    queryClient,
    input: screen.getByLabelText(
      `Send to ${providerLabel} terminal`,
    ) as HTMLTextAreaElement,
    sendButton: screen.getByRole("button", {
      name: `Send to ${providerLabel}`,
    }),
  };
}

beforeEach(() => {
  writingView.mockReset();
  writingView.mockResolvedValue(view({ typingCorrection: "off" }));
  correct.mockReset();
  dictationHook.options = null;
  dictationHook.phase = "idle";
  dictationHook.start.mockReset();
  dictationHook.stop.mockReset();
  dictationHook.cancel.mockReset();
  send.mockReset();
  send.mockResolvedValue({});
  upload.mockReset();
  upload.mockImplementation(({ clientFile }: { clientFile: File }) =>
    Promise.resolve({
      type: clientFile.type.startsWith("image/") ? "localImage" : "localFile",
      sourceProjectId: "proj-n",
      path: `stored-${clientFile.name}`,
      name: clientFile.name,
      mimeType: clientFile.type,
      sizeBytes: clientFile.size,
    }),
  );
});

function pasteFiles(target: HTMLElement, files: File[]) {
  fireEvent.paste(target, { clipboardData: { files, getData: () => "" } });
}

afterEach(cleanup);

describe("NativeTerminalPromptBar", () => {
  it("uses the shared chat width, compact input typography and attachment action", () => {
    const { input, sendButton } = renderBar();
    const form = input.closest("form")!;
    expect(form.className).toContain("max-w-[var(--bb-content-measure,760px)]");
    expect(form.className).toContain("mx-auto");
    expect(input.classList.contains("text-base")).toBe(true);
    expect(input.classList.contains("md:text-sm")).toBe(true);
    expect(input.classList.contains("placeholder:text-sm")).toBe(false);
    expect(input.classList.contains("min-h-7")).toBe(true);
    expect(form.classList.contains("pt-1")).toBe(true);
    const shell = form.querySelector("[data-native-composer]")!;
    expect(shell.classList.contains("rounded-xl")).toBe(true);
    expect(shell.classList.contains("border-border")).toBe(true);
    expect(shell.className).not.toContain(
      "md:data-[native-composer-inline]:max-w-md",
    );
    expect(form.className).not.toContain(
      "md:has-[[data-native-composer-inline]]:mx-0",
    );
    expect(
      form
        .querySelector("[data-native-composer-actions]")
        ?.classList.contains("flex"),
    ).toBe(true);
    expect(sendButton.classList.contains("pointer-coarse:size-11")).toBe(true);
    expect(
      screen.getByRole("button", { name: "Attach image" }).querySelector("svg"),
    ).not.toBeNull();
    expect(sendButton.parentElement?.lastElementChild).toBe(sendButton);
    expect(screen.getByLabelText("Terminal execution")).toBeTruthy();
  });

  it("labels the terminal destination and keeps execution details read-only", () => {
    const { input } = renderBar();
    expect(input.placeholder).toBe("Send to Native CLI prompt above…");
    expect(
      screen.getByText("Native CLI · GPT-5 · Full access").className,
    ).toContain("truncate");
  });
  it.each([360, 390, 600])(
    "collapses only an empty unfocused touch composer at %i px",
    (width) => {
      const scrollHeight = vi
        .spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get")
        .mockReturnValue(width === 360 ? 48 : 24);
      const { input } = renderBar();
      const shell = input.closest("[data-native-composer]")!;
      const execution = screen.getByLabelText("Terminal execution");
      const model = screen.getByLabelText("Terminal model");
      try {
        act(() => input.focus());
        expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
        expect(screen.getByLabelText("Terminal execution")).toBe(execution);
        expect(screen.getByLabelText("Terminal model")).toBe(model);
        act(() => screen.getByRole("button", { name: "Attach image" }).focus());
        expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
        act(() => (document.activeElement as HTMLElement).blur());
        expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
        expect(input.placeholder).toContain("prompt above…");
        expect(shell.className).toContain("data-[native-composer-inline]:grid");
        expect(shell.className).toContain(
          "data-[native-composer-inline]:grid-cols-[minmax(0,1fr)_auto]",
        );
        expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
        expect(execution.hasAttribute("data-native-composer-execution")).toBe(
          true,
        );
        expect(model.hasAttribute("data-native-composer-model")).toBe(true);
        for (const detail of [execution, model]) {
          expect(detail.className).toContain(
            "max-md:pointer-coarse:group-data-[native-composer-inline]:hidden",
          );
        }
        fireEvent.change(input, { target: { value: "first\nsecond" } });
        expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
        fireEvent.change(input, { target: { value: "" } });
        expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
        for (const button of shell.querySelectorAll("button")) {
          expect(button.className).toContain("max-md:pointer-coarse:min-w-11");
          expect(button.className).toContain("max-md:pointer-coarse:min-h-11");
        }
      } finally {
        scrollHeight.mockRestore();
      }
    },
  );

  it.each(["Codex", "Claude Code"])(
    "uses provider metadata in the %s placeholder",
    (providerLabel) => {
      const { input } = renderBar("", "", providerLabel);
      expect(input.placeholder).toBe(`Send to ${providerLabel} prompt above…`);
    },
  );
  it.each(["Native CLI", " Native CLI ", ""])(
    "omits redundant execution text %j",
    (label) => {
      renderBar(label);
      expect(screen.queryByLabelText("Terminal execution")).toBeNull();
      expect(screen.getByLabelText("Send to Native CLI terminal")).toBeTruthy();
    },
  );

  it("sends the trimmed message on Enter and clears the field", async () => {
    const { input } = renderBar();
    fireEvent.change(input, { target: { value: "  fix the build  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(input.value).toBe(""));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      threadId: "thr-n",
      input: [{ type: "text", text: "fix the build", mentions: [] }],
      mode: "auto",
    });
  });

  it("keeps the composer focused when Send is pressed and sends on the click", async () => {
    const { input, sendButton } = renderBar();
    input.focus();
    fireEvent.change(input, { target: { value: "ship it" } });
    expect(fireEvent.mouseDown(sendButton)).toBe(false);
    expect(document.activeElement).toBe(input);
    fireEvent.click(sendButton);

    await waitFor(() => expect(input.value).toBe(""));
    expect(send).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);
  });

  it("clears the thread's saved composer draft after a native send succeeds", async () => {
    const draft = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-n",
      threadId: "thr-n",
    });
    draft.setDraft({
      text: "saved composer draft",
      mentions: [],
      attachments: [],
    });
    expect(window.localStorage.getItem(draft.storageKey)).not.toBeNull();
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "native message" } });
    fireEvent.click(sendButton);

    await waitFor(() => expect(draft.getCurrent().text).toBe(""));
    expect(window.localStorage.getItem(draft.storageKey)).toBeNull();
    expect(input.value).toBe("");
  });

  it("keeps a replacement thread draft written while a send is pending", async () => {
    let resolveSend: (() => void) | undefined;
    send.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const draft = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-n",
      threadId: "thr-n",
    });
    draft.setDraft({ text: "sent draft", mentions: [], attachments: [] });
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "sent draft" } });
    fireEvent.click(sendButton);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    const replacementDraft = {
      text: "replacement draft",
      mentions: [],
      attachments: [],
    };
    const replacementStorageValue =
      serializePromptDraftStorage(replacementDraft);
    if (replacementStorageValue === null) {
      throw new Error("replacement draft should serialize");
    }
    window.localStorage.setItem(draft.storageKey, replacementStorageValue);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: draft.storageKey,
        newValue: replacementStorageValue,
      }),
    );
    resolveSend?.();

    await waitFor(() => expect(input.value).toBe(""));
    expect(draft.getCurrent().text).toBe("replacement draft");
  });

  it("keeps the saved draft when a native send fails", async () => {
    send.mockRejectedValue(new Error("offline"));
    const draft = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-n",
      threadId: "thr-n",
    });
    draft.setDraft({ text: "retry this draft", mentions: [], attachments: [] });
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "retry this draft" } });
    fireEvent.click(sendButton);

    await waitFor(() => expect(sendButton).toHaveProperty("disabled", false));
    expect(draft.getCurrent().text).toBe("retry this draft");
    expect(input.value).toBe("retry this draft");
  });

  it("only clears the sent thread draft and preserves other thread and project drafts", async () => {
    const sentDraft = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-n",
      threadId: "thr-n",
    });
    const otherThreadDraft = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-n",
      threadId: "thr-other",
    });
    const otherProjectDraft = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-other",
      threadId: "thr-n",
    });
    sentDraft.setDraft({ text: "sent draft", mentions: [], attachments: [] });
    otherThreadDraft.setDraft({
      text: "thread B",
      mentions: [],
      attachments: [],
    });
    otherProjectDraft.setDraft({
      text: "other project",
      mentions: [],
      attachments: [],
    });
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "sent draft" } });
    fireEvent.click(sendButton);

    await waitFor(() => expect(sentDraft.getCurrent().text).toBe(""));
    expect(otherThreadDraft.getCurrent().text).toBe("thread B");
    expect(otherProjectDraft.getCurrent().text).toBe("other project");
  });

  it("keeps Shift+Enter and IME composition as editing keys", () => {
    const { input } = renderBar();
    fireEvent.change(input, { target: { value: "line one" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(send).not.toHaveBeenCalled();
    expect(input.value).toBe("line one");
  });

  it("does not send blank input", () => {
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "   " } });

    expect(sendButton).toHaveProperty("disabled", true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the message when the send fails", async () => {
    send.mockRejectedValue(new Error("offline"));
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "retry me" } });
    fireEvent.click(sendButton);

    await waitFor(() => expect(sendButton).toHaveProperty("disabled", false));
    expect(send).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("retry me");
  });

  it("uploads a pasted image and sends it as an attachment with the text", async () => {
    const { input, sendButton } = renderBar();
    pasteFiles(input, [new File(["png"], "shot.png", { type: "image/png" })]);

    await screen.findByText("shot.png");
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj-n" }),
    );
    fireEvent.change(input, { target: { value: "what is this?" } });
    fireEvent.click(sendButton);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith({
      threadId: "thr-n",
      input: [
        {
          type: "localImage",
          path: "stored-shot.png",
          sourceProjectId: "proj-n",
        },
        { type: "text", text: "what is this?", mentions: [] },
      ],
      mode: "auto",
    });
    await waitFor(() => expect(screen.queryByText("shot.png")).toBeNull());
  });

  it("attaches files dropped on the textarea and sends them like the attach button", async () => {
    const { input, sendButton } = renderBar();
    const image = new File(["png"], "dropped.png", { type: "image/png" });
    const pdf = new File(["pdf"], "notes.pdf", { type: "application/pdf" });
    const dataTransfer = { files: [image, pdf], types: ["Files"] };

    expect(fireEvent.dragOver(input, { dataTransfer })).toBe(false);
    expect(fireEvent.drop(input, { dataTransfer })).toBe(false);

    await screen.findByText("dropped.png");
    await screen.findByText("notes.pdf");
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ clientFile: image, projectId: "proj-n" }),
    );
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ clientFile: pdf, projectId: "proj-n" }),
    );
    fireEvent.click(sendButton);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      input: [
        { type: "localImage", path: "stored-dropped.png" },
        {
          type: "localFile",
          path: "stored-notes.pdf",
          name: "notes.pdf",
          sizeBytes: 3,
          mimeType: "application/pdf",
        },
      ],
    });
  });

  it("leaves a plain text drag to the browser", () => {
    const { input } = renderBar();
    const dataTransfer = { files: [], types: ["text/plain"] };

    expect(fireEvent.dragOver(input, { dataTransfer })).toBe(true);
    expect(fireEvent.drop(input, { dataTransfer })).toBe(true);
    expect(upload).not.toHaveBeenCalled();
  });

  it("sends an image on its own and lets a pasted text through untouched", async () => {
    const { input, sendButton } = renderBar();
    pasteFiles(input, []);
    expect(upload).not.toHaveBeenCalled();
    expect(sendButton).toHaveProperty("disabled", true);

    const picker = screen.getByLabelText(
      "Attach images for Native CLI",
    ) as HTMLInputElement;
    fireEvent.change(picker, {
      target: {
        files: [new File(["jpg"], "photo.jpg", { type: "image/jpeg" })],
      },
    });
    await screen.findByText("photo.jpg");
    fireEvent.click(sendButton);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      input: [{ type: "localImage", path: "stored-photo.jpg" }],
    });
  });

  it("reports a failed upload and does not send while uploads are pending", async () => {
    let finishUpload: (() => void) | undefined;
    upload.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          finishUpload = () => reject(new Error("too big"));
        }),
    );
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "hold on" } });
    pasteFiles(input, [new File(["x"], "huge.png", { type: "image/png" })]);

    await screen.findByText("Attaching…");
    expect(sendButton).toHaveProperty("disabled", true);
    finishUpload?.();

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Failed to attach huge.png",
    );
    expect(sendButton).toHaveProperty("disabled", false);
    expect(send).not.toHaveBeenCalled();
  });

  it("attaches an image delivered only through clipboard items", async () => {
    const { input } = renderBar();
    const image = new File(["webkit"], "image.png", { type: "image/png" });
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "image/png", getAsFile: () => image },
        ],
        getData: () => "",
      },
    });

    await screen.findByText("image.png");
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ clientFile: image, projectId: "proj-n" }),
    );
  });

  it("keeps an image and text added while a send is in flight", async () => {
    let resolveSend: (() => void) | undefined;
    send.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const { input, sendButton } = renderBar();
    pasteFiles(input, [new File(["a"], "first.png", { type: "image/png" })]);
    await screen.findByText("first.png");
    fireEvent.change(input, { target: { value: "look at this" } });
    fireEvent.click(sendButton);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    pasteFiles(input, [new File(["b"], "second.png", { type: "image/png" })]);
    await screen.findByText("second.png");
    fireEvent.change(input, { target: { value: "and this one" } });
    resolveSend?.();

    await waitFor(() => expect(screen.queryByText("first.png")).toBeNull());
    expect(screen.getByText("second.png")).toBeTruthy();
    expect(input.value).toBe("and this one");
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      input: [
        { type: "localImage", path: "stored-first.png" },
        { type: "text", text: "look at this" },
      ],
    });
  });
});

function startDictation() {
  const mic = screen.getByRole("button", {
    name: "Dictate a message to Native CLI",
  });
  fireEvent.pointerDown(mic, { button: 0 });
  fireEvent.pointerUp(mic);
  fireEvent.click(mic, { detail: 1 });
  expect(dictationHook.start).toHaveBeenCalledTimes(1);
}

function deliver(text: string) {
  act(() => {
    dictationHook.options?.onText(text);
  });
}

function edit(overrides: Partial<WritingEdit>): WritingEdit {
  return {
    start: 0,
    end: 0,
    original: "",
    replacement: "",
    category: "grammar" as const,
    confidence: "high" as const,
    semanticImpact: "none" as const,
    explanation: null,
    disposition: "apply" as const,
    ...overrides,
  };
}

async function renderWithAssistance() {
  writingView.mockResolvedValue(view());
  const rendered = renderBar();
  await waitFor(() => expect(writingView).toHaveBeenCalled());
  await act(async () => {
    await writingView.mock.results[0]?.value;
    for (let flush = 0; flush < 3; flush += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
  return rendered;
}

describe("NativeTerminalPromptBar push-to-talk", () => {
  function firePointer(
    target: Element,
    type: "pointerDown" | "pointerUp" | "pointerCancel",
    at: number,
    handledAt: number,
  ) {
    vi.spyOn(performance, "now").mockReturnValue(handledAt);
    const event = createEvent[type](target, { button: 0, pointerId: 7 });
    Object.defineProperty(event, "timeStamp", { value: at });
    fireEvent(target, event);
  }

  function pressMic(at: number, handledAt = at) {
    const mic = screen.getByRole("button", {
      name: "Dictate a message to Native CLI",
    });
    firePointer(mic, "pointerDown", at, handledAt);
  }

  function releaseAt(
    at: number,
    type: "pointerUp" | "pointerCancel",
    handledAt = at,
  ) {
    firePointer(document.body, type, at, handledAt);
  }

  beforeEach(() => {
    dictationHook.start.mockClear();
    dictationHook.stop.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops a held recording when the pointer is released off the button", () => {
    renderBar();
    pressMic(1_000);
    expect(dictationHook.start).toHaveBeenCalledTimes(1);
    releaseAt(1_600, "pointerUp");
    expect(dictationHook.stop).toHaveBeenCalledTimes(1);
  });

  it("stops a held recording whose release targets the button, as a touch pointer captured by the button does after dragging off", () => {
    renderBar();
    pressMic(1_000);
    firePointer(micButton(), "pointerUp", 1_600, 1_600);
    expect(dictationHook.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps a tapped recording running when the tap's release targets the button", () => {
    renderBar();
    pressMic(1_000);
    firePointer(micButton(), "pointerUp", 1_100, 1_100);
    expect(dictationHook.stop).not.toHaveBeenCalled();
  });

  it("stops the recording it started when the press is cancelled", () => {
    renderBar();
    pressMic(1_000);
    releaseAt(1_050, "pointerCancel");
    expect(dictationHook.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps a tapped recording running and stops listening after the tap", () => {
    renderBar();
    pressMic(1_000);
    releaseAt(1_100, "pointerUp");
    releaseAt(5_000, "pointerUp");
    releaseAt(5_100, "pointerCancel");
    expect(dictationHook.stop).not.toHaveBeenCalled();
  });

  it("keeps a quick tap as a tap when a busy page handles the release late", () => {
    renderBar();
    pressMic(1_000);
    releaseAt(1_080, "pointerUp", 2_000);
    expect(dictationHook.stop).not.toHaveBeenCalled();
  });

  it("still stops a real hold whose press was handled late", () => {
    renderBar();
    pressMic(1_000, 1_500);
    releaseAt(1_600, "pointerUp", 1_610);
    expect(dictationHook.stop).toHaveBeenCalledTimes(1);
  });

  function micButton() {
    return screen.getByRole("button", {
      name: "Dictate a message to Native CLI",
    });
  }

  it("still toggles from the keyboard after a cancelled press", () => {
    renderBar();
    pressMic(1_000);
    releaseAt(1_050, "pointerCancel");
    fireEvent.click(micButton(), { detail: 0 });
    expect(dictationHook.start).toHaveBeenCalledTimes(2);
  });

  it("still toggles from the keyboard and the mouse after releasing off the button", () => {
    renderBar();
    pressMic(1_000);
    releaseAt(1_100, "pointerUp");
    fireEvent.click(micButton(), { detail: 0 });
    expect(dictationHook.start).toHaveBeenCalledTimes(2);
    pressMic(5_000);
    releaseAt(5_100, "pointerUp");
    fireEvent.click(micButton(), { detail: 1 });
    expect(dictationHook.start).toHaveBeenCalledTimes(4);
  });

  it("does not toggle twice for one pointer press on the button", () => {
    renderBar();
    pressMic(1_000);
    vi.spyOn(performance, "now").mockReturnValue(1_100);
    fireEvent.pointerUp(micButton(), { pointerId: 7 });
    fireEvent.click(micButton(), { detail: 1 });
    expect(dictationHook.start).toHaveBeenCalledTimes(1);
    fireEvent.click(micButton(), { detail: 0 });
    expect(dictationHook.start).toHaveBeenCalledTimes(2);
  });

  it("toggles from the keyboard when a press on the button produced no click", () => {
    renderBar();
    pressMic(1_000);
    vi.spyOn(performance, "now").mockReturnValue(1_100);
    fireEvent.pointerUp(micButton(), { pointerId: 7 });
    fireEvent.click(micButton(), { detail: 0 });
    expect(dictationHook.start).toHaveBeenCalledTimes(2);
  });

  it("stops listening for the release when the composer unmounts", () => {
    renderBar();
    pressMic(1_000);
    cleanup();
    releaseAt(2_000, "pointerUp");
    expect(dictationHook.stop).not.toHaveBeenCalled();
  });
});

describe("NativeTerminalPromptBar dictation", () => {
  it("appends dictated phrases in order and keeps edits made while dictating", () => {
    const { input } = renderBar();
    fireEvent.change(input, { target: { value: "Fix the login. " } });
    startDictation();
    deliver("Then add tests.");
    expect(input.value).toBe("Fix the login. Then add tests.");
    fireEvent.change(input, {
      target: { value: "Please fix the login. Then add tests." },
    });
    deliver("Finally deploy.");
    expect(input.value).toBe(
      "Please fix the login. Then add tests. Finally deploy.",
    );
  });

  it("inserts at the caret and spaces it from the following text", () => {
    const { input } = renderBar();
    fireEvent.change(input, { target: { value: "existing words" } });
    input.focus();
    input.setSelectionRange(0, 0);
    startDictation();
    deliver("Hello.");
    expect(input.value).toBe("Hello. existing words");
    deliver("1. Check auth.");
    expect(input.value).toBe("Hello.\n1. Check auth. existing words");
  });

  it("puts a numbered list on its own line", () => {
    const { input } = renderBar();
    fireEvent.change(input, { target: { value: "Plan:" } });
    startDictation();
    deliver("1. Check authentication.\n2. Verify refresh tokens.");
    expect(input.value).toBe(
      "Plan:\n1. Check authentication.\n2. Verify refresh tokens.",
    );
  });

  it("waits for the last phrase before sending when Send is pressed mid-dictation", async () => {
    dictationHook.phase = "recording";
    const { input, sendButton } = renderBar();
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.click(sendButton);
    expect(dictationHook.stop).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    deliver("and the rest.");
    act(() => {
      dictationHook.options?.onFinished?.();
    });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      input: [{ type: "text", text: "draft and the rest." }],
    });
  });

  it("never sends dictation on its own", () => {
    const { input } = renderBar();
    startDictation();
    deliver("Delete the production database.");
    act(() => {
      dictationHook.options?.onFinished?.();
    });
    expect(input.value).toBe("Delete the production database.");
    expect(send).not.toHaveBeenCalled();
  });
});

describe(
  "NativeTerminalPromptBar typing assistance",
  { timeout: 20_000 },
  () => {
    it("applies a safe fix to a finished sentence and lets Undo restore it", async () => {
      correct.mockResolvedValue({
        status: "ok",
        edits: [
          edit({ start: 9, end: 12, original: "are", replacement: "is" }),
        ],
      });
      const { input } = await renderWithAssistance();
      fireEvent.change(input, { target: { value: "The user are here. " } });
      await waitFor(() => expect(input.value).toBe("The user is here. "), {
        timeout: 8_000,
      });
      expect(correct).toHaveBeenCalledWith(
        expect.objectContaining({
          target: "The user are here.",
          context: "",
          complete: true,
        }),
      );
      expect(screen.getByText("Fixed 1 issue")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
      expect(input.value).toBe("The user are here. ");
    });

    it("keeps the caret where the user left it through a fix and its Undo", async () => {
      correct.mockImplementation(async (request: { target: string }) => ({
        status: "ok",
        edits:
          request.target === "The user are here."
            ? [edit({ start: 9, end: 12, original: "are", replacement: "is" })]
            : [],
      }));
      const { input } = await renderWithAssistance();
      const typed = "Check the logs now. The user are here. ";
      input.focus();
      fireEvent.change(input, { target: { value: typed } });
      input.setSelectionRange(4, 4);
      await waitFor(
        () =>
          expect(input.value).toBe("Check the logs now. The user is here. "),
        { timeout: 8_000 },
      );
      expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);
      fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
      expect(input.value).toBe(typed);
      expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);
    });

    it("moves the caret by the size of a fix made before it and back on Undo", async () => {
      correct.mockResolvedValue({
        status: "ok",
        edits: [
          edit({ start: 9, end: 12, original: "are", replacement: "is" }),
        ],
      });
      const { input } = await renderWithAssistance();
      const typed = "The user are here. ";
      input.focus();
      fireEvent.change(input, { target: { value: typed } });
      input.setSelectionRange(typed.length, typed.length);
      await waitFor(() => expect(input.value).toBe("The user is here. "), {
        timeout: 8_000,
      });
      expect(input.selectionStart).toBe(typed.length - 1);
      fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
      expect(input.value).toBe(typed);
      expect(input.selectionStart).toBe(typed.length);
    });

    it.each([
      { at: "start", caret: 9, fixed: 9 },
      { at: "end", caret: 12, fixed: 11 },
    ])(
      "keeps a caret moved to the $at of a fix while it was checked at that edge of the fix and back on Undo",
      async ({ caret, fixed }) => {
        let answer: (value: unknown) => void = () => undefined;
        correct.mockImplementation(
          () =>
            new Promise((resolve) => {
              answer = resolve;
            }),
        );
        const { input } = await renderWithAssistance();
        const typed = "The user are here. ";
        input.focus();
        fireEvent.change(input, { target: { value: typed } });
        input.setSelectionRange(typed.length, typed.length);
        await waitFor(() => expect(correct).toHaveBeenCalled(), {
          timeout: 8_000,
        });
        input.setSelectionRange(caret, caret);
        answer({
          status: "ok",
          edits: [
            edit({ start: 9, end: 12, original: "are", replacement: "is" }),
          ],
        });
        await waitFor(() => expect(input.value).toBe("The user is here. "), {
          timeout: 8_000,
        });
        expect([input.selectionStart, input.selectionEnd]).toEqual([
          fixed,
          fixed,
        ]);
        expect(document.activeElement).toBe(input);
        fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
        expect(input.value).toBe(typed);
        expect([input.selectionStart, input.selectionEnd]).toEqual([
          caret,
          caret,
        ]);
      },
    );

    it("does not send a corrected sentence back for another correction", async () => {
      correct.mockImplementation(async (request: { target: string }) => ({
        status: "ok",
        edits: request.target.includes("user are")
          ? [edit({ start: 9, end: 12, original: "are", replacement: "is" })]
          : [],
      }));
      const { input } = await renderWithAssistance();
      fireEvent.change(input, { target: { value: "The user are here. " } });
      await waitFor(() => expect(input.value).toBe("The user is here. "), {
        timeout: 8_000,
      });
      fireEvent.change(input, { target: { value: "The user is here. And" } });
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      const targets = correct.mock.calls.map((call) => call[0].target);
      expect(targets).toContain("The user are here.");
      expect(targets).not.toContain("The user is here.");
    });

    it("drops a correction when the user edited that sentence meanwhile", async () => {
      let resolve: ((value: WritingCorrectionResponse) => void) | undefined;
      correct.mockImplementation(
        () =>
          new Promise<WritingCorrectionResponse>((done) => {
            resolve = done;
          }),
      );
      const { input } = await renderWithAssistance();
      fireEvent.change(input, { target: { value: "The user are here. " } });
      await waitFor(() => expect(correct).toHaveBeenCalled(), {
        timeout: 8_000,
      });
      fireEvent.change(input, { target: { value: "The users are here. " } });
      await act(async () => {
        resolve?.({
          status: "ok",
          edits: [
            edit({ start: 9, end: 12, original: "are", replacement: "is" }),
          ],
        });
      });
      expect(input.value).toBe("The users are here. ");
      expect(screen.queryByText("Fixed 1 issue")).toBeNull();
    });

    it("offers meaning changes as suggestions the user can accept", async () => {
      correct.mockResolvedValue({
        status: "ok",
        edits: [
          edit({
            start: 19,
            end: 26,
            original: "talking",
            replacement: "token",
            category: "speech-recognition",
            semanticImpact: "possible",
            disposition: "suggest",
          }),
        ],
      });
      const { input } = await renderWithAssistance();
      const text = "The authentication talking expires. ";
      fireEvent.change(input, { target: { value: text } });
      const chip = await screen.findByRole(
        "button",
        { name: "Replace “talking” with “token”" },
        { timeout: 8_000 },
      );
      expect(input.value).toBe(text);
      fireEvent.click(chip);
      expect(input.value).toBe("The authentication token expires. ");
    });

    it("keeps typing and sending working while a correction is pending", async () => {
      correct.mockImplementation(() => new Promise(() => undefined));
      const { input } = await renderWithAssistance();
      fireEvent.change(input, { target: { value: "First sentence. " } });
      await waitFor(() => expect(correct).toHaveBeenCalled(), {
        timeout: 8_000,
      });
      fireEvent.change(input, { target: { value: "First sentence. Second" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        input: [{ type: "text", text: "First sentence. Second" }],
      });
    });

    it("checks a sentence typed before writing assistance finished loading", async () => {
      let resolveView: (value: WritingAssistanceView) => void = () => {};
      writingView.mockReturnValue(
        new Promise<WritingAssistanceView>((resolve) => {
          resolveView = resolve;
        }),
      );
      correct.mockResolvedValue({
        status: "ok",
        edits: [
          edit({ start: 9, end: 12, original: "are", replacement: "is" }),
        ],
      });
      const { input } = renderBar();
      await waitFor(() => expect(writingView).toHaveBeenCalled());
      fireEvent.change(input, { target: { value: "The user are here. " } });
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(correct).not.toHaveBeenCalled();
      await act(async () => {
        resolveView(view());
      });
      await waitFor(() => expect(input.value).toBe("The user is here. "), {
        timeout: 8_000,
      });
      expect(correct).toHaveBeenCalledTimes(1);
      expect(correct).toHaveBeenCalledWith(
        expect.objectContaining({
          target: "The user are here.",
          complete: true,
        }),
      );
    });

    it("checks a sentence again after its check was cancelled by turning assistance off", async () => {
      writingView.mockResolvedValue(view());
      let firstSignal: AbortSignal | null = null;
      let resolveFirst: (value: WritingCorrectionResponse) => void = () => {};
      correct.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
        firstSignal = signal;
        return new Promise<WritingCorrectionResponse>((resolve) => {
          resolveFirst = resolve;
        });
      });
      correct.mockResolvedValue({
        status: "ok",
        edits: [
          edit({ start: 9, end: 12, original: "are", replacement: "is" }),
        ],
      });
      const { input, queryClient } = renderBar();
      await waitFor(() => expect(writingView).toHaveBeenCalled());
      await act(async () => {
        await writingView.mock.results[0]?.value;
      });
      fireEvent.change(input, { target: { value: "The user are here. " } });
      await waitFor(() => expect(correct).toHaveBeenCalledTimes(1), {
        timeout: 4_000,
      });
      act(() => {
        queryClient.setQueryData(
          writingAssistanceQueryKey(),
          view({ typingCorrection: "off" }),
        );
      });
      await waitFor(() => expect(firstSignal?.aborted).toBe(true));
      await act(async () => {
        resolveFirst({
          status: "ok",
          edits: [
            edit({ start: 9, end: 12, original: "are", replacement: "was" }),
          ],
        });
      });
      expect(input.value).toBe("The user are here. ");
      act(() => {
        queryClient.setQueryData(writingAssistanceQueryKey(), view());
      });
      await waitFor(() => expect(input.value).toBe("The user is here. "), {
        timeout: 8_000,
      });
      expect(correct).toHaveBeenCalledTimes(2);
      expect(correct).toHaveBeenLastCalledWith(
        expect.objectContaining({ target: "The user are here." }),
      );
    });

    it("retries a sentence whose check failed once, then stops after a second failure", async () => {
      writingView.mockResolvedValue(view());
      correct.mockResolvedValue({ status: "skipped", reason: "failed" });
      const { input } = renderBar();
      await waitFor(() => expect(writingView).toHaveBeenCalled());
      await act(async () => {
        await writingView.mock.results[0]?.value;
      });
      fireEvent.change(input, { target: { value: "The user are here. " } });
      await waitFor(() => expect(correct).toHaveBeenCalledTimes(1), {
        timeout: 4_000,
      });
      fireEvent.change(input, { target: { value: "The user are here. A" } });
      await waitFor(() => expect(correct).toHaveBeenCalledTimes(2), {
        timeout: 4_000,
      });
      expect(correct).toHaveBeenLastCalledWith(
        expect.objectContaining({ target: "The user are here." }),
      );
      fireEvent.change(input, { target: { value: "The user are here. Ab" } });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(correct).toHaveBeenCalledTimes(2);
    });

    it("checks every sentence of a draft longer than one request, each once, and keeps the caret and Undo", async () => {
      correct.mockImplementation(async (request: { target: string }) => {
        const at = request.target.indexOf("The user are here.");
        return {
          status: "ok",
          edits:
            at < 0
              ? []
              : [
                  edit({
                    start: at + 9,
                    end: at + 12,
                    original: "are",
                    replacement: "is",
                  }),
                ],
        };
      });
      const { input } = await renderWithAssistance();
      const sentences = Array.from(
        { length: 15 },
        (_, index) =>
          `Item ${index + 1} of the long draft is checked once and only once here.`,
      );
      sentences.push("The user are here.");
      const typed = `${sentences.join(" ")} `;
      input.focus();
      fireEvent.change(input, { target: { value: typed } });
      input.setSelectionRange(typed.length, typed.length);
      await waitFor(
        () => expect(input.value).toBe(typed.replace("user are", "user is")),
        { timeout: 12_000 },
      );
      expect(input.selectionStart).toBe(typed.length - 1);
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      const targets: string[] = correct.mock.calls.map(
        (call) => call[0].target,
      );
      expect(targets.length).toBeGreaterThan(1);
      for (const target of targets)
        expect(target.length).toBeLessThanOrEqual(500);
      for (const sentence of sentences) {
        expect(
          targets.filter((target) => target.includes(sentence)),
        ).toHaveLength(1);
      }
      fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
      expect(input.value).toBe(typed);
      expect(input.selectionStart).toBe(typed.length);
    });

    it("sends an unfinished last sentence of five words as incomplete after about four seconds idle", async () => {
      correct.mockResolvedValue({ status: "ok", edits: [] });
      const { input } = await renderWithAssistance();
      fireEvent.change(input, {
        target: { value: "We should check the deploy" },
      });
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(correct).not.toHaveBeenCalled();
      await waitFor(() => expect(correct).toHaveBeenCalledTimes(1), {
        timeout: 4_000,
      });
      expect(correct).toHaveBeenCalledWith(
        expect.objectContaining({
          target: "We should check the deploy",
          complete: false,
        }),
      );
    });

    it("never sends an unfinished last sentence shorter than five words", async () => {
      correct.mockResolvedValue({ status: "ok", edits: [] });
      const { input } = await renderWithAssistance();
      fireEvent.change(input, { target: { value: "We check the deploy" } });
      await new Promise((resolve) => setTimeout(resolve, 5_500));
      expect(correct).not.toHaveBeenCalled();
    });

    it("sends one sentence longer than 500 characters on its own", async () => {
      correct.mockResolvedValue({ status: "ok", edits: [] });
      const { input } = await renderWithAssistance();
      const long = `This sentence ${"keeps going and going ".repeat(30)}until it ends.`;
      expect(long.length).toBeGreaterThan(500);
      fireEvent.change(input, { target: { value: `${long} ` } });
      await waitFor(() => expect(correct).toHaveBeenCalledTimes(1), {
        timeout: 8_000,
      });
      expect(correct).toHaveBeenCalledWith(
        expect.objectContaining({ target: long, complete: true }),
      );
    });

    it("checks a dictation longer than one request in parts, each sentence once", async () => {
      correct.mockResolvedValue({ status: "ok", edits: [] });
      await renderWithAssistance();
      const sentences = Array.from(
        { length: 14 },
        (_, index) =>
          `Dictated sentence ${index + 1} must reach the writing check in some part.`,
      );
      sentences.push("and the last dictated words end without a full stop");
      startDictation();
      deliver(sentences.join(" "));
      act(() => {
        dictationHook.options?.onFinished?.();
      });
      await waitFor(
        () => {
          const targets: string[] = correct.mock.calls.map(
            (call) => call[0].target,
          );
          expect(targets.join(" ")).toContain(sentences.at(-1));
        },
        { timeout: 12_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      const targets: string[] = correct.mock.calls.map(
        (call) => call[0].target,
      );
      expect(targets.length).toBeGreaterThan(1);
      for (const target of targets)
        expect(target.length).toBeLessThanOrEqual(500);
      for (const sentence of sentences) {
        expect(
          targets.filter((target) => target.includes(sentence)),
        ).toHaveLength(1);
      }
      expect(correct.mock.calls.at(-1)?.[0]).toMatchObject({
        target: expect.stringContaining(sentences.at(-1)!),
        complete: true,
      });
    });

    it("does not ask for corrections when typing correction is off", async () => {
      writingView.mockResolvedValue(view({ typingCorrection: "off" }));
      const { input } = renderBar();
      await waitFor(() => expect(writingView).toHaveBeenCalled());
      fireEvent.change(input, { target: { value: "The user are here. " } });
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(correct).not.toHaveBeenCalled();
    });
  },
);

it("shows read-only model context beside attachment controls", () => {
  renderBar();
  const chips = screen.getByLabelText("Terminal model");
  expect(chips.textContent).toBe("GPT-5");
  expect(chips.querySelector("button")).toBeNull();
  expect(screen.queryByText(/Permissions:/)).toBeNull();
});

it("rests as a quiet single line at every width and expands to the bordered field on focus or text", () => {
  const { input } = renderBar();
  const shell = input.closest("[data-native-composer]")!;
  const shellClasses = shell.className.split(/\s+/);
  for (const quiet of [
    "data-[native-composer-inline]:border-border/40",
    "data-[native-composer-inline]:bg-muted/40",
    "data-[native-composer-inline]:shadow-none",
    "data-[native-composer-inline]:grid",
  ])
    expect(shellClasses).toContain(quiet);
  expect(shellClasses).toContain("pointer-coarse:data-[native-composer-inline]:py-0");
  expect(shellClasses).not.toContain("data-[native-composer-inline]:py-0");
  expect(shellClasses).toContain("border-border");
  expect(shellClasses).toContain("focus-within:border-ring");
  const textareaClasses = input.className.split(/\s+/);
  expect(textareaClasses).toContain(
    "pointer-coarse:group-data-[native-composer-inline]:h-11",
  );
  expect(textareaClasses).not.toContain("group-data-[native-composer-inline]:h-11");
  expect(textareaClasses).toContain("min-h-7");
  expect(textareaClasses).toContain(
    "group-data-[native-composer-inline]:col-start-1",
  );
  const actionClasses = shell
    .querySelector("[data-native-composer-actions]")!
    .className.split(/\s+/);
  expect(actionClasses).toContain(
    "group-data-[native-composer-inline]:col-start-2",
  );
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
  fireEvent.focus(input);
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
  fireEvent.blur(input);
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
  fireEvent.change(input, { target: { value: "typed" } });
  fireEvent.blur(input);
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
  expect(input.placeholder).not.toBe("");
});

it("keeps the 44px resting height and zero padding to coarse pointers so a fine-pointer desktop composer stays at its old height", () => {
  const { input } = renderBar();
  const shell = input.closest("[data-native-composer]")!;
  const shellClasses = shell.className.split(/\s+/);
  const textareaClasses = input.className.split(/\s+/);
  const unprefixed = (classes: string[]) =>
    classes.filter((name) => /^(group-)?data-\[native-composer-inline\]:(h-11|py-0|overflow-hidden)$/.test(name));
  expect(unprefixed(shellClasses)).toEqual([]);
  expect(unprefixed(textareaClasses)).toEqual([]);
  expect(shellClasses).toContain("px-1.5");
  expect(shellClasses).toContain("py-0.5");
  expect(textareaClasses).toContain("min-h-7");
  expect(textareaClasses).toContain(
    "pointer-coarse:group-data-[native-composer-inline]:h-11",
  );
  expect(shellClasses).toContain(
    "pointer-coarse:data-[native-composer-inline]:py-0",
  );
});

it("hides desktop attachment chrome only while resting inline", () => {
  const { input } = renderBar();
  const shell = input.closest("[data-native-composer]")!;
  for (const label of ["Terminal model", "Terminal execution"]) {
    const classes = screen.getByLabelText(label).className.split(/\s+/);
    expect(classes).toContain("md:group-data-[native-composer-inline]:hidden");
    expect(classes).toContain(
      "max-md:pointer-coarse:group-data-[native-composer-inline]:hidden",
    );
    expect(classes).not.toContain("group-data-[native-composer-inline]:hidden");
  }
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
  fireEvent.focus(input);
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
  fireEvent.change(input, { target: { value: "hello" } });
  fireEvent.blur(input);
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
});

it("omits the model chip container when the native record has no model", () => {
  renderBar("Native CLI", "");
  expect(screen.queryByLabelText("Terminal model")).toBeNull();
  expect(screen.queryByLabelText("Terminal model and permissions")).toBeNull();
});

it("rests inline, expands on focus or text, and collapses after clearing", () => {
  const { input } = renderBar();
  const shell = input.closest("[data-native-composer]")!;
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
  expect(shell.className.split(/\s+/)).toEqual(
    expect.arrayContaining([
      "border",
      "border-border",
      "bg-background",
      "focus-within:ring-2",
      "focus-within:border-ring",
    ]),
  );
  const send = screen.getByRole("button", { name: "Send to Native CLI" });
  expect(send.classList.contains("disabled:bg-foreground/5")).toBe(true);
  fireEvent.focus(input);
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
  fireEvent.change(input, { target: { value: "hello" } });
  fireEvent.blur(input);
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(false);
  fireEvent.change(input, { target: { value: "" } });
  expect(shell.hasAttribute("data-native-composer-inline")).toBe(true);
});

it.each(["Codex", "Claude Code", "Native CLI"])(
  "shortens the compact %s placeholder but preserves the accessible name",
  (provider) => {
    const { input } = renderBar(undefined, undefined, provider, true);
    expect(input.placeholder).toBe(
      `Send to ${provider.length <= 5 ? provider : "CLI"}…`,
    );
    expect(screen.getByLabelText(`Send to ${provider} terminal`)).toBe(input);
  },
);

it.each(
  [360, 375, 390, 1024].flatMap((width) =>
    ["Codex", "Claude Code", "A provider with a long label"].map(
      (provider) => ({ width, provider }),
    ),
  ),
)(
  "keeps a consistent destination at $width px for $provider",
  ({ width, provider }) => {
    const media = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => ({
        matches: query === "(max-width: 374px)" && width < 375,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: () => false,
      }));
    try {
      const { input } = renderBar(undefined, undefined, provider, width < 768);
      expect(input.placeholder).toBe(
        width < 768
          ? `Send to ${provider.length <= 5 ? provider : "CLI"}…`
          : `Send to ${provider} prompt above…`,
      );
      expect(screen.getByLabelText(`Send to ${provider} terminal`)).toBe(input);
      expect(input.className).toContain(
        "pointer-coarse:group-data-[native-composer-inline]:h-11",
      );
    } finally {
      cleanup();
      media.mockRestore();
    }
  },
);
