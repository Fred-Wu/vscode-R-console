const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createTerminal, createTerminalWithScreen, nextPrompt, deferred, runtime } = require("../helpers/submission-terminal.cjs");

// An extra turn also drains Enter handlers invoked by handleInput without an
// exposed promise. Tests control parser completion explicitly, never by sleeps.
const settle = () => new Promise(resolve => setImmediate(resolve));

for (const [width, partial] of [[12, "partial: 1234567890"], [40, "partial: " + "🙂".repeat(18) + "9"]]) {
  test(`unfinished output survives an 80 to ${width} column round trip on screen and in replay`, t => {
    const { terminal, screen, screenLines } = createTerminalWithScreen(t);
    terminal.mode = "executing";
    terminal.promptReady = false;
    terminal.replayStartAbsoluteRow = 0;
    terminal.terminalState = terminal.createReplayTerminal();
    t.after(() => terminal.terminalState.dispose());
    const display = terminal.writeEmitter.fire;
    terminal.writeEmitter.fire = text => { terminal.captureTerminalWrite(text); display(text); };

    runtime.handleRuntimeOutput(terminal.runtimeHostAdapter, partial);
    for (const columns of [width, 80]) {
      screen.resize(columns, 24);
      terminal.setDimensions({ columns, rows: 24 });
    }
    runtime.handleRuntimeOutput(terminal.runtimeHostAdapter, " OK\n");
    const expected = partial + " OK";
    assert.deepEqual(screenLines(), [expected]);
    const { ui } = terminal.exportPersistentState({ options: terminal.options, runtime: {} });
    assert.deepEqual(ui.replay.lines, [expected, ""]);
    screen.reset();
    terminal.applyPersistedUiSnapshot(ui);
    terminal.restoreTerminalState();
    assert.deepEqual(screenLines(), [expected]);
  });
}

for (const dismiss of [false, true]) {
  test(`R can restore its saved cursor ${dismiss ? "after dismissing" : "while showing"} an inline overlay`, t => {
    const { terminal, screenLines } = createTerminalWithScreen(t);
    terminal.replayStartAbsoluteRow = 0;
    terminal.terminalState = terminal.createReplayTerminal();
    t.after(() => terminal.terminalState.dispose());
    const display = terminal.writeEmitter.fire;
    terminal.writeEmitter.fire = text => { terminal.captureTerminalWrite(text); display(text); };
    const output = text => runtime.handleRuntimeOutput(terminal.runtimeHostAdapter, text);
    output("value = \x1b7...\n");
    terminal.clearPromptRenderTimer();
    terminal.showPrompt();
    terminal.inputState.insertText("{\n  print\n}");
    terminal.inputState.cursorPosition = "{\n  print".length;
    terminal.renderInput();
    terminal.inlineCompletion.set([{
      label: "print", insertText: "print", replaceStart: 2,
      snapshotInput: "  print", snapshotCursor: 7, source: "session",
    }], terminal.inlineCompletion.token);
    terminal.renderInput();
    assert.ok(screenLines().some(line => line.includes("╭")));
    if (dismiss) terminal.applyKeyAction({ type: "escape" });
    output("\x1b8123\n");
    assert.deepEqual(screenLines(), ["value = 123", "R> {", "     print", "   }"]);
    assert.deepEqual(terminal.buildTerminalReplay().lines, ["value = 123", ""]);
  });
}

for (const ephemeral of [false, true]) {
  test(`disposing a ${ephemeral ? "temporary" : "persistent"} console handles its runtime lifetime`, async () => {
    const { terminal } = createTerminal();
    let closed = 0;
    terminal.runtimeBackend.hasCapability = (_session, capability) => ephemeral && capability === "ephemeral-session";
    terminal.forceClose = () => { closed++; return Promise.resolve(); };
    terminal.releaseExtensionResources = () => Promise.resolve();
    terminal.inlineThemeDisposables = [];
    for (const name of ["writeEmitter", "closeEmitter", "nameEmitter", "pidEmitter"]) terminal[name] = { dispose() {} };
    await terminal.dispose();
    assert.equal(closed, ephemeral ? 1 : 0);
  });
}

test("package batching follows main prompts and busy reconnects, including nested input", () => {
  const { terminal } = createTerminal();
  const control = event => runtime.handleRuntimeControl(terminal.runtimeHostAdapter, event);
  control({ type: "busy", value: true });
  assert.equal(terminal.lang.runtimeBusy, true);
  control({ type: "busy", value: false });
  assert.equal(terminal.lang.runtimeBusy, true, "intermediate busy(false) is not evaluation completion");
  control({ type: "session-state", busy: false, wait: { kind: "nested", prompt: "Proceed?" } });
  assert.equal(terminal.lang.runtimeBusy, true);
  control({ type: "prompt", kind: "cont" });
  assert.equal(terminal.lang.runtimeBusy, true);
  control({ type: "prompt", kind: "main" });
  assert.equal(terminal.lang.runtimeBusy, false);
  control({ type: "session-state", busy: true, wait: { kind: "none" } });
  assert.equal(terminal.lang.runtimeBusy, true, "reattaching during installation restores the batch hold");
  control({ type: "session-state", busy: false, wait: { kind: "top-level", prompt: "main" } });
  assert.equal(terminal.lang.runtimeBusy, false);
});

for (const source of ["# comment", "# first\n# second"]) {
  test(`comment-only console Enter restores the visible prompt: ${source}`, async t => {
    const { terminal, commands, history, screenLines } = createTerminalWithScreen(t);
    terminal.inputState.insertText(source);
    terminal.renderInput();
    terminal.handleInput("\r");
    await settle();
    assert.deepEqual(screenLines(), ["R> "]);
    assert.equal(terminal.promptVisible, true);
    assert.equal(terminal.inputState.text, "");
    assert.deepEqual(commands, []);
    assert.deepEqual(history, []);
  });
}

for (const path of ["editor", "paste"]) {
  test(`comment-only ${path} submission leaves a visible prompt`, async t => {
    const { terminal, commands, screenLines } = createTerminalWithScreen(t);
    terminal.handleInput(path === "editor" ? "# comment\n" : "\x1b[200~# comment\n\x1b[201~\r");
    await terminal.programmaticSubmissionQueue;
    await settle();
    assert.deepEqual(screenLines(), ["R> "]);
    assert.deepEqual(commands, []);
  });
}

test("discarding comments behind execution does not render an early prompt", async t => {
  const { terminal, commands, screenLines } = createTerminalWithScreen(t);
  terminal.handleInput("1\n# comment\n");
  await terminal.programmaticSubmissionQueue;
  assert.equal(terminal.mode, "executing");
  assert.equal(terminal.promptVisible, false);
  assert.deepEqual(screenLines(), ["R> 1"]);
  assert.deepEqual(commands.map(c => c.code), ["1"]);
  nextPrompt(terminal);
  assert.deepEqual(screenLines(), ["R> 1", "R> "]);
});

for (const [opening, closing] of [['x <- "a', 'b"'], ['x <- r"(a', 'b)"']]) {
  test(`coalesced Enter actions preserve blank literal lines: ${opening}`, async () => {
    const { terminal, commands } = createTerminal();
    terminal.inputState.insertText(opening);
    terminal.handleInput("\r\r\r");
    await settle();
    assert.equal(terminal.inputState.text, opening + "\n\n\n");
    terminal.inputState.insertText(closing);
    await terminal.handleEnterKey();
    assert.deepEqual(commands.map(c => c.code), [opening + "\n\n\n" + closing]);
  });
}

test("a queued whitespace-only Enter preserves spaces inside a literal", async () => {
  const { terminal, commands } = createTerminal();
  terminal.inputState.insertText('x <- "a');
  const first = terminal.handleEnterKey();
  terminal.inputState.insertText("  ");
  await Promise.all([first, terminal.handleEnterKey()]);
  terminal.inputState.insertText('b"');
  await terminal.handleEnterKey();
  assert.deepEqual(commands.map(c => c.code), ['x <- "a\n  \nb"']);
});

test("empty Enter behind complete code does not submit an extra expression", async () => {
  const { terminal, commands } = createTerminal();
  terminal.inputState.insertText("42");
  terminal.handleInput("\r\r");
  await settle();
  assert.deepEqual(commands.map(c => c.code), ["42"]);
  assert.deepEqual(terminal.submissionQueue, []);
  assert.equal(terminal.promptVisible, false);
});

for (const [opening, closing] of [['x <- "a  ', 'b"'], ['x <- r"(a  ', 'b)"']]) {
  for (const overlap of [false, true]) {
    test(`Enter preserves literal trailing whitespace (${opening}, overlap=${overlap})`, async () => {
      const { terminal, commands } = createTerminal();
      terminal.inputState.insertText(opening);
      const first = terminal.handleEnterKey();
      if (!overlap) await first;
      terminal.inputState.insertText(closing);
      await Promise.all([first, terminal.handleEnterKey()]);
      assert.deepEqual(commands.map(c => c.code), [opening + "\n" + closing]);
    });
  }
}

test("repeated Enter preserves blank lines inside a multiline string", async () => {
  const { terminal, commands } = createTerminal();
  terminal.inputState.insertText('x <- "a  ');
  await terminal.handleEnterKey();
  await terminal.handleEnterKey();
  await terminal.handleEnterKey();
  assert.equal(terminal.inputState.text, 'x <- "a  \n\n\n');
  terminal.inputState.insertText('b"');
  await terminal.handleEnterKey();
  assert.deepEqual(commands.map(c => c.code), ['x <- "a  \n\n\nb"']);
});

test("Enter restores its newline and cursor inside incomplete input", async () => {
  const { terminal, commands } = createTerminal();
  terminal.inputState.insertText("c(1,2");
  terminal.inputState.cursorPosition = 4;
  await terminal.handleEnterKey();
  assert.equal(terminal.inputState.text, "c(1,\n2");
  assert.equal(terminal.inputState.cursorPosition, 5);
  assert.deepEqual(commands, []);
});

test("Enter inside complete input executes the original expression unchanged", async () => {
  const { terminal, commands } = createTerminal();
  terminal.inputState.insertText('paste("ab")');
  terminal.inputState.cursorPosition = 8;
  await terminal.handleEnterKey();
  assert.deepEqual(commands.map(c => c.code), ['paste("ab")']);
  assert.equal(terminal.inputState.text, "");
});

test("typing during a check is restored at the saved cursor, before the suffix", async () => {
  const { terminal } = createTerminal();
  const gate = deferred();
  terminal.inputState.isExpressionCompleteAsync = () => gate.promise;
  terminal.inputState.insertText("c(1,2");
  terminal.inputState.cursorPosition = 4;
  const first = terminal.handleEnterKey();
  terminal.inputState.insertText("3,");
  gate.resolve(false);
  await first;
  assert.equal(terminal.inputState.text, "c(1,\n3,2");
  assert.equal(terminal.inputState.cursorPosition, 7);
});

for (const overlap of [false, true]) {
  test(`successive Enter edits preserve the original suffix (overlap=${overlap})`, async () => {
    const { terminal, commands } = createTerminal();
    terminal.inputState.insertText("c(1,2");
    terminal.inputState.cursorPosition = 4;
    const first = terminal.handleEnterKey();
    if (!overlap) await first;
    terminal.inputState.insertText("3,");
    await Promise.all([first, terminal.handleEnterKey()]);
    assert.equal(terminal.inputState.text, "c(1,\n3,\n2");
    assert.equal(terminal.inputState.cursorPosition, 8);
    terminal.inputState.cursorToEnd();
    terminal.inputState.insertText(")");
    await terminal.handleEnterKey();
    assert.deepEqual(commands.map(c => c.code), ["c(1,\n3,\n2)"]);
  });
}

test("an editor send extends a queued cursor edit behind execution", async () => {
  const { terminal, commands } = createTerminal();
  terminal.inputState.insertText("1\nc(1,2");
  terminal.inputState.cursorPosition = 6;
  await terminal.handleEnterKey();
  assert.deepEqual(commands.map(c => c.code), ["1"]);
  terminal.handleInput("3,\n");
  await terminal.programmaticSubmissionQueue;
  nextPrompt(terminal);
  assert.equal(terminal.inputState.text, "c(1,\n3,\n2");
  assert.equal(terminal.inputState.cursorPosition, 8);
});

for (const [ending, newline] of [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]]) {
  for (const overlap of [false, true]) {
    test(`${ending} editor continuations preserve the saved cursor and literal suffix (overlap=${overlap})`, async () => {
      const { terminal, commands, history } = createTerminal();
      terminal.runtimeBackend.hasCapability = () => true;
      terminal.runtimeBackend.requestParseStatus = () => Promise.resolve(1);
      const opening = '1\nx <- "ab';
      terminal.inputState.insertText(opening);
      terminal.inputState.cursorPosition = opening.length - 1;
      const first = terminal.handleEnterKey();
      if (!overlap) await first;

      // Both sends belong before the retained "b", even when the first send
      // uses CRLF and the next uses LF. Cover transfer during and after parsing.
      terminal.handleInput(`c${newline}`);
      terminal.handleInput("d\n");
      await Promise.all([first, terminal.programmaticSubmissionQueue]);
      nextPrompt(terminal);
      assert.equal(terminal.inputState.text, 'x <- "a\nc\nd\nb');
      assert.equal(terminal.inputState.cursorPosition, 'x <- "a\nc\nd\n'.length);

      terminal.inputState.cursorToEnd();
      terminal.inputState.insertText('"');
      await terminal.handleEnterKey();
      const expected = ["1", 'x <- "a\nc\nd\nb"'];
      assert.deepEqual(commands.map(command => command.code), expected);
      assert.deepEqual(history, expected);
    });
  }
}

test("interruption retains earlier history while later parsing is pending", async () => {
  const { terminal, commands, history } = createTerminal();
  const gate = deferred();
  const check = terminal.inputState.isExpressionCompleteAsync.bind(terminal.inputState);
  terminal.inputState.isExpressionCompleteAsync = code => code === "42" ? gate.promise : check(code);
  terminal.handleInput('cat("ran\\n")\nSys.sleep(30)\n42\n');
  const batch = terminal.programmaticSubmissionQueue;
  await settle();
  nextPrompt(terminal);
  assert.deepEqual(history, ['cat("ran\\n")', "Sys.sleep(30)"]);
  terminal.interruptR();
  gate.resolve(true);
  await batch;
  assert.deepEqual(commands.map(c => c.type), ["submit", "submit", "interrupt"]);
  assert.deepEqual(history, ['cat("ran\\n")', "Sys.sleep(30)"]);
});

test("a later delivery failure keeps earlier history without duplicating a retry", async () => {
  const { terminal, commands, history } = createTerminal();
  const gate = deferred();
  const check = terminal.inputState.isExpressionCompleteAsync.bind(terminal.inputState);
  terminal.inputState.isExpressionCompleteAsync = code => code === "2" ? gate.promise : check(code);
  terminal.handleInput("1\n2\n");
  const batch = terminal.programmaticSubmissionQueue;
  await settle();
  nextPrompt(terminal);
  const send = terminal.runtimeBackend.sendSessionCommand;
  terminal.runtimeBackend.sendSessionCommand = () => false;
  gate.resolve(true);
  await batch;
  assert.deepEqual(history, ["1"]);
  assert.equal(terminal.inputState.text, "2");
  terminal.runtimeBackend.sendSessionCommand = send;
  await terminal.handleEnterKey();
  assert.deepEqual(commands.map(c => c.code), ["1", "2"]);
  assert.deepEqual(history, ["1", "2"]);
});

for (const timing of ["during parsing", "after parsing", "after restoration"]) {
  test(`editor continuation is consumed once ${timing}`, async () => {
    const { terminal, commands, history } = createTerminal();
    terminal.handleInput("Sys.sleep(1)\nx <- (\n");
    if (timing !== "during parsing") await terminal.programmaticSubmissionQueue;
    if (timing === "after restoration") {
      nextPrompt(terminal);
      assert.equal(terminal.inputState.text, "x <- (\n");
    }
    terminal.handleInput("2)\n");
    await terminal.programmaticSubmissionQueue;
    await settle();
    if (timing !== "after restoration") nextPrompt(terminal);
    assert.deepEqual(commands.map(c => c.code), ["Sys.sleep(1)", "x <- (\n2)"]);
    assert.deepEqual(history, ["Sys.sleep(1)", "x <- (\n2)"]);
    assert.equal(terminal.inputState.text, "");
    assert.deepEqual(terminal.submissionQueue, []);
  });
}

test("Enter waits for the previous native check and checks only the combined continuation", async () => {
  const { terminal, commands } = createTerminal();
  const first = deferred();
  const checked = [];
  terminal.runtimeBackend.hasCapability = () => true;
  terminal.runtimeBackend.requestParseStatus = (_session, code) => {
    checked.push(code);
    return code === "if" ? first.promise : Promise.resolve(1);
  };
  terminal.inputState.insertText("if");
  const a = terminal.handleEnterKey();
  terminal.inputState.insertText("(TRUE) 1");
  const b = terminal.handleEnterKey();
  await settle();
  assert.deepEqual(checked, ["if"], "no speculative check of the second input");
  assert.deepEqual(commands, []);
  first.resolve(2);
  await Promise.all([a, b]);
  assert.equal(checked.filter(code => code === "if\n(TRUE) 1").length, 1);
  assert.ok(checked.every(code => code.startsWith("if")));
  assert.deepEqual(commands.map(c => c.code), ["if\n(TRUE) 1"]);
  assert.equal(terminal.inputState.text, "");
});

for (const source of ["Enter", "paste", "editor"]) {
  test(`${source === "paste" ? "paste + Enter" : source} extends a pending editor expression without consuming newer typing`, async () => {
    const { terminal, commands } = createTerminal();
    const gate = deferred();
    const check = terminal.inputState.isExpressionCompleteAsync.bind(terminal.inputState);
    let first = true;
    terminal.inputState.isExpressionCompleteAsync = async code => {
      if (first) { first = false; await gate.promise; }
      return check(code);
    };
    terminal.handleInput("x <- (\n");
    let accepted;
    if (source === "Enter") {
      terminal.inputState.insertText("2)");
      accepted = terminal.handleEnterKey();
    } else if (source === "paste") {
      terminal.pasteBuffer = "2)";
      terminal.handlePasteEnd();
      accepted = terminal.handleEnterKey();
    } else {
      terminal.handleInput("2)\n");
      accepted = terminal.programmaticSubmissionQueue;
    }
    terminal.handleInput("z");
    gate.resolve();
    await accepted;
    assert.deepEqual(commands.map(c => c.code), ["x <- (\n2)"]);
    assert.equal(terminal.inputState.text, "z");
  });
}

test("several editor batches complete nested expressions and leave a new tail", async () => {
  const { terminal, commands, history } = createTerminal();
  for (const code of [
    'cat("Starting\\n")\nSys.sleep(1)\nscore <- function(x) {\n  if (x > 0) {\n',
    '    x * 2\n  } else {\n',
    '    -x\n  }\n}\nscore(3)\nanswer <- (\n',
    '  score(-4) +\n  1\n)\nanswer\n',
  ]) terminal.handleInput(code);
  await terminal.programmaticSubmissionQueue;
  const expected = [
    'cat("Starting\\n")', 'Sys.sleep(1)',
    'score <- function(x) {\n  if (x > 0) {\n    x * 2\n  } else {\n    -x\n  }\n}',
    'score(3)', 'answer <- (\n  score(-4) +\n  1\n)', 'answer',
  ];
  for (let i = 1; i < expected.length; i++) nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), expected);
  assert.deepEqual(history, expected);
  assert.equal(terminal.inputState.text, "");
});

test("overlapping and settled Enter preserve the same indented multiline string", async () => {
  for (const overlap of [false, true]) {
    const { terminal, commands } = createTerminal();
    terminal.inputState.insertText('  x <- paste("a');
    const first = terminal.handleEnterKey();
    if (!overlap) await first;
    terminal.inputState.insertText('b")');
    await Promise.all([first, terminal.handleEnterKey()]);
    assert.deepEqual(commands.map(c => c.code), ['  x <- paste("a\n  b")']);
    assert.equal(terminal.inputState.text, "");
  }
});

test("cancellation releases new submissions without waiting for a stale parser", async () => {
  const { terminal, commands } = createTerminal();
  const stale = deferred();
  const check = terminal.inputState.isExpressionCompleteAsync.bind(terminal.inputState);
  terminal.inputState.isExpressionCompleteAsync = code => code === "if" ? stale.promise : check(code);
  terminal.inputState.insertText("if");
  const first = terminal.handleEnterKey();
  terminal.inputState.insertText("(TRUE) 1");
  const second = terminal.handleEnterKey();
  terminal.applyKeyAction({ type: "ctrl_c" });
  terminal.inputState.insertText("42");
  await terminal.handleEnterKey();
  assert.deepEqual(commands.map(c => c.code), ["42"]);
  stale.resolve(false);
  await Promise.all([first, second]);
  assert.deepEqual(commands.map(c => c.code), ["42"]);
  assert.deepEqual(terminal.submissionQueue, []);
  assert.equal(terminal.inputState.text, "");
});

test("delivery failure restores combined continuation and later reservations once", async () => {
  const { terminal, commands } = createTerminal();
  terminal.runtimeBackend.sendSessionCommand = () => false;
  terminal.handleInput("x <- (\n");
  terminal.handleInput("2)\n");
  terminal.handleInput("3\n");
  await terminal.programmaticSubmissionQueue;
  assert.deepEqual(commands, []);
  assert.equal(terminal.inputState.text, "x <- (\n2)\n3\n");
  assert.deepEqual(terminal.submissionQueue, []);
  assert.equal(terminal.mode, "ready");
});

test("an empty reservation does not block the next parser", async () => {
  const { terminal, commands } = createTerminal();
  terminal.queueProgrammaticSubmission("\n");
  terminal.handleInput("42\n");
  await terminal.programmaticSubmissionQueue;
  assert.deepEqual(commands.map(c => c.code), ["42"]);
});

test("bracketed paste while R is executing remains discarded", async () => {
  const { terminal, commands } = createTerminal();
  await terminal.handleProgrammaticSubmission("Sys.sleep(1)\n");
  terminal.handleInput("\x1b[200~ignored <- 1\nignored <- 2\x1b[201~");
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), ["Sys.sleep(1)"]);
  assert.equal(terminal.inputState.text, "");
  assert.deepEqual(terminal.submissionQueue, []);
});

test("Enter commits a snapshot, accepts further typing, and executes only the original command", async () => {
  const { terminal, commands } = createTerminal();
  const parse = deferred();
  terminal.inputState.insertText("x <- 1");
  terminal.inputState.isExpressionCompleteAsync = () => parse.promise;
  const enter = terminal.handleEnterKey();
  assert.equal(terminal.inputState.text, "");
  terminal.handleInput("b");
  terminal.handleInput("\x7f");
  terminal.handleInput("c");
  assert.equal(terminal.inputState.text, "c");
  parse.resolve(true);
  await enter;
  assert.deepEqual(commands, [{ type: "submit", code: "x <- 1" }]);
  assert.equal(terminal.inputState.text, "c");
});

test("an incomplete Enter restores continuation without dropping subsequent typing", async () => {
  const { terminal, commands } = createTerminal();
  const parse = deferred();
  terminal.inputState.insertText("x <- (");
  terminal.inputState.isExpressionCompleteAsync = () => parse.promise;
  const enter = terminal.handleEnterKey();
  terminal.handleInput("2");
  parse.resolve(false);
  await enter;
  assert.equal(terminal.inputState.text, "x <- (\n  2");
  assert.deepEqual(commands, []);
});

test("Enter after multiline paste commits its snapshot and does not erase newer keyboard input", async () => {
  const { terminal, commands } = createTerminal();
  const parse = deferred();
  terminal.inputState.isExpressionCompleteAsync = code => code === "a <- 1" ? parse.promise : Promise.resolve(true);
  terminal.pasteBuffer = "a <- 1\nb <- 2\n";
  terminal.handlePasteEnd();
  assert.deepEqual(commands, [], "paste waits for Enter");
  const pasted = terminal.handleEnterKey();
  terminal.handleInput("z");
  assert.equal(terminal.inputState.text, "z");
  parse.resolve(true);
  await pasted;
  assert.deepEqual(commands, [{ type: "submit", code: "a <- 1" }]);
  assert.equal(terminal.inputState.text, "z");
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), ["a <- 1", "b <- 2"]);
});

test("editor source streams the first complete block without waiting for later parsing", async () => {
  const { terminal, commands } = createTerminal();
  const later = deferred();
  terminal.inputState.isExpressionCompleteAsync = code => code === "b <- 2" ? later.promise : Promise.resolve(true);
  const pending = terminal.handleProgrammaticSubmission("a <- 1\nb <- 2\nc <- 3\n");
  await Promise.resolve();
  assert.deepEqual(commands.map(c => c.code), ["a <- 1"]);
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), ["a <- 1"]);
  later.resolve(true);
  await pending;
  assert.deepEqual(commands.map(c => c.code), ["a <- 1", "b <- 2"]);
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), ["a <- 1", "b <- 2", "c <- 3"]);
});

test("editor batch retains its position ahead of a later console Enter", async () => {
  const { terminal, commands } = createTerminal();
  const first = deferred();
  terminal.inputState.isExpressionCompleteAsync = code => code === "a <- 1" ? first.promise : Promise.resolve(true);
  terminal.handleInput("a <- 1\na <- 2\n");
  await Promise.resolve();
  terminal.handleInput("b");
  const enter = terminal.handleEnterKey();
  assert.equal(terminal.inputState.text, "");
  first.resolve(true);
  await terminal.programmaticSubmissionQueue;
  await enter;
  assert.deepEqual(commands.map(c => c.code), ["a <- 1"]);
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), ["a <- 1", "a <- 2"]);
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), ["a <- 1", "a <- 2", "b"]);
});

test("editor batch retains its position ahead of Enter after a later multiline console paste", async () => {
  const { terminal, commands } = createTerminal();
  const first = deferred();
  terminal.inputState.isExpressionCompleteAsync = code => code === "a <- 1" ? first.promise : Promise.resolve(true);
  terminal.handleInput("a <- 1\na <- 2\n");
  await Promise.resolve();
  terminal.pasteBuffer = "b <- 1\nb <- 2\n";
  terminal.handlePasteEnd();
  assert.deepEqual(commands, [], "paste waits for Enter");
  const pasted = terminal.handleEnterKey();
  first.resolve(true);
  await terminal.programmaticSubmissionQueue;
  await pasted;
  assert.deepEqual(commands.map(c => c.code), ["a <- 1"]);
  for (const expected of ["a <- 2", "b <- 1", "b <- 2"]) {
    nextPrompt(terminal);
    assert.equal(commands.at(-1).code, expected);
  }
});

test("incomplete source tail survives completed blocks and becomes editable at the next prompt", async () => {
  const { terminal, commands, history } = createTerminal();
  await terminal.handleProgrammaticSubmission("a <- 1\nb <- (\n");
  assert.deepEqual(commands.map(c => c.code), ["a <- 1"]);
  nextPrompt(terminal);
  assert.equal(terminal.inputState.text, "b <- (\n");
  assert.deepEqual(history, ["a <- 1"]);
});

test("Ctrl+C cancels queued blocks after an accepted interrupt", async () => {
  const { terminal, commands } = createTerminal();
  await terminal.handleProgrammaticSubmission("1\n2\n3\n");
  assert.deepEqual(commands.map(c => c.code), ["1"]);
  terminal.interruptR();
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.type), ["submit", "interrupt"]);
  assert.deepEqual(terminal.submissionQueue, []);
});

test("Ctrl+C during parsing invalidates pending source without late execution", async () => {
  const { terminal, commands } = createTerminal();
  const parse = deferred();
  terminal.inputState.isExpressionCompleteAsync = () => parse.promise;
  terminal.handleInput("x <- 1\n");
  const oldQueue = terminal.programmaticSubmissionQueue;
  await Promise.resolve();
  terminal.applyKeyAction({ type: "ctrl_c" });
  parse.resolve(true);
  await oldQueue;
  assert.deepEqual(commands, []);
  assert.equal(terminal.submissionQueue.length, 0);
});

test("failed backend delivery restores unsent blocks and does not strand the console", async () => {
  const { terminal, commands, output } = createTerminal();
  terminal.runtimeBackend.sendSessionCommand = () => false;
  await terminal.handleProgrammaticSubmission("a <- 1\nb <- 2\n");
  assert.deepEqual(commands, []);
  assert.equal(terminal.mode, "ready");
  assert.equal(terminal.activeSubmission, null);
  assert.equal(terminal.submissionQueue.length, 0);
  assert.equal(terminal.inputState.text, "a <- 1\nb <- 2\n");
  assert.match(output.join(""), /submission was not sent/i);
});

test("failed later backend delivery restores only unsent blocks", async () => {
  const { terminal, commands } = createTerminal();
  let sends = 0;
  terminal.runtimeBackend.sendSessionCommand = (session, command) => {
    if (++sends === 1) { commands.push(command); return true; }
    return false;
  };
  await terminal.handleProgrammaticSubmission("1\n2\n");
  nextPrompt(terminal);
  assert.deepEqual(commands.map(c => c.code), ["1"]);
  assert.equal(terminal.mode, "ready");
  assert.equal(terminal.inputState.text, "2");
});

test("an expression at the 16 MiB limit executes before its dependent expression", async () => {
  const { terminal, commands, history } = createTerminal();
  const prefix = 'x <- "';
  const code = prefix + "a".repeat(16 * 1024 * 1024 - prefix.length - 1) + '"';
  await terminal.handleProgrammaticSubmission(`${code}\ny <- nchar(x)\n`);
  assert.equal(commands.length, 1);
  assert.ok(commands[0].code === code, "the full assignment is delivered first");
  assert.equal(terminal.mode, "executing");
  nextPrompt(terminal);
  assert.equal(commands.length, 2);
  assert.equal(commands[1].code, "y <- nchar(x)");
  assert.equal(history.length, 2);
  assert.ok(history[0] === code);
  assert.equal(history[1], "y <- nchar(x)");
});

for (const character of ["a", "\u00e9"]) {
  test(`oversized ${character === "a" ? "ASCII" : "UTF-8"} expression stops its batch and restores unsent source`, async () => {
    const { terminal, commands, history, output } = createTerminal();
    const oversized = `x <- "${character.repeat(16 * 1024 * 1024 / Buffer.byteLength(character))}"`;
    const source = `${oversized}\ny <- nchar(x)\n`;
    await terminal.handleProgrammaticSubmission(source);

    assert.deepEqual(commands, [], "neither the rejected assignment nor its dependent expression reaches R");
    assert.deepEqual(history, [], "immediately rejected source remains available for retry, not history");
    assert.ok(terminal.inputState.text === source, "the entire unsent batch is restored");
    assert.equal(terminal.inputState.cursorPosition, source.length);
    assert.equal(terminal.mode, "ready");
    assert.equal(terminal.activeSubmission, null);
    assert.equal(terminal.submissionPending, false);
    assert.equal(terminal.awaitingExecutionStart, false);
    assert.deepEqual(terminal.submissionQueue, []);
    assert.match(output.join(""), /16 MiB backend frame limit/);
    assert.match(output.join(""), /Unsent code restored for editing/);

    terminal.inputState.text = 'x <- "fixed"\ny <- nchar(x)';
    terminal.inputState.cursorToEnd();
    await terminal.handleEnterKey();
    assert.deepEqual(commands.map(c => c.code), ['x <- "fixed"']);
    nextPrompt(terminal);
    assert.deepEqual(commands.map(c => c.code), ['x <- "fixed"', "y <- nchar(x)"]);
    assert.deepEqual(history, ['x <- "fixed"', "y <- nchar(x)"]);
  });
}

test("queued oversized expression restores only unsent code and preserves the current draft", async () => {
  const { terminal, commands } = createTerminal();
  const oversized = `x <- "${"a".repeat(16 * 1024 * 1024)}"`;
  await terminal.handleProgrammaticSubmission(`1\n${oversized}\ny <- nchar(x)\n`);
  terminal.inputState.insertText("draft");
  terminal.inputState.cursorPosition = 2;
  nextPrompt(terminal);

  assert.deepEqual(commands.map(c => c.code), ["1"]);
  const restoredPrefix = `${oversized}\ny <- nchar(x)\n`;
  assert.ok(terminal.inputState.text === restoredPrefix + "draft", "only unsent source is restored before the draft");
  assert.equal(terminal.inputState.cursorPosition, restoredPrefix.length + 2);
  assert.equal(terminal.mode, "ready");
  assert.equal(terminal.activeSubmission, null);
  assert.deepEqual(terminal.submissionQueue, []);
  terminal.startNextSubmission();
  assert.deepEqual(commands.map(c => c.code), ["1"], "dependent code remains cancelled");
});

test("rejected interrupt does not discard queued source", async () => {
  const { terminal } = createTerminal();
  await terminal.handleProgrammaticSubmission("1\n2\n");
  terminal.runtimeBackend.sendSessionCommand = () => false;
  terminal.interruptR();
  assert.equal(terminal.submissionQueue.length, 1);
});

function nativeChecks(terminal) {
  const checked = [];
  terminal.runtimeBackend.requestParseStatus = (_session, code) => {
    checked.push(code);
    return Promise.resolve(code === "if" ? 2 : 1);
  };
  terminal.runtimeBackend.hasCapability = () => true;
  return checked;
}

for (const input of ["Enter", "editor", "paste"]) {
  test(`${input === "paste" ? "paste + Enter" : input} reserves immediately and waits for readiness between native checks`, async () => {
    const { terminal, commands } = createTerminal();
    const checked = nativeChecks(terminal);
    let pending;
    if (input === "Enter") {
      terminal.inputState.insertText("1\n2\n3");
      pending = terminal.handleEnterKey();
    } else if (input === "editor") {
      terminal.handleInput("1\n2\n3\n");
      pending = terminal.programmaticSubmissionQueue;
    } else {
      terminal.handleInput("\x1b[200~1\n2\n3\n\x1b[201~");
      pending = terminal.handleEnterKey();
    }
    assert.equal(terminal.submissionQueue[0].kind, "parse");
    await settle();
    assert.deepEqual(checked, ["1"]);
    assert.deepEqual(commands.map(c => c.code), ["1"]);
    runtime.handleRuntimeControl(terminal.runtimeHostAdapter, { type: "busy", value: false });
    await settle();
    assert.deepEqual(checked, ["1"], "busy(false) cannot release the next check");
    nextPrompt(terminal);
    await settle();
    assert.deepEqual(checked, ["1", "2"]);
    nextPrompt(terminal);
    await pending;
    await settle();
    assert.deepEqual(checked, ["1", "2", "3"]);
    assert.deepEqual(commands.map(c => c.code), ["1", "2", "3"]);
  });
}

for (const withNative of [false, true]) {
  test(`busy reconnect keeps editor work cancellable (native=${withNative})`, async () => {
    const { terminal, commands } = createTerminal();
    const checked = withNative ? nativeChecks(terminal) : [];
    terminal.mode = "executing";
    terminal.promptReady = false;
    terminal.handleInput('cat("must not execute")\n');
    const batch = terminal.programmaticSubmissionQueue;
    await settle();
    assert.deepEqual(commands, []);
    assert.deepEqual(checked, []);
    runtime.handleRuntimeControl(terminal.runtimeHostAdapter, { type: "busy", value: false });
    await settle();
    assert.equal(terminal.mode, "executing");
    assert.deepEqual(commands, []);
    terminal.handleInput("\x03");
    await batch;
    nextPrompt(terminal);
    await settle();
    assert.deepEqual(commands.map(c => c.type), ["interrupt"]);
    assert.deepEqual(checked, []);
    terminal.handleInput("42\n");
    await terminal.programmaticSubmissionQueue;
    assert.deepEqual(commands.map(c => c.code).filter(Boolean), ["42"]);
  });
}

test("waiting native checks retain continuation semantics after readiness", async () => {
  const { terminal, commands } = createTerminal();
  const checked = nativeChecks(terminal);
  terminal.mode = "executing";
  terminal.promptReady = false;
  terminal.handleInput("if\n");
  terminal.handleInput("(TRUE) 1\n");
  await settle();
  assert.deepEqual(checked, []);
  nextPrompt(terminal);
  await terminal.programmaticSubmissionQueue;
  assert.equal(checked.at(-1), "if\n(TRUE) 1");
  assert.ok(checked.slice(0, -1).every(code => code === "if"));
  assert.deepEqual(commands.map(c => c.code), ["if\n(TRUE) 1"]);
});

test("cancelling a readiness wait releases its batch without an R event", async () => {
  const { terminal } = createTerminal();
  const checked = nativeChecks(terminal);
  terminal.mode = "executing";
  terminal.promptReady = false;
  terminal.handleInput("42\n");
  const oldBatch = terminal.programmaticSubmissionQueue;
  await settle();
  terminal.cancelPendingSubmissions();
  await oldBatch;
  assert.deepEqual(checked, []);
  assert.deepEqual(terminal.submissionQueue, []);
});

for (const input of ["Enter", "editor", "paste"]) {
  for (const raw of [false, true]) {
    test(`${input === "paste" ? "paste + Enter" : input} delivery recovery preserves a split ${raw ? "raw" : "quoted"} literal`, async () => {
      const { terminal, commands } = createTerminal();
      terminal.runtimeBackend.sendSessionCommand = () => false;
      const opening = raw ? 'x <- r"(hello' : 'x <- "hello';
      const closing = raw ? 'world)"' : 'world"';
      let first, second;
      if (input === "Enter") {
        terminal.inputState.insertText("1\n" + opening);
        first = terminal.handleEnterKey();
        terminal.inputState.insertText(closing);
        second = terminal.handleEnterKey();
      } else if (input === "editor") {
        terminal.handleInput("1\n" + opening + "\n");
        terminal.handleInput(closing + "\n");
        second = terminal.programmaticSubmissionQueue;
      } else {
        terminal.handleInput("\x1b[200~1\n" + opening + "\x1b[201~");
        first = terminal.handleEnterKey();
        terminal.handleInput("\x1b[200~" + closing + "\x1b[201~");
        second = terminal.handleEnterKey();
      }
      await Promise.all([first, second]);
      await settle();
      const expected = "1\n" + opening + "\n" + closing;
      assert.equal(terminal.inputState.text, expected + (input === "editor" ? "\n" : ""));
      assert.deepEqual(commands, []);
      terminal.runtimeBackend.sendSessionCommand = (_session, command) => { commands.push(command); return true; };
      await terminal.handleEnterKey();
      nextPrompt(terminal);
      assert.deepEqual(commands.map(c => c.code), ["1", opening + "\n" + closing]);
    });
  }
}

test("failed delivery retains trailing literal blank lines and continuation indentation", async () => {
  const { terminal } = createTerminal();
  terminal.runtimeBackend.sendSessionCommand = () => false;
  terminal.handleInput('1\nx <- "hello\n\n  ');
  terminal.handleInput('world\n\n');
  await terminal.programmaticSubmissionQueue;
  assert.equal(terminal.inputState.text, '1\nx <- "hello\n\n  world\n\n');
});

test("failed delivery retains an empty Enter queued inside a literal", async () => {
  const { terminal } = createTerminal();
  terminal.runtimeBackend.sendSessionCommand = () => false;
  terminal.inputState.insertText('1\nx <- "hello');
  const first = terminal.handleEnterKey();
  const blank = terminal.handleEnterKey();
  terminal.inputState.insertText('world"');
  await Promise.all([first, blank, terminal.handleEnterKey()]);
  assert.equal(terminal.inputState.text, '1\nx <- "hello\n\nworld"');
});

test("workspace inspection runs on a ready main prompt and idle reattachment", () => {
  const { terminal } = createTerminal();
  const prompts = [];
  terminal.lang.refreshWorkspace = () => prompts.push([terminal.mode, terminal.promptKind, terminal.promptReady]);
  const control = event => runtime.handleRuntimeControl(terminal.runtimeHostAdapter, event);
  control({ type: "prompt", kind: "cont" });
  control({ type: "session-state", busy: true, wait: { kind: "none" } });
  assert.deepEqual(prompts, []);
  control({ type: "session-state", busy: false, wait: { kind: "top-level", prompt: "main" } });
  control({ type: "prompt", kind: "main" });
  assert.deepEqual(prompts, [["ready", "main", true], ["ready", "main", true]]);
});

test("the main prompt refreshes the workspace once an incomplete tail is editable", async () => {
  const { terminal, commands } = createTerminal();
  const tail = deferred();
  const snapshots = [];
  terminal.lang.refreshWorkspace = () => snapshots.push([terminal.mode, terminal.submissionQueue.length]);
  terminal.inputState.isExpressionCompleteAsync = async code => code.startsWith("assign") || tail.promise;
  const batch = terminal.handleProgrammaticSubmission('assign(paste0("new", "Global"), 1)\nif');
  await settle();
  assert.equal(commands.length, 1);
  runtime.handleRuntimeControl(terminal.runtimeHostAdapter, { type: "busy", value: true });
  runtime.handleRuntimeControl(terminal.runtimeHostAdapter, { type: "prompt", kind: "main" });
  assert.deepEqual(snapshots, []);
  tail.resolve(false);
  await batch;
  assert.equal(terminal.inputState.text, "if");
  assert.deepEqual(snapshots, [["ready", 0]]);
});

test("a top-level session snapshot releases a native check without a separate prompt event", async () => {
  const { terminal, commands } = createTerminal();
  const checked = nativeChecks(terminal);
  terminal.runtimeBackend.hasCapability = () => true;
  runtime.handleRuntimeControl(terminal.runtimeHostAdapter, { type: "session-state", busy: true, wait: { kind: "none" } });
  terminal.handleInput("42\n");
  await settle();
  assert.deepEqual(checked, []);
  runtime.handleRuntimeControl(terminal.runtimeHostAdapter, { type: "session-state", busy: false, wait: { kind: "top-level", prompt: "main" } });
  await terminal.programmaticSubmissionQueue;
  assert.deepEqual(checked, ["42"]);
  assert.deepEqual(commands.map(c => c.code), ["42"]);
});

test("R exit cancels a waiting native check without sending it", async () => {
  const { terminal, commands } = createTerminal();
  const checked = nativeChecks(terminal);
  terminal.mode = "executing";
  terminal.promptReady = false;
  terminal.handleInput("42\n");
  const batch = terminal.programmaticSubmissionQueue;
  await settle();
  runtime.handleRuntimeExit(terminal.runtimeHostAdapter, 0);
  await batch;
  assert.deepEqual(checked, []);
  assert.deepEqual(commands, []);
  assert.equal(terminal.mode, "closed");
});

test("a rejected complete Enter restores its original source without a continuation newline", async () => {
  const { terminal } = createTerminal();
  terminal.runtimeBackend.sendSessionCommand = () => false;
  terminal.inputState.insertText('paste("ab")');
  terminal.inputState.cursorPosition = 8;
  await terminal.handleEnterKey();
  assert.equal(terminal.inputState.text, 'paste("ab")');
});

test("a later delivery failure preserves the cursor inside a queued continuation", async () => {
  const { terminal } = createTerminal();
  terminal.inputState.insertText("1\n2\nc(1,2");
  terminal.inputState.cursorPosition = 8;
  await terminal.handleEnterKey();
  terminal.runtimeBackend.sendSessionCommand = () => false;
  nextPrompt(terminal);
  assert.equal(terminal.inputState.text, "2\nc(1,\n2");
  assert.equal(terminal.inputState.cursorPosition, 7);
});

test("recovery keeps a saved cursor relative to the unparsed remainder", async () => {
  const { terminal } = createTerminal();
  nativeChecks(terminal);
  terminal.inputState.insertText("1\nc(1,2");
  terminal.inputState.cursorPosition = 6;
  await terminal.handleEnterKey();
  terminal.handleInput("3)\n4 +\n");
  const pending = terminal.programmaticSubmissionQueue;
  await settle();
  terminal.runtimeBackend.sendSessionCommand = () => false;
  nextPrompt(terminal);
  await pending;
  assert.equal(terminal.inputState.text, "c(1,\n3)\n4 +\n2");
  assert.equal(terminal.inputState.cursorPosition, terminal.inputState.text.length - 1);
});
