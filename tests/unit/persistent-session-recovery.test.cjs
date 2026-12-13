const assert = require('node:assert/strict');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');
const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');

async function fixture(broker) {
  const errors = [], picks = [], confirmations = [], commands = [], starts = [], retries = [], closed = [];
  const initialPipes = [], retryPipes = [];
  const outcomes = new Map(), closeErrors = new Set();
  let chooseError, choosePick, chooseConfirmation, changeActiveTerminal;
  const context = { extensionPath: '/extension', extensionUri: { fsPath: '/extension' }, globalStorageUri: { fsPath: '/storage' }, globalState: {}, subscriptions: [] };
  class Terminal {
    constructor(options, _path, state, _name, _history, attachment) {
      this.options = options; this.state = state; this.attachment = attachment; this.running = true;
      starts.push(state.runtime.sessionId);
      initialPipes.push(attachment.pipe);
      queueMicrotask(() => this.settle());
    }
    settle() {
      const stage = outcomes.get(this.state.runtime.sessionId);
      if (stage === 'pending') return;
      this.attachment.runtimeReady = stage !== 'runtime';
      this.running = stage !== 'runtime';
      if (stage) this.attachment.fail(stage, `${stage} unavailable`); else this.attachment.ready();
    }
    retrySessionAttachment(pipe) {
      retries.push(this.state.runtime.sessionId);
      retryPipes.push(pipe);
      const result = this.attachment.begin('vscode-r');
      queueMicrotask(() => this.settle());
      return result;
    }
    isRunning() { return this.running; }
    getPersistentSessionMetadata() { return { options: this.options, runtime: this.state.runtime }; }
    exportPersistentState() { assert.fail('session management serialized scrollback'); }
    onDidChangePid() { return { dispose() {} }; }
    getPid() { return this.state.runtime.pid; }
    requiresCloseConfirmation() { return this.running; }
    reattachToNewTerminal() {}
    preserveTerminalName() {}
    getTerminalName() { return 'R Console'; }
    setVscodeRSessionTerminal() {}
    async closePersistentRuntime(selection) { await shutdown(this.state.runtime, selection); }
    async forceClose(selection) { await this.closePersistentRuntime(selection); this.running = false; }
  }
  async function shutdown(runtime, selection) {
    closed.push(runtime.sessionId);
    if (closeErrors.has(runtime.sessionId)) throw Error('broker unavailable');
    if (broker) {
      const prepared = await (selection ?? broker.selection('shutdown')).prepare(runtime);
      prepared.credential.fill(0); prepared.release();
    }
  }
  const subscribe = () => ({ dispose() {} });
  const vscode = {
    Uri: { joinPath: (base, ...parts) => ({ fsPath: [base.fsPath, ...parts].join('/') }) },
    Disposable: class { dispose() {} }, ThemeIcon: class {},
    workspace: { getConfiguration: () => ({ get: () => false }), onDidChangeConfiguration: subscribe },
    window: { terminals: [], tabGroups: { all: [], onDidChangeTabs: subscribe },
      onDidOpenTerminal: subscribe, onDidChangeActiveTerminal(listener) { changeActiveTerminal = listener; return subscribe(); },
      onDidCloseTerminal: subscribe, onDidChangeActiveColorTheme: subscribe,
      createTerminal(options) { const terminal = { name: options.name, creationOptions: options, show() {}, dispose() {} }; this.terminals.push(terminal); return terminal; },
      async showErrorMessage(message, ...buttons) { const options = typeof buttons[0] === 'object' ? buttons.shift() : {};
        errors.push({ message, options, buttons }); return chooseError?.(message); },
      async showWarningMessage(message, ...buttons) { confirmations.push({ message, buttons }); return chooseConfirmation ? chooseConfirmation(message) : 'Close'; },
      async showQuickPick(items, options) { picks.push({ items, options }); return choosePick ? choosePick(items, options) : options.canPickMany ? items : undefined; },
      showInformationMessage() {},
    },
    commands: { registerCommand: subscribe, async executeCommand(command, args) { commands.push({ command, args }); if (command === 'r-console.managePersistentSessions') return api.managePersistentSessions(context, args); } },
  };
  const api = loadSource('src/extension.ts', {
    vscode,
    ...(broker ? { './Runtime/sessions/sessionFailure': broker.native } : {}),
    './Terminal/rTerminal': { RTerminal: Terminal, resolveRTerminalOptions: () => ({ rPath: '/R', rArgs: [] }) },
    './Terminal/rTerminal/runtime': { createRuntimeBackend: () => ({ reconnect: runtime => runtime, closeAndWait: shutdown }), isDefaultRuntimeTerminalName: name => /^R Console/.test(name) },
    './Runtime/sessions/persistentSessionRegistry': {
      runtimeOnlyTerminal: loadSource('src/Runtime/sessions/persistentSessionRegistry.ts').runtimeOnlyTerminal,
      getPersistentSessionRegistryPath: async () => '/registry',
      PersistentSessionStorage: class {
        nativeHelper = '/helper';
        legacySessions = [];
        discovery = { complete: true };
        async discover() { return []; }
        retryRegistration() {}
        runtimeSelection() { return broker?.selection('shutdown') ?? {}; }
        beginClose() { return () => {}; }
        async restoreReplay(entry) { return entry; }
        async prepareReattachment(entry) { return { entry, connection: { info: entry.terminal.runtime, credential: Buffer.alloc(64, 97) } }; }
        async clearReplay() {}
        async cleanup() {}
        async removeEndedSession() {}
      },
      hasLivePersistedRuntime: entry => entry.live !== false, getPersistedRuntimePid: terminal => terminal.runtime.pid,
    },
    './Language/consoleLspClient': {}, './Terminal/history': {}, './Terminal/rTerminal/options': { windowsAttachmentOptions: async () => ({ rPath: '/R', rArgs: [] }) },
    './Terminal/rTerminal/legacySessionNotice': {}, './Runtime/sessions/sessionRegistryKey': {}, './Runtime/backend/runtimeBackend': { getBundledRustSidecarPath: () => '/helper' },
    './Runtime/VSCR': { disposeVscodeRIntegrationForRuntimeSession() {} },
  }, {}, ['persistentRegistry', 'createConsoleRecord', 'closePersistentSessions', 'handleRunningConsoleClose', 'closeConsoleRecordPermanently', 'managePersistentSessions', 'attachPersistentSessions', 'collectManagedPersistentSessions', 'persistentSessionRecords', 'rTerminalToRecord', 'attachmentFailures', 'attachmentOperations']);
  await api.activate(context);
  await new Promise(resolve => setImmediate(resolve));
  function add(id, outcome) {
    outcomes.set(id, outcome);
    const entry = { terminalName: id, location: { kind: 'panel' }, terminal: { options: { rPath: '/R', rArgs: [] }, runtime: { sessionId: id, pid: 100 + api.persistentSessionRecords.size } } };
    api.persistentSessionRecords.set(id, entry);
    return { sessionId: id, entry, attached: false, pid: entry.terminal.runtime.pid };
  }
  return { ...api, Terminal, add, context, errors, picks, confirmations, commands, starts, retries, closed, outcomes, closeErrors, initialPipes, retryPipes,
    focus(terminal) { vscode.window.activeTerminal = terminal; return changeActiveTerminal(terminal); },
    chooseError: fn => { chooseError = fn; }, choosePick: fn => { choosePick = fn; }, chooseConfirmation: fn => { chooseConfirmation = fn; } };
}

test('grouped Retry keeps the first console attaching when the manager reveals the second', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('A', 'vscode-r'), f.add('B', 'vscode-r')], f.context);
  const [a, b] = f.collectManagedPersistentSessions().map(s => s.attachedRecord);
  const vscode = { EventEmitter: class {}, extensions: { getExtension: () => undefined } };
  const { SessVscodeRIntegration } = loadSource('src/Runtime/VSCR/sess/integration.ts', { vscode });
  const { RTerminal } = loadSource('src/Terminal/rTerminal.ts', {
    vscode, './rTerminal/lang': {}, '../../Runtime/VSCR': { getVscodeRIntegration: host => host.integration },
  });
  const shown = [];
  for (const record of [a, b]) {
    const terminal = record.rTerminal;
    f.outcomes.set(record.sessionId, 'pending');
    record.terminal.show = () => shown.push(record.terminal);
    terminal.rProcess = terminal.state.runtime;
    terminal.integration = new SessVscodeRIntegration(terminal);
    terminal.runtimeHost = () => terminal;
    terminal.setVscodeRSessionActive = RTerminal.prototype.setVscodeRSessionActive;
  }
  await f.focus(a.terminal);
  const retry = f.managePersistentSessions(f.context, { action: 'retry', sessionIds: ['A', 'B'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.retries, ['A', 'B']);
  assert.deepEqual(shown, [a.terminal, b.terminal]);
  // A is already active, so VS Code only emits the change to B.
  await f.focus(b.terminal);
  assert.equal(a.rTerminal.integration.active, false);
  assert.equal(a.rTerminal.integration.waitingForFocus, false);
  await f.focus(a.terminal);
  assert.equal(b.rTerminal.integration.waitingForFocus, true, 'a subsequent user switch still interrupts B');
  for (const record of [a, b]) record.rTerminal.attachment.cancel();
  await retry;
});

for (const scenario of ['one', 'mixed', 'all']) test(`recovery review preselects only the requested failures (${scenario})`, async () => {
  const f = await fixture();
  const a = f.add('runtime-failure', 'runtime'), b = f.add('sess-failure', 'vscode-r'), c = f.add('success');
  f.add('unrelated', 'runtime');
  const requested = scenario === 'one' ? [a] : scenario === 'all' ? [a, b] : [a, b, c];
  f.chooseError(() => 'Retry');
  f.choosePick(items => { assert.ok(items.every(item => item.picked)); return []; });
  await f.attachPersistentSessions(requested, f.context);
  assert.equal(f.errors.length, 1);
  assert.deepEqual(f.errors[0].buttons, ['Retry', 'Close']);
  assert.deepEqual(f.errors[0].options, {}, 'use a standard notification without a modal dialog');
  const message = f.errors[0].message;
  assert.match(message, /Retry through Manage Persistent Sessions later\.$/);
  assert.doesNotMatch(message, /runtime unavailable|vscode-r unavailable|runtime-failure|sess-failure/, 'use PID labels and omit custom names and underlying errors');
  assert.deepEqual(message.match(/R Console \(\d+\)/g),
    scenario === 'one' ? ['R Console (100)'] : ['R Console (100)', 'R Console (101)']);
  assert.equal(message.split('Retry through Manage Persistent Sessions later.').length, 2);
  assert.deepEqual(f.picks[0].items.map(item => item.session.sessionId).sort(), scenario === 'one' ? ['runtime-failure'] : ['runtime-failure', 'sess-failure']);
  assert.deepEqual(f.starts.sort(), requested.map(session => session.sessionId).sort());
  assert.equal(f.closed.length, 0);
  if (scenario === 'mixed') assert.equal(f.collectManagedPersistentSessions().find(s => s.sessionId === 'success').attached, true);
});

test('manager shares a new pipe-security operation across selected sess retries while recovering disconnected IPC', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('ipc', 'runtime'), f.add('sess-a', 'vscode-r'), f.add('sess-b', 'vscode-r')], f.context);
  for (const id of ['ipc', 'sess-a', 'sess-b']) f.outcomes.set(id, undefined);
  await f.managePersistentSessions(f.context, { action: 'retry', sessionIds: ['ipc', 'sess-a', 'sess-b'] });
  assert.deepEqual(f.starts, ['ipc', 'sess-a', 'sess-b', 'ipc']);
  assert.deepEqual(f.retries, ['sess-a', 'sess-b']);
  if (process.platform === 'win32') {
    const [first, second] = f.retryPipes;
    assert.ok(first && second);
    assert.notEqual(first, second, 'each selected session owns its security request');
    assert.equal(first.selection, second.selection, 'the selected retries share one security operation');
    assert.equal(first.selection, f.initialPipes[3].selection, 'the IPC retry shares the same selection');
    assert.notEqual(first.selection, f.initialPipes[0].selection, 'explicit Retry creates a new operation');
  }
  assert.equal(f.errors.length, 1, 'successful retry adds no error notification');
  assert.ok(f.collectManagedPersistentSessions().every(s => s.attachedRecord.rTerminal.attachment.state === 'ready'));
});

test('Close uses existing confirmation and retains entries when verified shutdown fails', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('ipc', 'runtime'), f.add('sess', 'vscode-r')], f.context);
  f.closeErrors.add('ipc');
  await f.managePersistentSessions(f.context, { action: 'close', sessionIds: ['ipc', 'sess'] });
  assert.equal(f.confirmations.length, 1);
  assert.equal(f.confirmations[0].buttons[0].modal, true);
  assert.deepEqual(f.closed.sort(), ['ipc', 'sess']);
  assert.equal(f.persistentSessionRecords.has('ipc'), true);
  assert.equal(f.persistentSessionRecords.has('sess'), false);
  assert.match(f.errors.at(-1).message, /record has been kept/);
});

for (const phase of ['review', 'confirmation']) test(`recovery while ${phase} is open prevents stale Close`, async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('sess', 'vscode-r')], f.context);
  const recover = () => f.collectManagedPersistentSessions()[0].attachedRecord.rTerminal.attachment.ready();
  if (phase === 'review') f.choosePick(items => { recover(); return items; });
  else f.chooseConfirmation(() => { recover(); return 'Close'; });
  await f.managePersistentSessions(f.context, { action: 'close', sessionIds: ['sess'] });
  assert.deepEqual(f.closed, []);
  assert.equal(f.persistentSessionRecords.has('sess'), true);
});

test('overlapping manager requests share the pending attempt and report once', async () => {
  const f = await fixture(), session = f.add('pending', 'pending');
  const first = f.attachPersistentSessions([session], f.context);
  const second = f.attachPersistentSessions([session], f.context);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.starts, ['pending']);
  const terminal = [...f.rTerminalToRecord.keys()][0];
  f.outcomes.set('pending', 'vscode-r'); terminal.settle();
  await Promise.all([first, second]);
  assert.equal(f.errors.length, 1);
});

test('attachment state requires live IPC before accepting vscode-R and retires cancelled operations', async () => {
  const state = new SessionAttachment(true);
  state.ready(); assert.equal(state.state, 'pending');
  const first = state.result;
  const next = state.begin('vscode-r');
  assert.deepEqual(await first, { status: 'cancelled' });
  state.ready(); assert.deepEqual(await next, { status: 'ready' });
  state.cancel(); state.ready(); assert.equal(state.state, 'cancelled');
});

test('a selection made before IPC loss retries runtime rather than treating its old console as attached', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('session', 'vscode-r')], f.context);
  const selected = f.collectManagedPersistentSessions();
  const terminal = selected[0].attachedRecord.rTerminal;
  terminal.running = false; terminal.attachment.fail('runtime', 'transport lost');
  f.outcomes.set('session', undefined);
  await f.attachPersistentSessions(selected, f.context);
  assert.deepEqual(f.starts, ['session', 'session']);
  assert.deepEqual(f.retries, []);
  const restored = f.collectManagedPersistentSessions()[0].attachedRecord.rTerminal;
  assert.equal(restored.attachment.managed, false, 'subsequent connection failures need their own notification');
  assert.equal(restored.attachment.state, 'ready');
});

test('successful automatic recovery clears stale failure even after the console is detached', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('session', 'vscode-r')], f.context);
  const terminal = f.collectManagedPersistentSessions()[0].attachedRecord.rTerminal;
  terminal.attachment.ready();
  terminal.running = false; f.rTerminalToRecord.delete(terminal);
  await f.managePersistentSessions(f.context, { action: 'close', sessionIds: ['session'] });
  assert.deepEqual(f.picks, []);
  assert.deepEqual(f.closed, []);
});


test('multiple requested failures share one standard notification and one recovery action set', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('first', 'runtime'), f.add('second', 'runtime'), f.add('third', 'runtime')], f.context);
  assert.equal(f.errors.length, 1);
  assert.deepEqual(f.errors[0].options, {});
  assert.deepEqual(f.errors[0].buttons, ['Retry', 'Close']);
  assert.equal(f.errors[0].message,
    'R Console (100), R Console (101), R Console (102): runtime connection failed. ' +
    'vscode-R attachment was not attempted. Retry through Manage Persistent Sessions later.');
});

test('a pending session cannot delay another failure notification or its retry', async () => {
  const f = await fixture();
  const pending = f.add('busy', 'pending'), failed = f.add('failed', 'vscode-r');
  const batch = f.attachPersistentSessions([pending, failed, f.add('ready')], f.context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.errors.length, 1, 'report the completed failure while the busy session still waits');
  assert.match(f.errors[0].message, /R Console \(101\): vscode-R attachment failed/);
  assert.equal(f.attachmentOperations.has('busy'), true);
  f.outcomes.set('failed', undefined);
  await f.managePersistentSessions(f.context, { action: 'retry', sessionIds: ['failed'] });
  assert.deepEqual(f.retries, ['failed']);
  assert.equal(f.attachmentOperations.has('busy'), true);
  f.outcomes.set('busy', undefined);
  f.collectManagedPersistentSessions().find(s => s.sessionId === 'busy').attachedRecord.rTerminal.settle();
  await batch;
  assert.equal(f.errors.length, 1);
});

for (const kind of ['panel', 'editor']) test(`ordinary ${kind} close preserves the record and view after shutdown fails, and permits retry`, async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('ordinary')], f.context);
  const record = f.collectManagedPersistentSessions()[0].attachedRecord;
  record.location = { kind };
  f.closeErrors.add('ordinary');
  await f.handleRunningConsoleClose(record);
  assert.deepEqual(f.closed, ['ordinary']);
  assert.equal(f.persistentSessionRecords.has('ordinary'), true);
  assert.equal(f.rTerminalToRecord.has(record.rTerminal), true);
  assert.equal(record.rTerminal.running, true);
  assert.match(f.errors.at(-1).message, /record has been kept/);
  f.closeErrors.delete('ordinary');
  await f.handleRunningConsoleClose(record);
  assert.equal(f.persistentSessionRecords.has('ordinary'), false);
  assert.equal(f.rTerminalToRecord.has(record.rTerminal), false);
});

test('a failure, a retry and Ctrl+D on one attached console leave its peer untouched', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('A'), f.add('B')], f.context);
  const [a, b] = f.collectManagedPersistentSessions();
  const peer = b.attachedRecord.rTerminal;
  peer.isRunning = peer.getPersistentSessionMetadata = () => assert.fail('inspected B during an action on A');
  const peerEntry = f.persistentSessionRecords.get('B');
  const removed = [];
  f.persistentRegistry.removeEndedSession = async entry => removed.push(entry.terminal.runtime.sessionId);
  f.persistentRegistry.cleanup = () => assert.fail('unexpected workspace cleanup');
  const retried = [];
  f.persistentRegistry.retryRegistration = entry => retried.push(entry.terminal.runtime.sessionId);
  a.attachedRecord.rTerminal.attachment.fail('vscode-r', 'connection unavailable');
  await f.managePersistentSessions(f.context, { action: 'retry', sessionIds: ['A'] });
  assert.deepEqual(f.retries, ['A']);
  assert.deepEqual(retried, [], 'a vscode-R retry does not touch runtime registration');
  await a.attachedRecord.rTerminal.requestPermanentClose();
  assert.deepEqual(f.closed, ['A']);
  assert.deepEqual(removed, ['A']);
  assert.equal(f.persistentSessionRecords.get('B'), peerEntry);
  assert.ok(f.rTerminalToRecord.has(peer));
});

test('ordinary close retains identity and replay while shutdown is pending', async () => {
  const f = await fixture();
  await f.attachPersistentSessions([f.add('pending-close')], f.context);
  const record = f.collectManagedPersistentSessions()[0].attachedRecord;
  let finish;
  record.rTerminal.forceClose = () => new Promise(resolve => { finish = resolve; });
  const closing = f.closeConsoleRecordPermanently(record);
  assert.equal(f.persistentSessionRecords.has('pending-close'), true);
  assert.equal(f.rTerminalToRecord.has(record.rTerminal), true);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  assert.equal(await closing, true);
  assert.equal(f.persistentSessionRecords.has('pending-close'), false);
});

for (const route of ['panel', 'editor', 'keyboard']) for (const fails of [false, true]) {
  test(`${route} closure coordinates a new console with pending vscode-R attachment (shutdown fails=${fails})`, async () => {
      const f = await fixture(), id = 'new-session';
      const { entry } = f.add(id, 'pending');
      f.persistentSessionRecords.delete(id);
      const attachment = new SessionAttachment(false);
      attachment.runtimeReady = true;
      const terminal = new f.Terminal(entry.terminal.options, '/extension', entry.terminal, undefined, undefined, attachment);
      const record = f.createConsoleRecord(terminal, { kind: route === 'editor' ? 'editor' : 'panel' }, true);
      assert.equal(record.sessionId, undefined, 'initial attachment has not assigned the cached identity');
      const guards = new Set(), shutdown = Promise.withResolvers();
      f.persistentRegistry.beginClose = entry => {
        guards.add(entry.terminal.runtime.sessionId);
        return () => guards.delete(entry.terminal.runtime.sessionId);
      };
      terminal.forceClose = async () => {
        assert.equal(attachment.closing, true);
        assert.equal(guards.has(id), true);
        await shutdown.promise;
        if (fails) throw Error('shutdown unavailable');
        terminal.running = false;
      };
      const { RTerminal } = loadSource('src/Terminal/rTerminal.ts', {
        vscode: { EventEmitter: class {}, window: { showWarningMessage: async () => 'Yes' } },
        './rTerminal/lang': {}, './rTerminal/runtime': {},
      });
      terminal.writeEmitter = { fire() {} };
      terminal.closeEmitter = { fire() { assert.fail('the coordinator owns view closure'); } };
      const closing = route === 'keyboard' ? RTerminal.prototype.confirmAndClose.call(terminal) : f.handleRunningConsoleClose(record);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(record.sessionId, id);
      assert.equal(attachment.closing, true);
      assert.deepEqual(await attachment.result, { status: 'cancelled' });
      assert.equal(guards.has(id), true);
      attachment.ready();
      assert.equal(attachment.state, 'cancelled', 'late attachment acceptance cannot revive the closing console');
      assert.equal(f.rTerminalToRecord.has(terminal), true);
      shutdown.resolve(); await closing;
      assert.equal(guards.size, 0);
      assert.equal(attachment.closing, false);
      assert.equal(f.rTerminalToRecord.has(terminal), fails);
      assert.equal(f.persistentSessionRecords.has(id), fails);
      assert.equal(f.errors.length, fails ? 1 : 0);
      if (fails) {
        assert.equal(attachment.state, 'failed');
        f.outcomes.set(id, undefined);
        await f.managePersistentSessions(f.context, { action: 'retry', sessionIds: [id] });
        assert.deepEqual(f.retries, [id]);
        assert.equal(attachment.state, 'ready');
      } else assert.equal(terminal.requestPermanentClose, undefined);
    });
}

test('confirmed Close invalidates pending preparation for only its own runtime', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture(), first = f.add('closing'), peer = f.add('peer');
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const credential = Buffer.alloc(64, 65);
  const prepare = f.persistentRegistry.prepareReattachment.bind(f.persistentRegistry);
  f.persistentRegistry.prepareReattachment = async entry => {
    if (entry !== first.entry) return prepare(entry);
    started.resolve(); await resume.promise;
    return { entry, connection: { credential, release() {} } };
  };
  const attaching = f.attachPersistentSessions([first, peer], f.context);
  await started.promise;
  await f.closePersistentSessions([first], f.context);
  resume.resolve();
  await attaching;
  assert.deepEqual(f.starts, ['peer']);
  assert.deepEqual(f.closed, ['closing']);
  assert.ok(credential.every(byte => byte === 0));
  assert.equal(f.errors.length, 0);
});

for (const route of ['manager', 'view', 'keyboard']) test(`confirmed ${route} Close retries a failed helper launch without enabling background retries`,
  { skip: process.platform !== 'win32' }, async () => {
    const { randomUUID } = require('node:crypto');
    const infos = new Map();
    let blocked = true;
    const broker = require('../helpers/broker-helper.cjs').fixture(({ stage, input, reply }) => {
      const info = infos.get(input.toString('ascii', 20));
      reply(stage === 1 ? info : Buffer.alloc(32));
    }, () => blocked ? Object.assign(Error('denied'), { code: 'EACCES' }) : undefined);
    const f = await fixture(broker);
    const selected = Array.from({ length: route === 'manager' ? 5 : 1 }, () => {
      const session = f.add(randomUUID());
      Object.assign(session.entry.terminal.runtime, { port: 12345, protocolVersion: 4 });
      infos.set(session.sessionId, session.entry.terminal.runtime);
      return session;
    });
    if (route !== 'manager') await f.attachPersistentSessions(selected, f.context);
    const terminal = f.collectManagedPersistentSessions()[0].attachedRecord;
    const close = () => route === 'manager' ? f.closePersistentSessions(selected, f.context)
      : route === 'view' ? f.handleRunningConsoleClose(terminal) : terminal.rTerminal.requestPermanentClose();
    const background = () => broker.selection('shutdown').prepare(selected[0].entry.terminal.runtime);
    await assert.rejects(background(), { stage: 'launch' });
    assert.equal(broker.launches.length, 1);
    await close();
    assert.equal(broker.launches.length, 2, 'confirmed Close attempts one new helper even if it still cannot start');
    assert.equal(f.errors.length, selected.length);
    assert.ok(selected.every(session => f.persistentSessionRecords.has(session.sessionId)));
    blocked = false;
    await assert.rejects(background(), { stage: 'launch' });
    assert.equal(broker.launches.length, 2, 'background work remains blocked after the second failure');
    if (route !== 'keyboard') {
      f.chooseConfirmation(() => undefined);
      await close();
      assert.equal(broker.launches.length, 2, 'cancelled confirmation cannot start a helper');
      f.chooseConfirmation(() => 'Close');
    }
    await close();
    assert.equal(broker.launches.length, 3, 'the entire selection shares one successful helper');
    assert.ok(broker.launches.every(launch => launch.args.join(' ') === '--session-requests shutdown'));
    assert.ok(selected.every(session => !f.persistentSessionRecords.has(session.sessionId)));
    assert.equal(broker.native.nativeHostLaunchPaused('/helper'), false);
    assert.equal(f.errors.length, selected.length, 'successful shutdown adds no error');
  });
