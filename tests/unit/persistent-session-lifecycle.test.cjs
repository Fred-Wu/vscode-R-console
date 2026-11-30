const assert = require('node:assert/strict');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');

async function fixture(t, initialSessions = []) {
  const events = [], information = [], warnings = [];
  let options = { rPath: '/R', rArgs: [] }, allowReset = true, heartbeat, shutdown;
  const registry = {
    hasLegacyPersistence: true, legacySessions: [],
    discovery: { complete: true },
    load: async () => initialSessions,
    save: async () => { events.push('save'); return true; },
    beginNewSession: async () => { events.push('reset'); return allowReset; },
  };
  const disposable = () => ({ dispose() {} });
  const vscode = {
    Disposable: class { constructor(fn) { this.dispose = fn; } },
    workspace: { isTrusted: true, workspaceFolders: [], getConfiguration: () => ({ get: () => true }), onDidChangeConfiguration: disposable },
    window: { terminals: [], tabGroups: { all: [], onDidChangeTabs: disposable },
      onDidOpenTerminal: disposable, onDidChangeActiveTerminal: disposable, onDidCloseTerminal: disposable,
      onDidChangeActiveColorTheme: disposable, showErrorMessage() {},
      showWarningMessage(message) { warnings.push(message); }, showInformationMessage(message) { information.push(message); },
    },
    commands: { registerCommand: disposable, executeCommand() {} },
  };
  const api = loadSource('src/extension.ts', {
    vscode,
    './Terminal/rTerminal': { RTerminal: class { constructor() { events.push('start'); throw new Error('runtime constructor reached'); } }, resolveRTerminalOptions: () => options },
    './Terminal/rTerminal/runtime': { createRuntimeBackend: () => ({ reconnect: runtime => runtime, closeAndWait: () => shutdown() }), isDefaultRuntimeTerminalName: name => /^R Console/.test(name) },
    './Runtime/sessions/persistentSessionRegistry': { PersistentSessionStorage: class { constructor() { return registry; } }, getPersistentSessionRegistryPath: async () => '/registry', hasLivePersistedRuntime: entry => entry.live !== false, getPersistedRuntimePid: terminal => terminal.runtime.pid },
    './Runtime/backend/runtimeBackend': { getBundledRustSidecarPath: () => '/helper' },
    './Terminal/rTerminal/legacySessionNotice': { showLegacySessionNotice: async () => {} },
    './Language/consoleLspClient': {}, './Terminal/history': {}, './Terminal/rTerminal/options': {},
    './Runtime/sessions/sessionRegistryKey': {}, './Runtime/VSCR': { disposeVscodeRIntegrationForRuntimeSession() {} },
  }, {}, ['createRTerminal', 'managePersistentSessions', 'closeConsoleRecordPermanently', 'closeDetachedPersistentSessions', 'persistentSessionRecords', 'rTerminalToRecord']);
  const context = { extensionPath: '/extension', extensionUri: { fsPath: '/extension' }, globalStorageUri: { fsPath: '/storage' }, subscriptions: [] };
  const interval = global.setInterval;
  global.setInterval = fn => { heartbeat = fn; return undefined; };
  try { await api.activate(context); }
  finally { global.setInterval = interval; }
  t.after(() => { for (const disposable of context.subscriptions) disposable.dispose(); });
  events.length = 0;
  return { ...api, events, information, warnings, context, registry, vscode, heartbeat,
    setShutdown: action => { shutdown = action; },
    rejectReset: () => { allowReset = false; }, invalidOptions: () => { options = undefined; } };
}

for (const layout of ['attached', 'multiple attached', 'mixed', 'detached']) {
  test(`manager uses known ${layout} sessions without persistence IO or warning dismissal`, async t => {
    const f = await fixture(t);
    const { session } = require('../helpers/persistent-session.cjs');
    const { createTerminal, nextPrompt } = require('../helpers/submission-terminal.cjs');
    const live = [];
    f.registry.hasLegacyPersistence = false;
    f.registry.discovery = { complete: false };
    f.registry.savedSessionCheckIncomplete = true;
    f.registry.failure = { message: 'stale replay check failure' };
    f.registry.load = async () => { throw new Error('manager must not reload known sessions'); };
    f.registry.save = async () => { throw new Error('manager must not save on opening'); };
    f.vscode.window.showWarningMessage = () => { throw new Error('manager must not gate known sessions on a notification'); };
    if (layout !== 'detached') {
      for (let i = 0; i < (layout === 'multiple attached' ? 2 : 1); i++) {
        const saved = session();
        const terminalFixture = createTerminal(), terminal = terminalFixture.terminal;
        terminal.options = { ...terminal.options, ...saved.terminal.options };
        terminal.rProcess = { sessionId: saved.terminal.runtime.sessionId };
        terminal.runtimeBackend.getReconnectInfo = () => saved.terminal.runtime;
        terminal.terminalState = terminal.createReplayTerminal();
        t.after(() => terminal.terminalState.dispose());
        terminal.handleInput('x <- 42\r');
        const deadline = Date.now() + 1000;
        while (!terminalFixture.commands.some(command => command.type === 'submit')) {
          assert.ok(Date.now() < deadline, 'first command reaches R');
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        nextPrompt(terminal);
        terminal.handleInput('unsubmitted <- x + 1');
        while (terminal.inputState.text !== 'unsubmitted <- x + 1') {
          assert.ok(Date.now() < deadline, 'second command remains editable');
          await new Promise(resolve => setTimeout(resolve, 1));
        }
        const record = { rTerminal: terminal, location: saved.location };
        f.rTerminalToRecord.set(terminal, record);
        live.push({ ...terminalFixture, before: terminal.inputState.text, cursor: terminal.inputState.cursorPosition,
          commandsBefore: structuredClone(terminalFixture.commands) });
      }
    }
    if (layout === 'mixed' || layout === 'detached') {
      const saved = session();
      f.persistentSessionRecords.set(saved.terminal.runtime.sessionId, saved);
    }
    let picks = 0;
    f.vscode.window.showQuickPick = async (items, options) => {
      assert.equal(options.placeHolder, 'Manage persistent R console sessions');
      assert.equal(items.some(item => item.action === 'attach'), layout === 'mixed' || layout === 'detached');
      assert.equal(items.some(item => item.action === 'detach'), layout !== 'detached');
      return ++picks === 1 ? items.find(item => item.action === 'refresh') : undefined;
    };
    await f.managePersistentSessions(f.context);
    assert.equal(picks, 2, 'both opening and Refresh use the live session list');
    assert.deepEqual(f.events, []);
    for (const item of live) {
      assert.equal(item.terminal.inputState.text, item.before);
      assert.equal(item.terminal.inputState.cursorPosition, item.cursor);
      assert.deepEqual(item.commands, item.commandsBefore, 'manager must not submit or interrupt input');
    }
  });
}

test('activation restores detached sessions once without a manager reload or warning gate', async t => {
  const entry = require('../helpers/persistent-session.cjs').session(), f = await fixture(t, [entry]);
  f.registry.discovery = { complete: false };
  f.registry.load = async () => { throw new Error('manager must not repeat activation discovery'); };
  f.registry.save = async () => { throw new Error('manager must not save on opening'); };
  f.vscode.window.showWarningMessage = () => { throw new Error('discovery status must not hide available sessions'); };
  let picks = 0;
  f.vscode.window.showQuickPick = async items => { picks++; assert.ok(items.some(item => item.action === 'attach')); };
  await f.managePersistentSessions(f.context);
  assert.equal(picks, 1);
});

for (const recoveredWhileOpen of [false, true]) test(`empty-window Retry preserves recovery without rechecking known sessions (recovered=${recoveredWhileOpen})`, async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  f.registry.discovery = { complete: false };
  f.registry.nativeHelper = '/helper';
  let retried = false, loads = 0, picks = 0;
  f.registry.retry = () => { retried = true; };
  f.registry.load = async () => {
    assert.equal(retried, true, 'only explicit recovery may repeat activation discovery');
    loads++; return [entry];
  };
  f.vscode.window.showWarningMessage = () => {
    if (recoveredWhileOpen) f.persistentSessionRecords.set(entry.terminal.runtime.sessionId, entry);
    return 'Retry';
  };
  f.vscode.window.showQuickPick = async items => { picks++; assert.ok(items.some(item => item.action === 'attach')); };
  await f.managePersistentSessions(f.context);
  assert.equal(loads, recoveredWhileOpen ? 0 : 1);
  assert.equal(picks, 1);
});

for (const detached of [false, true]) test(`confirmed ${detached ? 'detached' : 'attached'} shutdown immediately awaits persistence cleanup`, async t => {
  const f = await fixture(t);
  let terminate, cleaned;
  const stopped = new Promise(resolve => { terminate = resolve; });
  const cleanup = new Promise(resolve => { cleaned = resolve; });
  f.setShutdown(() => stopped);
  f.registry.save = async () => { f.events.push('cleanup'); await cleanup; return true; };
  const record = { sessionId: 'closing', pidSubscription: { dispose() {} },
    rTerminal: { forceClose: () => stopped, attachment: {}, setVscodeRSessionTerminal() {} } };
  const pending = detached
    ? f.closeDetachedPersistentSessions([{ sessionId: 'closing', entry: { terminal: { runtime: {} } } }], f.context)
    : f.closeConsoleRecordPermanently(record);
  let completed = false; void pending.then(() => { completed = true; });
  assert.deepEqual(f.events, []);
  terminate(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['cleanup']);
  assert.equal(completed, false);
  cleaned(); await pending;
  assert.equal(completed, true);
});

test('a valid new-console request resets obsolete persistence before starting the runtime', async t => {
  const f = await fixture(t);
  await assert.rejects(f.createRTerminal(f.context), /runtime constructor reached/);
  assert.deepEqual(f.events, ['reset', 'start']);
});

test('failed cleanup prevents a new runtime from starting', async t => {
  const f = await fixture(t); f.rejectReset();
  await f.createRTerminal(f.context);
  assert.deepEqual(f.events, ['reset']);
});

for (const blocked of ['untrusted', 'invalid R options']) {
  test(`an invalid console request does not discard old files (${blocked})`, async t => {
    const f = await fixture(t);
    if (blocked === 'untrusted') f.vscode.workspace.isTrusted = false; else f.invalidOptions();
    await f.createRTerminal(f.context);
    assert.deepEqual(f.events, []);
  });
}

test('heartbeat handles old-session exit without any current console and stops when cleanup is complete', async t => {
  const f = await fixture(t);
  f.heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['save']);
  f.registry.hasLegacyPersistence = false;
  f.heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['save']);
});

test('heartbeat retries pending current-protocol cleanup without treating the stopped session as running', async t => {
  const f = await fixture(t);
  f.registry.hasLegacyPersistence = false;
  f.registry.hasPendingCleanup = true;
  f.registry.cleanupRetryable = true;
  f.heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['save']);
  f.registry.cleanupRetryable = false;
  f.heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['save'], 'pending but paused cleanup cannot schedule more attempts');
});

for (const scenario of ['empty', 'pending cleanup', 'failed discovery', 'unreadable saved sessions']) {
  test(`management distinguishes ${scenario} without starting a console`, async t => {
    const f = await fixture(t);
    if (scenario === 'pending cleanup') f.registry.hasPendingCleanup = true;
    if (scenario === 'failed discovery') f.registry.discovery = { complete: false };
    if (scenario === 'unreadable saved sessions') {
      f.registry.savedSessionCheckIncomplete = true;
      f.registry.failure = { operation: 'read', message: 'R Console could not read saved session data (EACCES).' };
    }
    await f.managePersistentSessions(f.context);
    if (scenario === 'empty') assert.match(f.information[0], /No persistent R Console sessions were found for this workspace/);
    else if (scenario === 'pending cleanup') assert.match(f.warnings[0], /No persistent.*cleanup is pending/);
    else {
      assert.match(f.warnings[0], /could not check for persistent sessions/);
      assert.equal(f.information.length, 0);
      assert.doesNotMatch(f.warnings[0], /No persistent R Console sessions were found/);
    }
    assert.ok(!f.events.includes('start'));
  });
}
