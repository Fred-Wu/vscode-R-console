// One overlay belongs to an already displayed draft. Its rows never become
// part of the input renderer's line count or cursor position.
export class InlineOverlay {
  private height = 0;

  constructor(
    readonly text: string,
    readonly cursor: number,
    readonly anchor: number,
    readonly availableRows: number,
    private readonly rowsBelowCaret: number,
    private readonly cursorColumn: number
  ) {}

  paint(lines: string[], wraparound: boolean): string {
    let output = "";
    // IND preserves the column while making room below a prompt near the
    // bottom of the screen.
    const occupied = Math.max(this.rowsBelowCaret, this.height);
    if (lines.length > occupied) {
      output += `\x1b[${occupied}B` + "\x1bD".repeat(lines.length - occupied) + `\x1b[${lines.length}A`;
    }
    // Keep each box row on one physical row even if the display uses a
    // wider Unicode table than the completion list.
    if (wraparound) output += "\x1b[?7l";
    for (const line of lines) {
      // Move past the menu's indentation without overwriting adjacent text.
      const box = line.trimStart();
      output += `\x1b[1B\x1b[${line.length - box.length + 1}G` + box;
    }
    if (wraparound) output += "\x1b[?7h";
    this.height = lines.length;
    // R output may be using the terminal's saved cursor. Return explicitly.
    return output + `\x1b[${this.height}A\x1b[${this.cursorColumn}G`;
  }

  // The normal draft redraw restores covered text. Erase only the extra
  // rows that the panel extended below the draft.
  clear(): string {
    const extra = this.height - this.rowsBelowCaret;
    if (extra <= 0) return "";
    return `\x1b[${this.rowsBelowCaret}B` + "\x1b[1B\x1b[2K".repeat(extra) + `\x1b[${this.height}A`;
  }
}
