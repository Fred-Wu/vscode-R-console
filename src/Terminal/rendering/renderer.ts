import { ANSI } from "./ansi";
import { getWrappedLineLayout } from "./inputViewport";

export interface RendererLineHighlighter {
  highlightLines(lines: string[], sourceLineMap?: Array<number | undefined>): string[];
}

type RenderPromptKind = "main" | "cont";

export class Renderer {
  renderedLineCount = 1;
  cursorRowFromTop = 0;
  suggestionStartRow = 0;
  promptText = "R> ";
  promptColor = ANSI.brightGreen;
  promptLen = 3;
  continuationPromptText: string | null = null;
  continuationPromptColor = ANSI.reset;
  private readonly write: (text: string) => void;
  private lineHighlighter: RendererLineHighlighter | undefined;
  private lastSuggestions: string[] = [];
  private lastInputRows = 0;

  constructor(
    write: (text: string) => void,
    lineHighlighter?: RendererLineHighlighter,
    readonly displayWidth: (text: string) => number = text => text.length
  ) {
    this.write = write;
    this.lineHighlighter = lineHighlighter;
  }

  setPrompt(text: string, color: string = ANSI.brightGreen): void {
    this.promptText = text;
    this.promptColor = color;
    this.promptLen = text.length;
  }

  setContinuationPrompt(text: string, color: string = ANSI.reset): void {
    this.continuationPromptText = text;
    this.continuationPromptColor = color;
  }

  clearContinuationPrompt(): void {
    this.continuationPromptText = null;
    this.continuationPromptColor = ANSI.reset;
  }

  renderWithCursor(
    lines: string[],
    cursorRow: number,
    cursorCol: number,
    columns: number,
    sourceLineMap: Array<number | undefined>,
    promptKinds: RenderPromptKind[],
    suggestions: string[] = []
  ): void {
    const highlighted = this.lineHighlighter
      ? this.lineHighlighter.highlightLines(lines, sourceLineMap)
      : lines;
    const safeColumns = Math.max(1, columns);
    const continuationLen = this.continuationPromptText?.length ?? 2;
    const promptLen = promptKinds[cursorRow] === "main" ? this.promptLen : continuationLen;
    const sourceLine = lines[cursorRow] ?? "";
    const caret = getWrappedLineLayout(sourceLine, safeColumns, promptLen, this.displayWidth, cursorCol);
    const continuationPad = 2;
    const getPromptKind = (index: number): RenderPromptKind => promptKinds[index]!;
    const lineRows = highlighted.map((line, idx) => {
      const pLen = getPromptKind(idx) === "main" ? this.promptLen : continuationLen;
      return getWrappedLineLayout(line.replace(/\x1b\[[0-9;]*m/g, ""),
        safeColumns, pLen, this.displayWidth).rows;
    });
    const inputRows = lineRows.reduce((sum, n) => sum + n, 0);
    const prefixRows = lineRows.slice(0, cursorRow).reduce((sum, n) => sum + n, 0);
    const terminalRow = prefixRows + caret.cursorRow;
    this.suggestionStartRow = terminalRow + 1;
    // Rows shared by input and suggestions occupy the same terminal space.
    const totalRows = Math.max(inputRows, this.suggestionStartRow + suggestions.length);
    const sameSuggestions = suggestions.length > 0 &&
      suggestions.length === this.lastSuggestions.length &&
      suggestions.every((line, index) => line === this.lastSuggestions[index]);
    const repaintInputOnly = this.suggestionStartRow === inputRows &&
      sameSuggestions && inputRows === this.lastInputRows &&
      totalRows === this.renderedLineCount;
    this.lastSuggestions = [...suggestions];
    this.lastInputRows = inputRows;
    const previousRows = this.renderedLineCount;
    const clearRenderedArea = (rowCount: number): void => {
      for (let i = 0; i < rowCount; i++) {
        this.write("\x1b[2K");
        if (i < rowCount - 1) {
          this.write("\x1b[1B\r");
        }
      }
    };

    if (totalRows > previousRows) {
      // Blank the current prompt area before growing it. Otherwise, if the
      // render expands at the bottom of the viewport, the transient history/edit
      // rows can be pushed into scrollback before submit clears them.
      this.write("\r");
      if (this.cursorRowFromTop > 0) {
        this.write(`\x1b[${this.cursorRowFromTop}A`);
      }
      clearRenderedArea(previousRows);
      const growth = totalRows - previousRows;
      for (let row = 0; row < growth; row += 1) {
        this.write("\r\n");
      }
      this.renderedLineCount = totalRows;
      this.cursorRowFromTop = this.renderedLineCount - 1;
    }
    const areaRows = this.renderedLineCount;

    // A changed command does not need to repaint a stable suggestion panel.
    // Cursor movements and changed suggestions still use the standard redraw.
    if (repaintInputOnly) {
      this.write("\r");
      if (this.cursorRowFromTop > 0) this.write(`\x1b[${this.cursorRowFromTop}A`);
      for (let row = 0; row < inputRows; row++) {
        this.write("\x1b[2K");
        if (row < inputRows - 1) this.write("\x1b[1B\r");
      }
      if (inputRows > 1) this.write(`\x1b[${inputRows - 1}A\r`);
      highlighted.forEach((line, idx) => {
        if (idx > 0) this.write("\r\n");
        const promptKind = getPromptKind(idx);
        const prompt = promptKind === "main"
          ? `${ANSI.reset}${this.promptColor}${this.promptText}${ANSI.reset}`
          : (this.continuationPromptText === null
              ? " ".repeat(continuationPad)
              : `${ANSI.reset}${this.continuationPromptColor}${this.continuationPromptText}${ANSI.reset}`);
        this.write(prompt + line);
      });
      this.write(`\r\x1b[${caret.cursorColumn}G`);
      this.cursorRowFromTop = terminalRow;
      return;
    }

    this.write("\r");
    if (this.cursorRowFromTop > 0) {
      this.write(`\x1b[${this.cursorRowFromTop}A`);
    }
    clearRenderedArea(areaRows);
    if (areaRows > 1) {
      this.write(`\x1b[${areaRows - 1}A\r`);
    } else {
      this.write("\r");
    }

    highlighted.forEach((line, idx) => {
      if (idx > 0) this.write("\r\n");
      const promptKind = getPromptKind(idx);
      const prompt = promptKind === "main"
        ? `${ANSI.reset}${this.promptColor}${this.promptText}${ANSI.reset}`
        : (this.continuationPromptText === null
            ? " ".repeat(continuationPad)
            : `${ANSI.reset}${this.continuationPromptColor}${this.continuationPromptText}${ANSI.reset}`);
      this.write(prompt + line);
    });

    const deltaUp = inputRows - 1 - terminalRow;
    if (deltaUp > 0) {
      this.write(`\x1b[${deltaUp}A`);
    }
    if (suggestions.length > 0) {
      // The rows are already reserved. Paint only the panel cells over the
      // original input, including any soft wraps below the caret.
      for (const line of suggestions) this.write("\x1b[1B\r" + line);
      this.write(`\x1b[${suggestions.length}A`);
    }
    this.write(`\r\x1b[${caret.cursorColumn}G`);

    this.renderedLineCount = totalRows;
    this.cursorRowFromTop = terminalRow;
  }

  renderFreshWithCursor(
    lines: string[],
    cursorRow: number,
    cursorCol: number,
    columns: number,
    sourceLineMap: Array<number | undefined>,
    promptKinds: RenderPromptKind[]
  ): void {
    const highlighted = this.lineHighlighter
      ? this.lineHighlighter.highlightLines(lines, sourceLineMap)
      : lines;
    const safeColumns = Math.max(1, columns);
    const continuationPad = 2;
    const continuationLen = this.continuationPromptText
      ? this.continuationPromptText.length
      : continuationPad;
    const getPromptKind = (index: number): RenderPromptKind => promptKinds[index]!;

    const lineRows = lines.map((_, idx) => {
      const pLen =
        getPromptKind(idx) === "main"
          ? this.promptLen
          : continuationLen;
      return getWrappedLineLayout(highlighted[idx].replace(/\x1b\[[0-9;]*m/g, ""),
        safeColumns, pLen, this.displayWidth).rows;
    });
    const totalRows = lineRows.reduce((sum, n) => sum + n, 0) || 1;

    this.write("\r");
    highlighted.forEach((line, idx) => {
      if (idx > 0) {
        this.write("\r\n");
      }
      const promptKind = getPromptKind(idx);
      const prompt =
        promptKind === "main"
          ? `${ANSI.reset}${this.promptColor}${this.promptText}${ANSI.reset}`
          : (this.continuationPromptText === null
              ? " ".repeat(continuationPad)
              : `${ANSI.reset}${this.continuationPromptColor}${this.continuationPromptText}${ANSI.reset}`);
      this.write(prompt + line);
    });

    const prefixRows = lineRows.slice(0, cursorRow).reduce((sum, n) => sum + n, 0);
    const pLen =
      getPromptKind(cursorRow) === "main"
        ? this.promptLen
        : continuationLen;
    const caret = getWrappedLineLayout(lines[cursorRow] ?? "", safeColumns, pLen, this.displayWidth, cursorCol);
    const terminalRow = prefixRows + caret.cursorRow;
    const col = caret.cursorColumn;

    const deltaUp = Math.max(0, totalRows - 1 - terminalRow);
    if (deltaUp > 0) {
      this.write(`\x1b[${deltaUp}A`);
    }
    this.write(`\r\x1b[${col}G`);

    this.renderedLineCount = totalRows;
    this.cursorRowFromTop = terminalRow;
  }
}
