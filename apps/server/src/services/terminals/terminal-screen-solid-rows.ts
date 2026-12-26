import type { Terminal } from "@xterm/headless";

export const SOLID_WHITESPACE_CELL = "·";

export function visibleSolidRows(terminal: Terminal): string[] {
  const buffer = terminal.buffer.active;
  const rows: string[] = [];
  for (let row = 0; row < terminal.rows; row += 1) {
    const line = buffer.getLine(buffer.baseY + row);
    let text = "";
    for (let col = 0; col < terminal.cols; col += 1) {
      const cell = line?.getCell(col);
      if (cell === undefined || cell.getWidth() === 0) continue;
      const chars = cell.getChars();
      if (chars === "" || cell.isDim()) {
        text += " ".repeat(Array.from(chars || " ").length);
      } else if (chars.trim() === "") {
        text += SOLID_WHITESPACE_CELL.repeat(Array.from(chars).length);
      } else {
        text += chars;
      }
    }
    rows.push(text.trimEnd());
  }
  return rows;
}
