import { ANSI } from "./ansi";
import {
  getWrappedLineLayout,
  type DisplayPromptKind,
  type DisplayRenderPlan,
  type WindowedRenderPlan,
} from "./inputViewport";

export interface RendererLineHighlighter {
  highlightLines(lines: string[], sourceLineMap?: Array<number | undefined>): string[];
}

export type InputRenderPlan = DisplayRenderPlan & {
  inputRows: number;
  caretRow: number;
  caretColumn: number;
  anchorColumn: number;
};

export class Renderer {
  renderedLineCount = 1;
  cursorRowFromTop = 0;
  promptText = "R> ";
  promptColor = ANSI.brightGreen;
  promptLen = 3;
  continuationPromptText: string | null = null;
  continuationPromptColor = ANSI.reset;
  private readonly write: (text: string) => void;
  private lineHighlighter: RendererLineHighlighter | undefined;
  private lastSeparatePanel: string[] = [];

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

  styledPrompts(): Record<DisplayPromptKind, string> {
    return {
      main: ANSI.reset + this.promptColor + this.promptText + ANSI.reset,
      cont: this.continuationPromptText === null
        ? "  " : ANSI.reset + this.continuationPromptColor + this.continuationPromptText + ANSI.reset,
      none: "",
    };
  }

  layoutInput(input: WindowedRenderPlan, columns: number): InputRenderPlan {
    const { lines, cursorRow, cursorCol, sourceLineMap, promptKinds } = input;
    const lengths = { main: this.promptLen, cont: this.continuationPromptText?.length ?? 2, none: 0 };
    let inputRows = 0, caretRow = 0, caretColumn = 1, anchorColumn = 1;
    lines.forEach((line, index) => {
      const promptLen = lengths[promptKinds[index]];
      const layout = getWrappedLineLayout(line, columns, promptLen, this.displayWidth,
        index === cursorRow ? cursorCol : line.length);
      if (index === cursorRow) {
        caretRow = inputRows + layout.cursorRow;
        caretColumn = Math.min(Math.max(1, columns), layout.cursorColumn + 1);
        anchorColumn = layout.anchorColumn;
      }
      inputRows += layout.rows;
    });
    return { lines, sourceLineMap, promptKinds, inputRows, caretRow, caretColumn, anchorColumn };
  }

  renderWithCursor(plan: InputRenderPlan, suggestions: string[] = []): void {
    const { inputRows, caretRow } = plan;
    const panelTop = caretRow + 1;
    const totalRows = Math.max(inputRows, panelTop + suggestions.length);
    // An unchanged panel can stay in place only if repainting the input
    // touches none of its rows.
    const separatePanel = panelTop === inputRows && suggestions.length > 0;
    const keepPanel = separatePanel && totalRows === this.renderedLineCount &&
      suggestions.length === this.lastSeparatePanel.length &&
      suggestions.every((line, index) => line === this.lastSeparatePanel[index]);

    this.write("\r");
    if (this.cursorRowFromTop > 0) this.write("\x1b[" + this.cursorRowFromTop + "A");
    const previousRows = keepPanel ? inputRows : this.renderedLineCount;
    for (let row = 0; row < previousRows; row++) {
      if (row > 0) this.write("\x1b[1B\r");
      this.write("\x1b[2K");
    }
    // Grow only after blanking the previous render, so transient input and
    // suggestions cannot enter scrollback at the bottom of the terminal.
    const areaRows = keepPanel ? inputRows : Math.max(previousRows, totalRows);
    for (let row = previousRows; row < areaRows; row++) this.write("\r\n\x1b[2K");
    if (areaRows > 1) this.write("\x1b[" + (areaRows - 1) + "A");

    this.renderFreshWithCursor(plan);
    if (!keepPanel && suggestions.length > 0) {
      // Overwrite just the panel's cells on the existing physical rows.
      // Cursor motion preserves soft wraps and never scrolls the input.
      for (const line of suggestions) this.write("\x1b[1B\r" + line);
      this.write("\x1b[" + suggestions.length + "A\r\x1b[" + plan.caretColumn + "G");
    }
    this.renderedLineCount = totalRows;
    this.lastSeparatePanel = separatePanel ? suggestions : [];
  }

  renderFreshWithCursor(plan: InputRenderPlan): void {
    const { lines, sourceLineMap, promptKinds, inputRows, caretRow, caretColumn } = plan;
    const highlighted = this.lineHighlighter
      ? this.lineHighlighter.highlightLines(lines, sourceLineMap)
      : lines;
    const prompts = this.styledPrompts();

    this.write("\r");
    highlighted.forEach((line, index) => {
      if (index > 0) this.write("\r\n");
      this.write(prompts[promptKinds[index]] + line);
    });
    const deltaUp = inputRows - 1 - caretRow;
    if (deltaUp > 0) this.write("\x1b[" + deltaUp + "A");
    this.write("\r\x1b[" + caretColumn + "G");

    this.renderedLineCount = inputRows;
    this.cursorRowFromTop = caretRow;
    this.lastSeparatePanel = [];
  }
}
