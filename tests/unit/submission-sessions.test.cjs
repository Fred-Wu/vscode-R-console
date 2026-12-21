const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createTerminal, nextPrompt, deferred, runtime } = require("../helpers/submission-terminal.cjs");
const settle = () => new Promise(resolve => setImmediate(resolve));

test('a restored terminal never starts a replacement when R dies before open', () => {
  const loadSource = require('../helpers/load-source.cjs');
  let backend = { reconnect: () => ({ sessionId: 'original' }), isAlive: () => false, detach() {} };
  const { RTerminal } = loadSource('src/Terminal/rTerminal.ts', {
    vscode: { EventEmitter: class { fire() {} }, window: { onDidChangeActiveColorTheme() {} },
      workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }), onDidChangeConfiguration() {} } },
    './history': { HistoryManager: class { load() {} setSearchNoDuplicates() {} } },
    './completion/inlineCompletion': { InlineCompletion: class {} },
    './rTerminal/lang': { RTermLang: class {} },
    './rTerminal/runtime': { createRuntimeBackend: () => backend,
      primeRuntimeAttach() {}, attachRuntimeSession() {}, updateRuntimeTerminalName() {} },
  });
  Object.assign(RTerminal.prototype, {
    createReplayTerminal: () => ({ _core: { unicodeService: {} } }),
    createWriteEmitter: () => ({ fire() {} }), loadSettings() {}, applyPersistedUiSnapshot() {},
  });
  const restored = new RTerminal({ rArgs: [] }, '', { runtime: { sessionId: 'original' }, ui: {} }, undefined, { folder: '/storage' });
  let starts = 0;
  restored.startR = () => { starts++; };
  restored.lang.start = async () => {};
  restored.open();
  assert.equal(starts, 0, 'restore must not launch another process while its attachment is pending');
  assert.equal(restored.rProcess?.sessionId, 'original');
  assert.equal(restored.attachment.failure?.stage, 'runtime');
  restored.rProcess = null;
  restored.attachment.cancel();
  restored.open();
  assert.equal(starts, 0, 'a completed exit before open cannot convert restoration into creation');

  const fresh = new RTerminal({ rArgs: [] }, '', undefined, undefined, { folder: '/storage' });
  fresh.startR = () => { starts++; };
  fresh.lang.start = async () => {};
  fresh.open();
  assert.equal(starts, 1, 'new console creation still starts R');
  backend = undefined;
  const unavailable = new RTerminal({ rArgs: [] }, '', { runtime: { sessionId: 'original' }, ui: {} }, undefined, { folder: '/storage' });
  unavailable.startR = () => { starts++; };
  unavailable.open();
  assert.equal(starts, 1);
  assert.equal(unavailable.attachment.failure?.stage, 'runtime', 'missing backend must settle recovery');
});

for (const attachmentState of ['pending', 'ready']) test(`socket loss settles ${attachmentState} attachment as a recoverable runtime failure`, async () => {
  const { EventEmitter } = require('node:events');
  const loadSource = require('../helpers/load-source.cjs');
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts');
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const f = consoleSession(), backend = new RustSidecarRuntimeBackend('unused');
  const info = { sessionId: '44444444-4444-4444-4444-444444444444', pid: process.pid, port: 12345, protocolVersion: 4 };
  const session = backend.reconnect(info), socket = Object.assign(new EventEmitter(), { resume() {}, destroy() {} });
  backend.connectSocketWithRetry = async () => socket;
  f.terminal.runtimeBackend = backend;
  f.terminal.rProcess = session;
  f.terminal.attachment = new SessionAttachment(attachmentState === 'pending');
  const state = backend.sessionStates.get(session);
  runtime.attachRuntimeSession(f.terminal.runtimeHostAdapter);
  await settle();
  backend.handleSessionControlEvent(state, { type: 'host-connected', capabilities: ['session-control'] });
  f.terminal.sessionHostConnected = true;
  f.terminal.attachment.runtimeReady = true;
  if (attachmentState === 'ready') f.terminal.attachment.ready();
  let saved;
  f.terminal.attachment.onFailure = () => { saved = backend.getReconnectInfo(session); };
  socket.emit('close');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(f.terminal.attachment.state, 'failed');
  assert.equal(f.terminal.attachment.failure.stage, 'runtime');
  if (attachmentState === 'pending') assert.equal((await f.terminal.attachment.result).status, 'failed');
  else assert.deepEqual(saved, info, 'unmanaged connection loss retains identity for its recovery notification');
  assert.equal(backend.isAlive(session), true);
  assert.equal(f.terminal.rProcess, null);
  assert.deepEqual(f.closed, []);
});

test('terminal startup forwards its workspace runtime registration to the backend', async () => {
  const { terminal } = createTerminal();
  terminal.extensionPath = require('node:path').resolve(__dirname, '../..');
  const register = async () => {};
  terminal.registerRuntime = register;
  terminal.options.rPath = '/R'; terminal.options.rArgs = [];
  let startOptions;
  terminal.runtimeBackend.start = (_args, options) => { startOptions = options; return {}; };
  terminal.runtimeBackend.attach = () => {};
  await runtime.startRuntime(terminal.runtimeHostAdapter);
  assert.equal(startOptions.registerRuntime, register);
});

function consoleSession() {
  const fixture = createTerminal();
  const { terminal } = fixture;
  terminal.options.rArgs = [];
  const checked = [], closed = [], detached = [];
  let handlers;
  Object.assign(terminal.runtimeBackend, {
    hasCapability: () => true,
    requestParseStatus(session, code) {
      assert.equal(session, terminal.rProcess);
      checked.push(code);
      return Promise.resolve(code === "if" ? 2 : 1);
    },
    attach(_session, callbacks) { handlers = callbacks; },
    detach(session) { detached.push(session); },
    close(session) { closed.push(session); },
    async closeAndWait(session) { closed.push(session); },
    getPid() {},
  });
  terminal.rHistory.dispose = () => {};
  terminal.syntax.dispose = () => {};
  terminal.lang.dispose = async () => {};
  terminal.terminalState = { dispose() {} };
  terminal.exportPersistentState = () => ({ sessionId: "test" });
  function connect() {
    runtime.attachRuntimeSession(terminal.runtimeHostAdapter);
    handlers.onControl({ type: "host-connected" });
  }
  return { ...fixture, checked, closed, detached, connect, get handlers() { return handlers; } };
}

function submit(terminal, input, code) {
  if (input === "Enter") {
    terminal.inputState.insertText(code);
    return terminal.handleEnterKey();
  }
  if (input === "paste") {
    terminal.handleInput(`\x1b[200~${code}\n\x1b[201~`);
    assert.equal(terminal.submissionQueue.length, 0, "paste waits for Enter");
    return terminal.handleEnterKey();
  }
  terminal.handleInput(code + "\n");
  return terminal.programmaticSubmissionQueue;
}

for (const action of ['detach', 'dispose']) test(`${action} cancels restoration before live metadata without exporting replay`, async () => {
  const { terminal, detached, closed } = consoleSession();
  const { SessionAttachment } = require('../helpers/load-source.cjs')('src/Runtime/sessions/sessionAttachment.ts');
  const handle = terminal.rProcess;
  terminal.restoringPersistentSession = true;
  terminal.attachment = new SessionAttachment(true);
  terminal.runtimeBackend.getReconnectInfo = () => undefined;
  terminal.runtimeBackend.hasCapability = () => false;
  terminal.exportPersistentState = () => assert.fail('pending restoration must preserve saved replay');
  terminal.disposeView = async () => {};
  if (action === 'detach') assert.equal(terminal.detachPersistentSession(), 'pending');
  await terminal.dispose();
  assert.deepEqual(detached, [handle]);
  assert.deepEqual(closed, []);
  assert.equal(terminal.rProcess, null);
  assert.equal(terminal.attachment.state, 'cancelled');
});

for (const mode of ["ready", "executing"]) test(`detach discards drafts before capture while R is ${mode}`, async () => {
  const { terminal, commands, closed, detached } = consoleSession();
  const handle = terminal.rProcess;
  const reconnectInfo = { sessionId: "test" };
  terminal.runtimeBackend.getReconnectInfo = () => reconnectInfo;
  terminal.mode = mode;
  terminal.inputState.insertText("unfinished <- 42");
  terminal.inputState.cursorPosition = 4;
  terminal.inBracketPaste = true;
  terminal.pasteBuffer = "also_unfinished()";
  terminal.savedHistoryInput = "previous_draft()";
  terminal.exportPersistentState = metadata => {
    assert.equal(metadata.runtime, reconnectInfo);
    assert.equal(terminal.inputState.text, "");
    assert.equal(terminal.inputState.cursorPosition, 0);
    assert.equal(terminal.pasteBuffer, "");
    assert.equal(terminal.inBracketPaste, false);
    assert.equal(terminal.savedHistoryInput, undefined);
    assert.equal(terminal.mode, mode, "capture does not interrupt executing R");
    return { runtime: handle };
  };
  assert.deepEqual(terminal.detachPersistentSession(), { runtime: handle });
  await settle();
  assert.deepEqual(detached, [handle]);
  assert.deepEqual(closed, []);
  assert.deepEqual(commands, [], "detach neither submits nor interrupts R");
});

for (const input of ["Enter", "editor", "paste"]) {
  for (const order of ["AB", "BA"]) {
    test(`${input === "paste" ? "paste + Enter" : input} uses its own ready R while the other console executes (connect ${order})`, async () => {
      const a = consoleSession(), b = consoleSession();
      for (const fixture of order === "AB" ? [a, b] : [b, a]) fixture.connect();
      await b.terminal.handleProgrammaticSubmission("Sys.sleep(30)\n");
      await submit(a.terminal, input, "42");
      await settle();
      assert.deepEqual(a.checked, ["42"]);
      assert.deepEqual(a.commands.map(c => c.code), ["42"]);
      assert.deepEqual(b.checked, ["Sys.sleep(30)"]);
      assert.equal(b.terminal.mode, "executing");
    });
  }
}

for (const target of ['members', 'arguments', 'signature', 'source', 'binding']) test(`native ${target} completion cannot enter the parse-to-submit gap`, async () => {
  const a = consoleSession();
  a.connect();
  const { terminal } = a;
  const inspected = [];
  const expected = target === 'source' ? { status: "source", text: "function() list(leaf = 1)" } :
    target === 'signature' ? { status: "signature", text: 'function(leaf = "green")' } :
    target === 'binding' ? { status: "opaque" } :
    { status: target === 'arguments' ? "arguments" : "available", names: ["leaf"] };
  terminal.runtimeBackend.inspectMemberNames = (session, query) => {
    assert.equal(session, terminal.rProcess);
    inspected.push(query);
    assert.equal(query.target, target === 'members' ? '$' : target);
    return Promise.resolve(expected);
  };
  const inspect = () => target === 'arguments' || target === 'signature' ? terminal.requestStoredFunctionArguments('obj$method', target) :
    target === 'source' || target === 'binding' ? terminal.requestStoredFunctionSource("make_data", target) :
    terminal.requestStoredMemberCompletions("obj$inner", "$");
  assert.deepEqual(await inspect(), expected, "idle R still supports completion");

  const parse = deferred();
  let checked = 0;
  terminal.runtimeBackend.requestParseStatus = () => { checked++; return parse.promise; };
  terminal.inputState.insertText("answer <- 42");
  const pending = terminal.handleEnterKey();
  assert.equal(terminal.submissionQueue.at(-1)?.kind, "parse");
  assert.equal(inspect(), undefined, "accepted input suppresses new native inspection");
  await settle();
  assert.equal(checked, 1);
  assert.equal(inspect(), undefined, "native parsing must not allow completion to race");

  const originalSend = terminal.runtimeBackend.sendSessionCommand;
  terminal.runtimeBackend.sendSessionCommand = (session, command) => {
    if (command.type === "submit") {
      assert.equal(inspect(), undefined, "inspection remains blocked after parsing and before Submit");
    }
    return originalSend(session, command);
  };
  parse.resolve(1);
  await pending;
  assert.deepEqual(a.commands.map(command => command.code), ["answer <- 42"]);
  assert.equal(inspect(), undefined, "inspection remains blocked while code executes");
  assert.equal(inspected.length, 1, "no extra native calls during submission");

  nextPrompt(terminal);
  assert.deepEqual(await inspect(), expected, "completion resumes at the next idle prompt");
  assert.equal(inspected.length, 2);
});

test("an incomplete parse releases native inspection for the restored input", async () => {
  const a = consoleSession();
  a.connect();
  const { terminal } = a;
  const parse = deferred();
  terminal.runtimeBackend.requestParseStatus = () => parse.promise;
  let inspected = 0;
  terminal.runtimeBackend.inspectMemberNames = () => {
    inspected++;
    return Promise.resolve({ status: "available", names: ["child"] });
  };
  terminal.inputState.insertText("if");
  const pending = terminal.handleEnterKey();
  assert.equal(terminal.requestStoredMemberCompletions("obj", "$"), undefined);
  parse.resolve(2);
  await pending;
  assert.deepEqual(a.commands, []);
  assert.equal(terminal.submissionQueue.length, 0);
  assert.equal(terminal.activeSubmission, null);
  assert.equal((await terminal.requestStoredMemberCompletions("obj", "$"))?.status, "available");
  assert.equal(inspected, 1);
});

for (const input of ["editor", "paste"]) {
  test(`${input === "paste" ? "paste + Enter" : input} reserves parsing before native completion can start`, async () => {
    const a = consoleSession();
    a.connect();
    const parse = deferred();
    a.terminal.runtimeBackend.requestParseStatus = () => parse.promise;
    a.terminal.runtimeBackend.inspectMemberNames = () => {
      assert.fail("reserved input must not reach the inspector");
    };
    const pending = submit(a.terminal, input, "42");
    assert.equal(a.terminal.submissionQueue.at(-1)?.kind, "parse");
    assert.equal(a.terminal.requestStoredMemberCompletions("obj", "$"), undefined);
    parse.resolve(1);
    await pending;
    assert.deepEqual(a.commands.map(command => command.code), ["42"]);
  });
}

const lifecycle = {
  "connect without parse capability": b => {
    b.terminal.runtimeBackend.hasCapability = () => false;
    b.connect();
  },
  "busy session snapshot": b => b.handlers.onControl({ type: "session-state", busy: true, wait: { kind: "none" } }),
  "interrupt": b => b.terminal.interruptR(),
  "exit": b => b.handlers.onExit(0),
  "error": b => b.handlers.onError(new Error("connection failed")),
  "detach": b => {
    b.terminal.runtimeBackend.getReconnectInfo = () => ({ sessionId: "test" });
    return b.terminal.detachPersistentSession();
  },
  "close": b => b.terminal.forceClose(),
};
for (const [name, action] of Object.entries(lifecycle)) {
  test(`another console's ${name} cannot release or disable an owned native check`, async () => {
    const a = consoleSession(), b = consoleSession();
    a.connect(); b.connect();
    a.terminal.mode = "executing";
    a.terminal.promptReady = false;
    const pending = a.terminal.handleProgrammaticSubmission("if\n");
    await settle();
    await action(b);
    await settle();
    assert.deepEqual(a.checked, [], "A still waits for its own prompt");
    assert.deepEqual(a.commands, []);
    nextPrompt(a.terminal);
    await pending;
    assert.ok(a.checked.length > 0 && a.checked.every(code => code === "if"));
    assert.deepEqual(a.commands, [], "native incomplete result is respected");
    assert.equal(a.terminal.inputState.text, "if\n");
    a.terminal.inputState.insertText("(TRUE) 42");
    await a.terminal.handleEnterKey();
    assert.deepEqual(a.commands.map(c => c.code), ["if\n(TRUE) 42"]);
  });
}

for (const name of ["exit", "error", "detach", "close"]) {
  for (const phase of ["waiting", "in flight"]) {
    test(`${name} cancels its own ${phase} parse without leaking source into a replacement session`, async () => {
      const a = consoleSession();
      a.connect();
      const check = deferred();
      if (phase === "waiting") {
        a.terminal.mode = "executing";
        a.terminal.promptReady = false;
      } else {
        a.terminal.runtimeBackend.requestParseStatus = () => check.promise;
      }
      const pending = a.terminal.handleProgrammaticSubmission("if\n");
      await settle();
      await lifecycle[name](a);
      if (phase === "waiting") await pending; // Cancellation must wake without an R event.
      a.terminal.rProcess = {};
      a.terminal.mode = "ready";
      a.terminal.promptReady = true;
      a.terminal.runtimeBackend.requestParseStatus = () => Promise.resolve(1);
      a.connect();
      check.resolve(2);
      await pending;
      assert.deepEqual(a.commands, []);
      assert.equal(a.terminal.inputState.text, "");
      await a.terminal.handleProgrammaticSubmission("42\n");
      assert.deepEqual(a.commands.map(c => c.code), ["42"]);
    });
  }
}

test("late callbacks from a replaced session cannot mutate or close its replacement", async () => {
  const a = consoleSession();
  a.connect();
  const stale = a.handlers;
  a.terminal.cancelPendingSubmissions();
  a.terminal.rProcess = {};
  a.connect();
  const generation = a.terminal.submissionGeneration;
  stale.onStdout("stale output");
  stale.onStderr("stale error");
  stale.onControl({ type: "input-request", prompt: "stale reply" });
  stale.onControl({ type: "busy", value: true });
  stale.onExit(1);
  stale.onError(new Error("stale failure"));
  assert.equal(a.terminal.mode, "ready");
  assert.equal(a.terminal.promptReady, true);
  assert.equal(a.terminal.submissionGeneration, generation);
  assert.deepEqual(a.closed, []);
  assert.deepEqual(a.output, []);
  await a.terminal.handleProgrammaticSubmission("42\n");
  assert.deepEqual(a.checked, ["42"]);
});

test("losing parser availability uses the local fallback, not a fabricated native complete result", async () => {
  const a = consoleSession();
  a.connect();
  a.terminal.runtimeBackend.requestParseStatus = () => undefined;
  await a.terminal.handleProgrammaticSubmission("if\n");
  assert.deepEqual(a.commands, []);
  assert.equal(a.terminal.inputState.text, "if\n");
});

test('failed runtime reattachment preserves the process and settles its managed failure', async () => {
  const { SessionAttachment } = require('../helpers/load-source.cjs')('src/Runtime/sessions/sessionAttachment.ts');
  const fixture = consoleSession();
  fixture.terminal.attachment = new SessionAttachment(true);
  const session = fixture.terminal.rProcess;
  fixture.connect();
  fixture.handlers.onError(new Error('runtime IPC unavailable after three attempts'));
  const result = await fixture.terminal.attachment.result;
  assert.equal(result.status, 'failed'); assert.equal(result.stage, 'runtime');
  assert.deepEqual(fixture.detached, [session]);
  assert.deepEqual(fixture.closed, [], 'reattachment failure must not terminate surviving R');
  assert.equal(fixture.terminal.rProcess, null);
});

test('closing a console settles the manager while a connection attempt is pending', async () => {
  const { SessionAttachment } = require('../helpers/load-source.cjs')('src/Runtime/sessions/sessionAttachment.ts');
  const fixture = consoleSession();
  fixture.terminal.attachment = new SessionAttachment(true);
  const result = fixture.terminal.attachment.result;
  await fixture.terminal.forceClose();
  assert.deepEqual(await result, { status: 'cancelled' });
});

for (const fails of [true, false]) test(`keyboard Close ${fails ? 'reports failed shutdown without closing the view' : 'closes after verification'}`, async () => {
  const loadSource = require('../helpers/load-source.cjs');
  const errors = [];
  const { RTerminal } = loadSource('src/Terminal/rTerminal.ts', {
    vscode: { EventEmitter: class {}, window: { showWarningMessage: async () => 'Yes', showErrorMessage: message => errors.push(message) } },
    './rTerminal/lang': {}, './rTerminal/runtime': {},
  });
  const terminal = Object.create(RTerminal.prototype);
  let closed = 0, attempts = 0;
  terminal.writeEmitter = { fire() {} };
  terminal.closeEmitter = { fire() { closed++; } };
  terminal.forceClose = async () => { attempts++; if (fails) throw Error('shutdown unavailable'); };
  await terminal.confirmAndClose();
  assert.equal(attempts, 1);
  assert.equal(closed, fails ? 0 : 1);
  assert.equal(errors.length, fails ? 1 : 0);
  if (fails) assert.match(errors[0], /record has been kept/);
});

test('closing a restored console before attachment is ready still verifies the original runtime', async () => {
  const { terminal } = consoleSession();
  terminal.restoringPersistentSession = true;
  terminal.runtimeBackend.getReconnectInfo = () => undefined;
  terminal.runtimeBackend.closeAndWait = async () => { throw Error('runtime unavailable'); };
  let released = false;
  terminal.releaseExtensionResources = async () => { released = true; };
  const original = terminal.rProcess;
  await assert.rejects(terminal.forceClose(), /runtime unavailable/);
  assert.equal(terminal.rProcess, original);
  assert.equal(released, false);
});

for (const mode of ['ready', 'executing', 'reply']) test(`Ctrl+D while ${mode} routes confirmed closure through the session coordinator`, async () => {
  const { RTerminal } = require('../helpers/load-source.cjs')('src/Terminal/rTerminal.ts', {
    vscode: { EventEmitter: class {}, window: { showWarningMessage: async () => 'Yes' } },
    './rTerminal/lang': {}, './rTerminal/runtime': {},
  });
  const { terminal } = createTerminal();
  terminal.mode = mode;
  terminal.confirmAndClose = RTerminal.prototype.confirmAndClose;
  const started = deferred(), finish = deferred();
  terminal.requestPermanentClose = async () => { started.resolve(); await finish.promise; };
  terminal.forceClose = () => assert.fail('keyboard closure must enter the coordinator first');
  terminal.closeEmitter = { fire() { assert.fail('the coordinator owns view closure'); } };
  terminal.handleInput('\x04');
  await started.promise;
  finish.resolve(); await settle();
});

test('Ctrl+D offers shutdown when R continues after a reattached console answers readline', () => {
  const { terminal, commands } = createTerminal();
  runtime.handleBackendInputRequest(terminal.runtimeHostAdapter, 'Proceed? ');
  runtime.sendRuntimeReply(terminal.runtimeHostAdapter, 'yes');
  assert.deepEqual(commands, [{ type: 'reply-input', text: 'yes' }]);
  assert.equal(terminal.promptReady, false);
  let confirmations = 0;
  terminal.confirmAndClose = async () => { confirmations++; };
  terminal.handleInput('\x04');
  assert.equal(confirmations, 1);
});

test('closing a terminal view preserves the pending readline reply during confirmation', () => {
  const { terminal, commands } = createTerminal();
  terminal.mode = 'reply';
  terminal.inputState.insertText('unfinished answer');
  terminal.close();
  assert.deepEqual(commands, []);
  assert.equal(terminal.mode, 'reply');
  assert.equal(terminal.inputState.text, 'unfinished answer');
});

for (const mode of ['ready', 'executing']) test(`Ctrl+D with buffered editor text preserves the draft while ${mode}`, () => {
  const { terminal } = consoleSession();
  terminal.mode = mode;
  terminal.confirmAndClose = () => assert.fail('draft input must prevent close confirmation');
  terminal.handleInput('draft');
  assert.equal(terminal.pendingProgrammaticInput, 'draft');
  terminal.handleInput('\x04');
  assert.equal(terminal.inputState.text || terminal.pendingProgrammaticInput, 'draft');
  terminal.clearPendingInputFlushTimer();
});

test('confirmed close releases view subscriptions only after verified exit', async () => {
  const { terminal } = consoleSession();
  const exit = Promise.withResolvers();
  terminal.runtimeBackend.closeAndWait = () => exit.promise;
  let released = 0;
  terminal.inlineThemeDisposables.push({ dispose() { released++; } }, { dispose() { released++; } });
  const closing = terminal.forceClose();
  assert.equal(released, 0);
  exit.resolve();
  await closing;
  await terminal.forceClose();
  assert.equal(released, 2);
});
