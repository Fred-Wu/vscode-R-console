const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { Terminal } = require("@xterm/headless");
const loadSource = require("../helpers/load-source.cjs");
const { InlineCompletion } = loadSource("src/Terminal/completion/inlineCompletion.ts");
const widthTerminal = new Terminal({ cols: 20, rows: 2 });
const unicode = widthTerminal._core.unicodeService;
after(() => widthTerminal.dispose());

const item = label => ({ label, insertText: label, replaceStart: 0, snapshotInput: "", snapshotCursor: 0, source: "session" });

const { createTerminal } = require("../helpers/inline-terminal.cjs");

test("a wrapped emoji below the caret stays aligned through completion and dismissal", t => {
  const { terminal, screen } = createTerminal(t, 24, 10, "tab");
  const input = "print\n# " + "🙂".repeat(10);
  terminal.handleInput("\x1b[200~" + input + "\x1b[201~");
  terminal.handleInput("\x01\x1b[A\x05");
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: buffer.length }, (_, i) =>
    buffer.getLine(i).translateToString(true)).filter(Boolean);
  const before = ["R> print", "   # " + "🙂".repeat(9), "🙂"];
  assert.deepEqual(rows(), before);
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([item("print"), item("print.Date")]);
  terminal.handleInput("\t\x1b[B");
  assert.equal(terminal.inlineBoxTop, 2);
  assert.match(rows()[1], /^╭─+╮$/);
  terminal.handleInput("\x1b");
  assert.deepEqual(rows(), before);
  assert.equal(terminal.inputState.text, input);
  assert.deepEqual([buffer.cursorY, buffer.cursorX], [0, 8]);
});

test("Up and Delete after dismissing completions edit the cell above the original caret", t => {
  for (const [columns, first, target] of [[12, "x <- pri4", "4"], [80, 'x <- "🙂x"', "x"]]) {
    const { terminal, screen } = createTerminal(t, columns, 10, "tab");
    const source = first + "\ny <- pri";
    terminal.lang.handleAutocomplete = ({ onInlineEntries }) =>
      onInlineEntries([item("print"), item("print.Date")]);
    terminal.handleInput("\x1b[200~" + source + "\x1b[201~");
    const buffer = screen.buffer.active;
    const column = buffer.cursorX;
    assert.equal(buffer.getLine(0).getCell(column).getChars(), target);
    terminal.handleInput("\t\x1b[B");
    assert.ok(buffer.getLine(2).translateToString(true).includes("╭"));
    terminal.handleInput("\x1b");
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [1, column]);
    terminal.handleInput("\x1b[A");
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [0, column]);
    assert.equal(terminal.inputState.currentChar, target);
    terminal.handleInput("\x1b[3~");
    const position = first.lastIndexOf(target);
    assert.equal(terminal.inputState.text, source.slice(0, position) + source.slice(position + 1));
  }
});

test("the input and panel follow Unicode setting changes after clearing the terminal", t => {
  const { terminal, screen, setUnicodeVersion } = createTerminal(t, 80, 12, "tab", { unicodeVersion: "6" });
  terminal.rHistory.resetIndex = () => {};
  terminal.handleInput('\x1b[200~"🙂"; pri\x1b[201~');
  terminal.handleInput("\x0c");
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([item("print🙂")]);
  terminal.handleInput("\t");
  const buffer = screen.buffer.active;
  for (const [version, column] of [["6", 11], ["11", 12], ["6", 11]]) {
    setUnicodeVersion(version);
    assert.equal(buffer.cursorX, column);
    assert.equal(buffer.getLine(1).getCell(column - 1).getChars(), "╭");
    assert.equal(buffer.getLine(2).getCell(column + 58).getChars(), "│");
    assert.equal(terminal.terminalState.unicode.activeVersion, version);
  }
});

test("Delete at a clipping boundary shows the character being removed and its successor", t => {
  for (const [columns, prefix, target] of [[12, " print", "("], [12, "abcdx", "漢"], [24, "x".repeat(18), "("]]) {
    const { terminal, screen } = createTerminal(t, columns, 5, "tab");
    const tail = "123456789)\n2\n3\n4\n5";
    terminal.inputState.insertText(prefix + target + tail);
    terminal.inputState.cursorPosition = prefix.length;
    terminal.renderInput();
    const buffer = screen.buffer.active;
    const underCaret = () => buffer.getLine(buffer.baseY + buffer.cursorY).getCell(buffer.cursorX).getChars();
    assert.equal(underCaret(), target);
    terminal.handleInput("\x1b[3~");
    assert.equal(terminal.inputState.text, prefix + tail);
    assert.equal(underCaret(), "1");
  }
});

test("windowed and collapsed drafts stay within terminals as narrow as the prompt", t => {
  for (const columns of [2, 3, 4]) {
    const { terminal, screen } = createTerminal(t, columns, 5, "tab");
    const input = "abc漢def\n2\n3\n4\n5\nend";
    terminal.inputState.insertText(input);
    const buffer = screen.buffer.active;
    for (const cursor of [input.length, 3, input.length]) {
      terminal.inputState.cursorPosition = cursor;
      for (let i = 0; i < 3; i++) {
        terminal.renderInput();
        assert.equal(buffer.baseY, 0);
        assert.ok(terminal.renderer.renderedLineCount < screen.rows);
        if (cursor === 3) assert.equal(buffer.getLine(buffer.cursorY).getCell(buffer.cursorX).getChars(), "漢");
      }
    }
    assert.equal(terminal.inputState.text, input);
  }
});

test("Enter after overlay dismissal submits the original tabbed Unicode source and replays only its echo", async t => {
  for (const [value, echo] of [["漢字", '        "漢字")'], ["漢".repeat(32), '        "漢漢漢漢漢漢...']]) {
    const { terminal, screen } = createTerminal(t, 24, 5, "tab");
    delete terminal.handleEnterKey;
    const commands = [];
    terminal.rProcess = {};
    terminal.sessionHostConnected = true;
    terminal.runtimeBackend = {
      hasCapability: () => false,
      canUseSessionCommands: () => true,
      sendSessionCommand(_, command) { commands.push(command); return true; },
    };
    terminal.rHistory.resetIndex = () => {};
    terminal.rHistory.push = () => {};
    terminal.lang.refreshCompletionContextDocument = async () => {};
    terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([item("print"), item("print.Date")]);
    const source = 'print(\n\t"' + value + '")';
    terminal.handleInput("\x1b[200~" + source + "\x1b[201~");
    terminal.handleInput("\x01\x1b[A\x05\x1b[D");
    const rows = () => {
      const buffer = screen.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i).translateToString(true)).filter(Boolean);
    };
    const before = rows();
    terminal.handleInput("\t");
    assert.match(rows()[1], /╭/);
    assert.deepEqual(terminal.buildTerminalReplay().lines, [""]);
    terminal.handleInput("\x1b");
    assert.deepEqual(rows(), before);
    assert.deepEqual(commands, []);
    terminal.handleInput("\r");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(commands, [{ type: "submit", code: source }]);
    assert.deepEqual(rows(), ["R> print(", echo]);
    screen.reset();
    assert.deepEqual(rows(), []);
    terminal.restoreTerminalState();
    assert.deepEqual(rows(), ["R> print(", echo]);
  }
});

test("saved replay distinguishes wide-character wrap padding from a real space", t => {
  for (const unicodeVersion of ["6", "11"]) {
    const { terminal } = createTerminal(t, 20, 10, "tab", { unicodeVersion });
    const { terminal: restored, screen } = createTerminal(t, 80, 10, "tab", { unicodeVersion });
    const lines = ["🙂", " 🙂", "漢", " 漢", "e\u0301漢"].map(value => 'R> x <- "1234567890' + value + 'foo"');
    terminal.writeEmitter.fire(lines.join("\r\n") + "\r\n");
    const { ui } = terminal.exportPersistentState({ options: terminal.options, runtime: {} });
    assert.deepEqual(ui.replay.lines, [...lines, ""]);
    assert.equal(ui.replay.cursorRow, 2 * lines.length);
    assert.equal(ui.replay.finalRow, ui.replay.cursorRow);
    restored.applyPersistedUiSnapshot(ui);
    restored.restoreTerminalState();
    const buffer = screen.buffer.active;
    assert.deepEqual(lines.map((_, i) => buffer.getLine(i).translateToString(true)), lines);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [lines.length, 0]);
  }
});

test("replaying narrow tab stops and wrapped Unicode output restores the cursor cell", t => {
  const { terminal, screen } = createTerminal(t, 12, 8);
  const buffer = screen.buffer.active;
  for (const text of ["R> abcdef\tx\r\n", "R> abcdef\tx", "漢字".repeat(4) + "abc", "e\u0301".repeat(14) + "z"]) {
    terminal.terminalState.reset();
    screen.reset();
    terminal.writeEmitter.fire(text);
    const snapshot = () => [
      buffer.cursorY, Math.min(screen.cols - 1, buffer.cursorX),
      ...Array.from({ length: screen.rows }, (_, i) => buffer.getLine(i).translateToString(true)),
    ];
    const before = snapshot();
    screen.reset();
    terminal.restoreTerminalState();
    assert.deepEqual(snapshot(), before, text);
  }
});

test("package invalidation uncovers the draft before Enter resumes submission", t => {
  const { terminal, screen } = createTerminal(t, 80, 24, "tab");
  const input = 'print\n        message("second line")';
  terminal.handleInput("\x1b[200~" + input + "\x1b[201~");
  terminal.handleInput("\x1b[A");
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, i) =>
    buffer.getLine(buffer.baseY + i).translateToString(true));
  const before = rows();
  const caret = [buffer.cursorY, buffer.cursorX];
  let publish;
  const entries = [{ ...item("print"), snapshotInput: "print", snapshotCursor: 5 }];
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => {
    publish = onInlineEntries;
    publish(entries);
  };
  terminal.handleInput("\t");
  assert.ok(rows()[1].includes("╭") && !rows()[1].includes("message"));
  terminal.lang.options.onPackagesChanged();
  publish(entries);
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(terminal.inlineMouseReporting, false);
  assert.deepEqual(rows(), before);
  assert.deepEqual([buffer.cursorY, buffer.cursorX], caret);
  assert.equal(terminal.inputState.text, input);
  assert.equal(terminal.submitted, undefined);
  terminal.handleInput("\r");
  assert.equal(terminal.submitted, input);
});

test("package invalidation cancels suggestions without drawing a hidden prompt", t => {
  const { terminal, screen } = createTerminal(t);
  terminal.inputState.insertText("pri");
  terminal.inlineCompletion.set([item("print")], terminal.inlineCompletion.token);
  terminal.promptVisible = false;
  terminal.lang.options.onPackagesChanged();
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(screen.buffer.active.getLine(0).translateToString(true), "");
});

test("pasted tabs in wrapped input keep the displayed choice and its mouse target aligned", t => {
  const { terminal, screen } = createTerminal(t, 24, 10, "tab");
  const input = 'print\n\tmessage("hello!")';
  terminal.handleInput("\x1b[200~" + input + "\x1b[201~");
  const buffer = screen.buffer.active;
  assert.deepEqual([buffer.cursorY, buffer.cursorX], [2, 1]);
  terminal.handleInput("\x1b[A");
  assert.equal(terminal.inputState.cursorRow, 1, "first Up stays within the wrapped line");
  terminal.handleInput("\x1b[A\x05");
  assert.equal(terminal.inputState.cursorPosition, 5);
  const rows = () => Array.from({ length: screen.rows }, (_, i) =>
    buffer.getLine(buffer.baseY + i).translateToString(true));
  const choices = ["print", "print.AsIs", "print.by", "print.default", "print.Date"].map(label =>
    ({ ...item(label), insertText: label + "()", snapshotInput: "print", snapshotCursor: 5 }));
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([{ label: "Functions" }, ...choices]);
  terminal.lang.recordCompletion = () => {};
  delete terminal.applyCompletion;
  terminal.handleInput("\t");
  const row = rows().findIndex(line => line.includes("│ print ")) + 1;
  assert.ok(row > 0);
  terminal.handleInput("\x1b[<0;5;" + row + "M\x1b[<0;5;" + row + "m");
  assert.equal(terminal.inputState.text, 'print()\n\tmessage("hello!")');
  assert.deepEqual(rows().filter(Boolean), ["R> print()", '        message("hello!"', ")"]);
  assert.equal(buffer.baseY, 0);
});

test("tabs follow physical stops after prompts, wide characters and soft wraps", t => {
  const { terminal, screen } = createTerminal(t, 80, 10);
  const buffer = screen.buffer.active;
  for (const [prefix, row, col] of [["\t", 0, 11], ["abc漢\t", 0, 19], ["x".repeat(78) + "\t", 1, 11]]) {
    const input = prefix + "pri";
    terminal.inputState.reset();
    terminal.inputState.insertText(input);
    terminal.inlineCompletion.set([item("print")], terminal.inlineCompletion.token);
    terminal.renderInput();
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [row, col]);
    assert.equal(buffer.getLine(row + 1).getCell(col - 1).getChars(), "╭");
    terminal.handleInput("\x1b");
    assert.equal(terminal.inputState.text, input);
  }
});

test("clipping a tabbed line keeps its caret and never wraps into the panel", t => {
  const { terminal, screen } = createTerminal(t, 16, 5);
  const input = "a\tb\tcXY\tprint";
  terminal.inputState.insertText(input);
  terminal.inlineCompletion.set([item("print")], terminal.inlineCompletion.token);
  const buffer = screen.buffer.active;
  for (let i = 0; i < 2; i++) {
    terminal.renderInput();
    assert.equal(buffer.baseY, 0);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [0, 15]);
    assert.match(buffer.getLine(0).translateToString(true), /print$/);
    assert.match(buffer.getLine(1).translateToString(true), /^╭─+╮$/);
  }
  terminal.handleInput("\x1b");
  assert.equal(terminal.inputState.text, input);
  assert.equal(terminal.inputState.cursorPosition, input.length);
});

test("vertical movement preserves the preferred cell across a tab and an exact-width line", t => {
  const { terminal, screen } = createTerminal(t, 16, 8);
  const input = "short\n\t12345678";
  terminal.handleInput("\x1b[200~" + input + "\x1b[201~");
  const buffer = screen.buffer.active;
  assert.deepEqual([buffer.cursorY, buffer.cursorX], [1, 15]);
  terminal.handleInput("\x1b[A");
  assert.equal(terminal.inputState.cursorPosition, 5);
  terminal.handleInput("\x1b[B");
  assert.equal(terminal.inputState.cursorPosition, input.length);
  terminal.handleInput("\x1b[A\x1b[D\x1b[B");
  assert.equal(terminal.inputState.cursorCol, 0, "column seven falls inside the tab");
  terminal.handleInput("\x1b[A");
  assert.equal(terminal.inputState.cursorPosition, 4);
});

test("a two-row input window leaves room for the entire compact panel", t => {
  const { terminal, screen } = createTerminal(t, 80, 6);
  const input = "a <- 1\nb <- 2\nprint";
  terminal.inputState.insertText(input);
  terminal.inlineCompletion.set([item("print")], terminal.inlineCompletion.token);
  terminal.renderInput();
  const buffer = screen.buffer.active;
  assert.equal(buffer.baseY, 0);
  assert.equal(buffer.cursorY, 1);
  assert.match(buffer.getLine(1).translateToString(true), /print$/);
  assert.match(buffer.getLine(5).translateToString(true), /╰─+╯$/);
  terminal.handleInput("\x1b");
  assert.equal(terminal.inputState.text, input);
});

test("opening a compact panel reports all hidden lines above the visible draft", t => {
  const { terminal, screen } = createTerminal(t, 80, 8, "tab");
  const input = "1\n2\n3\n4\n5\nprint\n7";
  terminal.handleInput("\x1b[200~" + input + "\x1b[201~");
  terminal.handleInput("\x1b[A\x05");
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([item("print")]);
  const buffer = screen.buffer.active;
  const row = i => buffer.getLine(buffer.baseY + i).translateToString(true);
  const before = Array.from({ length: screen.rows }, (_, i) => row(i));
  terminal.handleInput("\t");
  assert.match(row(0), /4 lines above/);
  assert.equal(row(1).trim(), "5");
  assert.equal(row(2).trim(), "print");
  assert.match(row(3), /^\s+7\s+╭/);
  terminal.handleInput("\x1b");
  assert.deepEqual(Array.from({ length: screen.rows }, (_, i) => row(i)), before);
});

test("a compact panel uses the last available row without windowing the input", t => {
  const { terminal, screen } = createTerminal(t, 80, 7, "tab");
  const input = "test <- function(x) {\n\n  print\n  }";
  terminal.handleInput("\x1b[200~" + input + "\x1b[201~");
  terminal.handleInput("\x1b[A\x05");
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, i) => buffer.getLine(i).translateToString(true));
  const before = rows();
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([
    { label: "Functions" }, item("print"), item("print.AsIs"),
  ]);
  for (const key of ["\t", "\x1b[B"]) {
    terminal.handleInput(key);
    assert.equal(buffer.baseY, 0);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [2, 10]);
    assert.deepEqual(rows().slice(0, 3), before.slice(0, 3));
    assert.match(rows()[3], /^     }   ╭─/);
    assert.match(rows()[6], /╰─+╯$/);
  }
  terminal.handleInput("\x1b");
  assert.deepEqual(rows(), before);
});

test("pending inline results cannot reopen the panel after switching to Quick Pick", t => {
  const settings = { completionUI: "inline" };
  const { terminal } = createTerminal(t, 80, 24, "typing", settings);
  terminal.inputState.insertText("mea");
  let publish;
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => { publish = onInlineEntries; };
  terminal.requestInlineCompletion(true);
  settings.completionUI = "quickPick";
  publish([{ ...item("mean"), snapshotInput: "mea", snapshotCursor: 3 }]);
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(Boolean(terminal.inlineMouseReporting), false);
  assert.equal(terminal.inputState.text, "mea");
});

test("static fallback keeps its typed inline prefix through asynchronous presentation", t => {
  for (const [source, prefix] of [
    ["make_data()$alp", "alp"],
    ['make_data()[["al', "al"],
  ]) {
    const { terminal } = createTerminal(t, 80, 24, "typing",
      { "completion.staticAnalysis": true });
    terminal.inputState.insertText(source);
    terminal.lang.handleAutocomplete = ({ onInlineEntries }) => {
      onInlineEntries([{ ...item("alpha"), replaceStart: source.length - prefix.length,
        snapshotInput: source, snapshotCursor: source.length }]);
    };
    terminal.requestInlineCompletion(true);
    assert.equal(terminal.inlineCompletion.visible, true, source);
    assert.equal(terminal.inlineCompletion.resultQuery, prefix,
      "presentation must use the reconstructed static context, not the rejecting runtime parser");
    assert.equal(terminal.inlineCompletion.query, prefix, source);
  }
});

test("inline selection follows the shared ranking including R identifier case", () => {
  const { rankCompletionEntries, toCompletionQuickPickItems } = loadSource('src/Language/completion.ts', { vscode: {
    QuickPickItemKind: { Separator: -1 }, CompletionItemKind: { Function: 2, Field: 4, Variable: 5 },
  } });
  const panel = new InlineCompletion(unicode);
  const entries = ['Alpha', 'alpha'].map(label => ({ label, insertText: label, source: 'session', kind: 5 }));
  for (const [query, expected] of [['alpha', 'alpha'], ['Alpha', 'Alpha'], ['ALPHA', 'Alpha']]) {
    const context = { kind: 'default', prefix: query, replaceStart: 0, snapshotInput: query, snapshotCursor: query.length };
    panel.set(toCompletionQuickPickItems(rankCompletionEntries(entries, query, context), context), panel.token, query);
    assert.equal(panel.current().insertText, expected);
    assert.equal(panel.selected, 0);
  }
});

test("data-context refinements reset manual selection only when the query changes", () => {
  const panel = new InlineCompletion(unicode);
  const field = item('$(symbol-field) col.name');
  const fn = item('$(symbol-function) as.numeric');
  const choices = [{ label: 'Fields' }, field, { label: 'Functions' }, fn];
  panel.set([{ label: 'Functions' }, fn], panel.token, '.');
  panel.set(choices, panel.token, '.N');
  assert.equal(panel.current(), field);
  assert.equal(panel.selected, 0);

  panel.move(1);
  panel.set(choices, panel.invalidate(), '.N');
  assert.equal(panel.current(), fn, 'same-query updates preserve explicit navigation');
  panel.set(choices, panel.invalidate(), '.n');
  assert.equal(panel.current(), field, 'editing the query clears manual selection');
  panel.set(choices, panel.invalidate(), '.n');
  assert.equal(panel.current(), field, 'later results do not revive the old manual selection');

  panel.clear();
  panel.set([{ label: 'Functions' }, fn], panel.token, '.N');
  panel.set(choices, panel.token, '.N');
  assert.equal(panel.current(), field, 'automatically selected partial results do not override the final list order');
});

test("multiline input and suggestions share the viewport across redraw and dismissal", t => {
  const { terminal, screen } = createTerminal(t, 80, 12);
  const input = Array.from({ length: 10 }, (_, i) => i === 9 ? "mea" : "x <- " + i).join("\n");
  terminal.inputState.insertText(input);
  terminal.inlineCompletion.set(Array.from({ length: 20 }, (_, i) => item("mean" + i)), terminal.inlineCompletion.token);
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const before = Array.from({ length: 12 }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true));
  assert.ok(before.some(line => line.includes("╭")));
  assert.ok(before.some(line => line.includes("╰")));
  assert.match(buffer.getLine(buffer.baseY + buffer.cursorY).translateToString(true), /mea$/);
  assert.ok(terminal.renderer.renderedLineCount <= 12);
  const baseY = buffer.baseY;
  terminal.renderInput();
  assert.equal(buffer.baseY, baseY, "redrawing must not push the panel into scrollback");
  assert.deepEqual(Array.from({ length: 12 }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true)), before);
  terminal.applyKeyAction({ type: "escape" });
  assert.equal(terminal.inputState.text, input);
  assert.ok(!Array.from({ length: 12 }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true)).join("\n").includes("│"));
});

test("a full input viewport keeps its rows when the panel grows and shrinks over them", t => {
  const { terminal, screen } = createTerminal(t, 80, 12);
  const lines = ["f <- function(x) {", "  print", ...Array.from({ length: 8 }, (_, i) => "x <- " + i), "}"];
  terminal.inputState.insertText(lines.join("\n"));
  terminal.inputState.cursorPosition = lines[0].length + 1 + lines[1].length;
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, i) => buffer.getLine(i).translateToString(true));
  const before = rows();
  const choices = Array.from({ length: 20 }, (_, i) => item("print" + i));
  for (const size of [1, 20, 1]) {
    terminal.inlineCompletion.set(choices.slice(0, size), terminal.inlineCompletion.token);
    terminal.renderInput();
    const visible = rows();
    assert.equal(buffer.baseY, 0);
    assert.equal(buffer.cursorY, 1);
    assert.equal(terminal.renderer.renderedLineCount, lines.length);
    assert.ok(visible[2].startsWith(before[2] + "╭"));
    const bottom = size === 1 ? 5 : 10;
    assert.ok(visible[bottom].includes("╰"));
    assert.deepEqual(visible.slice(bottom + 1), before.slice(bottom + 1));
  }
  terminal.applyKeyAction({ type: "escape" });
  assert.deepEqual(rows(), before);
});

test("a narrow terminal clips each windowed input row to its actual width", t => {
  const { terminal, screen } = createTerminal(t, 12, 8);
  const line = "a".repeat(19);
  terminal.inputState.insertText([line, line, line].join("\n"));
  terminal.inputState.cursorPosition = 2 * (line.length + 1) + 2;
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, i) => buffer.getLine(i).translateToString(true));
  const before = rows();
  terminal.inlineCompletion.set([item("abc")], terminal.inlineCompletion.token);
  terminal.renderInput();
  assert.equal(buffer.baseY, 0);
  assert.equal(buffer.cursorY, 2);
  assert.match(rows()[3], /^╭─+╮$/);
  assert.match(rows()[6], /^╰─+╯$/);
  terminal.applyKeyAction({ type: "escape" });
  assert.equal(buffer.baseY, 0);
  assert.deepEqual(rows(), before);
});

test("clicking the visible suggestion still works after the panel shrinks", t => {
  const { terminal, screen } = createTerminal(t);
  terminal.inputState.insertText("a");
  const choices = Array.from({ length: 20 }, (_, i) => ({ ...item("alpha" + i), snapshotInput: "a", snapshotCursor: 1 }));
  terminal.inlineCompletion.set(choices, terminal.inlineCompletion.token);
  terminal.renderInput();
  terminal.inlineCompletion.set([choices[0]], terminal.inlineCompletion.token);
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const row = Array.from({ length: 24 }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true)).findIndex(line => line.includes("alpha0")) + 1;
  assert.ok(row > 0);
  terminal.applyKeyAction({ type: "mouse", pressed: true, row, col: 8 });
  terminal.applyKeyAction({ type: "mouse", pressed: false, row, col: 8 });
  assert.equal(terminal.accepted, choices[0]);
});

test("a panel that cannot fit releases Enter and mouse reporting", t => {
  for (const [columns, rows] of [[11, 24], [80, 4]]) {
    const { terminal } = createTerminal(t, columns, rows);
    terminal.inputState.insertText("mea");
    terminal.inlineCompletion.set([{ ...item("mean"), snapshotInput: "mea", snapshotCursor: 3 }], terminal.inlineCompletion.token);
    terminal.renderInput();
    assert.equal(terminal.inlineCompletion.visible, false);
    assert.equal(Boolean(terminal.inlineMouseReporting), false);
    terminal.applyKeyAction({ type: "enter" });
    assert.equal(terminal.accepted, undefined);
    assert.equal(terminal.submitted, "mea");
  }
});

test("wide and combining characters fit the panel without moving the input cursor or mouse targets", t => {
  for (const label of ["字段名称", "姓名".repeat(30), "𠀀".repeat(30), "e\u0301".repeat(40), "a".repeat(31) + "姓名"]) {
    const { terminal, screen } = createTerminal(t, 40, 24);
    terminal.inputState.insertText("df$");
    const choice = {
      ...item(label), snapshotInput: "df$", snapshotCursor: 3,
      description: "变量", detail: "详细信息".repeat(20),
    };
    terminal.inlineCompletion.set([{ label: "列名称".repeat(20) }, choice], terminal.inlineCompletion.token);
    terminal.renderInput();
    const buffer = screen.buffer.active;
    assert.equal(buffer.cursorY, 0, label);
    assert.equal(buffer.cursorX, 6, label);
    assert.equal(buffer.getLine(buffer.baseY).translateToString(true), "R> df$");
    assert.equal(terminal.renderer.renderedLineCount, 7);
    const labelRow = buffer.getLine(buffer.baseY + 3).translateToString(true);
    assert.ok(labelRow.includes(label === "字段名称" ? label : "…"), "preserve short labels and mark truncation");
    for (let row = 1; row < 7; row++) {
      const line = buffer.getLine(buffer.baseY + row);
      assert.equal(line.isWrapped, false, label);
      assert.equal(line.getCell(0).getChars(), row === 1 ? "╭" : row === 6 ? "╰" : "│");
      assert.equal(line.getCell(38).getChars(), row === 1 ? "╮" : row === 6 ? "╯" : "│");
      assert.equal(line.getCell(39).getChars(), "");
    }
    terminal.renderInput();
    assert.equal(buffer.cursorY, 0, "stable redraw keeps the caret beside the input");
    terminal.applyKeyAction({ type: "mouse", pressed: true, row: 4, col: 8 });
    terminal.applyKeyAction({ type: "mouse", pressed: false, row: 4, col: 8 });
    assert.equal(terminal.accepted, choice);
  }
});

test("Escape cancels both delayed results and the typing debounce before a panel appears", async t => {
  const { terminal } = createTerminal(t);
  terminal.inputState.insertText("mea");
  let publish;
  let requests = 0;
  terminal.lang.handleAutocomplete = async ({ onInlineEntries }) => {
    requests++;
    publish = onInlineEntries;
  };
  terminal.requestInlineCompletion(true);
  terminal.applyKeyAction({ type: "escape" });
  publish([{ ...item("mean"), snapshotInput: "mea", snapshotCursor: 3 }]);
  assert.equal(terminal.inlineCompletion.visible, false);
  terminal.escPendingClear = false;
  terminal.scheduleInlineCompletion();
  terminal.applyKeyAction({ type: "escape" });
  assert.equal(terminal.inlineCompletionTimer, undefined);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(requests, 1);
  assert.equal(terminal.inputState.text, "mea");
});

test("Tab mode refreshes an open list on edits without opening one for ordinary typing", async t => {
  const { terminal } = createTerminal(t, 80, 24, "tab");
  let publish;
  let requestedInput;
  terminal.lang.handleAutocomplete = async ({ input, onInlineEntries }) => {
    requestedInput = input.currentLine;
    publish = onInlineEntries;
  };
  terminal.applyKeyAction({ type: "text", text: "df$a" });
  assert.equal(terminal.inlineCompletionTimer, undefined);
  terminal.inlineCompletion.set([{ ...item("alpha"), snapshotInput: "df$a", snapshotCursor: 4 }], terminal.inlineCompletion.token);
  terminal.renderInput();
  terminal.applyKeyAction({ type: "text", text: "z" });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(requestedInput, "df$az");
  publish([]);
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(terminal.inlineMouseReporting, false);
  terminal.applyKeyAction({ type: "tab" });
  const choices = ["aztec", "azimuth"].map(label => ({
    ...item(label), snapshotInput: "df$az", snapshotCursor: 5,
  }));
  publish(choices);
  terminal.applyKeyAction({ type: "arrow", dir: "down" });
  terminal.applyKeyAction({ type: "tab" });
  assert.equal(terminal.accepted, choices[1], "Tab accepts the selected entry when the list is open");
});

test("Enter refreshes stale visible suggestions without submitting input", t => {
  for (const trigger of ["tab", "typing"]) {
    const { terminal } = createTerminal(t, 80, 24, trigger);
    terminal.inputState.insertText("mea");
    terminal.inlineCompletion.set([{ ...item("mean"), snapshotInput: "mea", snapshotCursor: 3 }],
      terminal.inlineCompletion.token);
    terminal.renderInput();
    const requests = [];
    terminal.lang.handleAutocomplete = async request => { requests.push(request); };
    terminal.applyKeyAction({ type: "text", text: "n" });
    assert.ok(terminal.inlineCompletionTimer);
    for (let i = 0; i < 2; i++) {
      terminal.applyKeyAction({ type: "enter" });
      assert.equal(terminal.submitted, undefined);
      assert.equal(terminal.accepted, undefined);
      assert.equal(terminal.inlineCompletion.hasRenderedRows, true);
      assert.equal(terminal.inlineCompletionTimer, undefined);
      assert.equal(requests[i].input.currentLine, "mean");
    }
    requests[0].onInlineEntries([]);
    assert.equal(terminal.inlineCompletion.hasRenderedRows, true, "ignore superseded results");
    const fresh = { ...item("mean"), snapshotInput: "mean", snapshotCursor: 4 };
    requests[1].onInlineEntries([fresh]);
    terminal.applyKeyAction({ type: "enter" });
    assert.equal(terminal.accepted, fresh);
    assert.equal(terminal.submitted, undefined);
    terminal.applyKeyAction({ type: "enter" });
    assert.equal(terminal.submitted, "mean", "normal Enter resumes after acceptance closes the panel");
  }
});

for (const accept of ["enter", "tab", "mouse"]) {
  test(`accepting a partial function name match automatically opens argument suggestions (${accept})`, async t => {
    const { terminal, screen } = createTerminal(t);
    delete terminal.applyCompletion;
    const recorded = [];
    terminal.lang.recordCompletion = (...args) => recorded.push(args);
    terminal.inputState.insertText("libr");
    const choice = {
      ...item("library"), insertText: "library()", isCallable: true, snapshotInput: "libr", snapshotCursor: 4,
      source: "lsp", packageName: "base",
    };
    terminal.inlineCompletion.set([choice], terminal.inlineCompletion.token);
    terminal.renderInput();
    const requests = [];
    terminal.lang.handleAutocomplete = async request => {
      requests.push(request);
      const { input } = request;
      request.onInlineEntries([{ label: "Arguments" }, {
        ...item("package = "), replaceStart: input.cursorCol,
        snapshotInput: input.currentLine, snapshotCursor: input.cursorCol, source: "lsp",
      }]);
    };
    if (accept === "mouse") {
      const buffer = screen.buffer.active;
      const row = Array.from({ length: 24 }, (_, i) =>
        buffer.getLine(buffer.baseY + i).translateToString(true)).findIndex(line => line.includes("library")) + 1;
      assert.ok(row > 0, "the function suggestion must be visible");
      terminal.applyKeyAction({ type: "mouse", pressed: true, row, col: 8 });
      terminal.applyKeyAction({ type: "mouse", pressed: false, row, col: 8 });
    } else {
      terminal.applyKeyAction({ type: accept });
    }
    assert.equal(terminal.inputState.text, "library()");
    assert.equal(terminal.inputState.textBeforeCursor, "library(");
    assert.equal(terminal.submitted, undefined, "accepting the function must leave it editable");
    assert.deepEqual(recorded, [["library()", 0, choice]], "record the chosen package before requesting arguments");
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(requests.length, 1, "request arguments without another keystroke");
    assert.equal(requests[0].input.textBeforeCursor, "library(");
    assert.equal(terminal.inlineCompletion.current().insertText, "package = ");
    assert.equal(terminal.inputState.text, "library()", "show arguments without inserting one");
  });
}

test("accepting a partial function name match respects manual completion mode", async t => {
  const { terminal } = createTerminal(t, 80, 24, "tab");
  delete terminal.applyCompletion;
  terminal.lang.recordCompletion = () => {};
  terminal.inputState.insertText("libr");
  terminal.inlineCompletion.set([{
    ...item("library"), insertText: "library()", isCallable: true, snapshotInput: "libr", snapshotCursor: 4,
  }], terminal.inlineCompletion.token);
  const requests = [];
  terminal.lang.handleAutocomplete = async request => { requests.push(request); };
  terminal.applyKeyAction({ type: "enter" });
  assert.equal(terminal.inputState.textBeforeCursor, "library(");
  assert.equal(terminal.inlineCompletionTimer, undefined);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(requests.length, 0);
  terminal.applyKeyAction({ type: "tab" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].input.textBeforeCursor, "library(");
});

for (const operator of ["$", "@", "::", ":::"]) {
  test(`qualified function acceptance reuses argument suggestions and existing parentheses (${operator})`, async t => {
    const completion = loadSource("src/Language/completion.ts", { vscode: {
      CompletionItemKind: { Function: 2, Field: 4, Variable: 5 },
    } });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const mode of ["typing", "tab"]) {
      for (const suffix of ["", "()", " (existing)", "("]) {
        const { terminal } = createTerminal(t, 80, 24, mode);
        delete terminal.applyCompletion;
        terminal.lang.recordCompletion = () => {};
        const prefix = `obj${operator}fu`;
        const input = prefix + suffix;
        terminal.inputState.insertText(input);
        terminal.inputState.cursorPosition = prefix.length;
        const context = completion.getCompletionContext(input, prefix.length);
        const entries = await completion.collectCompletionEntries(context, { getText: () => input },
          { line: 0, character: prefix.length }, undefined, [], [],
          { provideCompletionItems: async () => [{ label: "fun", kind: 2, insertText: "fun()",
            ...(operator === "$" || operator === "@" ? { data: { type: "member" } } : {}) }] },
          () => assert.fail("live member completion must not execute"));
        const choice = completion.toCompletionPick(entries[0], context);
        terminal.inlineCompletion.set([choice], terminal.inlineCompletion.token);
        const requests = [];
        terminal.lang.handleAutocomplete = async request => { requests.push(request); };
        terminal.applyKeyAction({ type: "tab" });
        assert.equal(terminal.inputState.text, `obj${operator}fun${suffix || "()"}`);
        assert.equal(terminal.inputState.textBeforeCursor, `obj${operator}fun${suffix.startsWith(" ") ? " " : ""}(`);
        assert.equal(terminal.submitted, undefined);
        t.mock.timers.tick(150);
        assert.equal(requests.length, mode === "typing" ? 1 : 0);
        if (mode === "tab") terminal.applyKeyAction({ type: "tab" });
        assert.equal(requests.length, 1);
        assert.equal(requests[0].input.textBeforeCursor, terminal.inputState.textBeforeCursor);
      }
    }
  });
}

test("Escape cancels qualified argument requests before and after they start", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const started of [false, true]) {
    const { terminal } = createTerminal(t);
    delete terminal.applyCompletion;
    terminal.lang.recordCompletion = () => {};
    terminal.inputState.insertText("obj@fu");
    terminal.inlineCompletion.set([{
      ...item("fun"), insertText: "fun()", isCallable: true, replaceStart: 4, snapshotInput: "obj@fu", snapshotCursor: 6,
    }], terminal.inlineCompletion.token);
    let publish;
    terminal.lang.handleAutocomplete = async request => { publish = request.onInlineEntries; };
    terminal.applyKeyAction({ type: "tab" });
    if (started) t.mock.timers.tick(150);
    terminal.applyKeyAction({ type: "escape" });
    t.mock.timers.tick(150);
    if (started) publish([{ ...item("late = "), snapshotInput: "obj@fun()", snapshotCursor: 8 }]);
    else assert.equal(publish, undefined);
    assert.equal(terminal.inlineCompletion.visible, false);
    assert.equal(terminal.inputState.text, "obj@fun()");
  }
});

test("accepting a callable preserves multiline calls and places the caret after their opener", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const operator of ["$", "@", "::", ":::"]) {
    for (const prefix of ["fu", ""]) {
      for (const separator of [" ", "\n  ", " # comment\n  ", "\n # another comment\n  "]) {
        for (const mode of ["typing", "tab"]) {
          const { terminal } = createTerminal(t, 80, 24, mode);
          delete terminal.applyCompletion;
          const records = [], requests = [];
          terminal.lang.recordCompletion = (...args) => records.push(args);
          terminal.lang.handleAutocomplete = request => { requests.push(request); };
          const before = `outer(obj${operator}`;
          const input = before + prefix + separator + "(123))";
          terminal.inputState.insertText(input);
          terminal.inputState.cursorPosition = before.length + prefix.length;
          terminal.inlineCompletion.set([{
            ...item("fun"), insertText: "fun()", isCallable: true, replaceStart: before.length,
            snapshotInput: terminal.inputState.currentLine, snapshotCursor: terminal.inputState.cursorCol,
          }], terminal.inlineCompletion.token);
          terminal.applyKeyAction({ type: "tab" });
          const expected = before + "fun" + separator + "(123))";
          assert.equal(terminal.inputState.text, expected, input);
          assert.equal(terminal.inputState.textBeforeCursor, before + "fun" + separator + "(");
          assert.equal(records[0][2].insertText, "fun");
          t.mock.timers.tick(150);
          assert.equal(requests.length, mode === "typing" ? 1 : 0);
        }
      }
    }
  }
});

test("callable insertion keeps top-level and brace-separated expressions distinct", t => {
  for (const input of ["obj$fu\n(123)", "outer({ obj$fu # comment\n(123) })"]) {
    const { terminal } = createTerminal(t, 80, 24, "tab");
    delete terminal.applyCompletion;
    terminal.lang.recordCompletion = () => {};
    terminal.inputState.insertText(input);
    terminal.inputState.cursorPosition = input.indexOf("fu") + 2;
    terminal.applyCompletion({ ...item("fun"), insertText: "fun()", isCallable: true, replaceStart: input.indexOf("fu") });
    assert.equal(terminal.inputState.text, input.replace("fu", "fun()"));
    assert.equal(terminal.inputState.textBeforeCursor, input.slice(0, input.indexOf("fu")) + "fun(");
  }
});

test("callable insertion handles quoted names, return and subscripted objects", t => {
  for (const [input, insertText] of [
    ["obj$ret(123)", "return()"],
    ["outer(obj$ab # comment\n(123))", "`a b`()"],
    ["outer(obj[[1]]$fu # comment\n(123))", "fun()"],
    ['setup <- "😀"\nouter(obj$ab # comment\n(123))', "`a b`()"],
  ]) {
    const { terminal } = createTerminal(t, 80, 24, "tab");
    delete terminal.applyCompletion;
    terminal.lang.recordCompletion = () => {};
    const start = input.lastIndexOf("$") + 1;
    const end = start + /^[a-z]+/.exec(input.slice(start))[0].length;
    terminal.inputState.insertText(input);
    terminal.inputState.cursorPosition = end;
    terminal.applyCompletion({ ...item("callable"), insertText, isCallable: true,
      replaceStart: start - (input.lastIndexOf("\n", end - 1) + 1) });
    const expected = input.slice(0, start) + insertText.slice(0, -2) + input.slice(end);
    assert.equal(terminal.inputState.text, expected);
    assert.equal(terminal.inputState.cursorPosition, expected.indexOf("(123)") + 1);
  }
});

test("dismissal cancels argument suggestions scheduled after accepting a partial function name match", async t => {
  const { terminal } = createTerminal(t);
  delete terminal.applyCompletion;
  terminal.lang.recordCompletion = () => {};
  terminal.inputState.insertText("libr");
  terminal.inlineCompletion.set([{
    ...item("library"), insertText: "library()", isCallable: true, snapshotInput: "libr", snapshotCursor: 4,
  }], terminal.inlineCompletion.token);
  let requests = 0;
  terminal.lang.handleAutocomplete = async () => { requests++; };
  terminal.applyKeyAction({ type: "enter" });
  assert.ok(terminal.inlineCompletionTimer, "function acceptance must schedule argument completion");
  terminal.applyKeyAction({ type: "escape" });
  assert.equal(terminal.inlineCompletionTimer, undefined);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(requests, 0);
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(terminal.inputState.text, "library()");
});

test("typing after accepting a partial function name match refreshes the pending argument request", async t => {
  const { terminal } = createTerminal(t);
  delete terminal.applyCompletion;
  terminal.lang.recordCompletion = () => {};
  terminal.inputState.insertText("libr");
  terminal.inlineCompletion.set([{
    ...item("library"), insertText: "library()", isCallable: true, snapshotInput: "libr", snapshotCursor: 4,
  }], terminal.inlineCompletion.token);
  const requests = [];
  terminal.lang.handleAutocomplete = async request => { requests.push(request); };
  terminal.applyKeyAction({ type: "enter" });
  terminal.applyKeyAction({ type: "text", text: "m" });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(requests.length, 1, "typing and function acceptance share the debounce");
  assert.equal(requests[0].input.text, "library(m)");
  assert.equal(requests[0].input.textBeforeCursor, "library(m");
});

test("accepting a variable does not reopen its completed suggestion list", async t => {
  const { terminal } = createTerminal(t);
  delete terminal.applyCompletion;
  terminal.lang.recordCompletion = () => {};
  terminal.inputState.insertText("lib");
  terminal.inlineCompletion.set([{
    ...item("library_path"), snapshotInput: "lib", snapshotCursor: 3,
  }], terminal.inlineCompletion.token);
  terminal.applyKeyAction({ type: "enter" });
  assert.equal(terminal.inputState.text, "library_path");
  assert.equal(terminal.inlineCompletionTimer, undefined);
  assert.equal(terminal.inlineCompletion.visible, false);
  terminal.applyKeyAction({ type: "enter" });
  assert.equal(terminal.submitted, "library_path");
});

test("Quick Pick function acceptance keeps argument completion manual", t => {
  const { terminal } = createTerminal(t);
  delete terminal.applyCompletion;
  terminal.lang.recordCompletion = () => {};
  terminal.inlineCompletionMode = () => "quickPick";
  terminal.inputState.insertText("libr");
  terminal.applyCompletion({
    ...item("library"), insertText: "library()", isCallable: true, snapshotInput: "libr", snapshotCursor: 4,
  });
  assert.equal(terminal.inputState.textBeforeCursor, "library(");
  assert.equal(terminal.inlineCompletionTimer, undefined);
  assert.equal(terminal.inlineCompletion.visible, false);
});

test("large completion lists only measure visible rows on navigation and redraw", () => {
  let measured = 0;
  const state = new InlineCompletion({ wcwidth(codePoint) {
    measured++;
    return unicode.wcwidth(codePoint);
  } });
  const entries = Array.from({ length: 10000 }, (_, i) => ({
    ...item("$(symbol-variable) column_" + String(i).padStart(5, "0")),
    description: "numeric", detail: "column information",
  }));
  state.set([{ label: "Columns" }, ...entries], state.token, "column");
  assert.equal(measured, 0);
  for (const delta of [0, 5000, 5000, -10000]) {
    state.move(delta);
    measured = 0;
    assert.equal(state.lines(80, 13).length, 13);
    assert.ok(measured < 1500, `only the viewport is measured: ${measured}`);
    assert.ok(state.renderedTargets.includes(state.selected));
  }
  state.set([{ label: "New group" }, { ...item("replacement"), detail: "new detail" }], state.token);
  const output = state.lines(40, 13).join("\n");
  assert.ok(output.includes("New group") && output.includes("replacement") && output.includes("new detail"));
  assert.ok(!output.includes("column_"));
  state.clear();
  assert.deepEqual(state.lines(80, 13), []);
});

test("Backspace resets selection and scrolling through staged and full results", async t => {
  for (const trigger of ["typing", "tab"]) {
    const { terminal, screen } = createTerminal(t, 80, 24, trigger);
    terminal.inputState.insertText("librar");
    const choices = Array.from({ length: 20 }, (_, i) => ({
      ...item("library" + i), snapshotInput: "librar", snapshotCursor: 6,
    }));
    terminal.inlineCompletion.set([{ label: "Functions" }, ...choices], terminal.inlineCompletion.token);
    terminal.inlineCompletion.move(15);
    terminal.renderInput();
    let publish;
    terminal.lang.handleAutocomplete = async ({ onInlineEntries }) => { publish = onInlineEntries; };
    terminal.applyKeyAction({ type: "backspace" });
    assert.equal(terminal.inputState.text, "libra");
    assert.equal(terminal.inlineCompletion.selected, 0, "reset before results arrive");
    const buffer = screen.buffer.active;
    assert.ok(Array.from({ length: 24 }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true)).some(line => line.includes("Functions")));
    terminal.applyKeyAction({ type: "backspace" });
    assert.equal(terminal.inputState.text, "libr");
    await new Promise(resolve => setTimeout(resolve, 180));
    const updated = choices.map(choice => ({ ...choice, snapshotInput: "libr", snapshotCursor: 4 }));
    publish([{ label: "Functions" }, ...updated]);
    assert.equal(terminal.inlineCompletion.selected, 0);
    const full = [{ ...updated[0], label: "libr_new", insertText: "libr_new" }, ...updated];
    publish([{ label: "Functions" }, ...full]);
    assert.equal(terminal.inlineCompletion.selected, 0, "full results must not restore an old selection");
    terminal.applyKeyAction({ type: "arrow", dir: "down" });
    publish([{ label: "Functions" }, ...full]);
    assert.equal(terminal.inlineCompletion.selected, 1, "respect navigation after the reset");
  }
});

test("dismissal erases the panel even when the following key does not edit input", t => {
  for (const type of ["backtab", "ctrl_d", "completion"]) {
    const { terminal, screen } = createTerminal(t);
    terminal.inputState.insertText("mea");
    terminal.inlineCompletion.set([{ ...item("mean"), snapshotInput: "mea", snapshotCursor: 3 }], terminal.inlineCompletion.token);
    terminal.renderInput();
    terminal.applyKeyAction({ type });
    assert.equal(terminal.inputState.text, "mea");
    assert.equal(terminal.inlineCompletion.visible, false);
    assert.equal(terminal.inlineMouseReporting, false);
    const buffer = screen.buffer.active;
    assert.ok(!Array.from({ length: 24 }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true)).join("\n").includes("╭"), type);
  }
});

test("typing publishes an empty list when matches or the completion context disappear", async () => {
  const { RTermLang } = loadSource("src/Terminal/rTerminal/lang.ts", {
    vscode: {
      Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
      CompletionItemKind: { Field: 4, Variable: 5, Function: 2 },
      QuickPickItemKind: { Separator: -1 },
    },
    "../../Language/consoleLspClient": { ConsoleLspClient: class {} },
    "../../Language/consoleLspClient/virtualRDocument": { VirtualRDocument: class {} },
  });
  const lang = new RTermLang({ extensionPath: "", rPath: "", env: {} });
  lang.getCompletionProvider = async () => undefined;
  lang.getOrOpenCompletionDocument = async () => undefined;
  const panel = new InlineCompletion(unicode);
  for (const text of ["df$a", "df$az", "df$a", "# comment"]) {
    const input = { text, currentLine: text, cursorCol: text.length, cursorRow: 0, lines: [text], textBeforeCursor: text };
    const token = panel.invalidate();
    await lang.handleAutocomplete({
      input, getCurrentInput: () => input,
      getWorkspaceData: () => ({ globalenv: { df: { names: ["alpha"] } } }),
      applyCompletion() {},
      onInlineEntries(items) { panel.set(items, token); },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(panel.visible, text === "df$a", text);
  }
});

test("inline completion navigates, clamps and accepts selected item", () => {
  const state = new InlineCompletion(unicode);
  assert.ok(state.set(["apple", "apricot", "avocado"].map(item), state.token));
  state.move(10);
  assert.equal(state.current().label, "avocado");
  state.move(-20);
  assert.equal(state.current().label, "apple");
  assert.equal(state.visible, true);
});

test("scrollbar dragging moves the viewport independently, clamps, and releases outside the box", t => {
  const { terminal } = createTerminal(t);
  const { KeyProcessor } = loadSource("src/Terminal/input/keyProcessor.ts");
  const keys = new KeyProcessor();
  terminal.inputState.insertText("a");
  const choices = Array.from({ length: 100 }, (_, i) => ({
    ...item("alpha" + i), snapshotInput: "a", snapshotCursor: 1,
  }));
  terminal.inlineCompletion.set(choices, terminal.inlineCompletion.token);
  terminal.renderInput();
  const state = terminal.inlineCompletion;
  const top = terminal.inlineBoxTop;
  const col = state.renderedLeft + state.renderedWidth - 1;
  const send = text => keys.parseInputChunk(text).forEach(action => terminal.applyKeyAction(action));
  send(`\x1b[<0;${col};${top + 1}M`);
  assert.ok(state.dragging);
  send(`\x1b[<32;${col};${top + 5}M`);
  assert.ok(state.scrollStart > 0);
  assert.equal(state.current(), choices[0], "dragging does not change the selected candidate");
  send(`\x1b[<32;1;${top + 40}M`);
  assert.equal(state.scrollStart, state.totalRows - state.viewportRows);
  assert.equal(state.hitTest(state.viewportRows, 8), choices[99]);
  send("\x1b[<0;1;1m");
  assert.equal(state.dragging, false);
  assert.equal(terminal.accepted, undefined);
  const lastStart = state.scrollStart;
  send("\x1b[<32;1;1M");
  assert.equal(state.scrollStart, lastStart, "movement after release cannot scroll");
  terminal.applyKeyAction({ type: "arrow", dir: "down" });
  assert.equal(state.current(), choices[1]);
  assert.ok(state.hitTest(1, 8) === choices[1], "keyboard navigation reveals the selected candidate");
});

test("footer triangles page the list, preserve selection, and never accept a candidate", t => {
  const { terminal, screen } = createTerminal(t);
  terminal.inputState.insertText("a");
  terminal.inlineCompletion.set(Array.from({ length: 40 }, (_, i) => item("alpha" + i)), terminal.inlineCompletion.token);
  terminal.renderInput();
  const state = terminal.inlineCompletion;
  const buffer = screen.buffer.active;
  const footer = Array.from({ length: 24 }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true));
  const row = footer.findIndex(line => line.includes("◀ ▶")) + 1;
  assert.ok(row > 0);
  const nextCol = footer[row - 1].indexOf("▶") + 1;
  const click = col => {
    terminal.applyKeyAction({ type: "mouse", pressed: true, row, col });
    terminal.applyKeyAction({ type: "mouse", pressed: false, row, col });
  };
  click(nextCol);
  assert.equal(state.scrollStart, state.viewportRows);
  assert.equal(state.selected, 0);
  click(nextCol - 2);
  assert.equal(state.scrollStart, 0);
  click(nextCol - 2);
  assert.equal(state.scrollStart, 0, "disabled previous button stays at the start");
  assert.equal(terminal.accepted, undefined);
});

test("group buttons jump and select without inserting, then Tab accepts the selected group", t => {
  const { terminal, screen } = createTerminal(t);
  terminal.inputState.insertText("a");
  const grouped = ["Variables", "Functions", "Packages"].flatMap(group => [
    { label: group }, ...Array.from({ length: 15 }, (_, i) => ({
      ...item(`${group}${i}`), snapshotInput: "a", snapshotCursor: 1,
    })),
  ]);
  const state = terminal.inlineCompletion;
  state.set(grouped, state.token);
  terminal.renderInput();
  const button = state.groupTargets.find(target => target.group === 1);
  const headerRow = terminal.inlineBoxTop + button.row;
  const header = screen.buffer.active.getLine(screen.buffer.active.baseY + headerRow - 1).translateToString(true);
  assert.ok(header.includes("│Vars││Fns││Pkgs│"));
  const top = screen.buffer.active.getLine(screen.buffer.active.baseY + terminal.inlineBoxTop - 1).translateToString(true);
  assert.match(top.trim(), /^╭─+╮$/, "the panel keeps its own uninterrupted top border");
  assert.equal(state.groupTargets[0].from, state.renderedLeft + 2, "buttons sit directly beside the panel edge");
  const buttonTop = screen.buffer.active.getLine(screen.buffer.active.baseY + headerRow - 2).translateToString(true);
  const buttonBottom = screen.buffer.active.getLine(screen.buffer.active.baseY + headerRow).translateToString(true);
  assert.ok(buttonTop.includes("│╭────╮╭───╮╭────╮"));
  assert.ok(buttonBottom.includes("│╰────╯╰───╯╰────╯"));
  const col = header.indexOf("Fns") + 1;
  assert.equal(state.groupButton(button.row, col), 1);
  assert.equal(state.hitTest(1, col), undefined);
  assert.equal(state.isScrollbar(1, state.renderedLeft + state.renderedWidth - 1), false);
  terminal.applyKeyAction({ type: "mouse", pressed: true, row: headerRow, col });
  terminal.applyKeyAction({ type: "mouse", pressed: false, row: headerRow, col });
  assert.equal(state.current().label, "Functions0");
  assert.equal(state.scrollStart, 16, "the group's heading starts the viewport");
  assert.equal(terminal.inputState.text, "a");
  assert.equal(terminal.accepted, undefined);
  terminal.applyKeyAction({ type: "tab" });
  assert.equal(terminal.accepted.label, "Functions0");
});

test("clicking a short final group puts its heading at the top without earlier suggestions", t => {
  for (const count of [1, 3]) {
    const { terminal, screen } = createTerminal(t);
    terminal.inputState.insertText("a");
    const first = Array.from({ length: 20 }, (_, i) => item("variable" + i));
    const last = Array.from({ length: count }, (_, i) => ({ ...item("field" + i), snapshotInput: "a", snapshotCursor: 1 }));
    const entries = [{ label: "Variables" }, ...first, { label: "Fields" }, ...last];
    const state = terminal.inlineCompletion;
    state.set(entries, state.token);
    terminal.renderInput();
    const button = state.groupTargets.find(target => target.group === 1);
    const row = terminal.inlineBoxTop + 1;
    terminal.applyKeyAction({ type: "mouse", pressed: true, row, col: button.from });
    terminal.applyKeyAction({ type: "mouse", pressed: false, row, col: button.from });
    const assertTop = () => {
      const lines = state.lines(terminal.dimensions.columns, 20);
      assert.ok(lines[state.scrollbarTop].includes("Fields"));
      const visible = state.renderedTargets.filter(target => target !== undefined)
        .map(target => state.items[state.choiceIndexes[target]].label);
      assert.deepEqual(visible, last.map(entry => entry.label));
      assert.equal(state.current().label, "field0");
    };
    assertTop();
    terminal.renderInput();
    const heading = screen.buffer.active.getLine(screen.buffer.active.baseY + terminal.inlineBoxTop + state.scrollbarTop - 1).translateToString(true);
    assert.ok(heading.includes("Fields"), "the terminal displays the final group's heading immediately below its buttons");
    assert.equal(terminal.inputState.text, "a");
    assert.equal(terminal.accepted, undefined);
    state.set([{ label: "Variables" }, item("newVariable"), ...first,
      { label: "Fields" }, ...last], state.invalidate());
    assertTop();
    terminal.dimensions.columns = 25;
    assertTop();
    terminal.dimensions.columns = 80;
    assertTop();
    state.scroll(-1);
    const upward = state.lines(80, 20);
    assert.ok(upward[state.scrollbarTop].includes("Variables"), "scrolling upward can still reach earlier suggestions");
    state.activateGroup(1);
    assertTop();
    state.activateGroup(0);
    assert.equal(state.lines(80, 20)[state.scrollbarTop].includes("Variables"), true);
    state.invalidate(true);
    assert.equal(state.scrollAnchorGroup, undefined, "a new input resets the explicit jump");
  }
});

test("completion displays ten suggestions excluding headings, group controls and details", t => {
  for (const grouped of [false, true]) {
    const { terminal } = createTerminal(t, 80, 40);
    terminal.inputState.insertText("a");
    const groups = grouped ? ["Fields", "Functions", "Packages"] : ["Package Members"];
    const entries = groups.flatMap(group => [{ label: group },
      ...Array.from({ length: grouped ? 6 : 40 }, (_, i) => ({ ...item(`${group}${i}`), detail: "details" }))]);
    const state = terminal.inlineCompletion;
    state.set(entries, state.token);
    terminal.renderInput();
    assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 10);
    state.page(1);
    terminal.renderInput();
    assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 10);
    state.move(1000);
    terminal.renderInput();
    assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 10);
    assert.ok(state.renderedTargets.includes(state.selected));
  }
});

test("group buttons wrap without arrows and reach every group in narrow and Unicode layouts", () => {
  for (const width of [12, 25, 45, 80]) {
    const state = new InlineCompletion(unicode);
    const names = ["Runtime Variables", "Runtime Functions", "列名称😀", "Packages", "Functions", "Recent Input"];
    state.set(names.flatMap(name => [{ label: name }, ...Array.from({ length: 12 }, (_, i) => item(name + i))]), state.token);
    const lines = state.lines(width, 30, 8);
    assert.ok(lines.every(line => state.renderedLeft + state.cellWidth(line.replace(/\x1b\[[0-9;]*[Gm]/g, "")) < width));
    for (const target of state.groupTargets) {
      assert.equal(state.groupButton(target.row, target.from), target.group);
      assert.equal(state.groupButton(target.row, target.to - 1), target.group);
      assert.equal(state.hitTest(target.row, target.from), undefined);
    }
    assert.equal(state.groupTargets.length, names.length, `all groups reachable at width ${width}`);
    assert.ok(lines.slice(1, state.scrollbarTop).every(line => !/[◀▶<>]/.test(line)), "no top arrows");
    assert.ok(lines.at(-2).includes("◀"), "footer scrolling controls remain");
    const target = state.groupTargets.find(target => target.group === names.length - 1);
    state.activateGroup(target.group);
    state.lines(width, 30, 8);
    assert.equal(state.current().label, names.at(-1) + "0");
    assert.ok(state.renderedTargets.includes(state.selected));
  }
});

test("group controls and scrollbar remain separate after resizing and result refresh", () => {
  const state = new InlineCompletion(unicode);
  const entries = ["Variables", "Functions"].flatMap(group => [{ label: group },
    ...Array.from({ length: 30 }, (_, i) => item(group + i))]);
  state.set(entries, state.token);
  state.lines(80, 20);
  state.activateGroup(1);
  state.lines(80, 20);
  const selected = state.current();
  const col = state.renderedLeft + state.renderedWidth - 1;
  assert.equal(state.isScrollbar(1, col), false);
  assert.equal(state.isScrollbar(state.scrollbarTop, col), true);
  state.startScroll(state.bodyTop + state.thumbStart);
  assert.ok(state.dragging);
  state.dragScroll(1000);
  state.lines(80, 20);
  assert.equal(state.scrollStart, state.maxScrollStart);
  assert.equal(state.current(), selected, "scrolling after a group jump preserves selection");
  state.lines(20, 6);
  assert.equal(state.dragging, false);
  assert.ok(state.renderedTargets.includes(state.selected));
  state.set(entries.map(entry => ({ ...entry })), state.invalidate());
  state.lines(80, 20);
  assert.equal(state.current().label, selected.label);
  state.set([{ label: "Functions" }, item("only_match")], state.invalidate(), "only");
  state.lines(80, 20);
  assert.deepEqual(state.groupTargets, []);
  assert.equal(state.groupButton(1, 5), undefined);
  assert.equal(state.hitTest(2, 5).label, "only_match");
  state.clear();
  assert.equal(state.groupButton(1, 5), undefined);
});

test("separate button boxes have no inner padding or gaps and retain click targets", () => {
  const state = new InlineCompletion(unicode);
  state.set(["Variables", "Functions"].flatMap(group => [{ label: group },
    ...Array.from({ length: 20 }, (_, i) => item(group + i))]), state.token);
  let lines = state.lines(80, 20);
  assert.equal(state.scrollbarTop, 4);
  assert.equal(state.groupTargets[0].to, state.groupTargets[1].from);
  assert.equal(state.groupButton(1, state.groupTargets[0].to - 1), 0);
  assert.equal(state.groupButton(1, state.groupTargets[0].to), 1);
  const plain = lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
  assert.match(plain[0], /^╭─+╮$/);
  assert.ok(plain[1].startsWith("│╭────╮╭───╮"));
  assert.ok(plain[2].startsWith("││Vars││Fns│"));
  assert.ok(plain[3].startsWith("│╰────╯╰───╯"));
  assert.ok(plain[4].includes("Variables"));
  assert.ok(!lines.join("").includes("\x1b[53;4m"));
  assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 10);
  lines = state.lines(80, 8);
  const target = state.groupTargets[1];
  assert.equal(target.row, 2);
  assert.ok(lines[target.row].includes("Fns"));
  assert.equal(state.groupButton(target.row, target.from), 1);
  assert.ok(lines.length <= 8);
  state.activateGroup(1);
  lines = state.lines(80, 8);
  assert.ok(lines[state.scrollbarTop].includes("Functions"));
  assert.equal(state.current().label, "Functions0");
});

test("group header offsets preserve scrollbar dragging and mouse acceptance", t => {
  const { terminal, screen } = createTerminal(t);
  terminal.inputState.insertText("a");
  const state = terminal.inlineCompletion;
  state.set(["Variables", "Functions"].flatMap(group => [{ label: group },
    ...Array.from({ length: 30 }, (_, i) => ({ ...item(group + i), snapshotInput: "a", snapshotCursor: 1 }))]), state.token);
  terminal.renderInput();
  const col = state.renderedLeft + state.renderedWidth - 1;
  terminal.applyKeyAction({ type: "mouse", pressed: true, row: terminal.inlineBoxTop + 1, col });
  assert.equal(state.dragging, false, "header row is not scrollbar track");
  terminal.applyKeyAction({ type: "mouse", pressed: true, row: terminal.inlineBoxTop + state.bodyTop, col });
  assert.equal(state.dragging, true);
  terminal.applyKeyAction({ type: "mouse-move", row: terminal.inlineBoxTop + 100, col });
  terminal.applyKeyAction({ type: "mouse", pressed: false, row: 1, col: 1 });
  assert.equal(state.scrollStart, state.maxScrollStart);
  assert.equal(terminal.accepted, undefined);
  const candidateRow = state.renderedTargets.findIndex(target => target === 59);
  assert.ok(candidateRow > 1);
  const row = terminal.inlineBoxTop + candidateRow;
  const candidateCol = state.renderedLeft + 5;
  const screenLine = screen.buffer.active.getLine(screen.buffer.active.baseY + row - 1).translateToString(true);
  assert.ok(screenLine.includes("Functions29"));
  terminal.applyKeyAction({ type: "mouse", pressed: true, row, col: candidateCol });
  terminal.applyKeyAction({ type: "mouse", pressed: false, row, col: candidateCol });
  assert.equal(terminal.accepted.label, "Functions29");
});

test("scrollbar drag survives changing heading counts in the ten-suggestion viewport", () => {
  const state = new InlineCompletion(unicode);
  state.set(["Fields", "Functions", "Packages", "Other"].flatMap(group => [{ label: group },
    ...Array.from({ length: 6 }, (_, i) => item(group + i))]), state.token);
  state.lines(80, 30);
  state.startScroll(state.bodyTop + state.thumbStart);
  assert.equal(state.dragging, true);
  const capacities = new Set();
  for (let row = state.bodyTop; row < 20; row++) {
    state.dragScroll(row);
    state.lines(80, 30);
    capacities.add(state.viewportRows);
    assert.equal(state.dragging, true);
    assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 10);
  }
  assert.ok(capacities.size > 1, "the drag crosses windows with different numbers of headings");
  assert.equal(state.scrollStart, state.maxScrollStart);
});

test("abbreviated group buttons highlight the scrolled group while its heading stays visible", () => {
  const state = new InlineCompletion(unicode);
  const colors = { matchForeground: "\x1b[38;5;123m", selectedBackground: "\x1b[48;5;123m" };
  const names = ["Runtime Variables", "Runtime Functions", "Packages"];
  const buttons = ["Vars", "R.Fns", "Pkgs"];
  state.set(names.flatMap(group => [{ label: group },
    ...Array.from({ length: 30 }, (_, i) => item(group + i))]), state.token);
  state.lines(80, 20, 1, colors);
  const selected = state.current();
  for (const start of [1, 15, 30, 31, 32, 50, 62, 70, 31, 0]) {
    state.scroll(start - state.scrollStart);
    const lines = state.lines(80, 20, 1, colors);
    const group = Math.floor(start / 31);
    const plain = lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
    const header = lines.slice(1, state.scrollbarTop).join("");
    assert.ok(header.includes(colors.matchForeground + buttons[group]), `active button at row ${start}`);
    assert.equal(header.split(colors.matchForeground).length - 1, 1, "only the visible group is highlighted");
    assert.ok(!header.includes(colors.selectedBackground), "button highlighting uses text color only");
    assert.ok(plain[state.scrollbarTop].includes(names[group]), `sticky heading at row ${start}`);
    assert.equal(state.hitTest(state.scrollbarTop, 5), undefined, "headings cannot accept suggestions");
    assert.equal(state.current(), selected, "scrolling never changes selection");
    assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 10);
    assert.ok(lines.length <= 20);
    if (start === 30) assert.ok(plain.some(line => line.includes(names[1])), "the next group keeps its own heading at the boundary");
  }
});

test("scrolling highlights wrapped buttons and preserves single-group headings", () => {
  const state = new InlineCompletion(unicode);
  const names = ["Runtime Variables", "Runtime Functions", "Packages", "Functions", "Fields", "Recent Input"];
  state.set(names.flatMap(group => [{ label: group },
    ...Array.from({ length: 20 }, (_, i) => item(group + i))]), state.token);
  state.lines(25, 20);
  state.scroll(85);
  let lines = state.lines(25, 20);
  const fieldsButton = state.groupTargets.find(target => target.group === 4);
  assert.ok(fieldsButton.row > 1);
  assert.ok(lines[fieldsButton.row].includes("Flds"));
  assert.ok(lines[state.scrollbarTop].includes("Fields"));
  state.set([{ label: "Package Members" }, ...Array.from({ length: 30 }, (_, i) => item("member" + i))], state.invalidate());
  state.lines(80, 20);
  state.scroll(5);
  lines = state.lines(80, 20);
  assert.deepEqual(state.groupTargets, []);
  assert.ok(lines[1].includes("Package Members"));
  assert.equal(state.hitTest(1, 5), undefined);
  assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 10);
  lines = state.lines(20, 4);
  assert.equal(lines.length, 4, "a minimal panel still has room for a suggestion");
  assert.equal(state.renderedTargets.filter(target => target !== undefined).length, 1);
});

test("mouse wheel and footer scrolling update the pinned heading and active button", t => {
  const { terminal, screen } = createTerminal(t);
  terminal.inputState.insertText("a");
  const state = terminal.inlineCompletion;
  state.set(["Variables", "Functions"].flatMap(group => [{ label: group },
    ...Array.from({ length: 20 }, (_, i) => item(group + i))]), state.token);
  terminal.renderInput();
  for (let i = 0; i < 8; i++) terminal.applyKeyAction({ type: "wheel", dir: "down",
    row: terminal.inlineBoxTop + state.bodyTop, col: state.renderedLeft + 5 });
  const heading = screen.buffer.active.getLine(screen.buffer.active.baseY + terminal.inlineBoxTop + state.scrollbarTop - 1).translateToString(true);
  assert.ok(heading.includes("Functions"));
  assert.equal(state.current().label, "Variables0");
  for (let i = 0; i < 3; i++) {
    const row = terminal.inlineBoxTop + state.renderedTargets.length - 2;
    const col = state.renderedLeft + state.renderedWidth - 4;
    terminal.applyKeyAction({ type: "mouse", pressed: true, row, col });
    terminal.applyKeyAction({ type: "mouse", pressed: false, row, col });
  }
  const returnedHeading = screen.buffer.active.getLine(screen.buffer.active.baseY + terminal.inlineBoxTop + state.scrollbarTop - 1).translateToString(true);
  assert.ok(returnedHeading.includes("Variables"));
  assert.equal(terminal.inputState.text, "a");
  assert.equal(terminal.accepted, undefined);
});

test("pinned headings keep the scrollbar origin stable during dragging", () => {
  const state = new InlineCompletion(unicode);
  state.set(["Variables", "Functions"].flatMap(group => [{ label: group },
    ...Array.from({ length: 80 }, (_, i) => item(group + i))]), state.token);
  state.lines(80, 20);
  const top = state.scrollbarTop;
  state.startScroll(top);
  state.dragScroll(top + 1);
  let lines = state.lines(80, 20);
  const start = state.scrollStart;
  assert.ok(start > 0);
  assert.ok(lines[top].includes("Variables"));
  for (let i = 0; i < 3; i++) {
    state.dragScroll(top + 1);
    lines = state.lines(80, 20);
    assert.equal(state.scrollStart, start, "the same mouse position must not jump between pinned and original headings");
    assert.equal(state.scrollbarTop, top);
    assert.equal(state.dragging, true);
  }
  state.dragScroll(1000);
  lines = state.lines(80, 20);
  assert.ok(lines[top].includes("Functions"));
  assert.equal(state.scrollStart, state.maxScrollStart);
  assert.equal(state.isScrollbar(top, state.renderedLeft + state.renderedWidth - 1), true);
});

test("button text follows the selection bar across groups as well as independent scrolling", () => {
  const state = new InlineCompletion(unicode);
  const colors = { matchForeground: "\x1b[38;5;123m", selectedBackground: "\x1b[48;5;123m" };
  state.set(["Variables", "Functions", "Fields"].flatMap(group => [{ label: group },
    ...Array.from({ length: 4 }, (_, i) => item(group + i))]), state.token);
  const check = button => {
    const lines = state.lines(80, 25, 1, colors);
    const header = lines.slice(1, state.scrollbarTop).join("");
    assert.ok(header.includes(colors.matchForeground + button));
    assert.equal(header.split(colors.matchForeground).length - 1, 1);
    assert.ok(!header.includes(colors.selectedBackground));
    return lines;
  };
  check("Vars");
  state.move(4);
  const lines = check("Fns");
  assert.ok(lines[state.scrollbarTop].includes("Variables"), "selection can enter the next group before its heading reaches the top");
  state.move(4);
  check("Flds");
  state.move(-4);
  check("Fns");
  state.scroll(-100);
  check("Vars");
  assert.equal(state.current().label, "Functions0", "wheel scrolling does not move the selection bar");
  state.move(1);
  check("Fns");
  state.activateGroup(2);
  check("Flds");
});

test("wrapped group buttons accept mouse clicks on later header rows", t => {
  const { terminal, screen } = createTerminal(t, 25, 24);
  terminal.inputState.insertText("a");
  const state = terminal.inlineCompletion;
  state.set(["Variables", "Runtime Functions", "Packages", "Functions", "Fields", "Recent Input"].flatMap(group => [
    { label: group }, ...Array.from({ length: 10 }, (_, i) => ({ ...item(group + i), snapshotInput: "a", snapshotCursor: 1 })),
  ]), state.token);
  terminal.renderInput();
  const target = state.groupTargets.find(target => target.group === 4);
  assert.ok(target.row > 1);
  const row = terminal.inlineBoxTop + target.row;
  const header = screen.buffer.active.getLine(screen.buffer.active.baseY + row - 1).translateToString(true);
  assert.ok(header.includes("Flds"));
  assert.equal(state.isScrollbar(target.row, state.renderedLeft + state.renderedWidth - 1), false);
  terminal.applyKeyAction({ type: "mouse", pressed: true, row, col: target.from });
  terminal.applyKeyAction({ type: "mouse", pressed: false, row, col: target.from });
  assert.equal(state.current().label, "Fields0");
  const heading = screen.buffer.active.getLine(screen.buffer.active.baseY + terminal.inlineBoxTop + state.scrollbarTop - 1).translateToString(true);
  assert.ok(heading.includes("Fields"));
  assert.equal(terminal.accepted, undefined);
  terminal.applyKeyAction({ type: "tab" });
  assert.equal(terminal.accepted.label, "Fields0");
});

test("provider refresh preserves browsing position and resize cancels an active drag", () => {
  const state = new InlineCompletion(unicode);
  const choices = Array.from({ length: 50 }, (_, i) => item("alpha" + i));
  state.set(choices, state.token, "a");
  state.lines(60, 10);
  state.page(1);
  state.lines(60, 10);
  const start = state.scrollStart;
  state.set(choices.map(choice => ({ ...choice })), state.invalidate(), "a");
  state.lines(60, 10);
  assert.equal(state.scrollStart, start, "an unchanged query must not snap back to the selection");
  state.startScroll(state.thumbStart + 1);
  assert.ok(state.dragging);
  state.lines(25, 7);
  assert.equal(state.dragging, false, "new geometry invalidates the old drag offset");
  state.clear();
  assert.equal(state.isScrollbar(1, 1), false);
});

test("console resize keeps completion visible and keyboard or mouse accepts the visible selection", t => {
  for (const [withDetails, accept] of [[false, "tab"], [true, "tab"], [false, "mouse"], [true, "mouse"]]) {
    const { terminal, screen } = createTerminal(t, 80, 24);
    terminal.inputState.insertText("entry");
    const choices = Array.from({ length: 20 }, (_, i) => ({
      ...item(`entry${String(i + 1).padStart(2, "0")}`),
      snapshotInput: "entry", snapshotCursor: 5,
      detail: withDetails ? `description ${i + 1}` : undefined,
    }));
    terminal.inlineCompletion.set(choices, terminal.inlineCompletion.token);
    terminal.promptVisible = true;
    terminal.rProcess = {};
    terminal.isSessionProtocolActive = () => false;
    terminal.syncReplayTerminalSize = () => screen.resize(terminal.dimensions.columns, terminal.dimensions.rows);
    // Supply output history only; use the real resize, repaint, render, and
    // keyboard handlers rather than changing terminal dimensions directly.
    terminal.buildTerminalReplay = () => ({ lines: ["previous output", ""] });
    terminal.renderInput();
    for (let i = 0; i < 8; i++) terminal.applyKeyAction({ type: "arrow", dir: "down" });
    assert.equal(terminal.inlineCompletion.current(), choices[8]);

    const panel = terminal.inlineCompletion;
    panel.startScroll(panel.thumbStart + 1);
    assert.ok(panel.dragging);
    for (const [columns, rows] of [[80, 9], [25, 9], [80, 9], [80, 24]]) {
      terminal.setDimensions({ columns, rows });
      assert.equal(panel.dragging, false);
      assert.equal(terminal.promptVisible, true);
      assert.equal(panel.current(), choices[8]);
      const selectedRow = Array.from({ length: panel.viewportRows }, (_, i) => i + 1)
        .find(row => panel.hitTest(row, panel.renderedLeft + 4) === choices[8]);
      assert.ok(selectedRow, `the ninth suggestion remains visible at ${columns}x${rows}`);
      const buffer = screen.buffer.active;
      const lines = Array.from({ length: rows }, (_, i) => buffer.getLine(buffer.baseY + i).translateToString(true));
      assert.ok(lines.some(line => line.includes("entry09")), "the selected suggestion is drawn on screen");
      assert.equal(lines.filter(line => line.includes("╭")).length, 1, "resize draws exactly one completion box");
      assert.ok(terminal.inlineBoxTop !== undefined, "mouse coordinates are established again");
    }
    if (accept === "tab") {
      terminal.applyKeyAction({ type: "tab" });
    } else {
      const col = panel.renderedLeft + 4;
      const panelRow = Array.from({ length: panel.viewportRows }, (_, i) => i + 1)
        .find(row => panel.hitTest(row, col) === choices[8]);
      const row = terminal.inlineBoxTop + panelRow;
      terminal.applyKeyAction({ type: "mouse", pressed: true, row, col });
      terminal.applyKeyAction({ type: "mouse", pressed: false, row, col });
    }
    assert.equal(terminal.accepted, choices[8]);
  }
});

test("resize dismisses completion when the panel no longer fits", t => {
  const { terminal, screen } = createTerminal(t);
  terminal.inputState.insertText("entry");
  terminal.promptVisible = true;
  terminal.rProcess = {};
  terminal.isSessionProtocolActive = () => false;
  terminal.syncReplayTerminalSize = () => screen.resize(terminal.dimensions.columns, terminal.dimensions.rows);
  terminal.buildTerminalReplay = () => ({ lines: [""] });
  terminal.inlineCompletion.set([item("entry")], terminal.inlineCompletion.token);
  terminal.renderInput();
  terminal.setDimensions({ columns: 11, rows: 9 });
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(terminal.inlineMouseReporting, false);
  assert.equal(terminal.inputState.text, "entry");
  terminal.applyKeyAction({ type: "enter" });
  assert.equal(terminal.submitted, "entry");
});

test("a narrow resize keeps both clipping markers and the caret on one physical row", t => {
  for (const columns of [7, 8]) {
    const { terminal, screen } = createTerminal(t, 80, 6);
    const input = "abc\nabcdefghiabcdefghijk\n123\n456\n789";
    terminal.inputState.insertText(input);
    terminal.inputState.cursorPosition = input.indexOf("hi") + 1;
    terminal.rProcess = {};
    terminal.isSessionProtocolActive = () => false;
    terminal.inlineCompletion.set([item("abcdefghi")], terminal.inlineCompletion.token);
    terminal.renderInput();
    assert.ok(terminal.inlineCompletion.hasRenderedRows);
    screen.resize(columns, 5);
    terminal.setDimensions({ columns, rows: 5 });
    const buffer = screen.buffer.active;
    assert.equal(terminal.inlineCompletion.visible, false);
    assert.equal(buffer.cursorY, 1);
    assert.equal(buffer.getLine(1).getCell(buffer.cursorX).getChars(), "i");
    assert.equal(buffer.getLine(2).translateToString(true), "   123");
    assert.equal(buffer.getLine(2).isWrapped, false);
    assert.equal(terminal.inputState.text, input);
  }
});

test("compact panels fit narrow and short terminals without hiding choices or capturing invisible controls", t => {
  for (const [columns, rows] of [[12, 5], [12, 6], [19, 8], [80, 5], [80, 6]]) {
    const { terminal, screen } = createTerminal(t, columns, rows);
    terminal.inputState.insertText("a");
    terminal.inlineCompletion.set([{ label: "A long heading" }, ...Array.from({ length: 10 }, (_, i) => ({
      ...item("alpha" + i), detail: "A long description",
    }))], terminal.inlineCompletion.token);
    terminal.renderInput();
    const state = terminal.inlineCompletion;
    assert.ok(state.hasRenderedRows);
    const buffer = screen.buffer.active;
    const lines = Array.from({ length: rows }, (_, i) => buffer.getLine(buffer.baseY + i));
    assert.ok(lines.some(line => line.translateToString(true).includes("alpha0")));
    assert.ok(lines.some(line => line.translateToString(true).includes("◀ ▶")));
    assert.ok(lines.every(line => !line.isWrapped));
    assert.ok(terminal.renderer.renderedLineCount <= rows);
    assert.equal(state.hitTest(state.bodyTop, state.renderedLeft + 4).label, "alpha0");
  }
});

test("Enter acceptance is configurable while Tab continues to accept", t => {
  for (const accept of ["enter", "tab"]) {
    const { terminal } = createTerminal(t, 80, 24, "typing", { "inlineCompletion.acceptOnEnter": false });
    terminal.inputState.insertText("mea");
    const choice = { ...item("mean"), snapshotInput: "mea", snapshotCursor: 3 };
    terminal.inlineCompletion.set([choice], terminal.inlineCompletion.token);
    terminal.renderInput();
    terminal.applyKeyAction({ type: accept });
    assert.equal(terminal.accepted, accept === "tab" ? choice : undefined);
    assert.equal(terminal.submitted, accept === "enter" ? "mea" : undefined);
    assert.equal(terminal.inlineCompletion.visible, false);
  }
});

test("typing threshold counts the current prefix, dismisses below it, and explicit Tab bypasses it", async t => {
  const { terminal } = createTerminal(t, 80, 24, "typing", { "inlineCompletion.minCharacters": 3 });
  const requests = [];
  terminal.lang.handleAutocomplete = async request => {
    requests.push(request.input.currentLine);
    request.onInlineEntries([{ ...item("alpha"), snapshotInput: request.input.currentLine,
      snapshotCursor: request.input.cursorCol, replaceStart: request.input.cursorCol - 3 }]);
  };
  terminal.applyKeyAction({ type: "text", text: "al" });
  assert.equal(terminal.inlineCompletionTimer, undefined);
  terminal.applyKeyAction({ type: "text", text: "p" });
  assert.ok(terminal.inlineCompletionTimer);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(requests, ["alp"]);
  assert.ok(terminal.inlineCompletion.visible);
  terminal.applyKeyAction({ type: "backspace" });
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(terminal.inlineCompletionTimer, undefined);
  terminal.applyKeyAction({ type: "tab" });
  assert.deepEqual(requests, ["alp", "al"]);
  assert.ok(terminal.inlineCompletion.visible);
});

test("qualified operators open suggestions in typing mode and keep filtering below the threshold", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const operator of ["$", "@", "::", ":::"]) {
    const { terminal } = createTerminal(t, 80, 24, "typing", { "inlineCompletion.minCharacters": 99 });
    terminal.inputState.insertText("obj");
    const requests = [];
    terminal.lang.handleAutocomplete = request => {
      requests.push(request.input.text);
      request.onInlineEntries([{ ...item("alpha"), replaceStart: 3 + operator.length,
        snapshotInput: request.input.currentLine, snapshotCursor: request.input.cursorCol }]);
    };
    for (const text of operator) terminal.applyKeyAction({ type: "text", text });
    assert.ok(terminal.inlineCompletionTimer, operator);
    t.mock.timers.tick(150);
    assert.deepEqual(requests, [`obj${operator}`]);
    assert.equal(terminal.inlineCompletion.visible, true, operator);
    for (const text of "al") {
      terminal.applyKeyAction({ type: "text", text });
      t.mock.timers.tick(150);
      assert.equal(terminal.inlineCompletion.visible, true, operator);
    }
    assert.deepEqual(requests, [`obj${operator}`, `obj${operator}a`, `obj${operator}al`]);
    terminal.applyKeyAction({ type: "backspace" });
    t.mock.timers.tick(150);
    assert.equal(requests.at(-1), `obj${operator}a`);
    terminal.applyKeyAction({ type: "text", text: "l" });
    terminal.applyKeyAction({ type: "escape" });
    t.mock.timers.tick(150);
    assert.equal(requests.length, 4, "Escape cancels the scheduled qualified lookup");
    assert.equal(terminal.inlineCompletion.visible, false);
  }
});

test("a complete accessor list stays visible through the first two typed characters", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { terminal } = createTerminal(t, 80, 24, "typing",
    { "inlineCompletion.minCharacters": 3 });
  const requests = [];
  const receiver = "custom_obj$";
  terminal.inputState.insertText(receiver);
  terminal.inlineCompletion.set([
    { ...item("inner"), replaceStart: receiver.length,
      snapshotInput: receiver, snapshotCursor: receiver.length },
    { ...item("index"), replaceStart: receiver.length,
      snapshotInput: receiver, snapshotCursor: receiver.length },
  ], terminal.inlineCompletion.token);
  terminal.lang.refineInlineCompletion = (input, context) => {
    if (context?.kind !== "member" || context.objectName !== "custom_obj") return undefined;
    return ["inner", "index"].filter(label => label.startsWith(context.prefix)).map(label => ({
      ...item(label), replaceStart: receiver.length,
      snapshotInput: input.currentLine, snapshotCursor: input.cursorCol,
    }));
  };
  terminal.lang.hasCompleteInlineMemberCache = () => true;
  terminal.lang.handleAutocomplete = request => { requests.push(request.input.text); };
  for (const character of "inn") {
    terminal.applyKeyAction({ type: "text", text: character });
    assert.equal(terminal.inlineCompletion.visible, true, terminal.inputState.text);
    assert.equal(terminal.inlineCompletion.current()?.label, "inner");
    assert.equal(terminal.inlineCompletionTimer, undefined, "complete member results filter without a new request");
    t.mock.timers.tick(150);
  }
  assert.deepEqual(requests, [], "no redundant native/LSP requests per accessor character");
  terminal.applyKeyAction({ type: "text", text: "z" });
  assert.equal(terminal.inlineCompletion.visible, false, "no matching field should close the list");

  terminal.lang.hasCompleteInlineMemberCache = () => false;
  terminal.applyKeyAction({ type: "backspace" });
  assert.ok(terminal.inlineCompletionTimer, "incomplete member results must refresh");
  t.mock.timers.tick(150);
  assert.deepEqual(requests, ["custom_obj$inn"]);
});

test("qualified operators preserve manual Tab mode and Quick Pick", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const operator of ["$", "@", "::", ":::"]) {
    for (const [mode, trigger] of [["inline", "tab"], ["quickPick", "typing"]]) {
      const { terminal } = createTerminal(t, 80, 24, trigger, { completionUI: mode });
      const requests = [];
      terminal.lang.handleAutocomplete = request => { requests.push(request); };
      terminal.applyKeyAction({ type: "text", text: `obj${operator}` });
      t.mock.timers.tick(150);
      assert.equal(requests.length, 0, `${mode}/${trigger}/${operator}`);
      terminal.applyKeyAction({ type: "tab" });
      assert.equal(requests.length, 1);
    }
  }
});

test("operators in literals and comments and a single colon do not trigger suggestions", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const operator of ["$", "@", "::", ":::"]) {
    for (const prefix of ['"obj', "'obj", '`obj', 'r"(obj', "# obj"]) {
      const { terminal } = createTerminal(t);
      terminal.inputState.insertText(prefix);
      let requests = 0;
      terminal.lang.handleAutocomplete = () => { requests++; };
      for (const text of operator) terminal.applyKeyAction({ type: "text", text });
      t.mock.timers.tick(150);
      assert.equal(requests, 0, prefix + operator);
    }
  }
  const { terminal } = createTerminal(t);
  terminal.applyKeyAction({ type: "text", text: "stats:" });
  assert.equal(terminal.inlineCompletionTimer, undefined);
});

test("automatic suggestions start on the third character by default and respect explicit thresholds", t => {
  for (const minimum of [undefined, 1, 2, 3, 0]) {
    const settings = minimum === undefined ? {} : { "inlineCompletion.minCharacters": minimum };
    const { terminal } = createTerminal(t, 80, 24, "typing", settings);
    const expected = minimum >= 1 ? minimum : 3;
    for (const [index, text] of [..."alp"].entries()) {
      terminal.applyKeyAction({ type: "text", text });
      assert.equal(Boolean(terminal.inlineCompletionTimer), index + 1 >= expected);
    }
    terminal.applyKeyAction({ type: "backspace" });
    assert.equal(Boolean(terminal.inlineCompletionTimer), 2 >= expected);
  }
  const setting = require("../../package.json").contributes.configuration.properties["r.console.inlineCompletion.minCharacters"];
  assert.equal(setting.minimum, 1, "zero is not an allowed setting");
  assert.equal(setting.default, 3);
});

test("typing threshold does not affect manual mode or Quick Pick", t => {
  for (const mode of ["inline", "quickPick"]) {
    const { terminal } = createTerminal(t, 80, 24, "tab", {
      completionUI: mode, "inlineCompletion.minCharacters": 99,
    });
    let requests = 0;
    terminal.lang.handleAutocomplete = async () => { requests++; };
    terminal.applyKeyAction({ type: "text", text: "a" });
    assert.equal(terminal.inlineCompletionTimer, undefined);
    terminal.applyKeyAction({ type: "tab" });
    assert.equal(requests, 1);
  }
});

test("cached refinements update the visible list before the provider debounce", t => {
  const { terminal } = createTerminal(t, 80, 24, "typing", { "inlineCompletion.minCharacters": 1 });
  terminal.inputState.insertText("a");
  terminal.inlineCompletion.set([item("alpha"), item("apple")], terminal.inlineCompletion.token);
  terminal.renderInput();
  let requested = false;
  terminal.lang.handleAutocomplete = async () => { requested = true; };
  const refined = { ...item("alpha"), snapshotInput: "al", snapshotCursor: 2 };
  terminal.lang.refineInlineCompletion = input => {
    assert.equal(input.currentLine, "al");
    return [refined];
  };
  terminal.applyKeyAction({ type: "text", text: "l" });
  assert.equal(terminal.inlineCompletion.current(), refined);
  assert.equal(requested, false);
  terminal.applyKeyAction({ type: "tab" });
  assert.equal(terminal.accepted, refined, "rebased cached candidates can be accepted immediately");
});

test("old asynchronous completion results cannot reopen a dismissed list", () => {
  const state = new InlineCompletion(unicode);
  const token = state.token;
  state.clear();
  assert.equal(state.set([item("stale")], token), false);
  assert.equal(state.visible, false);
});

test("inline completion draws a border, shows picker metadata, and hides codicon markup", () => {
  const state = new InlineCompletion(unicode);
  state.set([
    { label: "Runtime Variables" },
    { ...item("$(symbol-variable) mtcars"), description: "variable", detail: "session" },
    { ...item("$(symbol-function) mean"), description: "function", detail: "{base}" },
  ], state.token);
  const lines = state.lines(60, 9);
  const plain = lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(plain, /╭─/);
  assert.match(plain, /╰─/);
  assert.match(plain, /Runtime Variables/);
  assert.match(plain, /mtcars/);
  assert.match(plain, /variable/);
  assert.match(plain, /session/);
  assert.doesNotMatch(plain, /{base}/, "only the selected item's details occupy a row");
  assert.doesNotMatch(plain, /\$\(symbol-|> mtcars/);
  assert.match(lines.join(""), /\x1b\[38;5;75m/);
  assert.match(lines.join(""), /\x1b\[48;2;/);
  assert.match(plain, /● mtcars/);
  state.move(1);
  assert.equal(state.current().insertText, "$(symbol-function) mean");
  const updated = state.lines(60, 9).join("\n");
  assert.match(updated, /{base}/);
  assert.doesNotMatch(updated, /session/);
});

test("inline scrolling follows selected completion and removes unsafe escapes", () => {
  const state = new InlineCompletion(unicode);
  state.set(Array.from({ length: 20 }, (_, i) => item("item" + i)), state.token);
  state.move(14);
  const lines = state.lines(40, 8);
  assert.equal(lines.length, 8);
  assert.ok(lines.some(line => line.includes("item14")));
  assert.ok(lines.some(line => line.includes("/20")));
  state.clear();
  state.set([item("bad\x1b[31m red")], state.token);
  const plain = state.lines(40, 7).join("");
  assert.equal(plain.includes("bad\x1b[31m"), false);
  assert.deepEqual(state.lines(10, 5), []);
});

test("invalidation retains panel and preserves selection on updated entries", () => {
  const state = new InlineCompletion(unicode);
  state.set([item("one"), item("two")], state.token);
  state.move(1);
  const old = state.token;
  const next = state.invalidate();
  assert.equal(state.visible, true);
  assert.ok(state.lines(40, 8).some(line => line.includes("two")));
  assert.equal(state.set([item("stale")], old), false);
  assert.equal(state.set([item("zero"), item("two")], next), true);
  assert.equal(state.current().label, "two");
});

test("module icons use blue braces rather than a yellow dot", () => {
  const state = new InlineCompletion(unicode);
  state.set([{ ...item("$(symbol-module) stats"), description: "module" }], state.token);
  const rendered = state.lines(40, 7).join("");
  assert.ok(rendered.includes("\x1b[38;5;75m{}"));
  assert.doesNotMatch(rendered, /\$\(symbol-module\)/);
});

test("empty completion lists do not reserve terminal rows", () => {
  const state = new InlineCompletion(unicode);
  assert.deepEqual(state.lines(80, 20), []);
  assert.equal(state.current(), undefined);
});

test("unchanged inline suggestions are not repainted for a same-row input edit", () => {
  const { Renderer } = loadSource("src/Terminal/rendering/renderer.ts");
  let writes = [];
  const renderer = new Renderer(text => writes.push(text));
  const plan = text => renderer.layoutInput({
    lines: [text], cursorRow: 0, cursorCol: text.length, sourceLineMap: [0], promptKinds: ["main"],
  }, 80);
  renderer.renderWithCursor(plan("a"), ["╭───╮", "│ ● │", "╰───╯"]);
  writes = [];
  renderer.renderWithCursor(plan("ab"), ["╭───╮", "│ ● │", "╰───╯"]);
  const output = writes.join("");
  assert.ok(output.includes("ab"));
  assert.ok(!output.includes("╭───╮"), "stable suggestions must not be repainted");
  assert.ok(!output.includes("●"), "stable choice rows must not be repainted");
  writes = [];
  renderer.renderWithCursor(plan("ab"), ["╭───╮", "│ ◉ │", "╰───╯"]);
  assert.ok(writes.join("").includes("◉"), "changed selection must repaint");
});

test("clearing the last typed character dismisses suggestions and blocks stale results", () => {
  const { RTerminal } = loadSource("src/Terminal/rTerminal.ts", {
    "./rTerminal/lang": {},
    vscode: { EventEmitter: class {}, workspace: { getConfiguration: () => ({ get: (key) =>
      key === "completionUI" ? "inline" : "typing" }) } },
  });
  const { InputState } = loadSource("src/Terminal/input/inputState.ts");
  const terminal = Object.assign(Object.create(RTerminal.prototype), {
    inputState: new InputState(), mode: "ready", promptReady: true,
    inlineCompletion: new InlineCompletion(unicode),
    lang: { cancelCompletion() {} },
    renderInput() {},
  });
  terminal.inputState.insertText("l");
  terminal.inlineCompletion.set([item("library")], terminal.inlineCompletion.token);
  const pending = terminal.inlineCompletion.token;
  terminal.inputState.deleteBeforeCursor();
  terminal.scheduleInlineCompletion();
  assert.equal(terminal.inputState.text, "");
  assert.equal(terminal.inlineCompletion.visible, false);
  assert.equal(terminal.inlineCompletion.set([item("library")], pending), false);
  assert.equal(terminal.inlineCompletionTimer, undefined);
});

test("whitespace-only input also dismisses pending inline suggestions", () => {
  const { RTerminal } = loadSource("src/Terminal/rTerminal.ts", {
    "./rTerminal/lang": {},
    vscode: { EventEmitter: class {}, workspace: { getConfiguration: () => ({ get: () => "inline" }) } },
  });
  const { InputState } = loadSource("src/Terminal/input/inputState.ts");
  const terminal = Object.assign(Object.create(RTerminal.prototype), {
    inputState: new InputState(), mode: "ready", promptReady: true,
    inlineCompletion: new InlineCompletion(unicode),
    lang: { cancelCompletion() {} },
    renderInput() {},
  });
  terminal.inputState.insertText("   ");
  terminal.inlineCompletion.set([item("library")], terminal.inlineCompletion.token);
  terminal.requestInlineCompletion(true);
  assert.equal(terminal.inlineCompletion.visible, false);
});

test("mouse hit testing maps displayed rows, including scrolled entries and details", () => {
  const state = new InlineCompletion(unicode);
  state.set([
    { label: "Functions" },
    { ...item("alpha"), detail: "details" },
    ...Array.from({ length: 15 }, (_, i) => item("item" + i)),
  ], state.token);
  state.move(9);
  const lines = state.lines(40, 9);
  const strip = line => line.replace(/\x1b\[[0-9;]*m/g, "");
  const target = lines.findIndex(line => strip(line).includes("item8"));
  assert.ok(target > 0);
  assert.equal(state.hitTest(target, 8)?.label, "item8");
  assert.equal(state.hitTest(0, 8), undefined);
  assert.equal(state.hitTest(lines.length - 1, 8), undefined);
  assert.equal(state.hitTest(target, 1), undefined);
  assert.equal(state.hitTest(target, 40), undefined);
  state.clear();
  assert.equal(state.hitTest(target, 8), undefined);

  state.set([{ label: "Functions" }, { ...item("alpha"), detail: "help" }], state.token);
  state.lines(40, 8);
  assert.equal(state.hitTest(1, 8), undefined);
  assert.equal(state.hitTest(2, 8)?.label, "alpha");
  assert.equal(state.hitTest(3, 8), undefined, "detail row is not an acceptance target");
});

test("scrollbar follows viewport and selection scrolls only at visible edges", () => {
  const state = new InlineCompletion(unicode);
  state.set(Array.from({ length: 12 }, (_, i) => item("entry" + i)), state.token);
  const first = state.lines(40, 8).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(first, /█/);
  assert.ok(first.includes("entry0"));
  assert.ok(first.includes("entry4"));
  state.move(2);
  const middle = state.lines(40, 8).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(middle.includes("entry0"), "moving within the viewport must not scroll");
  state.move(3);
  const edge = state.lines(40, 8).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(!edge.includes("entry0"), "leaving the viewport scrolls by a row");
  state.move(-2);
  const back = state.lines(40, 8).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(!back.includes("entry0"), "moving inside current viewport preserves position");
});

test("first and last choices reach scrollbar endpoints including headings and details", () => {
  for (const withDetails of [false, true]) {
    const state = new InlineCompletion(unicode);
    const count = 20;
    state.set([
      { label: "Functions" },
      ...Array.from({ length: count }, (_, i) => ({
        ...item("entry" + i),
        detail: withDetails ? "detail" + i : undefined,
      })),
    ], state.token);
    state.lines(60, 13);
    state.move(count - 1);
    const bottom = state.lines(60, 13).map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
    assert.ok(bottom[bottom.length - (withDetails ? 4 : 3)].endsWith("█│"), "thumb reaches the last content row");
    if (withDetails) assert.ok(bottom.some(line => line.includes("detail19")));
    state.move(-(count - 1));
    const top = state.lines(60, 13).map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
    assert.ok(top[1].includes("Functions"), "returning to the first choice restores its heading");
    assert.ok(top[1].endsWith("█│"), "thumb reaches the first content row");
    assert.ok(top.some(line => line.includes("entry0")));
  }
});

test("hit-test bounds restrict mouse-wheel navigation to box contents", () => {
  const state = new InlineCompletion(unicode);
  state.set([item("one"), item("two")], state.token);
  const lines = state.lines(40, 7);
  assert.equal(state.contains(1, 8), true);
  assert.equal(state.contains(0, 8), false);
  assert.equal(state.contains(lines.length - 1, 8), false);
  assert.equal(state.contains(1, 1), false);
  assert.equal(state.contains(1, 40), false);
  state.clear();
  assert.equal(state.contains(1, 8), false);
});

test("suggestion panel tracks typed column, clamps near right edge and hit-tests the shifted box", () => {
  const state = new InlineCompletion(unicode);
  state.set([item("library")], state.token, "lib");
  const original = state.lines(80, 8, 15);
  assert.ok(original[0].startsWith("\x1b[15G\x1b[90m╭"));
  assert.equal(state.hitTest(1, 16)?.label, "library");
  assert.equal(state.hitTest(1, 3), undefined);
  const moved = state.lines(80, 8, 17);
  assert.ok(moved[0].startsWith("\x1b[17G\x1b[90m╭"));
  const clamped = state.lines(80, 8, 79);
  assert.ok(clamped[0].startsWith("\x1b[20G\x1b[90m╭"));
});

test("typed matches use theme foreground, selected text has a continuous background, and group backgrounds remain plain", () => {
  const { resolveInlineCompletionColors } = loadSource("src/Terminal/completion/inlineCompletion.ts");
  const colors = resolveInlineCompletionColors(true, {
    "editorSuggestWidget.highlightForeground": "#1379bd",
    "editorSuggestWidget.selectedBackground": "#ddeeff",
  });
  assert.equal(colors.matchForeground, "\x1b[38;2;19;121;189m");
  assert.equal(colors.selectedBackground, "\x1b[48;2;221;238;255m");
  const state = new InlineCompletion(unicode);
  state.set([{ label: "Functions" }, { ...item("$(symbol-function) library"), description: "base" }], state.token, "lib");
  const lines = state.lines(80, 8, 4, colors);
  const heading = lines.find(line => line.includes("Functions"));
  const selected = lines.find(line => line.includes("rary"));
  assert.ok(heading && !heading.includes("\x1b[48;2;"), "group headers have no separate background");
  assert.ok(selected);
  assert.ok(selected.includes("\x1b[38;2;19;121;189mlib\x1b[39mrary"));
  assert.ok(selected.indexOf(colors.selectedBackground) < selected.indexOf("●"),
    "selection background must start before icon and text");
  assert.ok(selected.indexOf("\x1b[49m") > selected.indexOf("rary"),
    "selection background must extend behind all text");
  assert.ok(!selected.includes("\x1b[7m"), "do not invert icon or matched foreground");
});

test("inline selection respects displayed group order and explicit navigation", () => {
  const panel = new InlineCompletion(unicode);
  const argument = { ...item("data = "), insertText: "data = " };
  const variable = { ...item("data"), source: "session" };
  const choices = [
    { label: "Fields" }, { ...item("dataset") },
    { label: "Arguments" }, argument,
    { label: "Runtime Variables" }, variable,
  ];
  panel.set(choices, panel.token, "data");
  assert.equal(panel.current(), choices[1], "start at the first displayed field");
  panel.move(2);
  assert.equal(panel.current(), variable);
  panel.set(choices, panel.token, "data");
  assert.equal(panel.current(), variable, "retain an explicit user selection during updates");
  panel.invalidate(true);
  panel.set(choices, panel.token, "data");
  assert.equal(panel.current(), choices[1], "edits reset selection to the first suggestion");
  const ordinary = new InlineCompletion(unicode);
  ordinary.set([{ label: "Runtime Variables" }, variable], ordinary.token, "data");
  assert.equal(ordinary.current(), variable, "normal completion without arguments is unchanged");
});

test("scrollbar click changes navigation but cannot accept a suggestion", t => {
  const { terminal } = createTerminal(t, 80, 24);
  terminal.inputState.insertText("a");
  const choices = Array.from({ length: 25 }, (_, i) => ({
    ...item("alpha" + i), snapshotInput: "a", snapshotCursor: 1,
  }));
  terminal.inlineCompletion.set(choices, terminal.inlineCompletion.token);
  terminal.renderInput();
  const barCol = terminal.inlineCompletion.renderedLeft + terminal.inlineCompletion.renderedWidth - 1;
  const boxRow = terminal.inlineBoxTop;
  assert.ok(boxRow !== undefined);
  const start = terminal.inlineCompletion.selected;
  const row = boxRow + 8;
  terminal.applyKeyAction({ type: "mouse", pressed: true, row, col: barCol });
  terminal.applyKeyAction({ type: "mouse", pressed: false, row, col: barCol });
  assert.equal(terminal.accepted, undefined, "scrollbar is never an accept target");
  assert.equal(terminal.inlineCompletion.selected, start, "track click preserves selection");
  assert.ok(terminal.inlineCompletion.scrollStart > 0, "track click scrolls the viewport");
  assert.equal(terminal.inlineCompletion.hitTest(8, barCol), undefined);
});

test("mouse wheel outside the panel scrolls terminal history without moving completions", t => {
  const { terminal, scrollCommands } = createTerminal(t);
  terminal.inputState.insertText("a");
  terminal.inlineCompletion.set(Array.from({ length: 15 }, (_, i) => item("alpha" + i)),
    terminal.inlineCompletion.token);
  terminal.renderInput();
  const initial = terminal.inlineCompletion.selected;
  terminal.applyKeyAction({ type: "wheel", dir: "up", col: 1, row: 1 });
  terminal.applyKeyAction({ type: "wheel", dir: "down", col: 1, row: 1 });
  assert.deepEqual(scrollCommands, [
    "workbench.action.terminal.scrollUpPage",
    "workbench.action.terminal.scrollDownPage",
  ]);
  assert.equal(terminal.inlineCompletion.selected, initial);
  assert.equal(terminal.inlineCompletion.visible, true);
});

test("Unicode characters before the caret use terminal display cells for suggestion anchoring", t => {
  const { terminal, screen } = createTerminal(t, 80, 24);
  terminal.inputState.insertText("字a");
  terminal.inlineCompletion.set([item("alpha")], terminal.inlineCompletion.token);
  terminal.renderInput();
  const buffer = screen.buffer.active;
  assert.equal(buffer.cursorX, 6, "CJK occupies two cells before the caret");
  assert.equal(buffer.getLine(buffer.baseY + 1).getCell(5).getChars(), "╭",
    "completion uses display-cell width, not JavaScript string length");
  assert.equal(terminal.renderer.renderedLineCount, 5);
});

test("Tab overlays inline suggestions beside the closing brace without moving it", t => {
  const { terminal, screen } = createTerminal(t, 90, 24, "tab");
  const input = "test <- function(x) {\n\n  print\n  }";
  terminal.inputState.insertText(input);
  terminal.inputState.cursorPosition = input.indexOf("print") + 5;
  terminal.lang.handleAutocomplete = ({ onInlineEntries }) => onInlineEntries([
    { label: "Functions" }, item("print"), item("print.AsIs"), item("print.by"),
  ]);
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, i) =>
    buffer.getLine(buffer.baseY + i).translateToString(true));
  const before = rows();
  assert.equal(before[3], "     }");
  terminal.applyKeyAction({ type: "tab" });
  for (const action of [undefined, { type: "arrow", dir: "down" }]) {
    if (action) terminal.applyKeyAction(action);
    assert.match(rows()[3], /^     }   ╭─/);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [2, 10]);
    assert.equal(terminal.renderer.renderedLineCount, 3 + terminal.inlineSuggestionRowCount);
  }
  terminal.applyKeyAction({ type: "escape" });
  assert.deepEqual(rows(), before);
  assert.equal(terminal.inputState.text, input);
});

test("deleting a newline clears the former input beside an unchanged panel", t => {
  const { terminal, screen } = createTerminal(t, 90, 24, "tab");
  terminal.inputState.insertText("  print\n  }");
  terminal.inputState.cursorPosition = 7;
  terminal.inlineCompletion.set([item("print")], terminal.inlineCompletion.token, "print");
  terminal.renderInput();
  const line = i => screen.buffer.active.getLine(i).translateToString(true);
  assert.match(line(1), /^     }   ╭─/);
  terminal.applyKeyAction({ type: "delete" });
  assert.equal(line(0), "R>   print  }");
  assert.match(line(1), /^         ╭─/);
});

test("multiline suggestions preserve both sides of the box and restore covered input on click", t => {
  const { terminal, screen } = createTerminal(t, 80, 24);
  const input = "mean(\n  x <- 1" + " ".repeat(58) + "# keep\n  y <- 2";
  terminal.inputState.insertText(input);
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
  assert.equal(terminal.renderer.renderedLineCount, 3);
});

test("windowed Unicode input fits its reserved viewport row", t => {
  const { terminal, screen } = createTerminal(t, 24, 6);
  terminal.inputState.insertText("漢".repeat(30));
  terminal.inlineCompletion.set([item("candidate")], terminal.inlineCompletion.token);
  terminal.renderInput();
  assert.ok(terminal.renderer.renderedLineCount <= screen.rows);
  const buffer = screen.buffer.active;
  assert.equal(buffer.getLine(buffer.baseY).isWrapped, false);
  assert.ok(Array.from({ length: screen.rows }, (_, i) =>
    buffer.getLine(buffer.baseY + i).translateToString(true)).some(line => line.includes("╭")));
});

test("wheel over suggestion scrollbar navigates suggestions, not terminal history", t => {
  const { terminal, scrollCommands } = createTerminal(t);
  terminal.inputState.insertText("a");
  terminal.inlineCompletion.set(Array.from({ length: 20 }, (_, i) => item("alpha" + i)),
    terminal.inlineCompletion.token);
  terminal.renderInput();
  assert.ok(terminal.inlineBoxTop !== undefined);
  const scrollbarCol = terminal.inlineCompletion.renderedLeft +
    terminal.inlineCompletion.renderedWidth - 1;
  const row = terminal.inlineBoxTop + 3;
  assert.ok(terminal.inlineCompletion.isScrollbar(3, scrollbarCol));
  terminal.applyKeyAction({ type: "wheel", dir: "down", col: scrollbarCol, row });
  assert.equal(terminal.inlineCompletion.selected, 0);
  assert.equal(terminal.inlineCompletion.scrollStart, 3);
  assert.deepEqual(scrollCommands, []);
});

test("exact-width input reserves cursor wrap row before suggestions", t => {
  const { terminal, screen } = createTerminal(t, 20, 16);
  const input = "x".repeat(17); // 3-cell main prompt + 17 = 20 physical cells
  terminal.inputState.insertText(input);
  terminal.inlineCompletion.set([{ ...item("xfield"), snapshotInput: input, snapshotCursor: 17 }],
    terminal.inlineCompletion.token);
  terminal.renderInput();
  const buffer = screen.buffer.active;
  assert.equal(terminal.inlineBoxTop, 2);
  assert.ok(buffer.getLine(buffer.baseY + 1).translateToString(true).includes("╭"));
  assert.equal(terminal.renderer.cursorRowFromTop, 0);
  terminal.applyKeyAction({ type: "escape" });
  assert.equal(terminal.inputState.text, input);
  assert.ok(!Array.from({ length: 6 }, (_, i) =>
    buffer.getLine(buffer.baseY + i).translateToString(true)).join("").includes("╭"));
});

test("wrapped input stays on its original rows through an inline completion", t => {
  const { terminal, screen } = createTerminal(t, 24, 16);
  const text = "x".repeat(20) + "mean(" + "z".repeat(116) + "END_OF_LINE";
  terminal.inputState.insertText(text);
  terminal.inputState.cursorPosition = 22;
  terminal.renderInput();
  const buffer = screen.buffer.active;
  const rows = () => Array.from({ length: screen.rows }, (_, index) =>
    buffer.getLine(buffer.baseY + index).translateToString(true));
  const before = rows();
  assert.equal(before[6], "END_OF_LINE");
  terminal.inlineCompletion.set([{ ...item("data = "), snapshotInput: text, snapshotCursor: 22 }],
    terminal.inlineCompletion.token);
  terminal.renderInput();
  assert.match(rows()[2], /^╭─+╮z$/);
  assert.ok(rows()[3].includes("data = "));
  assert.equal(rows()[6], before[6]);
  assert.equal(terminal.renderer.renderedLineCount, 7);
  terminal.applyKeyAction({ type: "escape" });
  assert.deepEqual(rows(), before);
  assert.equal(terminal.inputState.text, text);
});

test("cursor at an exact wrap boundary distinguishes end-of-line and mid-line", t => {
  const { terminal, screen } = createTerminal(t, 20, 18);
  const prefix = "x".repeat(17);
  terminal.inputState.insertText(prefix + "suffix");
  terminal.inputState.cursorPosition = 17;
  terminal.inlineCompletion.set([{ ...item("example"), snapshotInput: prefix + "suffix", snapshotCursor: 17 }],
    terminal.inlineCompletion.token);
  terminal.renderInput();
  assert.equal(terminal.renderer.cursorRowFromTop, 1);
  assert.equal(screen.buffer.active.cursorX, 0, "mid-line caret begins on next physical row");
  terminal.applyKeyAction({ type: "escape" });
  terminal.inputState.text = prefix;
  terminal.inputState.cursorPosition = 17;
  terminal.renderInput();
  assert.equal(terminal.renderer.cursorRowFromTop, 0);
  assert.equal(screen.buffer.active.cursorX, 19, "end-of-line caret stays in final cell");
});

test("wide characters at wrap boundaries keep redraws, cursor and mouse targets aligned", t => {
  const input = "x".repeat(20) + "漢" + "z".repeat(23);
  for (const [cursor, row, col, panelRow] of [[input.length, 2, 1, 3], [10, 0, 13, 1], [20, 1, 0, 2], [21, 1, 2, 2]]) {
    const { terminal, screen } = createTerminal(t, 24, 18);
    terminal.inputState.insertText(input);
    terminal.inputState.cursorPosition = cursor;
    const entry = { ...item("candidate"), snapshotInput: input, snapshotCursor: cursor };
    terminal.inlineCompletion.set([entry], terminal.inlineCompletion.token);
    terminal.renderInput();
    const buffer = screen.buffer.active;
    const before = Array.from({ length: 8 }, (_, i) => buffer.getLine(i).translateToString(true));
    assert.equal(terminal.renderer.renderedLineCount, panelRow + 4);
    assert.equal(terminal.inlineBoxTop, panelRow + 1);
    assert.ok(before[panelRow].includes("╭"));
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [row, col]);
    terminal.renderInput();
    assert.deepEqual(Array.from({ length: 8 }, (_, i) => buffer.getLine(i).translateToString(true)), before);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [row, col]);
    terminal.applyKeyAction({ type: "mouse", pressed: true, row: panelRow + 2, col: 4 });
    terminal.applyKeyAction({ type: "mouse", pressed: false, row: panelRow + 2, col: 4 });
    assert.equal(terminal.accepted, entry);
    assert.equal(terminal.renderer.renderedLineCount, 3);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [row, col]);
    screen.reset();
    terminal.renderer.renderFreshWithCursor(terminal.buildCurrentInputRenderPlan());
    assert.equal(terminal.renderer.renderedLineCount, 3);
    assert.deepEqual([buffer.cursorY, buffer.cursorX], [row, col]);
  }
});

test("windowed clipping preserves supplementary characters and mixed Unicode cell widths", () => {
  const { buildWindowedRenderPlan } = loadSource("src/Terminal/rendering/inputViewport.ts");
  const width = text => [...text].reduce((sum, char) => sum + unicode.wcwidth(char.codePointAt(0)), 0);
  for (const text of ["𠀀".repeat(30), "漢".repeat(20) + "e\u0301".repeat(20)]) {
    assert.equal(width(text), text.length);
    for (const columns of [24, 25, 26, 27]) {
      for (const cursor of [2, 30, text.length]) {
        const plan = buildWindowedRenderPlan([text], 0, cursor, 1, columns, 3, 3, width);
        assert.ok(width(plan.lines[0]) <= columns - 3);
        assert.ok(plan.lines[0].isWellFormed());
        assert.ok(plan.cursorCol <= plan.lines[0].length);
        if (cursor === text.length) {
          assert.ok(plan.lines[0].endsWith(text.slice(-2)), "keep the input tail visible");
          assert.equal(plan.cursorCol, plan.lines[0].length);
        }
      }
    }
  }
});

test("manual completion keeps wide input editable across clipped and wrapped layouts", t => {
  for (const [columns, rows] of [[25, 6], [27, 6], [25, 7], [27, 7]]) {
    const { terminal, screen } = createTerminal(t, columns, rows);
    const caretRow = rows === 6 ? 0 : 2;
    const input = "漢".repeat(29) + "終";
    const entry = { ...item("candidate"), snapshotInput: input, snapshotCursor: input.length };
    terminal.inlineCompletionExplicit = true;
    terminal.inputState.insertText(input);
    terminal.inlineCompletion.set([entry], terminal.inlineCompletion.token);
    terminal.renderInput();
    for (const action of [undefined, { type: "text", text: "末" }, { type: "backspace" }]) {
      if (action) terminal.applyKeyAction(action);
      const buffer = screen.buffer.active;
      const line = buffer.getLine(buffer.baseY + caretRow).translateToString(true);
      assert.ok(line.endsWith(terminal.inputState.text.at(-1)), line);
      assert.equal(buffer.cursorY, caretRow);
      assert.equal(buffer.cursorX, caretRow === 0 ? columns - 1 : 2 * line.length);
      const border = buffer.getLine(buffer.baseY + caretRow + 1);
      assert.ok(border.translateToString(true).includes("╭"));
      assert.equal(border.isWrapped, false);
      terminal.renderInput();
      assert.equal(buffer.getLine(buffer.baseY + caretRow).translateToString(true), line);
    }
    terminal.applyKeyAction({ type: "mouse", pressed: true, row: caretRow + 3, col: 4 });
    terminal.applyKeyAction({ type: "mouse", pressed: false, row: caretRow + 3, col: 4 });
    assert.equal(terminal.accepted, entry);
  }
});

test("wrapped syntax highlighting survives beside and underneath the completion panel", t => {
  const { terminal, screen } = createTerminal(t, 24, 16);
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

test("namespace kind groups produce clickable buttons and survive filtering", () => {
  const completion = loadSource('src/Language/completion.ts', { vscode: {
    QuickPickItemKind: { Separator: -1 },
    CompletionItemKind: { Function: 2, Variable: 5, Field: 4, Constant: 20 },
  } });
  const entries = [['setDT', 2], ['.N', 5], ['setattr', 2]]
    .map(([label, kind]) => ({ label, kind, source: 'lsp', insertText: label }));
  const state = new InlineCompletion(unicode);
  for (const prefix of ['', 'set', '']) {
    const input = 'data.table::' + prefix, context = completion.getCompletionContext(input, input.length);
    const picks = completion.toCompletionQuickPickItems(completion.rankCompletionEntries(entries, prefix, context), context);
    state.set(picks, state.token, prefix);
    state.lines(80, 30, 8);
    assert.equal(state.groupTargets.length, prefix ? 0 : 2);
    assert.deepEqual(state.items.filter(item => 'insertText' in item).map(item => item.insertText),
      prefix ? ['setattr', 'setDT'] : ['setattr', 'setDT', '.N']);
    if (!prefix) {
      const variables = state.groupTargets[1];
      assert.equal(state.groupButton(variables.row, variables.from), 1);
      state.activateGroup(1);
      assert.equal(state.current().insertText, '.N');
    }
  }
});

test("accessor prefixes bypass top-level character threshold even without a visible panel", mock => {
  mock.mock.timers.enable({ apis: ["setTimeout"] });
  const { terminal } = createTerminal(mock, 80, 24, "typing", { "inlineCompletion.minCharacters": 99 });
  const requests = [];
  terminal.lang.handleAutocomplete = request => {
    requests.push(request.input.textBeforeCursor);
    request.onInlineEntries?.([]);
  };
  terminal.applyKeyAction({ type: "text", text: "task$" });
  mock.mock.timers.tick(150);
  for (const character of "dat") {
    terminal.applyKeyAction({ type: "text", text: character });
    mock.mock.timers.tick(150);
  }
  assert.deepEqual(requests, ["task$", "task$d", "task$da", "task$dat"]);
  assert.equal(terminal.inlineCompletion.visible, false);
  terminal.dismissInlineCompletion(false);
  terminal.inputState.text = "normal";
  terminal.inputState.cursorPosition = 6;
  terminal.applyKeyAction({ type: "text", text: "x" });
  mock.mock.timers.tick(150);
  assert.equal(requests.length, 4);
});

test('typing in previously unclassified brackets schedules static provider completion', async t => {
  for (const source of ['factory()[, col', 'factory()[1, "co']) {
    const { terminal } = createTerminal(t, 80, 24, 'typing', { 'completion.staticAnalysis': true });
    terminal.inputState.insertText(source);
    let requested;
    terminal.lang.handleAutocomplete = ({ input }) => { requested = input.text; };
    terminal.scheduleInlineCompletion();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(requested, source);
  }
});
