export type DisplayRenderPlan = {
  lines: string[];
  sourceLineMap: Array<number | undefined>;
  promptKinds: Array<"main" | "cont">;
};

export type WindowedRenderPlan = DisplayRenderPlan & {
  cursorRow: number;
  cursorCol: number;
};

type CollapsedRenderPlan = {
  multiline: string[];
  inputLine: string;
  inputLineCursorCol: number;
  sourceLineMap: Array<number | undefined>;
  promptKinds: Array<"main" | "cont">;
};

export type InputRenderMetrics = {
  columns: number;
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
  visit?: VisitCell
): { rows: number; anchorColumn: number; cursorRow: number; cursorColumn: number } {
  const width = Math.max(1, columns);
  let row = Math.max(0, Math.ceil(promptLen / width) - 1);
  let col = promptLen - row * width;
  let index = 0;
  let cursorRow = -1;
  let cursorColumn = 1;
  let anchorColumn = col;
  for (const char of line) {
    // A tab advances to the next xterm tab stop, capped at the
    // final cell. It neither wraps nor cancels a pending right-edge wrap.
    const size = char === "\t"
      ? Math.max(0, Math.min(8 - col % 8, width - 1 - col))
      : widthOf(char);
    // A wide character leaves the final cell empty if it cannot fit there.
    if (size > 0 && col + size > width) {
      row++;
      col = 0;
    }
    if (cursorRow < 0 && index >= cursorCol) {
      cursorRow = row;
      cursorColumn = Math.min(width, col + 1);
    }
    visit?.(index, row, col, size);
    col += size;
    // The character after the caret can wrap onto a new physical row.
    if (index < cursorCol) anchorColumn = col;
    index += char.length;
  }
  // At end of input the caret stays on the last cell until the next glyph.
  visit?.(index, row, Math.min(width - 1, col), 0);
  return {
    rows: row + 1,
    anchorColumn,
    cursorRow: cursorRow < 0 ? row : cursorRow,
    cursorColumn: cursorRow < 0 ? Math.min(width, col + 1) : cursorColumn,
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

export function getRenderedRowCount(
  lines: string[],
  columns: number,
  promptLen: number,
  continuationPromptLen: number,
  widthOf: (text: string) => number = text => text.length
): number {
  return lines.reduce((sum, line, index) => sum + getWrappedLineLayout(
    line, columns, index === 0 ? promptLen : continuationPromptLen, widthOf
  ).rows, 0);
}

export function moveCursorByRenderedRows(
  lines: string[],
  cursorRow: number,
  cursorCol: number,
  deltaRows: number,
  { columns, promptLen, continuationPromptLen, displayWidth = text => text.length }: InputRenderMetrics,
  preferredColumn?: number
): WrappedCursorMove {
  const layout = (row: number, cursor?: number, visit?: VisitCell) =>
    getWrappedLineLayout(lines[row], columns, row === 0 ? promptLen : continuationPromptLen,
      displayWidth, cursor, visit);
  const current = layout(cursorRow, cursorCol);
  const column = preferredColumn ?? current.cursorColumn - 1;
  let targetRow = cursorRow;
  let wrappedRow = current.cursorRow + deltaRows;
  let count = current.rows;
  while (wrappedRow < 0 && targetRow > 0) {
    count = layout(--targetRow).rows;
    wrappedRow += count;
  }
  while (wrappedRow >= count && targetRow < lines.length - 1) {
    wrappedRow -= count;
    count = layout(++targetRow).rows;
  }
  if (wrappedRow < 0 || wrappedRow >= count) {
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

function getPromptKindForDisplayLine(
  sourceLineIndex: number | undefined
): "main" | "cont" {
  return sourceLineIndex === 0 ? "main" : "cont";
}

function clipViewportLine(
  line: string,
  columns: number,
  promptLen: number,
  focusCol?: number,
  widthOf: (text: string) => number = text => text.length
): { text: string; cursorCol: number } {
  const safeColumns = Math.max(1, columns || 80);
  const maxLen = Math.max(1, safeColumns - Math.max(0, promptLen));
  const focus = focusCol === undefined ? undefined : Math.max(0, Math.min(focusCol, line.length));
  let displayFocus = focus;

  // Moving a slice changes its tab stops. Materialize the original gaps
  // only for clipped display text, keeping source and edit offsets intact.
  if (line.includes("\t")) {
    let expanded = "";
    let offset = 0;
    let start = 0;
    const layout = getWrappedLineLayout(line, safeColumns, promptLen, widthOf, line.length,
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
  if (maxLen <= 3) {
    return {
      text: ".".repeat(maxLen),
      cursorCol: displayFocus === undefined ? maxLen : Math.min(maxLen, displayFocus),
    };
  }

  const focusCells = displayFocus === undefined ? total : widthOf(line.slice(0, displayFocus));
  // Leave at least two cells for input between the clipping markers.
  const marker = maxLen < 8 ? "…" : "...";
  const usable = maxLen - marker.length;
  const middle = usable - marker.length;
  const beforeCaret = Math.min(Math.floor(middle / 2), middle - 2);
  const desired = displayFocus === undefined || focusCells <= usable ? 0 :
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

function getPromptLengthForDisplayLine(
  promptKind: "main" | "cont",
  promptLen: number,
  continuationPromptLen: number
): number {
  return promptKind === "main" ? promptLen : continuationPromptLen;
}

function clipDisplayLine(
  line: string,
  columns: number,
  promptKind: "main" | "cont",
  promptLen: number,
  continuationPromptLen: number,
  focusCol?: number,
  widthOf: (text: string) => number = text => text.length
): { text: string; cursorCol: number } {
  return clipViewportLine(
    line,
    columns,
    getPromptLengthForDisplayLine(promptKind, promptLen, continuationPromptLen),
    focusCol,
    widthOf
  );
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
  if (visibleRowBudget === 1) {
    const promptKinds: Array<"main" | "cont"> = [cursorRow === 0 ? "main" : "cont"];
    const onlyLine = clipDisplayLine(
      allLines[cursorRow] ?? "",
      columns,
      promptKinds[0],
      promptLen,
      continuationPromptLen,
      cursorCol,
      widthOf
    );
    return {
      lines: [onlyLine.text],
      cursorRow: 0,
      cursorCol: onlyLine.cursorCol,
      sourceLineMap: [cursorRow],
      promptKinds,
    };
  }

  const totalLines = allLines.length;
  let startLine = Math.max(0, cursorRow - Math.floor(visibleRowBudget / 2));
  let endLine = startLine + visibleRowBudget;

  if (endLine > totalLines) {
    endLine = totalLines;
    startLine = Math.max(0, endLine - visibleRowBudget);
  }

  const rawLines = allLines.slice(startLine, endLine);
  const windowedLines = [...rawLines];
  const sourceLineMap: Array<number | undefined> = rawLines.map((_, index) => startLine + index);
  const adjustedCursorRow = cursorRow - startLine;

  if (startLine > 0) {
    windowedLines[0] = `  ▲▲▲ (${startLine} lines above) ▲▲▲`;
    sourceLineMap[0] = undefined;
  }
  if (endLine < totalLines) {
    windowedLines[windowedLines.length - 1] = `  ▼▼▼ (${totalLines - endLine} lines below) ▼▼▼`;
    sourceLineMap[sourceLineMap.length - 1] = undefined;
  }

  if (startLine > 0 && adjustedCursorRow === 0) {
    windowedLines[0] = rawLines[0] ?? "";
    sourceLineMap[0] = startLine;
  }
  if (endLine < totalLines && adjustedCursorRow === windowedLines.length - 1) {
    windowedLines[windowedLines.length - 1] = rawLines[rawLines.length - 1] ?? "";
    sourceLineMap[sourceLineMap.length - 1] = endLine - 1;
  }

  const promptKinds = sourceLineMap.map((sourceLineIndex) =>
    getPromptKindForDisplayLine(sourceLineIndex)
  );
  const clippedLines = windowedLines.map((line, idx) =>
    clipDisplayLine(
      line,
      columns,
      promptKinds[idx]!,
      promptLen,
      continuationPromptLen,
      idx === adjustedCursorRow ? cursorCol : undefined,
      widthOf
    )
  );
  const cursorLine = clippedLines[adjustedCursorRow];

  return {
    lines: clippedLines.map((line) => line.text),
    cursorRow: adjustedCursorRow,
    cursorCol: cursorLine?.cursorCol ?? 0,
    sourceLineMap,
    promptKinds,
  };
}

export function buildCollapsedRenderPlan(
  allLines: string[],
  visibleRowBudget: number,
  columns: number,
  promptLen: number,
  continuationPromptLen: number,
  widthOf: (text: string) => number = text => text.length
): CollapsedRenderPlan | undefined {
  const totalLines = allLines.length;

  if (visibleRowBudget === 1) {
    const sourceLineIndex = allLines.length - 1;
    const promptKinds: Array<"main" | "cont"> = [
      sourceLineIndex === 0 ? "main" : "cont"
    ];
    const onlyLine = clipDisplayLine(
      allLines[sourceLineIndex] ?? "",
      columns,
      promptKinds[0],
      promptLen,
      continuationPromptLen,
      (allLines[sourceLineIndex] ?? "").length,
      widthOf
    );
    return {
      multiline: [],
      inputLine: onlyLine.text,
      inputLineCursorCol: onlyLine.cursorCol,
      sourceLineMap: [sourceLineIndex],
      promptKinds,
    };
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
  const promptKinds = sourceLineMap.map((sourceLineIndex) =>
    getPromptKindForDisplayLine(sourceLineIndex)
  );

  const visibleLines = [...topLines, ellipsis, ...bottomLines];
  const clippedVisibleLines = visibleLines.map((line, idx) =>
    clipDisplayLine(
      line,
      columns,
      promptKinds[idx]!,
      promptLen,
      continuationPromptLen,
      idx === visibleLines.length - 1 ? line.length : undefined,
      widthOf
    )
  );

  return {
    multiline: clippedVisibleLines.slice(0, -1).map((line) => line.text),
    inputLine: clippedVisibleLines[clippedVisibleLines.length - 1]?.text ?? "",
    inputLineCursorCol: clippedVisibleLines[clippedVisibleLines.length - 1]?.cursorCol ?? 0,
    sourceLineMap,
    promptKinds,
  };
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
  const totalRows = getRenderedRowCount(
    safeLines,
    columns,
    promptLen,
    continuationPromptLen,
    widthOf
  );

  if (totalRows <= safeBudget) {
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
  if (collapsed) {
    return {
      lines: [...collapsed.multiline, collapsed.inputLine],
      sourceLineMap: collapsed.sourceLineMap,
      promptKinds: collapsed.promptKinds,
    };
  }

  const windowed = buildWindowedRenderPlan(
    safeLines,
    0,
    (safeLines[0] ?? "").length,
    safeBudget,
    columns,
    promptLen,
    continuationPromptLen,
    widthOf
  );
  return {
    lines: windowed.lines,
    sourceLineMap: windowed.sourceLineMap,
    promptKinds: windowed.promptKinds,
  };
}
