const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createTerminal } = require("../helpers/inline-terminal.cjs");

const item = label => ({ label, insertText: label, replaceStart: 0, snapshotInput: "", snapshotCursor: 0, source: "session" });

function openPrintCompletionForResize(t, input) {
  const { terminal, screen } = createTerminal(t, 100, 24, "tab");
  terminal.promptVisible = true;
  terminal.rProcess = {};
  terminal.isSessionProtocolActive = () => false;
  terminal.syncReplayTerminalSize = () => screen.resize(terminal.dimensions.columns, terminal.dimensions.rows);
  terminal.buildTerminalReplay = () => ({ lines: [""] });
  terminal.inputState.insertText(input);
  const cursor = input.indexOf("print") + 5;
  terminal.inputState.cursorPosition = cursor;
  const choices = Array.from({ length: 20 }, (_, i) => ({
    ...item("print." + i), replaceStart: terminal.inputState.cursorCol - 5,
    snapshotInput: terminal.inputState.currentLine, snapshotCursor: terminal.inputState.cursorCol,
  }));
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries(choices);
  terminal.renderInput();
  terminal.applyKeyAction({ type: "tab" });
  const buffer = screen.buffer.active;
  const line = row => buffer.getLine(buffer.baseY + row).translateToString(true);
  assert.ok(terminal.inlineCompletion.visible);
  assert.match(line(buffer.cursorY), /print$/);
  return { terminal, buffer, line, cursor, choices };
}

for (const rows of [7, 8, 9]) {
  test(`resizing to ${rows} rows keeps the same draft and panel as reopening Tab`, t => {
    const input = "test <- function(x) {\n\n  print\n  }";
    const { terminal, buffer, line, cursor } = openPrintCompletionForResize(t, input);
    terminal.setDimensions({ columns: 80, rows });
    const check = () => {
      assert.deepEqual([buffer.baseY, buffer.cursorY, buffer.cursorX], [0, 2, 10]);
      assert.equal(line(0), "R> test <- function(x) {");
      assert.equal(line(2), "     print");
      assert.match(line(3), /^     }   ╭─/);
      assert.match(line(2 + terminal.inlineSuggestionRowCount), /╰─/);
    };
    check();
    const resized = Array.from({ length: rows }, (_, i) => line(i));
    terminal.applyKeyAction({ type: "page", dir: "down" });
    check();
    terminal.applyKeyAction({ type: "escape" });
    assert.equal(line(3), "     }");
    assert.equal(terminal.inputState.text, input);
    assert.equal(terminal.inputState.cursorPosition, cursor);
    terminal.applyKeyAction({ type: "tab" });
    assert.deepEqual(Array.from({ length: rows }, (_, i) => line(i)), resized);
  });
}

test("a tabbed draft reaching the right edge stays beside the panel after resize", t => {
  const input = "{\n  print\n\tx <- 12345678909\n  }";
  const { terminal, buffer, line } = openPrintCompletionForResize(t, input);
  terminal.setDimensions({ columns: 24, rows: 13 });
  for (let i = 0; i < 3; i++) {
    assert.equal(buffer.baseY, 0);
    assert.equal(line(buffer.cursorY), "     print");
    assert.match(line(buffer.cursorY + 1), /^╭─+╮9$/);
    terminal.applyKeyAction({ type: "arrow", dir: "down" });
  }
  terminal.applyKeyAction({ type: "escape" });
  assert.equal(line(2), "        x <- 12345678909");
  assert.equal(terminal.inputState.text, input);
});

test("resizing to a window with no input below the caret paints the draft only once", t => {
  const input = "{\n\tx\t+\tx\t+\tx\t+\tprint\n}";
  const { terminal, buffer } = openPrintCompletionForResize(t, input);
  const render = t.mock.method(terminal.renderer, "renderWithCursor");
  terminal.setDimensions({ columns: 24, rows: 7 });
  assert.equal(render.mock.callCount(), 1);
  assert.ok(buffer.baseY <= 1);
  assert.equal(terminal.inputState.text, input);
});

for (const columns of [12, 24, 80]) {
  test("resizing to " + columns + " columns keeps wrapped drafts out of scrollback during selection", t => {
    const indent = columns === 12 ? "  " : "\t";
    const value = columns === 12 ? "1234" : "1".repeat(columns - 12);
    const assignments = ["a", "b", "c", "d"].map(name => indent + name + " <- " + value);
    const input = ["{", "  print", ...assignments, "}"].join("\n");
    const { terminal, buffer, line, cursor, choices } = openPrintCompletionForResize(t, input);
    terminal.setDimensions({ columns, rows: 8 });
    for (let i = 0; i <= 3; i++) {
      if (i) terminal.applyKeyAction({ type: "arrow", dir: "down" });
      assert.equal(terminal.inlineCompletion.current(), choices[i]);
      assert.equal(buffer.baseY, 0);
      assert.ok(terminal.renderer.renderedLineCount <= 8);
      assert.match(line(buffer.cursorY), /print$/);
      assert.ok(line(buffer.cursorY + 1).includes("╭"));
      assert.ok(line(buffer.cursorY + terminal.inlineSuggestionRowCount).includes("╰"));
    }
    assert.equal(terminal.inputState.text, input);
    assert.equal(terminal.inputState.cursorPosition, cursor);
  });
}

test("Tab and Down keep the closing brace beside the panel and Escape restores the draft", t => {
  for (const height of [24, 7]) {
    const { terminal, screen } = createTerminal(t, 80, height, "tab");
    const input = "test <- function(x) {\n\n  print\n  }";
    terminal.inputState.insertText(input);
    const cursor = input.indexOf("print") + 5;
    terminal.inputState.cursorPosition = cursor;
    terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([
      { label: "Functions" }, item("print"), item("print.Date"),
    ]);
    terminal.renderInput();
    const buffer = screen.buffer.active;
    const rows = () => Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true));
    const before = rows();
    assert.equal(before[3], "     }");
    for (const action of [{ type: "tab" }, { type: "arrow", dir: "down" }]) {
      terminal.applyKeyAction(action);
      assert.match(rows()[3], /^     }   ╭─/);
      assert.deepEqual([buffer.cursorY, buffer.cursorX], [2, 10]);
    }
    terminal.applyKeyAction({ type: "escape" });
    assert.deepEqual(rows(), before);
    assert.equal(terminal.inputState.text, input);
    assert.equal(terminal.inputState.cursorPosition, cursor);
  }
});

test("opening and navigating suggestions leave the displayed draft and its layout intact", t => {
  const { terminal, screen } = createTerminal(t, 80, 24, "tab");
  const input = "{\n  print\n  keep <- 123\n}";
  terminal.inputState.insertText(input);
  terminal.inputState.cursorPosition = input.indexOf("print") + 5;
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) =>
    onInlineEntries(Array.from({ length: 20 }, (_, i) => item("print." + i)));
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const before = [buffer.cursorY, buffer.cursorX];
  const inputRows = terminal.renderer.renderedLineCount;
  const render = t.mock.method(terminal.renderer, "renderWithCursor");
  const plan = t.mock.method(terminal, "buildCurrentInputRenderPlan");
  const display = terminal.writeEmitter.fire;
  let writes = "";
  terminal.writeEmitter.fire = text => { writes += text; display(text); };
  for (const action of [{ type: "tab" }, { type: "arrow", dir: "down" }, { type: "page", dir: "down" }]) {
    writes = "";
    terminal.applyKeyAction(action);
    assert.ok(writes.includes("╭"));
    assert.doesNotMatch(writes, /R> |keep <-|\x1b\[2K/);
    assert.equal(render.mock.callCount(), 0);
    assert.equal(plan.mock.callCount(), 0);
    assert.equal(terminal.renderer.renderedLineCount, inputRows);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], before);
    assert.equal(buffer.baseY, 0);
  }
  terminal.applyKeyAction({ type: "escape" });
  assert.match(buffer.getLine(2).translateToString(true), /keep <- 123$/);
});

test("a growing and shrinking panel leaves a full viewport of input in place", t => {
  const { terminal, screen } = createTerminal(t, 80, 12);
  const input = ["f <- function() {", "  print", ...Array.from({ length: 8 }, (_, i) => "x <- " + i), "}"];
  terminal.inputState.insertText(input.join("\n"));
  terminal.inputState.cursorPosition = input[0].length + 1 + input[1].length;
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, i) => buffer.getLine(i).translateToString(true));
  const before = rows();
  for (const count of [1, 20, 1]) {
    terminal.inlineCompletion.set(Array.from({ length: count }, (_, i) => item("print" + i)), terminal.inlineCompletion.token);
    terminal.renderInput();
    const visible = rows();
    assert.equal(buffer.baseY, 0);
    assert.equal(buffer.cursorY, 1);
    assert.ok(visible[2].startsWith(before[2] + "╭"));
    const bottom = count === 1 ? 5 : 10;
    assert.ok(visible[bottom].includes("╰"));
    assert.deepEqual(visible.slice(bottom + 1), before.slice(bottom + 1));
  }
  terminal.applyKeyAction({ type: "escape" });
  assert.deepEqual(rows(), before);
});

test("multiline suggestions preserve both sides of the panel and uncover input on click", t => {
  const { terminal, screen } = createTerminal(t, 80, 24);
  terminal.inputState.insertText("mean(\n  x <- 1" + " ".repeat(58) + "# keep\n  y <- 2");
  terminal.inputState.cursorPosition = "mean(".length;
  const entry = { ...item("na.rm = "), snapshotInput: "mean(", snapshotCursor: 5 };
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const line = i => buffer.getLine(buffer.baseY + i).translateToString(true);
  const before = [line(1), line(2)];
  terminal.inlineCompletion.set([{ label: "Arguments" }, entry], terminal.inlineCompletion.token);
  terminal.renderInput();
  assert.match(line(0), /mean\($/);
  assert.match(line(1), /^     x ╭─+╮  # keep$/);
  assert.match(line(2), /^     y │ Arguments/);
  const suggestionRow = Array.from({ length: 12 }, (_, i) =>
    buffer.getLine(buffer.baseY + i).translateToString(true)).findIndex(line =>
    line.includes("na.rm")) + 1;
  assert.ok(suggestionRow > 0);
  assert.equal(terminal.inlineCompletion.hitTest(suggestionRow - terminal.inlineBoxTop, 14), entry,
    `hit target: row=${suggestionRow}, top=${terminal.inlineBoxTop}, cursor=${buffer.cursorY}, selected=${terminal.inlineCompletion.selected}`);
  terminal.applyKeyAction({ type: "mouse", pressed: true, row: suggestionRow, col: 14 });
  terminal.applyKeyAction({ type: "mouse", pressed: false, row: suggestionRow, col: 14 });
  assert.equal(terminal.accepted, entry);
  assert.deepEqual([line(1), line(2)], before);
});

test("painting an overlay restores the caret at a full column and before a wrapped wide character", t => {
  for (const [prefix, suffix, caret] of [
    ["x".repeat(21), "\nafter", [0, 23]],
    ["x".repeat(20), "漢" + "z".repeat(23), [1, 0]],
  ]) {
    const { terminal, screen } = createTerminal(t, 24, 16);
    terminal.inputState.insertText(prefix + suffix);
    terminal.inputState.cursorPosition = prefix.length;
    terminal.renderInput();
    const buffer = screen.buffer.active;
    assert.deepEqual([buffer.cursorY, buffer.cursorX], caret);
    terminal.inlineCompletion.set([item("candidate")], terminal.inlineCompletion.token);
    terminal.renderInput();
    assert.ok(buffer.getLine(buffer.cursorY + 1).translateToString(true).includes("╭"));
    assert.deepEqual([buffer.cursorY, buffer.cursorX], caret);
    terminal.applyKeyAction({ type: "escape" });
    assert.deepEqual([buffer.cursorY, buffer.cursorX], caret);
  }
});

test("a wider host glyph cannot wrap the overlay onto the next row or change R's wrap mode", t => {
  const loadSource = require("../helpers/load-source.cjs");
  const { InlineCompletion } = loadSource("src/Terminal/completion/inlineCompletion.ts");
  for (const wrap of [true, false]) {
    const { terminal, screen } = createTerminal(t, 24, 10);
    terminal.terminalState = screen;
    if (!wrap) terminal.writeEmitter.fire("\x1b[?7l");
    // Model different Unicode tables in replay and the display. The host
    // renders each wide character in two cells, the list expects one.
    terminal.inlineCompletion = new InlineCompletion({ wcwidth: () => 1 });
    terminal.inputState.insertText("{\n  print\n}");
    terminal.inputState.cursorPosition = "{\n  print".length;
    terminal.renderInput();
    const buffer = screen.buffer.active;
    const rows = () => Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true));
    const before = rows();
    terminal.inlineCompletion.set([item("print." + "漢".repeat(12)), item("print.Date")], terminal.inlineCompletion.token);
    for (let i = 0; i < 2; i++) {
      if (i) terminal.applyKeyAction({ type: "arrow", dir: "down" });
      else terminal.renderInput();
      assert.deepEqual([buffer.baseY, buffer.cursorY, buffer.cursorX], [0, 1, 10]);
      assert.ok(rows()[4].includes("print.Date"));
      assert.equal(screen.modes.wraparoundMode, wrap);
    }
    terminal.applyKeyAction({ type: "escape" });
    assert.deepEqual(rows(), before);
  }
});

test("a package refresh clears suggestions after resizing into a windowed draft", t => {
  const loadSource = require("../helpers/load-source.cjs");
  const { Terminal } = require("@xterm/headless");
  const screen = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const { RTerminal } = loadSource("src/Terminal/rTerminal.ts", {
    vscode: {
      EventEmitter: class { fire(text) { screen._core._writeBuffer.writeSync(text); } },
      window: { activeColorTheme: { kind: 2 }, onDidChangeActiveColorTheme() {} },
      ColorThemeKind: { Light: 1, Dark: 2 },
      extensions: { all: [] },
      workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }), onDidChangeConfiguration() {} },
    },
    "./history": { HistoryManager: class { load() {} setSearchNoDuplicates() {} } },
    "./rTerminal/lang": { RTermLang: class {
      constructor(options) { this.options = options; }
      cancelCompletion() {}
      updateInput() {}
    } },
  });
  const terminal = new RTerminal({ rArgs: [] }, "", undefined, undefined, { folder: __dirname });
  t.after(() => { terminal.terminalState.dispose(); screen.dispose(); });
  Object.assign(terminal, { mode: "ready", promptReady: true, promptKind: "main", rProcess: {}, lastWriteEndedWithNewline: true });
  terminal.showPrompt();
  const input = "a <- 1\nb <- 2\nc <- 3\nd <- 4\ne <- 5\n  print\n  a\n  b\n  c";
  terminal.inputState.insertText(input);
  terminal.inputState.cursorPosition = input.indexOf("print") + 5;
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true));
  for (const height of [9, 7]) {
    terminal.inlineCompletion.set(Array.from({ length: 20 }, (_, i) => item("print." + i)), terminal.inlineCompletion.token);
    terminal.renderInput();
    screen.resize(24, height);
    terminal.setDimensions({ columns: 24, rows: height });
    assert.ok(rows().some(line => line.includes("╭")));
    terminal.lang.options.onPackagesChanged();
    assert.equal(terminal.inlineCompletion.visible, false);
    assert.equal(terminal.inlineMouseReporting, false);
    assert.ok(!rows().some(line => line.includes("╭") || line.includes("╰")));
    assert.match(rows()[buffer.baseY + buffer.cursorY], /print$/);
    assert.equal(terminal.inputState.text, input);
  }
});

test("wrapped input stays on its original rows through an inline completion", t => {
  const { terminal, screen } = createTerminal(t, 24, 16);
  const text = "x".repeat(20) + "mean(" + "z".repeat(116) + "END_OF_LINE";
  terminal.inputState.insertText(text);
  terminal.inputState.cursorPosition = 22;
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, i) =>
    buffer.getLine(buffer.baseY + i).translateToString(true));
  const before = rows();
  assert.equal(before[6], "END_OF_LINE");
  terminal.inlineCompletion.set([{ ...item("data = "), snapshotInput: text, snapshotCursor: 22 }],
    terminal.inlineCompletion.token);
  terminal.renderInput();
  assert.match(rows()[2], /^╭─+╮z$/);
  assert.ok(rows()[3].includes("data = "));
  assert.equal(rows()[6], before[6]);
  terminal.applyKeyAction({ type: "escape" });
  assert.deepEqual(rows(), before);
  assert.equal(terminal.inputState.text, text);
});

test("wrapped syntax highlighting survives beside and underneath the completion panel", t => {
  const { terminal, screen } = createTerminal(t, 24, 16);
  const loadSource = require("../helpers/load-source.cjs");
  const { Renderer } = loadSource("src/Terminal/rendering/renderer.ts");
  const { ConsoleSyntax } = loadSource("src/Terminal/rendering/consoleSyntax.ts", {
    "./syntaxTheme": { SyntaxTheme: class {
      resolveDefaultForegroundAnsi() { return "\x1b[37m"; }
      resolveSemanticTokenToAnsi() { return "\x1b[32m"; }
      resolveBracketPairAnsi() { return "\x1b[33m"; }
    } },
  });
  terminal.syntax = new ConsoleSyntax(() => {});
  terminal.renderer = new Renderer(text => terminal.writeEmitter.fire(text), terminal.syntax);
  terminal.inputState.insertText("variable_" + "x".repeat(48));
  terminal.inputState.cursorPosition = 4;
  terminal.renderInput();
  terminal.inlineCompletion.set([item("candidate")], terminal.inlineCompletion.token);
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const prefix = buffer.getLine(0).getCell(3);
  assert.equal(prefix.getFgColor(), 2);
  const checkStyle = cell => {
    assert.equal(cell.getChars(), "x");
    assert.equal(cell.getFgColorMode(), prefix.getFgColorMode());
    assert.equal(cell.getFgColor(), prefix.getFgColor());
  };
  checkStyle(buffer.getLine(1).getCell(23));
  terminal.applyKeyAction({ type: "escape" });
  checkStyle(buffer.getLine(1).getCell(0));
  checkStyle(buffer.getLine(2).getCell(0));
});


test("an overlay opened at the bottom scrolls only enough to fit and leaves no stale rows", t => {
  const { terminal, screen } = createTerminal(t, 80, 12, "tab");
  const input = "{\n  print\n  }";
  terminal.inputState.insertText(input);
  terminal.inputState.cursorPosition = input.indexOf("print") + 5;
  terminal.writeEmitter.fire("history\r\n".repeat(9));
  terminal.renderInput();
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) =>
    onInlineEntries(Array.from({ length: 20 }, (_, i) => item("print." + i)));
  const buffer = screen.buffer.active;
  const lines = () => Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true));
  const before = lines().filter(Boolean);
  terminal.applyKeyAction({ type: "tab" });
  const afterOpen = buffer.baseY;
  assert.equal(afterOpen, terminal.inlineSuggestionRowCount - 1);
  for (let i = 0; i < 3; i++) {
    terminal.applyKeyAction({ type: "arrow", dir: "down" });
    assert.equal(buffer.baseY, afterOpen);
    assert.equal(lines()[buffer.baseY + buffer.cursorY], "     print");
    assert.match(lines()[11], /^     }   ╭/);
  }
  terminal.applyKeyAction({ type: "escape" });
  assert.deepEqual(lines().filter(Boolean), before);
});

test("editing with the overlay open keeps the closing brace on the next line", t => {
  for (const rows of [7, 12, 24]) {
    const { terminal, screen } = createTerminal(t, 80, rows, "tab");
    const input = "test <- function(x) {\n\n  prin\n  }";
    terminal.inputState.insertText(input);
    terminal.inputState.cursorPosition = input.indexOf("prin") + 4;
    terminal.lang.handleAutocomplete = ({ onInlineEntries }) =>
      onInlineEntries(Array.from({ length: 20 }, (_, i) => item("print." + i)));
    terminal.renderInput();
    terminal.applyKeyAction({ type: "tab" });
    terminal.applyKeyAction({ type: "text", text: "t" });
    const buffer = screen.buffer.active;
    const line = i => buffer.getLine(buffer.baseY + i).translateToString(true);
    assert.equal(line(2), "     print");
    assert.match(line(3), /^     }   ╭/);
    const height = terminal.inlineSuggestionRowCount;
    terminal.applyKeyAction({ type: "page", dir: "down" });
    assert.ok(terminal.inlineCompletion.scrollStart > 0);
    assert.equal(terminal.inlineSuggestionRowCount, height);
    assert.match(line(3), /^     }   ╭/);
    terminal.applyKeyAction({ type: "escape" });
    assert.equal(line(3), "     }");
    assert.equal(terminal.inputState.text, input.replace("prin", "print"));
  }
});
