const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { createTerminal } = require("../helpers/inline-terminal.cjs");
function loadHistoryStore(mocks = {}) {
  const { HistoryStore, ...storage } = loadSource("src/Terminal/history/historyStore.ts", mocks);
  return { ...loadSource("src/Terminal/history.ts"), ...storage, HistoryManager: HistoryStore };
}

const { KeyProcessor } = loadSource("src/Terminal/input/keyProcessor.ts");

test("mouse decoding preserves fragmented drag reports and releases outside the panel", () => {
  const keys = new KeyProcessor();
  assert.deepEqual(keys.parseInputChunk("\x1b[<32;12;"), []);
  assert.deepEqual(keys.parseInputChunk("7M\x1b[<0;1;1m"), [
    { type: "mouse-move", col: 12, row: 7 },
    { type: "mouse", pressed: false, col: 1, row: 1 },
  ]);
  assert.deepEqual(keys.parseInputChunk("\x1b[<35;1;1M"), [], "unheld mouse movement is ignored");
});
const { InputState } = loadSource("src/Terminal/input/inputState.ts");
const { HistoryManager, getHistoryPickerTogglePresentation, historyPickerText } =
  loadHistoryStore();

test("keyboard decoding buffers partial CSI sequences and preserves pasted newlines", () => {
  const keys = new KeyProcessor();
  assert.deepEqual(keys.parseInputChunk("\x1b["), []);
  assert.deepEqual(keys.parseInputChunk("A\x1b[18~\r\n\x03"), [
    { type: "arrow", dir: "up" }, { type: "completion" }, { type: "enter" }, { type: "ctrl_c" },
  ]);
  const actions = keys.parseInputChunk("\x1b[200~x\ny\x1b[201~");
  assert.equal(actions[0].type, "paste-start");
  assert.equal(actions.at(-1).type, "paste-end");
  assert.equal(actions.filter((action) => action.type === "text").map((action) => action.text).join(""), "x\ny");
});

test("editing and wrapped cursor movement preserve input", () => {
  const input = new InputState();
  input.insertText("abcdefghij\nsecond");
  input.cursorPosition = 7;
  const metrics = { columns: 8, promptLen: 3, continuationPromptLen: 3 };
  assert.equal(input.autoUp(metrics), "moved");
  assert.equal(input.autoDown(metrics), "moved");
  assert.equal(input.cursorPosition, 7);
  input.insertText("X");
  assert.equal(input.deleteBeforeCursor(), "X");
  assert.equal(input.text, "abcdefghij\nsecond");
});

test("vertical navigation distinguishes the last glyph from the end of an exact-width line", t => {
  for (const columns of [12, 80]) {
    const { terminal, screen } = createTerminal(t, columns, 10, "tab");
    const prefix = "x <- " + "1".repeat(columns - 9);
    const source = prefix + "4\n" + prefix;
    terminal.handleInput("\x1b[200~" + source + "\x1b[201~");
    terminal.handleInput("\x1b[A");
    const buffer = screen.buffer.active;
    assert.equal(buffer.getLine(0).getCell(buffer.cursorX).getChars(), "4");
    assert.equal(terminal.inputState.currentChar, "4");
    terminal.handleInput("\x1b[3~");
    assert.equal(terminal.inputState.text, prefix + "\n" + prefix);
  }
});

test("Up and Down skip prompt-only rows and respect suppressed prompts", t => {
  for (const [columns, rows, input] of [
    [2, 5, "1\n2\n3"], [3, 5, "1\n2\n3"], [4, 5, "1\n2\n漢"],
    [4, 5, "a\nbc\n漢字"], [3, 10, "a\nb\nc"],
  ]) {
    const { terminal } = createTerminal(t, columns, rows, "tab");
    terminal.handleInput("\x1b[200~" + input + "\x1b[201~");
    for (const row of [1, 0, 1, 2]) {
      terminal.handleInput(row < terminal.inputState.cursorRow ? "\x1b[A" : "\x1b[B");
      assert.equal(terminal.inputState.cursorRow, row, columns + " columns");
    }
    assert.equal(terminal.inputState.cursorPosition, input.length);
  }
});

test("supplementary characters stay whole during motion and deletion in drafts and replies", t => {
  assert.deepEqual(new KeyProcessor().parseInputChunk("𠀀🙂"), [
    { type: "text", text: "𠀀" }, { type: "text", text: "🙂" },
  ]);
  for (const mode of ["ready", "reply"]) {
    const { terminal } = createTerminal(t, 80, 24, "tab");
    terminal.mode = mode;
    terminal.handleInput("\x1b[200~a𠀀🙂b\x1b[201~");
    terminal.handleInput("\x1b[D\x1b[D");
    assert.equal(terminal.inputState.cursorPosition, 3);
    terminal.handleInput("\x1b[C");
    assert.equal(terminal.inputState.cursorPosition, 5);
    terminal.handleInput("\x7f");
    assert.equal(terminal.inputState.text, "a𠀀b");
    terminal.handleInput("\x1b[D\x1b[3~");
    assert.equal(terminal.inputState.text, "ab");
    assert.equal(terminal.inputState.cursorPosition, 1);
  }
});

test("vertical edits use the terminal's configured width for supplementary characters", t => {
  for (const [unicodeVersion, digits] of [["11", "12345678"], ["6", "1234567"]]) {
    const { terminal, screen } = createTerminal(t, 80, 24, "tab", { unicodeVersion });
    terminal.handleInput('\x1b[200~a <- "🙂x"\n' + digits + "\x1b[201~");
    terminal.handleInput("\x1b[A");
    const buffer = screen.buffer.active;
    assert.equal(buffer.getLine(0).getCell(buffer.cursorX).getChars(), "x");
    terminal.handleInput("\x1b[3~");
    assert.equal(terminal.inputState.text, 'a <- "🙂"\n' + digits);
  }
});

test("vertical edits target the visible character on clipped lines in both completion modes", t => {
  for (const completionUI of ["inline", "quickPick"]) {
    const { terminal, screen } = createTerminal(t, 20, 5, "tab", { completionUI });
    const buffer = screen.buffer.active;
    const underCaret = () => buffer.getLine(buffer.baseY + buffer.cursorY).getCell(buffer.cursorX).getChars();
    for (const [prefix, suffix, start] of [
      ['"ab', '漢字漢字漢字"', "123"],
      ['"🙂', '1234567890123456"', "123"],
      ["\t", "1234567890123456", "12345"],
      ['"e\u0301', '1234567890123456"', "12"],
    ]) {
      const line = prefix + "x" + suffix;
      const source = ["1", start, line, start].join("\n");
      for (const [setup, move] of [["", "\x1b[A"], ["\x10\x10", "\x0e"]]) {
        terminal.inputState.reset();
        terminal.handleInput("\x1b[200~" + source + "\x1b[201~");
        if (setup) terminal.handleInput(setup);
        assert.equal(buffer.getLine(2).getCell(buffer.cursorX).getChars(), "x");
        terminal.handleInput(move);
        assert.equal(buffer.cursorY, 2);
        assert.equal(underCaret(), "x");
        assert.equal(terminal.inputState.cursorPosition, source.indexOf("x"));
        terminal.handleInput("\x1b[3~");
        assert.equal(terminal.inputState.text, source.replace("x", ""));
      }
    }
  }
});

test("clipped navigation preserves the full source column and resumes wrapping after resize", t => {
  const { terminal, screen } = createTerminal(t, 20, 5, "tab");
  const line = "a\tb" + "漢字".repeat(6) + "\tend";
  const source = "first\nsecond\nshort\n" + line;
  terminal.handleInput("\x1b[200~" + source + "\x1b[201~");
  terminal.handleInput("\x1b[A");
  assert.equal(terminal.inputState.currentLine, "short");
  terminal.handleInput("\x1b[B");
  assert.equal(terminal.inputState.cursorPosition, source.length);
  terminal.rProcess = {};
  terminal.isSessionProtocolActive = () => false;
  screen.resize(20, 12);
  terminal.setDimensions({ columns: 20, rows: 12 });
  const before = screen.buffer.active.cursorY;
  terminal.handleInput("\x1b[A");
  assert.equal(screen.buffer.active.cursorY, before - 1);
  assert.equal(terminal.inputState.currentLine, line);
  terminal.handleInput("\x1b[B");
  assert.equal(terminal.inputState.cursorPosition, source.length);
});

test("window markers count every hidden source line and preserve the caret row", () => {
  const { buildWindowedRenderPlan } = loadSource("src/Terminal/rendering/inputViewport.ts");
  const lines = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
  const middle = buildWindowedRenderPlan(lines, 3, 1, 5, 80, 3, 3);
  assert.deepEqual(middle.lines, [
    "  ▲▲▲ (2 lines above) ▲▲▲", "3", "4", "5", "  ▼▼▼ (4 lines below) ▼▼▼",
  ]);
  assert.deepEqual(middle.sourceLineMap, [undefined, 2, 3, 4, undefined]);

  const compact = buildWindowedRenderPlan(lines, 3, 1, 2, 80, 3, 3);
  assert.deepEqual(compact.lines, ["  ▲▲▲ (3 lines above) ▲▲▲", "4"]);
  assert.equal(compact.sourceLineMap[compact.cursorRow], 3);
  assert.equal(compact.cursorCol, 1);
});

test("Tab uses a non-negative indent width and Backspace works at zero width", t => {
  const settings = {};
  const { terminal } = createTerminal(t, 80, 24, "tab", settings);
  for (const [configured, width] of [[4, 4], [0, 0], [-1, 0], [1.5, 2], ["4", 2]]) {
    settings.tabSize = configured;
    terminal.loadSettings();
    terminal.inputState.reset();
    terminal.applyKeyAction({ type: "tab" });
    assert.equal(terminal.inputState.text, " ".repeat(width));
    terminal.inputState.insertText(" ");
    terminal.applyKeyAction({ type: "backspace" });
    assert.equal(terminal.inputState.text, width ? " " : "");
    terminal.inputState.reset();
    terminal.inputState.insertText("{");
    assert.equal(terminal.inputState.calculateNewLineIndent(terminal.tabSize), width);
  }
});

test("history persists multiline entries and searches without losing their contents", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "history");
  const history = new HistoryManager(file);
  history.load();
  history.push("x <- 1");
  history.push("{\n  y <- 2\n}");
  const restored = new HistoryManager(file);
  restored.load();
  assert.equal(restored.navigate(-1), "{\n  y <- 2\n}");
  assert.equal(restored.searchBackward("x"), "x <- 1");
  assert.deepEqual(restored.getRecentSessionEntries(), []);
});

test("workspace scope shares within a folder and isolates different folders", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-scopes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { getHistoryFile } = loadHistoryStore();
  const a = getHistoryFile(root, "workspace", path.join(root, "a"));
  const b = getHistoryFile(root, "workspace", path.join(root, "b"));
  assert.notEqual(a, b);
  assert.equal(getHistoryFile(root, "global"), getHistoryFile(root, "workspace"));
  const first = new HistoryManager(a);
  const second = new HistoryManager(a);
  const other = new HistoryManager(b);
  first.load();
  second.load();
  other.load();
  first.push("a <- 1");
  second.push("b <- 2");
  assert.deepEqual(first.getEntries(), ["a <- 1", "b <- 2"]);
  assert.deepEqual(other.getEntries(), []);

});


test("F8 selection of an older repeated command keeps its original navigation position", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-picker-index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = new HistoryManager(path.join(root, "history"));
  history.load();
  history.setSearchNoDuplicates(true);
  for (const code of ["a()", "repeat()", "b()", "repeat()", "c()"]) history.push(code);

  const duplicateIndices = [3, 1];

  history.selectEntryAt(duplicateIndices[1]);
  assert.equal(history.navigate(-1), "a()");
  assert.equal(history.navigate(1), "repeat()");
  assert.equal(history.navigate(1), "b()");

  history.selectEntryAt(duplicateIndices[0]);
  assert.equal(history.navigate(-1), "b()");
  assert.equal(history.navigate(1), "repeat()");
  assert.equal(history.navigate(1), "c()");

  // Collapsing the picker is tested through the worker-backed getPage API
  // in history-worker.test.cjs.
  assert.equal(history.getEntries().length, 5);
});

test("F8 selection keeps an older duplicate through another console's compaction", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-picker-compact-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  fs.writeFileSync(file, Array.from({ length: 20000 }, (_, i) =>
    "\n# time: 2026-10-14 00:00 UTC\n+" +
    (i === 5001 || i === 15001 ? "repeat()" : "command-" + i) + "\n"
  ).join(""));
  const browsing = new HistoryManager(file);
  const writer = new HistoryManager(file);
  browsing.load();
  writer.load();

  const duplicateIndices = [15001, 5001];
  assert.deepEqual(duplicateIndices, [15001, 5001]);

  // The picker stays open in console A while console B compacts the shared file.
  writer.push("latest()");
  browsing.selectEntryAt(duplicateIndices[1]);
  assert.equal(browsing.navigate(-1), "command-5000");
  assert.equal(browsing.navigate(1), "repeat()");
  assert.equal(browsing.navigate(1), "command-5002");
});

test("history navigation skips consecutive duplicates in both directions", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-nav-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = new HistoryManager(path.join(root, "history"));
  history.load();
  history.setSearchNoDuplicates(true);
  for (const item of ["first", "first", "second", "first", "first"]) history.push(item);
  assert.equal(history.navigate(-1), "first");
  assert.equal(history.navigate(-1), "second");
  assert.equal(history.navigate(-1), "first");
  assert.equal(history.navigate(1), "second");
  assert.equal(history.navigate(1), "first");
  assert.equal(history.navigate(1), null);
});

test("Ctrl+R substring search and clearing the navigation position", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-search-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = new HistoryManager(path.join(root, "history"));
  history.load();
  history.push("one <- 1");
  history.push("someone <- 2");
  history.push("one <- 3");
  assert.equal(history.searchBackward("one"), "one <- 3");
  assert.equal(history.searchBackward("one"), "someone <- 2");
  assert.equal(history.searchBackward("one"), "one <- 1");
  history.resetIndex();
  assert.equal(history.searchBackward("one"), "one <- 3");
});

test("plaintext history with an incomplete tail preserves completed entries", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-tail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const history = new HistoryManager(file);
  history.load();
  history.push("finished <- 1");
  fs.appendFileSync(file, "+unfinished");
  const restored = new HistoryManager(file);
  restored.load();
  assert.deepEqual(restored.getEntries(), ["finished <- 1"]);
});

test("history caps existing files and appends at 20000 commands", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-bounded-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  fs.writeFileSync(file, Array.from({ length: 20005 }, (_, i) =>
    "\\n# time: 2026-10-14 00:00 UTC\\n+command-" + i + "\\n"
  ).join("").replaceAll("\\n", "\n"));
  const first = new HistoryManager(file);
  first.load();
  assert.equal(first.getEntries().length, 20000);
  assert.equal(first.getEntries()[0], "command-5");
  assert.equal((fs.readFileSync(file, "utf8").match(/^# time:/gm) || []).length, 20000);
  const second = new HistoryManager(file);
  second.load();
  first.push("new <- 1");
  second.push("second <- 2");
  const restored = new HistoryManager(file);
  restored.load();
  assert.deepEqual(restored.getEntries().slice(-2), ["new <- 1", "second <- 2"]);
  assert.ok(restored.getEntries().length <= 20000);
  assert.ok((fs.readFileSync(file, "utf8").match(/^# time:/gm) || []).length <= 20000);
  assert.equal(restored.getEntries().includes("command-5"), false);
});

test("failed append after compaction does not restore pruned in-memory history", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-compact-failed-append-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  fs.writeFileSync(file, Array.from({ length: 20000 }, (_, i) =>
    "\n# time: 2026-10-14 00:00 UTC\n+command-" + i + "\n"
  ).join(""));
  let fail = true;
  const simulatedFs = {
    ...fs,
    appendFileSync(...args) {
      if (args[0] === file && fail) {
        fail = false;
        throw new Error("simulated failure after compaction");
      }
      return fs.appendFileSync(...args);
    },
  };
  const { HistoryManager: FailingHistory } = loadHistoryStore({ fs: simulatedFs });
  const history = new FailingHistory(file);
  history.load();
  history.push("queued()");
  // The compacted disk contains 19,000 commands; pending history remains visible.
  assert.equal(history.getEntries().length, 19001);
  assert.equal(history.getEntries()[0], "command-1000");
  assert.equal(history.getEntries().at(-1), "queued()");
  const diskOnly = new HistoryManager(file);
  diskOnly.load();
  assert.equal(diskOnly.getEntries().length, 19001);
  assert.equal(diskOnly.getEntries()[0], "command-1000");
  assert.equal(diskOnly.getEntries().at(-1), "queued()");
  assert.equal(history.getEntries().includes("command-0"), false);
  history.save();
  assert.deepEqual(history.getEntries(), diskOnly.getEntries());
});

test("stale invalid PID locks are reclaimed but recent locks are respected", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-invalid-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const owner of ["", "0", "-1", "not-a-pid", "1.5"]) {
    const file = path.join(root, "history-" + owner.replace(/[^a-z0-9]/gi, "x"));
    const lock = file + ".lock";
    fs.writeFileSync(lock, owner);
    const stale = new Date(Date.now() - 150000);
    fs.utimesSync(lock, stale, stale);
    const history = new HistoryManager(file);
    history.load();
    history.push("record()");
    assert.deepEqual(history.getEntries(), ["record()"]);
    assert.equal(fs.existsSync(lock), false);
  }
  const file = path.join(root, "recent");
  const lock = file + ".lock";
  fs.writeFileSync(lock, "");
  const history = new HistoryManager(file);
  history.load();
  assert.equal(fs.existsSync(lock), true);
  fs.unlinkSync(lock);
  history.push("after()");
  assert.deepEqual(history.getEntries(), ["after()"]);
});

test("another console's compaction preserves an older history cursor", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-cursor-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  // A duplicate near the cursor ensures we preserve the entry's position,
  // rather than simply searching for matching command text after compaction.
  fs.writeFileSync(file, Array.from({ length: 20000 }, (_, i) =>
    "\n# time: 2026-10-14 00:00 UTC\n+" +
    (i === 5001 || i === 15001 ? "repeat()" : "command-" + i) + "\n"
  ).join(""));
  const browsing = new HistoryManager(file);
  const trimmed = new HistoryManager(file);
  const writer = new HistoryManager(file);
  browsing.load();
  trimmed.load();
  writer.load();

  browsing.selectEntryAt(5000);
  assert.equal(browsing.navigate(1), "repeat()");
  trimmed.selectEntryAt(100);

  // The writer removes the oldest 1000 entries and appends another.
  writer.push("latest()");
  assert.equal(browsing.navigate(0), "repeat()");
  assert.equal(browsing.navigate(1), "command-5002");
  assert.equal(browsing.navigate(-1), "repeat()");

  // An entry that was actually pruned clamps to the oldest retained entry.
  assert.equal(trimmed.navigate(0), "command-1000");
  assert.equal(trimmed.navigate(-1), undefined);

  // Reopen the history to verify that the compaction marker is persistent.
  const restored = new HistoryManager(file);
  restored.load();
  assert.equal(restored.getEntries().length, 19001);
  assert.equal(restored.getEntries()[0], "command-1000");
  assert.match(fs.readFileSync(file, "utf8"), /^# r-console-history-base: 1000\n/);
});

test("separate node processes append to the same history without lost commands", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-processes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const loader = path.resolve(__dirname, "../helpers/load-source.cjs");
  const source = path.resolve(__dirname, "../../src/Terminal/history/historyStore.ts");
  const code = `
    const HistoryManager = require(process.argv[1])(process.argv[2]).HistoryStore;
    const history = new HistoryManager(process.argv[3]);
    history.load();
    for (let i = 0; i < 30; i++) history.push(process.argv[4] + "-" + i);
    // Keep the writer alive while contended appends retry asynchronously.
    const deadline = Date.now() + 5000;
    const waiting = setInterval(() => {
      if (!history.pendingEntries.length) clearInterval(waiting);
      else if (Date.now() >= deadline) throw new Error("History writes did not finish");
    }, 10);
  `;
  await Promise.all(["A", "B", "C"].map((prefix) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", code, loader, source, file, prefix], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (data) => { errors += data; });
    child.on("error", reject);
    child.on("exit", (status) => status === 0 ? resolve() :
      reject(new Error("Writer exited " + status + ": " + errors)));
  })));
  const restored = new HistoryManager(file);
  restored.load();
  assert.equal(restored.getEntries().length, 90);
  for (const prefix of ["A", "B", "C"]) {
    for (let i = 0; i < 30; i++) {
      assert.ok(restored.getEntries().includes(prefix + "-" + i));
    }
  }
});

test("reads use the shared write lock rather than consuming partially written commands", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-locked-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const writer = new HistoryManager(file);
  const reader = new HistoryManager(file);
  writer.load();
  reader.load();
  writer.push("complete()");
  assert.deepEqual(reader.getEntries(), ["complete()"]);
  const lock = file + ".lock";
  fs.writeFileSync(lock, String(process.pid));
  try {
    fs.appendFileSync(file, "\n# time: 2026-10-14 00:00 UTC\n+under-construction()\n");
    assert.deepEqual(reader.getEntries(), ["complete()"]);
  } finally {
    fs.unlinkSync(lock);
  }
  assert.deepEqual(reader.getEntries(), ["complete()", "under-construction()"]);
});

test("contended history submissions are retried when the lock is released", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-retry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const writer = new HistoryManager(file);
  writer.load();
  const lock = file + ".lock";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(lock, String(process.pid));
  try {
    writer.push("eventual()");
    assert.ok(writer.getEntries().includes("eventual()"));
  } finally {
    fs.unlinkSync(lock);
  }
  const deadline = Date.now() + 2000;
  let persisted = false;
  while (Date.now() < deadline && !persisted) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const reader = new HistoryManager(file);
    reader.load();
    persisted = reader.getEntries().includes("eventual()");
  }
  assert.ok(persisted, "queued history submission should eventually persist");
});

test("successful history appends reconcile incrementally without rereading saved commands", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-incremental-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const seed = new HistoryManager(file);
  seed.load();
  for (let i = 0; i < 300; i++) seed.push("previous-" + i);

  let bytesRead = 0;
  const countingFs = {
    ...fs,
    readSync(...args) {
      const count = fs.readSync(...args);
      bytesRead += count;
      return count;
    },
  };
  const { HistoryManager: CountingHistory } = loadHistoryStore({ fs: countingFs });
  const history = new CountingHistory(file);
  history.load();
  bytesRead = 0;
  for (let i = 0; i < 20; i++) history.push("new-" + i);
  assert.equal(bytesRead, 0, "ordinary submissions must not reparse the disk history");

  const external = new HistoryManager(file);
  external.load();
  external.push("external()");
  bytesRead = 0;
  history.push("after-external()");
  assert.ok(bytesRead > 0, "external submissions must be read");
  assert.ok(bytesRead < 500, "external submissions must only read appended bytes");
  assert.deepEqual(history.getEntries().slice(-3), [
    "new-19", "external()", "after-external()",
  ]);
});

test("failed history appends keep queued commands visible until retry", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-append-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const seeded = new HistoryManager(file);
  seeded.load();
  seeded.push("persisted()");

  let rejectAppend = true;
  const failingFs = {
    ...fs,
    appendFileSync(...args) {
      if (rejectAppend && args[0] === file) {
        const error = new Error("simulated append failure");
        error.code = "EACCES";
        throw error;
      }
      return fs.appendFileSync(...args);
    },
  };
  const { HistoryManager: FailingHistory } = loadHistoryStore({ fs: failingFs });
  const history = new FailingHistory(file);
  history.load();
  history.setSearchNoDuplicates(true);
  try {
    history.push("queued-one()");
    assert.deepEqual(history.getEntries(), ["persisted()", "queued-one()"]);
    assert.equal(history.navigate(-1), "queued-one()");

    history.push("queued-two()");
    assert.deepEqual(history.getEntries(), [
      "persisted()", "queued-one()", "queued-two()",
    ]);
    assert.deepEqual([...history.getEntries()].reverse(),
      ["queued-two()", "queued-one()", "persisted()"]);
    history.resetIndex();
    assert.equal(history.navigate(-1), "queued-two()");
    assert.equal(history.navigate(-1), "queued-one()");
    history.resetIndex();
    assert.equal(history.searchBackward("queued"), "queued-two()");
    assert.equal(history.searchBackward("queued"), "queued-one()");
    assert.deepEqual(history.getRecentSessionEntries(), ["queued-one()", "queued-two()"]);

    const diskOnly = new HistoryManager(file);
    diskOnly.load();
    assert.deepEqual(diskOnly.getEntries(), ["persisted()"]);

    rejectAppend = false;
    assert.deepEqual(history.getEntries(), [
      "persisted()", "queued-one()", "queued-two()",
    ]);
    const restored = new HistoryManager(file);
    restored.load();
    assert.deepEqual(restored.getEntries(), [
      "persisted()", "queued-one()", "queued-two()",
    ]);
  } finally {
    rejectAppend = false;
    history.getEntries();
  }
});

test("failed retry after another console appends preserves external commands", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-retry-external-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  let writesFail = true;
  let bytesRead = 0;
  const simulatedFs = {
    ...fs,
    readSync(...args) {
      const count = fs.readSync(...args);
      bytesRead += count;
      return count;
    },
    appendFileSync(...args) {
      if (args[0] === file && writesFail) {
        const error = new Error("simulated append failure");
        error.code = "EACCES";
        throw error;
      }
      return fs.appendFileSync(...args);
    },
  };
  const { HistoryManager: FailingHistory } = loadHistoryStore({ fs: simulatedFs });
  const writer = new HistoryManager(file);
  writer.load();
  writer.push("a()");
  const history = new FailingHistory(file);
  history.load();
  try {
    history.push("x()");
    assert.deepEqual(history.getEntries(), ["a()", "x()"]);
    writer.push("b()");
    // Retry reads b() before its append fails again.
    history.save();
    assert.deepEqual(history.getEntries(), ["a()", "x()"]);
    writesFail = false;
    bytesRead = 0;
    history.save();
    assert.ok(bytesRead > 0, "retry must reread unseen external commands");
    assert.ok(bytesRead < 500, "retry should read only new bytes");
    assert.deepEqual(history.getEntries(), ["a()", "b()", "x()"]);
    const restored = new HistoryManager(file);
    restored.load();
    assert.deepEqual(restored.getEntries(), ["a()", "b()", "x()"]);
  } finally {
    writesFail = false;
    history.save();
  }
});

test("partial multi-command append rolls back and retries without duplicates", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-partial-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const seed = new HistoryManager(file);
  seed.load();
  seed.push("existing()");
  let attempts = 0;
  const simulatedFs = {
    ...fs,
    appendFileSync(...args) {
      if (args[0] === file && attempts++ === 0) {
        throw new Error("initial append unavailable");
      }
      if (args[0] === file && attempts === 2) {
        const batch = String(args[1]);
        const second = batch.indexOf("\n# time:", 2);
        assert.ok(second > 0, "retry batch should contain multiple commands");
        fs.appendFileSync(file, batch.slice(0, second + 12));
        throw new Error("partial append after a completed record");
      }
      return fs.appendFileSync(...args);
    },
  };
  const { HistoryManager: PartialHistory } = loadHistoryStore({ fs: simulatedFs });
  const history = new PartialHistory(file);
  history.load();
  history.push("first()");
  history.push("second()");
  history.save();
  history.save();
  const restored = new HistoryManager(file);
  restored.load();
  assert.deepEqual(restored.getEntries(), ["existing()", "first()", "second()"]);
});

test("incomplete append is removed without losing another writer's entries", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-interleaved-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const writerB = new HistoryManager(file);
  writerB.load();
  writerB.push("before()");
  let failAppend = true;
  let failRollback = true;
  const simulatedFs = {
    ...fs,
    appendFileSync(...args) {
      if (args[0] === file && failAppend) {
        failAppend = false;
        // Keep the full tagged header but truncate the completion marker.
        fs.appendFileSync(file, String(args[1]).slice(0, 120));
        throw new Error("partial append");
      }
      return fs.appendFileSync(...args);
    },
    truncateSync(...args) {
      if (args[0] === file && failRollback) {
        failRollback = false;
        throw new Error("rollback unavailable");
      }
      return fs.truncateSync(...args);
    },
  };
  const { HistoryManager: FailingHistory } = loadHistoryStore({ fs: simulatedFs });
  const writerA = new FailingHistory(file);
  writerA.load();
  try {
    writerA.push("from-A()");
    writerB.push("from-B()");
    writerA.save();
    const reopened = new HistoryManager(file);
    reopened.load();
    assert.deepEqual(reopened.getEntries(), ["before()", "from-B()", "from-A()"]);
    writerA.save();
    reopened.load();
    assert.deepEqual(reopened.getEntries(), ["before()", "from-B()", "from-A()"]);
  } finally {
    writerA.dispose();
  }
});

test("failed partial-append rollback is recovered before retry", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-rollback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const seed = new HistoryManager(file);
  seed.load();
  seed.push("existing()");
  let failedAppend = false;
  let failedRollback = false;
  const simulatedFs = {
    ...fs,
    appendFileSync(...args) {
      if (args[0] === file && !failedAppend) {
        failedAppend = true;
        fs.appendFileSync(file, String(args[1]).slice(0, 15));
        throw new Error("partial write");
      }
      return fs.appendFileSync(...args);
    },
    truncateSync(...args) {
      if (args[0] === file && !failedRollback) {
        failedRollback = true;
        throw new Error("rollback failed");
      }
      return fs.truncateSync(...args);
    },
  };
  const { HistoryManager: PartialHistory } = loadHistoryStore({ fs: simulatedFs });
  const history = new PartialHistory(file);
  history.load();
  history.push("queued()");
  history.save();
  history.save();
  const restored = new HistoryManager(file);
  restored.load();
  assert.deepEqual(restored.getEntries(), ["existing()", "queued()"]);
});

test("save on disposal flushes pending history after a write failure, exactly once", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-save-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const initial = new HistoryManager(file);
  initial.load();
  initial.push("stored()");

  let writable = false;
  let appendCount = 0;
  const simulatedFs = {
    ...fs,
    appendFileSync(...args) {
      if (args[0] === file && !writable) {
        const error = new Error("simulated history write failure");
        error.code = "EACCES";
        throw error;
      }
      if (args[0] === file) appendCount++;
      return fs.appendFileSync(...args);
    },
  };
  const { HistoryManager: SimulatedHistory } = loadHistoryStore({ fs: simulatedFs });
  const history = new SimulatedHistory(file);
  history.load();

  try {
    history.push("queued-first()");
    history.push("queued-second()");
    // A close while the file remains inaccessible must not drop the queue.
    history.save();
    assert.deepEqual(history.getEntries(), [
      "stored()", "queued-first()", "queued-second()",
    ]);
    const before = new HistoryManager(file);
    before.load();
    assert.deepEqual(before.getEntries(), ["stored()"]);

    // Storage recovers just before disposal's final save attempt.
    writable = true;
    history.save();
    history.save(); // repeated cleanup must be idempotent
    assert.equal(appendCount, 1);

    const reopened = new HistoryManager(file);
    reopened.load();
    assert.deepEqual(reopened.getEntries(), [
      "stored()", "queued-first()", "queued-second()",
    ]);
  } finally {
    writable = true;
    history.save();
  }
});

test("save on disposal retries queued entries after a history-file lock is released", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-save-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "history");
  const history = new HistoryManager(file);
  history.load();
  const lock = file + ".lock";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(lock, String(process.pid));
  try {
    history.push("queued-while-locked()");
  } finally {
    fs.unlinkSync(lock);
  }

  // The retry timer has not run yet; a synchronous shutdown flush persists it.
  history.save();
  history.save();
  const reopened = new HistoryManager(file);
  reopened.load();
  assert.deepEqual(reopened.getEntries(), ["queued-while-locked()"]);
});

test("new history directories and files are owner-only on Unix", (t) => {
  if (process.platform === "win32") return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-history-permissions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const historyDir = path.join(root, "history");
  const file = path.join(historyDir, "workspace.history");
  const history = new HistoryManager(file);
  history.load();
  history.push("first <- 1");

  assert.equal(fs.statSync(historyDir).mode & 0o077, 0,
    "new history directory must exclude group and other users");
  assert.equal(fs.statSync(file).mode & 0o177, 0,
    "new history file must exclude group, other, and execute permissions");

  // Appending to a pre-existing file should not silently chmod it.
  fs.chmodSync(historyDir, 0o755);
  fs.chmodSync(file, 0o644);
  history.push("second <- 2");
  assert.equal(fs.statSync(historyDir).mode & 0o777, 0o755);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  assert.deepEqual(history.getEntries(), ["first <- 1", "second <- 2"]);
});

test("F8 history picker wording, icons, and command label remain consistent", () => {
  assert.equal(historyPickerText.title, "R Console: Command History");
  assert.equal(historyPickerText.placeholder, "Type to filter command history");
  assert.equal(historyPickerText.emptyMessage, "R Console command history is empty.");
  assert.deepEqual(getHistoryPickerTogglePresentation(false), {
    icon: "collapse-all", tooltip: "Collapse duplicate commands",
  });
  assert.deepEqual(getHistoryPickerTogglePresentation(true), {
    icon: "expand-all", tooltip: "Expand duplicate commands",
  });
  const manifest = require("../../package.json");
  assert.equal(manifest.contributes.commands.find(
    (command) => command.command === "r-console.searchHistory"
  ).title, "Show Command History");
  assert.ok(manifest.contributes.keybindings.some(
    (binding) => binding.key === "f8" && binding.command === "r-console.searchHistory"
  ));
});

test("terminal wheel events decode for inline completion scrolling", () => {
  const keys = new KeyProcessor();
  assert.deepEqual(keys.parseInputChunk("\x1b[<64;12;7M\x1b[<65;12;8M"), [
    { type: "wheel", dir: "up", col: 12, row: 7 },
    { type: "wheel", dir: "down", col: 12, row: 8 },
  ]);
  assert.deepEqual(keys.parseInputChunk("\x1b[<0;12;7M"), [
    { type: "mouse", pressed: true, col: 12, row: 7 },
  ]);
});

test("SGR left-click and cursor reports decode without treating other buttons as clicks", () => {
  const keys = new KeyProcessor();
  assert.deepEqual(keys.parseInputChunk("\x1b[<0;9;12M\x1b[<0;9;12m\x1b[15;4R"), [
    { type: "mouse", pressed: true, col: 9, row: 12 },
    { type: "mouse", pressed: false, col: 9, row: 12 },
    { type: "cursor-report", row: 15, col: 4 },
  ]);
  assert.deepEqual(keys.parseInputChunk("\x1b[<2;9;12M"), []);
});
