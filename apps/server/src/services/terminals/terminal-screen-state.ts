import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import {
  advanceTerminalReplayParserByte,
  advanceTerminalReplayParserBytes,
  createTerminalReplayParserState,
  isTerminalReplaySafeBoundary,
} from "@bb/domain";
import type {
  TerminalOutputChunk,
  TerminalScreenResponse,
} from "@bb/server-contract";
import { visibleSolidRows } from "./terminal-screen-solid-rows.js";

export const TERMINAL_SCREEN_STATE_CACHE_LIMIT = 32;
const TERMINAL_SCREEN_STATE_SCROLLBACK = 2_000;
const SYNCHRONIZED_OUTPUT_ENABLE_SEQUENCE = Buffer.from("\u001b[?2026h");
export const TERMINAL_SCREEN_STATE_PENDING_BYTES_LIMIT = 8 * 1024 * 1024;
const ESC = "\u001b";
const TERMINAL_SCREEN_STATE_PARTIAL_SEQUENCE_LIMIT = 64 * 1024;
const HYPERLINK_URI_LIMIT = 2048;
const HYPERLINK_ID_LIMIT = 256;
const require = createRequire(import.meta.url);
type TerminalScreenSnapshot = TerminalScreenResponse & {
  checkpointSeq: number;
  dataBase64: string;
};
const Terminal = require("@xterm/headless")
  .Terminal as typeof import("@xterm/headless").Terminal;
const { Unicode11Addon } =
  require("@xterm/addon-unicode11") as typeof import("@xterm/addon-unicode11");

type HeadlessTerminal = InstanceType<typeof Terminal>;
type HeadlessCell = NonNullable<
  ReturnType<
    NonNullable<
      ReturnType<HeadlessTerminal["buffer"]["active"]["getLine"]>
    >["getCell"]
  >
>;

interface SgrAttributes {
  isBold(): number;
  isDim(): number;
  isItalic(): number;
  isBlink(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isOverline(): number;
  isFgRGB(): boolean;
  isFgPalette(): boolean;
  getFgColor(): number;
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  getBgColor(): number;
}

interface PenAttributes extends SgrAttributes {
  extended: { urlId: number };
  getUnderlineColor(): number;
  getUnderlineColorMode(): number;
}

const FG_UNDERLINE_FLAG = 0x10000000;
const EXT_UNDERLINE_STYLE_MASK = 0x1c000000;
const EXT_UNDERLINE_STYLE_SHIFT = 26;

const UNDERLINE_COLOR_MODE_PALETTE = 0x2000000;
const UNDERLINE_COLOR_MODE_RGB = 0x3000000;

function underlineCodes(attributes: object): string[] {
  const fg = Reflect.get(attributes, "fg");
  if (typeof fg !== "number" || (fg & FG_UNDERLINE_FLAG) === 0) return [];
  const extended = readObject(attributes, "extended");
  const ext = readObject(extended, "_ext");
  const style =
    typeof ext === "number"
      ? (ext & EXT_UNDERLINE_STYLE_MASK) >>> EXT_UNDERLINE_STYLE_SHIFT
      : 1;
  const codes = [style > 1 && style <= 5 ? `4:${style}` : "4"];
  const mode: unknown = Reflect.get(attributes, "getUnderlineColorMode");
  const color: unknown = Reflect.get(attributes, "getUnderlineColor");
  if (typeof mode === "function" && typeof color === "function") {
    const colorMode: unknown = mode.call(attributes);
    const colorValue: unknown = color.call(attributes);
    if (typeof colorValue === "number") {
      if (colorMode === UNDERLINE_COLOR_MODE_RGB) {
        codes.push(
          `58:2::${colorValue >> 16}:${(colorValue >> 8) & 255}:${colorValue & 255}`,
        );
      } else if (colorMode === UNDERLINE_COLOR_MODE_PALETTE) {
        codes.push(`58:5:${colorValue}`);
      }
    }
  }
  return codes;
}

function sgrCodes(cell: SgrAttributes): string[] {
  const codes: string[] = ["0"];
  if (cell.isBold()) codes.push("1");
  if (cell.isDim()) codes.push("2");
  if (cell.isItalic()) codes.push("3");
  codes.push(...underlineCodes(cell));
  if (cell.isBlink()) codes.push("5");
  if (cell.isInverse()) codes.push("7");
  if (cell.isInvisible()) codes.push("8");
  if (cell.isStrikethrough()) codes.push("9");
  if (cell.isOverline()) codes.push("53");
  if (cell.isFgRGB()) {
    const color = cell.getFgColor();
    codes.push(`38;2;${color >> 16};${(color >> 8) & 255};${color & 255}`);
  } else if (cell.isFgPalette()) {
    codes.push(`38;5;${cell.getFgColor()}`);
  } else {
    codes.push("39");
  }
  if (cell.isBgRGB()) {
    const color = cell.getBgColor();
    codes.push(`48;2;${color >> 16};${(color >> 8) & 255};${color & 255}`);
  } else if (cell.isBgPalette()) {
    codes.push(`48;5;${cell.getBgColor()}`);
  } else {
    codes.push("49");
  }
  return codes;
}

function cellSgr(cell: HeadlessCell): string {
  return `${ESC}[${sgrCodes(cell).join(";")}m`;
}

interface HyperlinkData {
  id?: string;
  uri: string;
}

function readObject(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

function cellUrlId(cell: HeadlessCell): number {
  const urlId = readObject(readObject(cell, "extended"), "urlId");
  return typeof urlId === "number" ? urlId : 0;
}

function hyperlinkFor(
  terminal: HeadlessTerminal,
  urlId: number,
): HyperlinkData | null {
  if (urlId === 0) return null;
  const linkService = readObject(
    readObject(terminal, "_core"),
    "_oscLinkService",
  );
  const getLinkData = readObject(linkService, "getLinkData");
  if (typeof getLinkData !== "function") return null;
  const data: unknown = getLinkData.call(linkService, urlId);
  const uri = readObject(data, "uri");
  const id = readObject(data, "id");
  if (
    typeof uri !== "string" ||
    uri.length > HYPERLINK_URI_LIMIT ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(uri)
  ) {
    return null;
  }
  return typeof id === "string" &&
    id.length <= HYPERLINK_ID_LIMIT &&
    !/[\u0000-\u001f\u007f-\u009f;:]/u.test(id)
    ? { id, uri }
    : { uri };
}

function hyperlinkOpen(link: HyperlinkData): string {
  return `${ESC}]8;${link.id === undefined ? "" : `id=${link.id}`};${link.uri}${ESC}\\`;
}

const HYPERLINK_CLOSE = `${ESC}]8;;${ESC}\\`;

function isPenAttributes(value: unknown): value is PenAttributes {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "isBold") === "function" &&
    typeof Reflect.get(value, "getUnderlineColorMode") === "function" &&
    typeof Reflect.get(value, "extended") === "object"
  );
}

function currentPen(terminal: HeadlessTerminal): PenAttributes | null {
  const core: unknown = Reflect.get(terminal, "_core");
  if (typeof core !== "object" || core === null) return null;
  const inputHandler: unknown = Reflect.get(core, "_inputHandler");
  if (typeof inputHandler !== "object" || inputHandler === null) return null;
  const getAttrData: unknown = Reflect.get(inputHandler, "getAttrData");
  if (typeof getAttrData !== "function") return null;
  const pen: unknown = getAttrData.call(inputHandler);
  return isPenAttributes(pen) ? pen : null;
}

function penSgr(pen: PenAttributes): string {
  return `${ESC}[${sgrCodes(pen).join(";")}m`;
}

function restoreModes(terminal: HeadlessTerminal): string {
  const modes = terminal.modes;
  const privateModes: Array<[number, boolean]> = [
    [1, modes.applicationCursorKeysMode],
    [6, modes.originMode],
    [7, modes.wraparoundMode],
    [25, modes.showCursor],
    [45, modes.reverseWraparoundMode],
    [1004, modes.sendFocusMode],
    [2004, modes.bracketedPasteMode],
    [2026, modes.synchronizedOutputMode],
    [9001, modes.win32InputMode],
  ];
  const sequences = privateModes.map(
    ([mode, enabled]) => `${ESC}[?${mode}${enabled ? "h" : "l"}`,
  );
  sequences.push(`${ESC}[${modes.insertMode ? "4h" : "4l"}`);
  sequences.push(`${ESC}${modes.applicationKeypadMode ? "=" : ">"}`);
  if (modes.mouseTrackingMode !== "none") {
    const mouseMode =
      modes.mouseTrackingMode === "x10"
        ? 9
        : modes.mouseTrackingMode === "vt200"
          ? 1000
          : modes.mouseTrackingMode === "drag"
            ? 1002
            : 1003;
    sequences.push(`${ESC}[?${mouseMode}h`);
  }
  return sequences.join("");
}

function concatenateBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  const joined = new Uint8Array(first.length + second.length);
  joined.set(first);
  joined.set(second, first.length);
  return joined;
}

function synchronizedOutputEnableProgress(
  previousTail: Uint8Array<ArrayBufferLike>,
  data: Uint8Array<ArrayBufferLike>,
): { opened: boolean; tail: Uint8Array<ArrayBufferLike> } {
  const marker = SYNCHRONIZED_OUTPUT_ENABLE_SEQUENCE;
  const markerLength = marker.length;
  const opensInChunk = containsBytes(data, marker);
  const continuationLength = markerLength - previousTail.length;
  const opensAcrossChunks =
    previousTail.length > 0 &&
    continuationLength > 0 &&
    data.length >= continuationLength &&
    equalBytes(previousTail, marker.subarray(0, previousTail.length)) &&
    equalBytes(
      data.subarray(0, continuationLength),
      marker.subarray(previousTail.length),
    );
  const candidate =
    data.length >= markerLength - 1
      ? data.subarray(data.length - markerLength + 1)
      : concatenateBytes(previousTail, data);
  let tailLength = Math.min(candidate.length, markerLength - 1);
  while (
    tailLength > 0 &&
    !equalBytes(
      candidate.subarray(candidate.length - tailLength),
      marker.subarray(0, tailLength),
    )
  ) {
    tailLength -= 1;
  }
  return {
    opened: opensInChunk || opensAcrossChunks,
    tail: new Uint8Array(candidate.subarray(candidate.length - tailLength)),
  };
}

function containsBytes(data: Uint8Array, needle: Uint8Array): boolean {
  for (let start = 0; start <= data.length - needle.length; start += 1) {
    if (data[start] !== needle[0]) continue;
    let offset = 1;
    while (offset < needle.length && data[start + offset] === needle[offset])
      offset += 1;
    if (offset === needle.length) return true;
  }
  return false;
}

function equalBytes(first: Uint8Array, second: Uint8Array): boolean {
  if (first.length !== second.length) return false;
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) return false;
  }
  return true;
}

function encodeUtf8(value: string): Buffer {
  const buffer = Buffer.allocUnsafe(Buffer.byteLength(value, "utf8"));
  buffer.write(value, 0, "utf8");
  return buffer;
}

function visibleBlankRendition(cell: HeadlessCell): string | undefined {
  if (
    !cell.isInvisible() &&
    (cell.isUnderline() || cell.isStrikethrough() || cell.isOverline())
  )
    return cellSgr(cell);
  if (cell.isInverse())
    return `inverse:${cell.getFgColorMode()}:${cell.getFgColor()}`;
  if (!cell.isBgDefault())
    return `background:${cell.getBgColorMode()}:${cell.getBgColor()}`;
  return undefined;
}

function visibleFrameContent(terminal: HeadlessTerminal): string {
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  const parts: string[] = [];
  let hasVisibleText = false;
  for (let row = 0; row < terminal.rows; row++) {
    const line = buffer.getLine(buffer.baseY + row);
    if (!line) continue;
    for (let col = 0; col < terminal.cols; col++) {
      line.getCell(col, cell);
      if (!cell.getWidth()) continue;
      const chars = cell.isInvisible() ? "" : cell.getChars();
      if (chars.trim()) {
        hasVisibleText = true;
        parts.push(`${row},${col}${cellSgr(cell)}${chars}`);
      } else {
        const rendition = visibleBlankRendition(cell);
        if (rendition) parts.push(`${row},${col}:${rendition} `);
      }
    }
  }
  return hasVisibleText ? parts.join("") : "";
}

function* serializeScreenRows(
  terminal: HeadlessTerminal,
  history = false,
  maxBytes = Infinity,
): Generator<
  void,
  { buffers: Buffer[]; bytes: number; response: TerminalScreenResponse } | null
> {
  const buffer = terminal.buffer.active;
  const rows: string[] = [];
  const parts = [
    history ? `${ESC}c${ESC}[?25l` : `${ESC}[?6l${ESC}[?7l${ESC}[?25l${ESC}[2J`,
  ];
  const buffers: Buffer[] = [];
  let bytes = 0;
  const flush = () => {
    const data = encodeUtf8(parts.join(""));
    parts.length = 0;
    buffers.push(data);
    bytes += data.length;
    return bytes < maxBytes;
  };
  const firstRow = history ? 0 : buffer.baseY;
  const endRow = buffer.baseY + terminal.rows;
  if (history && buffer.getLine(0)?.isWrapped)
    parts.push(" ".repeat(terminal.cols));
  const reusableCell = buffer.getNullCell();
  for (let row = firstRow; row < endRow; row += 1) {
    const line = buffer.getLine(row);
    let text = "";
    let previousSgr = "";
    let activeUrlId = 0;
    if (!history) parts.push(`${ESC}[${row - buffer.baseY + 1};1H`);
    else if (row > 0 && !line?.isWrapped) parts.push("\r\n");
    let width = terminal.cols;
    if (!buffer.getLine(row + 1)?.isWrapped) {
      while (width > 0) {
        const cell = line?.getCell(width - 1, reusableCell);
        if (
          cell &&
          (cell.getChars() !== "" || cell.isBgRGB() || cell.isBgPalette())
        )
          break;
        width -= 1;
      }
    }
    for (let col = 0; col < width; col += 1) {
      const cell = line?.getCell(col, reusableCell);
      if (cell === undefined || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      text += chars;
      const urlId = cellUrlId(cell);
      const link = hyperlinkFor(terminal, urlId);
      const linkedUrlId = link === null ? 0 : urlId;
      if (linkedUrlId !== activeUrlId) {
        if (activeUrlId !== 0) parts.push(HYPERLINK_CLOSE);
        if (link !== null) parts.push(hyperlinkOpen(link));
        activeUrlId = linkedUrlId;
      }
      const sgr = cellSgr(cell);
      if (sgr !== previousSgr) {
        parts.push(sgr);
        previousSgr = sgr;
      }
      if (cell.getChars() === "" && !buffer.getLine(row + 1)?.isWrapped)
        parts.push(`${ESC}[X${ESC}[C`);
      else parts.push(chars);
    }
    if (activeUrlId !== 0) parts.push(HYPERLINK_CLOSE);
    if (row >= buffer.baseY) rows.push(text.trimEnd());
    if ((row - firstRow + 1) % 8 === 0) {
      if (!flush()) return null;
      yield;
    }
  }
  const cursorCell = buffer
    .getLine(buffer.baseY + buffer.cursorY)
    ?.getCell(Math.min(buffer.cursorX, terminal.cols - 1));
  parts.push(
    `${ESC}[0m${ESC}[?6l${ESC}[${buffer.cursorY + 1};${buffer.cursorX + 1}H`,
  );
  const pen = currentPen(terminal);
  if (pen !== null) {
    parts.push(penSgr(pen));
    const penLink = hyperlinkFor(terminal, pen.extended.urlId);
    if (penLink !== null) parts.push(hyperlinkOpen(penLink));
  } else if (cursorCell !== undefined) {
    parts.push(cellSgr(cursorCell));
  }
  parts.push(restoreModes(terminal));
  parts.push(`${ESC}[${buffer.cursorY + 1};${buffer.cursorX + 1}H`);
  if (!flush()) return null;
  return {
    buffers,
    bytes,
    response: {
      rows,
      cursor: { col: buffer.cursorX, row: buffer.cursorY },
      cols: terminal.cols,
      gridRows: terminal.rows,
      truncated: false,
      complete: true,
    },
  };
}

function serializeVisibleScreen(terminal: HeadlessTerminal) {
  const rows = serializeScreenRows(terminal);
  let result = rows.next();
  while (!result.done) result = rows.next();
  if (result.value === null)
    throw new Error("Visible screen serialization exceeded its limit");
  return {
    data: Buffer.concat(result.value.buffers, result.value.bytes),
    response: result.value.response,
  };
}

async function serializeHistory(terminal: HeadlessTerminal, maxBytes: number) {
  const rows = serializeScreenRows(terminal, true, maxBytes);
  let result = rows.next();
  while (!result.done) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    result = rows.next();
  }
  return result.value;
}

export class TerminalScreenState {
  private readonly terminal: HeadlessTerminal;
  private readonly pendingWork: Array<
    | { kind: "base64"; data: string; rendered?: () => void }
    | { kind: "bytes"; data: Uint8Array }
    | { kind: "resize"; cols: number; rows: number }
    | { kind: "read"; read: () => void }
  > = [];
  private pendingWorkBytes = 0;
  private cols: number;
  private rows: number;
  private pending = Promise.resolve();
  private draining = false;
  private nextSeq = 0;
  private valid = true;
  private disposed = false;
  private readonly parserState = createTerminalReplayParserState();
  private partialSequence: Uint8Array = new Uint8Array(0);
  private partialSequenceOverflow = false;
  private replayCompatible = true;
  private readonly replayParser = createTerminalReplayParserState();
  private replayOscCommand = "";
  private replayPreviousByte = 0;
  private readonly replayMetadata = new Map<number, string>();
  private replayCursorStyle = "";
  private replayBatchBytes = 8 * 1024;
  private frameBaseline?: string;
  private synchronizedRenderCallback?: () => void;
  private synchronizedOutputEnableTail: Uint8Array<ArrayBufferLike> =
    new Uint8Array(0);

  constructor(
    cols: number,
    rows: number,
    private readonly captureReplay = false,
  ) {
    this.cols = cols;
    this.rows = rows;
    this.terminal = new Terminal({
      allowProposedApi: true,
      cols,
      rows,
      scrollback: captureReplay ? 10_000 : TERMINAL_SCREEN_STATE_SCROLLBACK,
    });
    this.terminal.loadAddon(new Unicode11Addon());
    this.terminal.unicode.activeVersion = "11";
    for (const identifier of captureReplay ? [0, 1, 2, 7, 9] : []) {
      this.terminal.parser.registerOscHandler(identifier, (payload) => {
        if (payload.length > TERMINAL_SCREEN_STATE_PARTIAL_SEQUENCE_LIMIT)
          this.replayCompatible = false;
        else if (identifier !== 9 || payload.startsWith("4;")) {
          this.replayMetadata.delete(identifier);
          this.replayMetadata.set(
            identifier,
            `${ESC}]${identifier};${payload}${ESC}\\`,
          );
        }
        return false;
      });
    }
  }

  push(seq: number, data: Uint8Array): void {
    if (this.disposed || !this.valid || seq < this.nextSeq) return;
    if (seq !== this.nextSeq) {
      this.invalidate();
      return;
    }
    this.nextSeq += 1;
    this.enqueue({ kind: "bytes", data });
  }

  pushBase64(seq: number, data: string, rendered?: () => void): void {
    if (this.disposed || !this.valid || seq < this.nextSeq) return;
    if (seq !== this.nextSeq) {
      this.invalidate();
      return;
    }
    this.nextSeq += 1;
    this.enqueue({ kind: "base64", data, rendered });
  }

  catchUp(args: {
    chunks: readonly TerminalOutputChunk[];
    nextSeq: number;
    rendered: (seq: number) => (() => void) | undefined;
    truncated: boolean;
  }): boolean {
    if (this.disposed || !this.valid) return false;
    if (this.nextSeq >= args.nextSeq) return true;
    const first = args.chunks[0]?.seq;
    if (
      first === undefined ||
      first > this.nextSeq ||
      (first === this.nextSeq && (first !== 0 || args.truncated))
    )
      return false;
    const missing = args.chunks.filter((chunk) => chunk.seq >= this.nextSeq);
    if (
      missing.length !== args.nextSeq - this.nextSeq ||
      missing.some((chunk, index) => chunk.seq !== this.nextSeq + index)
    )
      return false;
    for (const chunk of missing)
      this.pushBase64(chunk.seq, chunk.dataBase64, args.rendered(chunk.seq));
    return true;
  }

  private trackPartialSequence(data: Uint8Array): void {
    if (this.captureReplay && this.replayCompatible) {
      for (const byte of data) {
        const state = this.replayParser;
        if (
          state.escape === "none" &&
          state.controlString === null &&
          state.utf8Remaining === 0 &&
          byte >= 0x20 &&
          byte <= 0x7e
        ) {
          this.replayPreviousByte = byte;
          continue;
        }
        if (state.controlString === "osc") {
          if (this.replayOscCommand !== ";") {
            if (byte === 0x3b) {
              if (
                !["0", "1", "2", "7", "8", "9", "7791"].includes(
                  this.replayOscCommand,
                )
              )
                this.replayCompatible = false;
              this.replayOscCommand = ";";
            } else if (this.replayOscCommand.length < 8)
              this.replayOscCommand += String.fromCharCode(byte);
            else this.replayCompatible = false;
          }
          advanceTerminalReplayParserByte(state, byte);
          if (!this.replayCompatible) break;
          continue;
        }
        this.replayOscCommand = "";
        const escapeSupported =
          state.escape !== "escape" ||
          [0x5b, 0x5d, 0x3d, 0x3e, 0x63, 0x4d, 0x44, 0x45].includes(byte);
        const modeSupported =
          (byte !== 0x68 && byte !== 0x6c) ||
          /^\?(?:(?:1|6|7|25|45|1000|1002|1003|1004|2004|2026|9001);?)+$/u.test(
            state.csiParameters,
          ) ||
          state.csiParameters === "4";
        const cursorStyle =
          state.escape === "csi" &&
          byte === 0x71 &&
          /^[0-6]? $/u.test(state.csiParameters);
        if (cursorStyle)
          this.replayCursorStyle = `${ESC}[${state.csiParameters}q`;
        const csiSupported =
          state.escape !== "csi" ||
          byte < 0x40 ||
          byte > 0x7e ||
          cursorStyle ||
          ("ABCDEFGHJKLMPSTXZ`acdefhlmnr".includes(String.fromCharCode(byte)) &&
            modeSupported &&
            /^[?0-9;:]*$/u.test(state.csiParameters));
        if (
          !escapeSupported ||
          !csiSupported ||
          state.escape === "csi-ignore" ||
          byte === 0x0e ||
          byte === 0x0f ||
          byte === 0x0b ||
          byte === 0x0c ||
          (state.utf8Remaining === 0 && byte >= 0x80 && byte <= 0x9f) ||
          (byte === 0x0a && this.replayPreviousByte !== 0x0d)
        )
          this.replayCompatible = false;
        if (!this.replayCompatible) break;
        this.replayPreviousByte = byte;
        advanceTerminalReplayParserByte(state, byte);
      }
    }
    if (this.captureReplay) return;
    const scan = { ...this.parserState };
    advanceTerminalReplayParserBytes(this.parserState, data);
    if (isTerminalReplaySafeBoundary(this.parserState)) {
      this.partialSequence = new Uint8Array(0);
      this.partialSequenceOverflow = false;
      return;
    }
    let lastSafe = -1;
    for (let index = 0; index < data.length; index += 1) {
      advanceTerminalReplayParserByte(scan, data[index] ?? 0);
      if (isTerminalReplaySafeBoundary(scan)) lastSafe = index + 1;
    }
    if (lastSafe < 0 && this.partialSequenceOverflow) return;
    const open =
      lastSafe >= 0
        ? data.subarray(lastSafe)
        : concatenateBytes(this.partialSequence, data);
    if (open.length > TERMINAL_SCREEN_STATE_PARTIAL_SEQUENCE_LIMIT) {
      this.partialSequence = new Uint8Array(0);
      this.partialSequenceOverflow = true;
      return;
    }
    this.partialSequence = open.slice();
    this.partialSequenceOverflow = false;
  }

  private invalidate(): void {
    this.valid = false;
    this.clearPendingWork();
  }

  private clearPendingWork(): void {
    for (const work of this.pendingWork) {
      if (work.kind === "read") work.read();
    }
    this.pendingWork.length = 0;
    this.pendingWorkBytes = 0;
  }

  resize(cols: number, rows: number): void {
    if (
      this.disposed ||
      !this.valid ||
      (this.cols === cols && this.rows === rows)
    ) {
      return;
    }
    this.cols = cols;
    this.rows = rows;
    this.enqueue({ kind: "resize", cols, rows });
  }

  private enqueue(
    work:
      | { kind: "base64"; data: string; rendered?: () => void }
      | { kind: "bytes"; data: Uint8Array }
      | { kind: "resize"; cols: number; rows: number }
      | { kind: "read"; read: () => void },
  ): void {
    const bytes =
      work.kind === "resize" || work.kind === "read"
        ? 0
        : work.kind === "bytes"
          ? work.data.byteLength
          : Buffer.byteLength(work.data, "utf8");
    if (
      this.pendingWorkBytes + bytes >
      TERMINAL_SCREEN_STATE_PENDING_BYTES_LIMIT
    ) {
      this.invalidate();
      return;
    }
    this.pendingWorkBytes += bytes;
    this.pendingWork.push(work);
    if (this.draining) return;
    this.draining = true;
    this.pending = this.pending
      .then(
        () =>
          new Promise<void>((resolve, reject) => {
            const drain = () => {
              const next = this.pendingWork.shift();
              if (this.disposed || !this.valid || next === undefined) {
                if (next?.kind === "read") next.read();
                this.clearPendingWork();
                this.draining = false;
                resolve();
                return;
              }
              if (next.kind !== "resize" && next.kind !== "read") {
                this.pendingWorkBytes -=
                  next.kind === "bytes"
                    ? next.data.byteLength
                    : Buffer.byteLength(next.data, "utf8");
              }
              try {
                if (next.kind === "read") {
                  next.read();
                  setImmediate(drain);
                  return;
                }
                if (next.kind === "resize") {
                  this.terminal.resize(next.cols, next.rows);
                  setImmediate(drain);
                  return;
                }
                let data: Uint8Array<ArrayBufferLike> =
                  next.kind === "base64"
                    ? Buffer.from(next.data, "base64")
                    : next.data;
                const batch: Uint8Array<ArrayBufferLike>[] = [data];
                let bytes = data.byteLength;
                while (
                  this.pendingWork.length > 0 &&
                  !(next.kind === "base64" && next.rendered)
                ) {
                  const queued = this.pendingWork[0];
                  if (
                    !queued ||
                    (queued.kind === "base64" && queued.rendered) ||
                    queued.kind === "resize" ||
                    queued.kind === "read"
                  )
                    break;
                  const size =
                    queued.kind === "base64"
                      ? Buffer.byteLength(queued.data, "base64")
                      : queued.data.byteLength;
                  if (bytes + size > this.replayBatchBytes) break;
                  this.pendingWork.shift();
                  this.pendingWorkBytes -=
                    queued.kind === "base64"
                      ? Buffer.byteLength(queued.data, "utf8")
                      : size;
                  batch.push(
                    queued.kind === "base64"
                      ? Buffer.from(queued.data, "base64")
                      : queued.data,
                  );
                  bytes += size;
                }
                if (batch.length > 1) data = Buffer.concat(batch);
                const started = performance.now();
                this.trackPartialSequence(data);
                if (this.captureReplay && !this.replayCompatible) {
                  setImmediate(drain);
                  return;
                }
                const rendered =
                  next.kind === "base64" ? next.rendered : undefined;
                const syncOutputProgress = synchronizedOutputEnableProgress(
                  this.synchronizedOutputEnableTail,
                  data,
                );
                this.synchronizedOutputEnableTail = syncOutputProgress.tail;
                const opensSynchronizedOutput =
                  !this.terminal.modes.synchronizedOutputMode &&
                  syncOutputProgress.opened;
                if (rendered) {
                  this.frameBaseline ??= visibleFrameContent(this.terminal);
                  if (this.terminal.modes.synchronizedOutputMode) {
                    this.synchronizedRenderCallback ??= rendered;
                  }
                } else if (
                  opensSynchronizedOutput ||
                  syncOutputProgress.tail.length > 0
                ) {
                  this.frameBaseline ??= visibleFrameContent(this.terminal);
                } else if (
                  !this.terminal.modes.synchronizedOutputMode &&
                  this.synchronizedRenderCallback === undefined
                ) {
                  this.frameBaseline = undefined;
                }
                this.terminal.write(data, () => {
                  const synchronizedRenderCallback =
                    this.synchronizedRenderCallback;
                  const frameCallback = rendered ?? synchronizedRenderCallback;
                  if (frameCallback && !this.disposed) {
                    if (this.terminal.modes.synchronizedOutputMode) {
                      this.synchronizedRenderCallback ??= frameCallback;
                    } else if (isTerminalReplaySafeBoundary(this.parserState)) {
                      const current = visibleFrameContent(this.terminal);
                      if (current && current !== this.frameBaseline)
                        frameCallback();
                      this.frameBaseline = undefined;
                      this.synchronizedRenderCallback = undefined;
                    } else {
                      this.synchronizedRenderCallback =
                        rendered ?? frameCallback;
                    }
                  }
                  const elapsed = performance.now() - started;
                  if (elapsed > 8)
                    this.replayBatchBytes = Math.max(
                      8 * 1024,
                      Math.floor(this.replayBatchBytes / 2),
                    );
                  else if (elapsed < 4)
                    this.replayBatchBytes = Math.min(
                      64 * 1024,
                      this.replayBatchBytes + 8 * 1024,
                    );
                  setImmediate(drain);
                });
              } catch (error) {
                this.draining = false;
                reject(error);
              }
            };
            setImmediate(drain);
          }),
      )
      .catch(() => {
        this.draining = false;
        this.invalidate();
      });
  }

  snapshot(): Promise<TerminalScreenSnapshot | null> {
    const checkpointSeq = this.nextSeq;
    return this.readQueued(() => this.serializeSnapshot(checkpointSeq));
  }

  private readQueued<T>(read: () => T | null): Promise<T | null> {
    if (this.disposed || !this.valid) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      this.enqueue({
        kind: "read",
        read: () => {
          try {
            resolve(this.disposed || !this.valid ? null : read());
          } catch (error) {
            reject(error);
          }
        },
      });
    });
  }

  private serializeSnapshot(
    checkpointSeq: number,
  ): TerminalScreenSnapshot | null {
    if (this.disposed || !this.valid) return null;
    if (this.partialSequenceOverflow) return null;
    const snapshot = serializeVisibleScreen(this.terminal);
    return {
      ...snapshot.response,
      checkpointSeq,
      dataBase64: (this.partialSequence.length === 0
        ? snapshot.data
        : Buffer.concat([snapshot.data, this.partialSequence])
      ).toString("base64"),
    };
  }

  async replaySnapshot(maxBytes = Infinity): Promise<{
    checkpointSeq: number;
    dataBase64: string;
  } | null> {
    await this.pending;
    if (
      !this.captureReplay ||
      this.disposed ||
      !this.valid ||
      !this.replayCompatible ||
      !isTerminalReplaySafeBoundary(this.replayParser) ||
      this.terminal.buffer.active.type !== "normal" ||
      (this.terminal.buffer.active.getLine(0)?.isWrapped &&
        this.terminal.buffer.active.baseY !== 10_000) ||
      this.terminal.buffer.active.cursorX >= this.terminal.cols
    )
      return null;
    const internalBuffer = readObject(
      readObject(readObject(this.terminal, "_core"), "_bufferService"),
      "buffer",
    );
    const top = readObject(internalBuffer, "scrollTop");
    const bottom = readObject(internalBuffer, "scrollBottom");
    if (typeof top !== "number" || typeof bottom !== "number") return null;
    const buffer = this.terminal.buffer.active;
    const row = buffer.cursorY - (this.terminal.modes.originMode ? top : 0);
    const history = await serializeHistory(this.terminal, maxBytes);
    if (history === null) return null;
    const trailer = encodeUtf8(
      `${ESC}[?6l${ESC}[${top + 1};${bottom + 1}r${restoreModes(this.terminal)}${ESC}[${row + 1};${buffer.cursorX + 1}H${[...this.replayMetadata.values()].join("")}${this.replayCursorStyle}`,
    );
    if (history.bytes + trailer.length >= maxBytes) return null;
    const encoded: string[] = [];
    let carry: Buffer = Buffer.alloc(0);
    for (const buffer of [...history.buffers, trailer]) {
      const data = carry.length === 0 ? buffer : Buffer.concat([carry, buffer]);
      const end = data.length - (data.length % 3);
      encoded.push(data.subarray(0, end).toString("base64"));
      carry = data.subarray(end);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (carry.length > 0) encoded.push(carry.toString("base64"));
    return {
      checkpointSeq: this.nextSeq,
      dataBase64: encoded.join(""),
    };
  }

  promptScreen() {
    return this.readQueued(() => {
      if (this.partialSequenceOverflow) return null;
      const { response } = serializeVisibleScreen(this.terminal);
      return {
        cursor: response.cursor,
        rows: response.rows,
        solidRows: visibleSolidRows(this.terminal),
      };
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearPendingWork();
    this.terminal.dispose();
  }
}

export class TerminalScreenStateCache {
  private readonly states = new Map<string, TerminalScreenState | null>();

  has(terminalId: string): boolean {
    return this.states.get(terminalId) != null;
  }

  isHistoryUnavailable(terminalId: string): boolean {
    return this.states.get(terminalId) === null;
  }

  markHistoryUnavailable(terminalId: string): void {
    if (!this.states.has(terminalId)) this.set(terminalId, null);
  }

  create(terminalId: string, cols: number, rows: number): void {
    if (this.has(terminalId)) return;
    this.set(terminalId, new TerminalScreenState(cols, rows));
  }

  install(terminalId: string, state: TerminalScreenState): void {
    this.remove(terminalId);
    this.set(terminalId, state);
  }

  private set(terminalId: string, state: TerminalScreenState | null): void {
    this.states.delete(terminalId);
    this.states.set(terminalId, state);
    if (this.states.size > TERMINAL_SCREEN_STATE_CACHE_LIMIT) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.remove(oldest);
    }
  }

  private touch(terminalId: string): TerminalScreenState | undefined {
    const state = this.states.get(terminalId);
    if (state == null) return undefined;
    this.states.delete(terminalId);
    this.states.set(terminalId, state);
    return state;
  }

  push(
    terminalId: string,
    cols: number,
    rows: number,
    seq: number,
    data: Uint8Array,
  ): void {
    if (seq === 0) this.create(terminalId, cols, rows);
    const state = this.touch(terminalId);
    if (state === undefined) return;
    state.resize(cols, rows);
    state.push(seq, data);
  }

  pushBase64(
    terminalId: string,
    cols: number,
    rows: number,
    seq: number,
    data: string,
    rendered?: () => void,
  ): void {
    if (seq === 0) this.create(terminalId, cols, rows);
    const state = this.touch(terminalId);
    if (state === undefined) return;
    state.resize(cols, rows);
    state.pushBase64(seq, data, rendered);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.touch(terminalId)?.resize(cols, rows);
  }

  catchUp(
    terminalId: string,
    args: Parameters<TerminalScreenState["catchUp"]>[0],
  ): boolean {
    return this.touch(terminalId)?.catchUp(args) ?? false;
  }

  promptScreen(terminalId: string) {
    return this.touch(terminalId)?.promptScreen() ?? Promise.resolve(null);
  }

  snapshot(terminalId: string) {
    return this.touch(terminalId)?.snapshot() ?? Promise.resolve(null);
  }

  remove(terminalId: string): void {
    const state = this.states.get(terminalId);
    this.states.delete(terminalId);
    state?.dispose();
  }

  dispose(): void {
    for (const state of this.states.values()) state?.dispose();
    this.states.clear();
  }
}
