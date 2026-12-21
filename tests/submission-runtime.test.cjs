const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const loadSource = require("./helpers/load-source.cjs");
const { createTerminal, runtime } = require("./helpers/submission-terminal.cjs");
const { RustSidecarRuntimeBackend, getBundledRustSidecarPath } = loadSource("src/Runtime/backend/runtimeBackend.ts");

test("frontend continuations execute in order with real R parsing and evaluation", { timeout: 60000 }, async t => {
  const root = path.resolve(__dirname, "..");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-continuations-"));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const rPath = path.join(rHome, "bin", process.platform === "win32" ? "R.exe" : "R");
  const settings = {
    executablePath: rPath, sessionWatcher: false,
    consoleArgs: ["--quiet", "--no-save", "--no-restore", "--no-site-file", "--no-environ"],
  };
  const { resolveRTerminalOptions } = loadSource("src/Terminal/rTerminal/options.ts", {
    vscode: {
      extensions: { getExtension: () => undefined },
      workspace: {
        getConfiguration: () => ({ get: key => settings[key] }),
        workspaceFolders: [{ uri: { fsPath: cwd } }],
      },
      window: { showErrorMessage: message => { throw new Error(message); } },
    },
  });
  const options = resolveRTerminalOptions();
  assert.ok(options);
  const binary = getBundledRustSidecarPath(root);
  assert.ok(fs.existsSync(binary), "Build and stage the sidecar before running test:runtime");
  let backend = new RustSidecarRuntimeBackend(binary);
  let { terminal, history } = createTerminal();
  const sent = [], checked = [], nativeResults = [], nativeFailures = [], sessionStates = [];
  let output = "", failure, ready = false;
  const instrument = () => {
    const send = backend.sendSessionCommand.bind(backend);
    backend.sendSessionCommand = (session, command) => {
      sent.push(command);
      return send(session, command);
    };
    const request = backend.requestParseStatus.bind(backend);
    backend.requestParseStatus = (session, code) => {
      if (terminal.mode !== "ready" || !terminal.promptReady || terminal.activeSubmission !== null) {
        failure = new Error("native parse request sent before R was ready");
        throw failure;
      }
      checked.push(code);
      const result = request(session, code);
      assert.ok(result, "real native parser must be available");
      return result.then(status => { nativeResults.push({ code, status }); return status; }, error => {
        nativeFailures.push({ code, message: error.message });
        throw error;
      });
    };
  };
  instrument();
  let session = backend.start([rPath, ...options.rArgs], {
    cwd,
    env: { ...options.env, R_PROFILE_USER: path.join(root, "resources/r/console-profile.R") },
  });
  terminal.runtimeBackend = backend;
  terminal.rProcess = session;
  t.after(async () => {
    terminal.cancelPendingSubmissions();
    const pid = backend.getPid(session);
    backend.close(session);
    backend.detach(session);
    await delay(100);
    if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), `r-console-session-${session.sessionId}.json`), { force: true });
  });
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      if (failure) throw failure;
      assert.ok(Date.now() < deadline,
        `${label}: mode=${terminal.mode}, draft=${JSON.stringify(terminal.inputState.text)}, queue=${JSON.stringify(terminal.submissionQueue)}, sent=${JSON.stringify(sent)}, checked=${JSON.stringify(checked)}\n${output}`);
      await delay(10, undefined, { signal: t.signal });
    }
  };
  const idle = () => terminal.mode === "ready" && !terminal.activeSubmission && terminal.submissionQueue.length === 0;
  const receiveOutput = text => {
    output += text;
    // Match handleRuntimeOutput's execution acknowledgement; rendering is stubbed.
    if (terminal.activeSubmission) terminal.awaitingExecutionStart = false;
  };
  const handlers = {
    onStdout: receiveOutput, onStderr: receiveOutput,
    onError: error => { failure = error; },
    onControl: event => {
      if (event.type === "prompt") {
        runtime.handleBackendPrompt(terminal.runtimeHostAdapter, event.kind);
        ready = true;
      } else if (["busy", "input-request", "input-end"].includes(event.type)) {
        runtime.handleRuntimeControl(terminal.runtimeHostAdapter, event);
      } else if (event.type === "session-state") {
        sessionStates.push(event);
        runtime.handleRuntimeControl(terminal.runtimeHostAdapter, event);
        if (event.wait.kind === "top-level") ready = true;
      }
    },
  };
  backend.attach(session, handlers);
  await waitFor(() => ready && backend.canUseSessionCommands(session), "startup");

  for (const overlap of [true, false]) {
    terminal.inputState.insertText("if");
    const first = terminal.handleEnterKey();
    if (!overlap) await first;
    const marker = `IF_${overlap}_OK`;
    terminal.inputState.insertText(`(TRUE) cat("${marker}\\n")`);
    await Promise.all([first, terminal.handleEnterKey()]);
    await waitFor(() => idle() && output.includes(marker), marker);
    assert.equal(terminal.inputState.text, "");
  }
  assert.ok(nativeResults.some(result => result.code === "if" && result.status === 2),
    "native R, without an injected delay, identifies the incomplete predecessor");

  for (const input of ["Enter", "editor", "paste"]) {
    const marker = `READY_${input}_OK`;
    const code = `Sys.sleep(0.1)\ncat("${marker}\\n")`;
    if (input === "Enter") {
      terminal.inputState.insertText(code);
      await terminal.handleEnterKey();
    } else if (input === "editor") {
      terminal.handleInput(code + "\n");
      await terminal.programmaticSubmissionQueue;
    } else {
      terminal.handleInput(`\x1b[200~${code}\n\x1b[201~`);
      assert.equal(terminal.mode, "ready", "paste waits for Enter");
      await terminal.handleEnterKey();
    }
    await waitFor(() => idle() && output.includes(marker), marker);
  }

  terminal.handleInput('reply <- readline("READY_REPLY>")\ncat("REPLY_", reply, "_OK\\n", sep = "")\n');
  const replyBatch = terminal.programmaticSubmissionQueue;
  await waitFor(() => terminal.mode === "reply", "nested reply before next native check");
  terminal.handleInput("ANSWER\n");
  await replyBatch;
  await waitFor(() => idle() && output.includes("REPLY_ANSWER_OK"), "native check after nested reply");

  terminal.handleInput('readline("EDIT_REPLY>")\n');
  await terminal.programmaticSubmissionQueue;
  await waitFor(() => terminal.mode === "reply", "reply before editable paste");
  const beforeReplyEdit = sent.length;
  terminal.handleInput("\x1b[200~answer\n1\x1b[201~");
  terminal.handleInput("2");
  terminal.handleInput("\x7f");
  terminal.handleInput("3");
  assert.equal(terminal.mode, "reply");
  assert.equal(terminal.inputState.text, "answer\n13");
  assert.deepEqual(terminal.pendingConsoleInputLines, []);
  assert.equal(sent.length, beforeReplyEdit, "editing sends no reply or code to R");
  terminal.handleInput("\r");
  await waitFor(() => idle() && output.includes("[1] 13"), "explicit Enter submits edited reply and code");
  assert.deepEqual(sent.slice(beforeReplyEdit), [
    { type: "reply-input", text: "answer" },
    { type: "submit", code: "13" },
  ]);

  for (const timing of ["overlap", "parsed", "restored"]) {
    const start = sent.length;
    terminal.handleInput("Sys.sleep(0.2)\nx <- (\n");
    if (timing !== "overlap") await terminal.programmaticSubmissionQueue;
    if (timing === "restored") {
      await waitFor(() => idle() && terminal.inputState.text === "x <- (\n", "restore continuation");
    }
    terminal.handleInput("2)\n");
    await waitFor(() => idle() && sent.length === start + 2, `complete ${timing} continuation`);
    assert.deepEqual(sent.slice(start).map(c => c.code), ["Sys.sleep(0.2)", "x <- (\n2)"]);
    assert.equal(terminal.inputState.text, "");
    const marker = `CONTINUATION_${timing}_OK`;
    terminal.handleInput(`stopifnot(identical(x, 2)); cat("${marker}\\n")\n`);
    await waitFor(() => idle() && output.includes(marker), marker);
  }

  for (const code of [
    'cat("BATCH_FIRST\\n")\nscore <- function(x) {\n  if (x > 0) {\n',
    '    x * 2\n  } else {\n',
    '    -x\n  }\n}\nscore(3)\nanswer <- (\n',
    '  score(-4) +\n  1\n)\nstopifnot(score(3) == 6, answer == 5); cat("BATCH_LAST\\n")\n',
  ]) terminal.handleInput(code);
  await waitFor(() => idle() && output.includes("BATCH_LAST"), "nested batches");
  assert.ok(output.indexOf("BATCH_FIRST") < output.indexOf("BATCH_LAST"));
  assert.ok(history.includes("score(3)"));
  assert.ok(checked.includes("x <- (\n2)"), "combined text reaches the native parser");
  assert.ok(nativeResults.some(result => result.code === "x <- (\n2)" && result.status === 1),
    "native R validates the combined expression when available");

  for (const overlap of [false, true]) {
    terminal.inputState.insertText('  x <- paste("a');
    const first = terminal.handleEnterKey();
    if (!overlap) await first;
    terminal.inputState.insertText('b")');
    await Promise.all([first, terminal.handleEnterKey()]);
    await waitFor(idle, "multiline string assignment");
    const marker = `STRING_${overlap}_OK`;
    terminal.handleInput(`stopifnot(identical(x, "a\\n  b")); cat("${marker}\\n")\n`);
    await waitFor(() => idle() && output.includes(marker), marker);
  }

  for (const [opening, closing, label] of [
    ['x <- "a  ', 'b"', "QUOTED"],
    ['x <- r"(a  ', 'b)"', "RAW"],
  ]) {
    terminal.inputState.insertText(opening);
    await terminal.handleEnterKey();
    await terminal.handleEnterKey();
    terminal.inputState.insertText(closing);
    await terminal.handleEnterKey();
    await waitFor(idle, "literal whitespace assignment");
    const marker = `${label}_WHITESPACE_OK`;
    terminal.handleInput(`stopifnot(identical(x, "a  \\n\\nb")); cat("${marker}\\n")\n`);
    await waitFor(() => idle() && output.includes(marker), marker);
  }

  terminal.inputState.insertText('x <- "a');
  terminal.handleInput("\r\r\r");
  await waitFor(() => idle() && terminal.inputState.text === 'x <- "a\n\n\n', "coalesced continuation Enters");
  terminal.inputState.insertText('b"');
  await terminal.handleEnterKey();
  await waitFor(idle, "coalesced Enter assignment");
  terminal.handleInput('stopifnot(identical(x, "a\\n\\n\\nb")); cat("COALESCED_ENTER_OK\\n")\n');
  await waitFor(() => idle() && output.includes("COALESCED_ENTER_OK"), "coalesced Enter value");

  terminal.inputState.insertText("x <- c(1,2");
  terminal.inputState.cursorPosition = 9;
  await terminal.handleEnterKey();
  assert.equal(terminal.inputState.text, "x <- c(1,\n2");
  assert.equal(terminal.inputState.cursorPosition, 10);
  terminal.inputState.insertText("3,");
  terminal.inputState.cursorToEnd();
  terminal.inputState.insertText(")");
  await terminal.handleEnterKey();
  await waitFor(idle, "cursor edit assignment");
  terminal.handleInput('stopifnot(identical(x, c(1, 3, 2))); cat("CURSOR_EDIT_OK\\n")\n');
  await waitFor(() => idle() && output.includes("CURSOR_EDIT_OK"), "cursor edit value");

  const historyStart = history.length;
  terminal.handleInput('cat("HISTORY_KEEP\\n")\nSys.sleep(30)\n42\n');
  const interruptedBatch = terminal.programmaticSubmissionQueue;
  await waitFor(() => output.includes("HISTORY_KEEP") &&
    terminal.activeSubmission?.code === "Sys.sleep(30)" && !terminal.awaitingExecutionStart, "sleep before interrupt");
  terminal.handleInput("\x03");
  await interruptedBatch;
  await waitFor(idle, "interrupt recovery");
  // If a busy CI runner processes the 150 ms fallback before Ctrl+C, 42 may
  // already have been accepted too. Earlier entries must survive either timing;
  // the unit test gates the later check to cover cancellation while it is pending.
  assert.deepEqual(history.slice(historyStart, historyStart + 2), ['cat("HISTORY_KEEP\\n")', "Sys.sleep(30)"]);
  assert.equal(history.filter(code => code === 'cat("HISTORY_KEEP\\n")').length, 1);
  // A detached R process keeps executing. The new frontend has no active
  // submission, but must retain both parse requests and commands until ready.
  terminal.handleInput("Sys.sleep(30)\n");
  await terminal.programmaticSubmissionQueue;
  await waitFor(() => terminal.mode === "executing" && !terminal.awaitingExecutionStart, "sleep before reconnect");
  const reconnect = backend.getReconnectInfo(session);
  assert.ok(reconnect);
  terminal.cancelPendingSubmissions();
  backend.detach(session);
  backend = new RustSidecarRuntimeBackend(binary);
  instrument();
  session = backend.reconnect(reconnect);
  ({ terminal, history } = createTerminal());
  terminal.runtimeBackend = backend;
  terminal.rProcess = session;
  sessionStates.length = 0;
  backend.attach(session, handlers);
  await waitFor(() => sessionStates.some(event => event.busy) && backend.canUseSessionCommands(session), "busy reconnect");
  assert.equal(terminal.mode, "executing");
  assert.equal(terminal.activeSubmission, null);
  const sentBeforeBusyBatch = sent.length;
  const checksBeforeBusyBatch = checked.length;
  const failuresBeforeBusyBatch = nativeFailures.length;
  terminal.handleInput('cat("MUST_NOT_RUN\\n")\n42\n');
  const cancelledBatch = terminal.programmaticSubmissionQueue;
  // Cross the old native timeout while real R remains busy.
  await delay(220, undefined, { signal: t.signal });
  assert.equal(checked.length, checksBeforeBusyBatch, "no native IPC while R is busy");
  assert.equal(nativeFailures.length, failuresBeforeBusyBatch);
  assert.equal(sent.length, sentBeforeBusyBatch, "no dispatch to the Rust queue while busy");
  terminal.handleInput("\x03");
  await cancelledBatch;
  await waitFor(idle, "busy reconnect interrupt recovery");
  terminal.handleInput('cat("AFTER_RECONNECT_OK\\n")\n');
  await terminal.programmaticSubmissionQueue;
  await waitFor(() => idle() && output.includes("AFTER_RECONNECT_OK"), "fresh submission after cancellation");
  assert.ok(!output.includes("MUST_NOT_RUN"));

  // Recover raw source after a rejected send, then evaluate the retry with R.
  const deliver = backend.sendSessionCommand;
  backend.sendSessionCommand = () => false;
  terminal.handleInput('1\nx <- "hello\n');
  terminal.handleInput('world"\n');
  await terminal.programmaticSubmissionQueue;
  assert.equal(terminal.inputState.text, '1\nx <- "hello\nworld"\n');
  backend.sendSessionCommand = deliver;
  await terminal.handleEnterKey();
  await waitFor(idle, "recovered literal retry");
  terminal.handleInput('stopifnot(identical(x, "hello\\nworld")); cat("RECOVERY_LITERAL_OK\\n")\n');
  await waitFor(() => idle() && output.includes("RECOVERY_LITERAL_OK"), "recovered literal value");
  if (failure) throw failure;
  assert.doesNotMatch(output, /Error/);
});

test("two real R consoles parse and execute independently across busy, reply, detach and exit", { timeout: 60000 }, async t => {
  const root = path.resolve(__dirname, "..");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-sessions-"));
  const rHome = execFileSync(process.env.R_TEST_EXECUTABLE || "R", ["RHOME"], { encoding: "utf8" }).trim();
  const rPath = path.join(rHome, "bin", process.platform === "win32" ? "R.exe" : "R");
  const settings = {
    executablePath: rPath, sessionWatcher: false,
    consoleArgs: ["--quiet", "--no-save", "--no-restore", "--no-site-file", "--no-environ"],
  };
  const { resolveRTerminalOptions } = loadSource("src/Terminal/rTerminal/options.ts", {
    vscode: {
      extensions: { getExtension: () => undefined },
      workspace: {
        getConfiguration: () => ({ get: key => settings[key] }),
        workspaceFolders: [{ uri: { fsPath: cwd } }],
      },
      window: { showErrorMessage: message => { throw new Error(message); } },
    },
  });
  const options = resolveRTerminalOptions();
  assert.ok(options);
  // Sharing a backend instance also exercises its per-session request maps.
  const backend = new RustSidecarRuntimeBackend(getBundledRustSidecarPath(root));
  const fixtures = [], checked = [], failures = [];
  const request = backend.requestParseStatus.bind(backend);
  backend.requestParseStatus = (session, code) => {
    const result = request(session, code);
    assert.ok(result);
    return result.then(status => { checked.push({ session, code, status }); return status; }, error => {
      failures.push(error);
      throw error;
    });
  };
  t.after(async () => {
    const pids = fixtures.map(f => backend.getPid(f.session));
    for (const f of fixtures) {
      f.terminal.cancelPendingSubmissions();
      backend.close(f.session);
      backend.detach(f.session);
    }
    await delay(100);
    for (const pid of pids) if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} }
    fs.rmSync(cwd, { recursive: true, force: true });
    for (const f of fixtures) {
      fs.rmSync(path.join(os.tmpdir(), `r-console-session-${f.session.sessionId}.json`), { force: true });
    }
  });
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 10000;
    while (!predicate()) {
      assert.equal(failures.length, 0, failures.map(e => e.message).join("\n"));
      assert.ok(Date.now() < deadline, `${label}: ${fixtures.map(f => `${f.name}: ${f.terminal.mode}\n${f.output.join("")}`).join("\n")}`);
      await delay(10, undefined, { signal: t.signal });
    }
  };
  const idle = f => f.terminal.mode === "ready" && f.terminal.promptReady && !f.terminal.activeSubmission && !f.terminal.submissionQueue.length;
  function attachConsole(f, session) {
    Object.assign(f, createTerminal(), { session });
    Object.assign(f.terminal, { runtimeBackend: backend, rProcess: session, mode: "starting" });
    runtime.primeRuntimeAttach(f.terminal.runtimeHostAdapter);
    runtime.attachRuntimeSession(f.terminal.runtimeHostAdapter, true);
  }
  async function reattachConsole(f) {
    const info = backend.getReconnectInfo(f.session);
    assert.ok(info);
    backend.detach(f.session);
    attachConsole(f, backend.reconnect(info));
    await waitFor(() => f.terminal.mode !== "starting", `${f.name} restored runtime state`);
    assert.equal(backend.getPid(f.session), info.pid);
  }
  for (const name of ["A", "B"]) {
    const session = backend.start([rPath, ...options.rArgs], {
      cwd, env: { ...options.env, R_PROFILE_USER: path.join(root, "resources/r/console-profile.R") },
    });
    const f = { name };
    fixtures.push(f);
    attachConsole(f, session);
    await waitFor(() => idle(f) && backend.hasCapability(session, "parse-status"), `${name} startup`);
    assert.ok(f.terminal.lang.runtimeLibraryPaths?.length, `${name}: library paths reach the console handler`);
  }
  const [a, b] = fixtures;
  let value = 8100;
  async function execute(f, input) {
    const number = ++value;
    const terminal = f.terminal;
    if (input === "Enter") {
      terminal.inputState.insertText(String(number));
      void terminal.handleEnterKey();
    } else {
      terminal.handleInput(input === "editor" ? `${number}\n` : `\x1b[200~${number}\n\x1b[201~`);
      if (input === "paste") {
        assert.equal(terminal.mode, "ready", "paste waits for Enter");
        void terminal.handleEnterKey();
      }
    }
    await waitFor(() => idle(f) && f.output.join("").includes(`[1] ${number}`), `${f.name} ${input}`);
    assert.ok(checked.some(c => c.code === String(number) && c.session === f.session && c.status === 1));
    assert.ok(checked.filter(c => c.code === String(number)).every(c => c.session === f.session));
  }
  // Exercise both ownership directions; B is the last console to connect.
  for (const [working, busy] of [[a, b], [b, a]]) {
    busy.terminal.handleInput("Sys.sleep(30)\n");
    await waitFor(() => busy.terminal.mode === "executing" && !busy.terminal.awaitingExecutionStart, "other R executing");
    for (const input of ["Enter", "editor", "paste"]) await execute(working, input);
    assert.equal(busy.terminal.mode, "executing", "submissions must finish before the other console is released");
    await reattachConsole(busy);
    assert.equal(busy.terminal.mode, "executing", "Sys.sleep() has no input request");
    busy.terminal.interruptR();
    await waitFor(() => idle(busy), "other R interrupted");
  }
  b.terminal.handleInput('readline("OTHER_REPLY>")\n');
  await waitFor(() => b.terminal.mode === "reply", "other R nested reply");
  await execute(a, "editor");
  assert.equal(b.terminal.mode, "reply");
  b.terminal.handleInput("answer\n");
  await waitFor(() => idle(b), "other R reply completed");

  backend.detach(b.session);
  b.terminal.cancelPendingSubmissions();
  await execute(a, "paste");
  runtime.attachRuntimeSession(b.terminal.runtimeHostAdapter);
  await waitFor(() => backend.hasCapability(b.session, "parse-status"), "other R reattached");
  await execute(b, "Enter");

  b.terminal.handleInput('{ answer <- readline("Label: "); print(answer) }\n');
  await waitFor(() => b.terminal.mode === "reply", "R waiting for a label before detach");
  await reattachConsole(b);
  assert.equal(b.terminal.mode, "reply");
  assert.equal(b.terminal.replyPromptText, "Label: ");
  assert.equal(b.terminal.lang.runtimeBusy, true);
  b.terminal.handleInput("orchard\r");
  await waitFor(() => idle(b) && b.output.join("").includes('[1] "orchard"'), "R received the restored reply");

  b.terminal.handleInput('q("no")\n');
  await waitFor(() => b.terminal.mode === "closed", "other R exited");
  a.terminal.inputState.insertText("if");
  await a.terminal.handleEnterKey();
  assert.ok(checked.some(c => c.session === a.session && c.code === "if" && c.status === 2));
  assert.equal(a.terminal.inputState.text, "if\n");
  a.terminal.inputState.insertText("(TRUE) 9191");
  await a.terminal.handleEnterKey();
  await waitFor(() => idle(a) && a.output.join("").includes("[1] 9191"), "continuation after other console exited");
  assert.deepEqual(failures, [], "native parsing must succeed without timeout fallback");
});
