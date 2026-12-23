export type DisplayPromptKind = "main" | "cont" | "none";

export type DisplayRenderPlan = {
  lines: string[];
  sourceLineMap: Array<number | undefined>;
  promptKinds: DisplayPromptKind[];
};

export type WindowedRenderPlan = DisplayRenderPlan & {
  cursorRow: number;
  cursorCol: number;
};

export type InputRenderMetrics = {
  columns: number;
  rows?: number;
  promptLen: number;
  continuationPromptLen: number;
  displayWidth?: (text: string) => number;
};

type WrappedCursorMove = {
  row: number;
  col: number;
  moved: boolean;
  preferredColumn: number;
};

// Source offsets are UTF-16 indices. Terminal rows and cells are zero-based.
type VisitCell = (index: number, row: number, column: number, size: number) => void;

export function getWrappedLineLayout(
  line: string,
  columns: number,
  promptLen: number,
  widthOf: (text: string) => number,
  cursorCol = line.length,
  visit?: VisitCell,
  clipped = false
) {
  const width = Math.max(1, columns);
  let row = Math.max(0, Math.ceil(promptLen / width) - 1);
  let col = promptLen - row * width;
  let offset = 0;
  let index = 0;
  let firstInputRow = row;
  let cursorRow = -1;
  let cursorColumn = 0;
  let anchorColumn = col;
  for (const char of line) {
    // A tab advances to the next xterm tab stop, capped at the
    // final cell. It neither wraps nor cancels a pending right-edge wrap.
    const size = char === "\t"
      ? Math.max(0, Math.min(8 - col % 8, width - 1 - col))
      : widthOf(char);
    // A wide character leaves the final cell empty if it cannot fit there.
    if (size > 0 && col + size > width) {
      // Clipping keeps one source line per row. Retain the original tab
      // stops but count cells across the whole line for vertical movement.
      if (clipped) offset += col;
      else row++;
      col = 0;
    }
    if (index === 0) firstInputRow = row;
    if (cursorRow < 0 && index >= cursorCol) {
      cursorRow = row;
      cursorColumn = offset + col;
    }
    visit?.(index, row, offset + col, size);
    col += size;
    // The character after the caret can wrap onto a new physical row.
    if (index < cursorCol) anchorColumn = offset + col;
    index += char.length;
  }
  // Keep the boundary after the last cell distinct from the cell itself.
  // Only the terminal cursor command needs to clamp this position.
  visit?.(index, row, offset + col, 0);
  return {
    rows: row + 1,
    firstInputRow,
    anchorColumn,
    cursorRow: cursorRow < 0 ? row : cursorRow,
    cursorColumn: cursorRow < 0 ? offset + col : cursorColumn,
  };
}

export function getContinuationPromptLength(
  continuationPromptText: string | null
): number {
  const continuationPad = 2;
  return continuationPromptText
    ? continuationPromptText.length
    : continuationPad;
}

export function needsInputWindow(
  lines: string[],
  availableRows: number,
  columns: number,
  promptLen: number,
  continuationPromptLen: number,
  widthOf: (text: string) => number
): boolean {
  if (lines.length > availableRows) return true;
  for (const [index, line] of lines.entries()) {
    availableRows -= getWrappedLineLayout(
      line, columns, index === 0 ? promptLen : continuationPromptLen, widthOf
    ).rows;
    if (availableRows < 0) return true;
  }
  return false;
}

// Windowed rows reserve room for at least one full-width character.
function windowPromptLength(length: number, columns: number): number {
  return length + 2 <= columns ? length : 0;
}

export function moveCursorByRenderedRows(
  lines: string[],
  cursorRow: number,
  cursorCol: number,
  deltaRows: number,
  { columns, rows, promptLen, continuationPromptLen, displayWidth = text => text.length }: InputRenderMetrics,
  preferredColumn?: number
): WrappedCursorMove {
  const clipped = rows !== undefined && needsInputWindow(
    lines, Math.max(1, rows - 1), columns, promptLen, continuationPromptLen, displayWidth
  );
  if (clipped) {
    promptLen = windowPromptLength(promptLen, columns);
    continuationPromptLen = windowPromptLength(continuationPromptLen, columns);
  }
  const layout = (row: number, cursor?: number, visit?: VisitCell) =>
    getWrappedLineLayout(lines[row], columns, row === 0 ? promptLen : continuationPromptLen,
      displayWidth, cursor, visit, clipped);
  const current = layout(cursorRow, cursorCol);
  const column = preferredColumn ?? current.cursorColumn;
  let targetRow = cursorRow;
  let wrappedRow = current.cursorRow + deltaRows;
  // A prompt can occupy whole rows before the first editable position.
  let target = current;
  while (wrappedRow < target.firstInputRow && targetRow > 0) {
    wrappedRow -= target.firstInputRow;
    target = layout(--targetRow);
    wrappedRow += target.rows;
  }
  while (wrappedRow >= target.rows && targetRow < lines.length - 1) {
    wrappedRow -= target.rows;
    target = layout(++targetRow);
    wrappedRow += target.firstInputRow;
  }
  if (wrappedRow < target.firstInputRow || wrappedRow >= target.rows) {
    return { row: cursorRow, col: cursorCol, moved: false, preferredColumn: column };
  }

  // A tab or a wide glyph can span the preferred cell. Land at its
  // source boundary, keeping the preferred column for the next move.
  let targetCol: number | undefined;
  layout(targetRow, undefined, (index, row, col) => {
    if (row === wrappedRow && (targetCol === undefined || col <= column)) targetCol = index;
  });
  return { row: targetRow, col: targetCol ?? 0, moved: true, preferredColumn: column };
}

export function shouldRenderCollapsed(
  historyBrowsing: boolean,
  historyCollapsed: boolean,
  isAtEnd: boolean,
  totalLines: number,
  maxRows: number
): boolean {
  if (historyBrowsing && historyCollapsed) {
    return true;
  }

  return isAtEnd && totalLines > maxRows;
}

function clipViewportLine(
  line: string,
  columns: number,
  promptLen: number,
  focusCol: number | undefined,
  widthOf: (text: string) => number
): { text: string; cursorCol: number } {
  const maxLen = columns - promptLen;
  const focus = focusCol === undefined ? undefined : Math.max(0, Math.min(focusCol, line.length));
  let displayFocus = focus;

  // Moving a slice changes its tab stops. Materialize the original gaps
  // only for clipped display text, keeping source and edit offsets intact.
  if (line.includes("\t")) {
    let expanded = "";
    let offset = 0;
    let start = 0;
    const layout = getWrappedLineLayout(line, columns, promptLen, widthOf, line.length,
      (index, _row, _column, size) => {
        if (line[index] !== "\t") return;
        expanded += line.slice(start, index) + " ".repeat(size);
        start = index + 1;
        if (focus !== undefined && index < focus) offset += size - 1;
      });
    if (layout.rows === 1) return { text: line, cursorCol: focus ?? line.length };
    if (focus !== undefined) displayFocus = focus + offset;
    line = expanded + line.slice(start);
  }
  const total = widthOf(line);
  if (total <= maxLen) {
    return {
      text: line,
      cursorCol: displayFocus ?? line.length,
    };
  }
  // Keep the entire character at the caret visible, including a wide
  // character that would straddle the start of the trailing marker.
  const focusCells = displayFocus === undefined ? 0 : widthOf(line.slice(0, displayFocus));
  const codePoint = displayFocus === undefined ? undefined : line.codePointAt(displayFocus);
  const caretWidth = codePoint === undefined ? 0 : widthOf(String.fromCodePoint(codePoint));
  const marker = maxLen < 4 ? "" : maxLen < 8 ? "…" : "...";
  const usable = maxLen - marker.length;
  const middle = usable - marker.length;
  const beforeCaret = Math.min(Math.floor(middle / 2), middle - caretWidth);
  const desired = focusCells + caretWidth <= usable ? 0 :
    total - focusCells <= usable ? total - usable : focusCells - beforeCaret;
  let start = 0;
  let cells = 0;
  for (const char of line) {
    const size = widthOf(char);
    // Round forward to a character boundary so the reserved tail still fits.
    if (cells >= desired && size > 0) break;
    cells += size;
    start += char.length;
  }
  const prefix = start ? marker : "";
  const take = (budget: number): { text: string; end: number } => {
    let text = "";
    let used = 0;
    let end = start;
    for (const char of line.slice(start)) {
      const size = widthOf(char);
      if (used + size > budget) break;
      text += char;
      used += size;
      end += char.length;
    }
    return { text, end };
  };
  const preview = take(maxLen - prefix.length);
  const slice = preview.end === line.length ? preview : take(usable - prefix.length);
  return {
    text: prefix + slice.text + (slice.end < line.length ? marker : ""),
    cursorCol: prefix.length + Math.max(0, Math.min((displayFocus ?? slice.end) - start, slice.text.length)),
  };
}

function clipInputWindow(
  lines: string[],
  sourceLineMap: Array<number | undefined>,
  cursorRow: number,
  cursorCol: number,
  columns: number,
  promptLen: number,
  continuationPromptLen: number,
  widthOf: (text: string) => number
): WindowedRenderPlan {
  const width = Math.max(1, columns);
  const promptKinds: DisplayPromptKind[] = [];
  const clipped = lines.map((line, index) => {
    const main = sourceLineMap[index] === 0;
    const length = windowPromptLength(main ? promptLen : continuationPromptLen, width);
    promptKinds.push(length ? (main ? "main" : "cont") : "none");
    return clipViewportLine(line, width, length,
      index === cursorRow ? cursorCol : undefined, widthOf);
  });
  return {
    lines: clipped.map(line => line.text),
    cursorRow,
    cursorCol: clipped[cursorRow]?.cursorCol ?? 0,
    sourceLineMap,
    promptKinds,
  };
}

export function buildWindowedRenderPlan(
  allLines: string[],
  cursorRow: number,
  cursorCol: number,
  visibleRowBudget: number,
  columns: number,
  promptLen: number,
  continuationPromptLen: number,
  widthOf: (text: string) => number = text => text.length
): WindowedRenderPlan {
  const totalLines = allLines.length;
  let startLine = Math.max(0, cursorRow - Math.floor(visibleRowBudget / 2));
  let endLine = startLine + visibleRowBudget;

  if (endLine > totalLines) {
    endLine = totalLines;
    startLine = Math.max(0, endLine - visibleRowBudget);
  }

  const windowedLines = allLines.slice(startLine, endLine);
  const sourceLineMap: Array<number | undefined> = windowedLines.map((_, index) => startLine + index);
  const adjustedCursorRow = cursorRow - startLine;
  const lastRow = windowedLines.length - 1;

  // Each marker also hides the source line it replaces.
  if (startLine > 0 && adjustedCursorRow !== 0) {
    windowedLines[0] = `  ▲▲▲ (${startLine + 1} lines above) ▲▲▲`;
    sourceLineMap[0] = undefined;
  }
  if (endLine < totalLines && adjustedCursorRow !== lastRow) {
    windowedLines[lastRow] = `  ▼▼▼ (${totalLines - endLine + 1} lines below) ▼▼▼`;
    sourceLineMap[lastRow] = undefined;
  }

  return clipInputWindow(windowedLines, sourceLineMap, adjustedCursorRow, cursorCol,
    columns, promptLen, continuationPromptLen, widthOf);
}

export function buildCollapsedRenderPlan(
  allLines: string[],
  visibleRowBudget: number,
  columns: number,
  promptLen: number,
  continuationPromptLen: number,
  widthOf: (text: string) => number = text => text.length
): WindowedRenderPlan | undefined {
  const totalLines = allLines.length;
  const lastLine = allLines[totalLines - 1] ?? "";
  if (visibleRowBudget === 1) {
    return clipInputWindow([lastLine], [totalLines - 1], 0, lastLine.length,
      columns, promptLen, continuationPromptLen, widthOf);
  }

  // A head, an ellipsis and a tail require at least three rows.
  if (visibleRowBudget === 2) return undefined;
  const budgetExcludingEllipsis = visibleRowBudget - 1;
  let topCount = Math.max(1, Math.ceil(budgetExcludingEllipsis / 2));
  let bottomCount = Math.max(1, budgetExcludingEllipsis - topCount);
  let hiddenCount = totalLines - topCount - bottomCount;

  if (hiddenCount < 1) {
    let deficit = 1 - hiddenCount;
    while (deficit > 0 && topCount > 1) {
      topCount -= 1;
      deficit -= 1;
    }
    while (deficit > 0 && bottomCount > 1) {
      bottomCount -= 1;
      deficit -= 1;
    }
    hiddenCount = totalLines - topCount - bottomCount;
  }

  if (hiddenCount < 1) {
    return undefined;
  }

  const topLines = allLines.slice(0, topCount);
  const bottomLines = bottomCount > 0 ? allLines.slice(-bottomCount) : [];
  const ellipsis = `  ...... (${hiddenCount} more lines collapsed) ......`;
  const sourceLineMap = [
    ...topLines.map((_, index) => index),
    undefined,
    ...bottomLines.map((_, index) => totalLines - bottomCount + index),
  ];
  return clipInputWindow([...topLines, ellipsis, ...bottomLines], sourceLineMap,
    sourceLineMap.length - 1, lastLine.length, columns, promptLen, continuationPromptLen, widthOf);
}

export function buildSubmissionRenderPlan(
  allLines: string[],
  visibleRowBudget: number,
  columns: number,
  promptLen: number,
  continuationPromptLen: number,
  widthOf: (text: string) => number = text => text.length
): DisplayRenderPlan {
  const safeLines = allLines.length > 0 ? allLines : [""];
  const safeBudget = Math.max(1, visibleRowBudget);
  if (!needsInputWindow(
    safeLines,
    safeBudget,
    columns,
    promptLen,
    continuationPromptLen,
    widthOf
  )) {
    return {
      lines: [...safeLines],
      sourceLineMap: safeLines.map((_, index) => index),
      promptKinds: safeLines.map((_, index) => (index === 0 ? "main" : "cont")),
    };
  }

  const collapsed = buildCollapsedRenderPlan(
    safeLines,
    safeBudget,
    columns,
    promptLen,
    continuationPromptLen,
    widthOf
  );
  return collapsed ?? buildWindowedRenderPlan(
    safeLines,
    0,
    (safeLines[0] ?? "").length,
    safeBudget,
    columns,
    promptLen,
    continuationPromptLen,
    widthOf
  );
}
