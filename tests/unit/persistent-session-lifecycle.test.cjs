const assert = require('node:assert/strict');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');

async function fixture(t, initialSessions = [], startup = {}) {
  const events = [], information = [], warnings = [], errors = [];
  let options = { rPath: '/R', rArgs: [] }, heartbeat, shutdown, discovered = false;
  const registry = {
    hasLegacyPersistence: true, canSaveReplay: true, legacySessions: [], nativeHelper: "/helper",
    discovery: startup.discovery ?? { complete: true },
    discover: async () => {
      events.push('discover');
      if (!discovered) { discovered = true; registry.legacySessions = await startup.discover?.() ?? []; }
      return initialSessions;
    },
    restoreReplay: async entry => { events.push('replay'); return entry; },
    save: async () => { events.push('save'); return true; },
    cleanup: async () => { events.push('cleanup'); return true; },
    dispose() {},
  };
  const disposable = () => ({ dispose() {} });
  const vscode = {
    Disposable: class { constructor(fn) { this.dispose = fn; } },
    workspace: { isTrusted: true, workspaceFolders: [], getConfiguration: () => ({ get: () => true }), onDidChangeConfiguration: disposable },
    window: { terminals: [], tabGroups: { all: [], onDidChangeTabs: disposable },
      onDidOpenTerminal: disposable, onDidChangeActiveTerminal: disposable, onDidCloseTerminal: disposable,
      onDidChangeActiveColorTheme: disposable, showErrorMessage(message) { errors.push(message); },
      showWarningMessage(message) { warnings.push(message); }, showInformationMessage(message) { information.push(message); },
    },
    commands: { registerCommand: disposable, executeCommand() {} },
  };
  const api = loadSource('src/extension.ts', {
    vscode,
    './Terminal/rTerminal': { RTerminal: class { constructor() { events.push('start'); throw new Error('runtime constructor reached'); } }, resolveRTerminalOptions: () => options },
    './Terminal/rTerminal/runtime': { createRuntimeBackend: () => ({ reconnect: runtime => runtime, closeAndWait: () => shutdown() }), isDefaultRuntimeTerminalName: name => /^R Console/.test(name) },
    './Runtime/sessions/persistentSessionRegistry': { PersistentSessionStorage: class { constructor() { return registry; } }, getPersistentSessionRegistryPath: async () => '/registry', hasLivePersistedRuntime: entry => entry.live !== false, getPersistedRuntimePid: terminal => terminal.runtime.pid, isProcessAlive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } } },
    './Runtime/backend/runtimeBackend': { getBundledRustSidecarPath: () => '/helper' },
    './Terminal/rTerminal/legacySessionNotice': { manageLegacySessions: async (_registry, entries) => { events.push('legacy-offer'); await startup.offer?.(entries); }, closeSelectedLegacySession: async (_registry, entry) => { events.push('legacy-close'); registry.legacySessions = registry.legacySessions.filter(item => item !== entry); } },
    './Language/consoleLspClient': { disposeConsoleLspOutputChannel() {} }, './Terminal/history': { disposeHistoryWorker() {} }, './Terminal/rTerminal/options': {},
    './Runtime/sessions/sessionRegistryKey': {}, './Runtime/VSCR': { disposeVscodeRIntegrationForRuntimeSession() {} },
  }, {}, ['createConsoleRecord', 'createRTerminal', 'managePersistentSessions', 'closeConsoleRecordPermanently', 'closeDetachedPersistentSessions', 'persistentSessionRecords', 'rTerminalToRecord', 'attachPersistentSession', 'collectManagedPersistentSessions', 'persistPersistentSessions', 'prunePersistentSessionRegistry', 'forgetPersistentSessionForRecord']);
  const context = { extensionPath: '/extension', extensionUri: { fsPath: '/extension' }, globalStorageUri: { fsPath: '/storage' }, subscriptions: [] };
  const interval = global.setInterval;
  global.setInterval = fn => { heartbeat = fn; return undefined; };
  try { await api.activate(context); }
  finally { global.setInterval = interval; }
  t.after(() => { for (const disposable of context.subscriptions) disposable.dispose(); });
  await new Promise(resolve => setImmediate(resolve));
  const activationEvents = events.splice(0);
  return { ...api, activationEvents, events, information, warnings, errors, context, registry, vscode, heartbeat,
    setShutdown: action => { shutdown = action; },
    invalidOptions: () => { options = undefined; } };
}

for (const layout of ['attached', 'multiple attached', 'mixed', 'detached']) {
  test(`manager uses known ${layout} sessions without replay IO or warning dismissal`, async t => {
    const f = await fixture(t);
    const { session } = require('../helpers/persistent-session.cjs');
    const { createTerminal, nextPrompt } = require('../helpers/submission-terminal.cjs');
    const live = [];
    f.registry.hasLegacyPersistence = false;
    f.registry.discovery = { complete: true };
    f.registry.failure = { message: 'stale replay check failure' };
    f.registry.discover = async () => { f.events.push('discover'); return []; };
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
    assert.deepEqual(f.events, ['discover', 'discover']);
    for (const item of live) {
      assert.equal(item.terminal.inputState.text, item.before);
      assert.equal(item.terminal.inputState.cursorPosition, item.cursor);
      assert.deepEqual(item.commands, item.commandsBefore, 'manager must not submit or interrupt input');
    }
  });
}

test('command activation discovers survivors and the manager never loads replay or saves', async t => {
  const entry = require('../helpers/persistent-session.cjs').session(), f = await fixture(t, [entry]);
  assert.deepEqual(f.activationEvents, ['discover']);
  assert.equal(f.persistentSessionRecords.size, 1);
  f.registry.discovery = { complete: false };
  f.registry.restoreReplay = async () => { throw new Error('manager must not load replay'); };
  f.registry.save = async () => { throw new Error('manager must not save on opening'); };
  f.vscode.window.showWarningMessage = () => new Promise(() => {});
  let picks = 0;
  f.vscode.window.showQuickPick = async (items, options) => {
    picks++; assert.match(options.placeHolder, /discovery incomplete/);
    assert.ok(items.some(item => item.action === 'attach'));
  };
  await f.managePersistentSessions(f.context);
  assert.equal(picks, 1);
  assert.deepEqual(f.events, ['discover']);
});

test('failed discovery retries only on explicit Refresh without notification dismissal', async t => {
  const f = await fixture(t);
  f.registry.discovery = { complete: false };
  f.vscode.window.showWarningMessage = () => new Promise(() => {});
  let picks = 0;
  f.vscode.window.showQuickPick = async items => ++picks === 1 ? items.find(item => item.action === 'refresh') : undefined;
  await f.managePersistentSessions(f.context);
  assert.equal(picks, 2);
  assert.deepEqual(f.events, ['discover', 'discover']);
});

for (const detached of [false, true]) test(`confirmed ${detached ? 'detached' : 'attached'} shutdown immediately awaits persistence cleanup`, async t => {
  const f = await fixture(t);
  let terminate, cleaned;
  const stopped = new Promise(resolve => { terminate = resolve; });
  const cleanup = new Promise(resolve => { cleaned = resolve; });
  f.setShutdown(() => stopped);
  f.registry.save = async () => { throw new Error('shutdown must not save unrelated snapshots'); };
  f.registry.cleanup = async () => { f.events.push('cleanup'); await cleanup; return true; };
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
  f.registry.canSaveReplay = false;
  f.heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['cleanup']);
  f.registry.cleanupRetryable = false;
  f.heartbeat(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['cleanup'], 'pending but paused cleanup cannot schedule more attempts');
});

for (const idleOnReturn of [false, true]) test(`deferred cleanup resumes at the next idle heartbeat while replay saving is paused (idleOnReturn=${idleOnReturn})`, async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  f.registry.hasLegacyPersistence = false;
  f.registry.canSaveReplay = false;
  f.registry.failure = { code: 'ENOSPC' };
  f.persistentSessionRecords.set(entry.terminal.runtime.sessionId, { ...entry, live: false });
  let idle = true, attempts = 0;
  const terminal = { isRunning: () => true, canAutosave: () => idle, getPersistenceRevision: () => 0,
    exportPersistentState() { throw new Error('paused replay must not be rebuilt'); } };
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
  f.registry.cleanup = async canContinue => {
    attempts++;
    if (attempts === 1) {
      await new Promise(resolve => setImmediate(resolve));
      idle = false;
      assert.equal(canContinue(), false);
      idle = idleOnReturn;
      return false;
    }
    assert.equal(canContinue(), true);
    return true;
  };
  await f.persistPersistentSessions(false, true);
  assert.equal(attempts, 1);
  idle = true;
  await f.persistPersistentSessions(false, true);
  assert.equal(attempts, 2, 'deferral must retain the cleanup request despite the paused save');
  await f.persistPersistentSessions(false, true);
  assert.equal(attempts, 2, 'successful cleanup must retire the request');
});

test('empty discovery reports no sessions', async t => {
  const f = await fixture(t);
  await f.managePersistentSessions(f.context);
  assert.match(f.information[0], /No persistent R Console sessions/);
  assert.deepEqual(f.events, ['discover']);
});

test('idle heartbeat and deactivation perform no discovery or replay IO', async t => {
  const f = await fixture(t);
  f.registry.hasLegacyPersistence = false;
  f.heartbeat();
  await new Promise(resolve => setImmediate(resolve));
  await f.deactivate();
  assert.deepEqual(f.events, []);
});

test('autosave waits for a quiet main prompt, postpones subsequent execution, and skips unchanged idle state', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  const { terminal } = require('../helpers/submission-terminal.cjs').createTerminal();
  f.registry.hasLegacyPersistence = false;
  let snapshots = 0;
  terminal.isRunning = () => true;
  terminal.exportPersistentState = () => { snapshots++; return entry.terminal; };
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
  const autosave = () => f.persistPersistentSessions(false, true);
  await autosave();
  assert.equal(snapshots, 1);
  await autosave();
  assert.equal(snapshots, 1, 'unchanged idle consoles must not rebuild their history');

  for (const state of [{ mode: 'executing' }, { promptReady: false }, { promptKind: 'cont' },
    { mode: 'reply' }, { submissionPending: true }, { awaitingExecutionStart: true },
    { submissionQueue: [{}] }, { pendingConsoleInputLines: ['x'] }, { pendingProgrammaticInput: 'x' }]) {
    const original = Object.fromEntries(Object.keys(state).map(key => [key, terminal[key]]));
    Object.assign(terminal, state);
    terminal.persistenceRevision++;
    await autosave();
    assert.equal(snapshots, 1, `must defer for ${JSON.stringify(state)}`);
    Object.assign(terminal, original);
  }
  terminal.runtimeHostAdapter.promptReady = false;
  terminal.runtimeHostAdapter.promptReady = true;
  await autosave();
  assert.equal(snapshots, 1, 'the prompt must settle before saving');
  terminal.persistenceChangedAt = Date.now() - 1001;
  await autosave();
  assert.equal(snapshots, 2, 'save the updated snapshot after execution settles');
  await autosave();
  assert.equal(snapshots, 2);
  terminal.mode = 'executing';
  await f.persistPersistentSessions();
  assert.equal(snapshots, 3, 'an explicit final save can capture a busy console');
});

for (const outcome of ['unchanged', 'changed', 'deferred', 'error']) {
  test(`slow automatic persistence skips overlapping heartbeats and recovers after ${outcome}`, async t => {
    const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
    f.registry.hasLegacyPersistence = false;
    let snapshots = 0, revision = 0, release, saves = 0;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    const terminal = { isRunning: () => true, canAutosave: () => true, getPersistenceRevision: () => revision,
      exportPersistentState: () => { snapshots++; return entry.terminal; } };
    f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
    f.registry.save = async () => {
      if (++saves > 1) return true;
      await gate;
      if (outcome === 'error') throw new Error('save failed');
      return outcome !== 'deferred';
    };
    const saving = f.persistPersistentSessions(false, true).catch(error => error);
    for (let i = 0; i < 3; i++) f.heartbeat();
    assert.equal(snapshots, 1, 'pending persistence must not rebuild the same replay');
    assert.equal(saves, 1);
    if (outcome === 'changed') revision++;
    release();
    const result = await saving;
    if (outcome === 'error') assert.match(result.message, /save failed/);
    else assert.equal(result, undefined);
    await f.persistPersistentSessions(false, true);
    const expected = outcome === 'unchanged' ? 1 : 2;
    assert.equal(snapshots, expected, 'only changed or unsaved replay needs another snapshot');
    assert.equal(saves, expected);
  });
}

test('explicit saves proceed during automatic persistence without allowing another automatic save', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  f.registry.hasLegacyPersistence = false;
  let snapshots = 0, revision = 0, release, saves = 0;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const terminal = { isRunning: () => true, canAutosave: () => true, getPersistenceRevision: () => revision,
    exportPersistentState: () => { snapshots++; return entry.terminal; } };
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
  f.registry.save = async (_entries, canContinue) => {
    if (++saves === 1) { await gate; return true; }
    if (saves === 2) assert.equal(canContinue, undefined);
    return true;
  };
  const saving = f.persistPersistentSessions(false, true);
  revision++;
  await f.persistPersistentSessions();
  assert.equal(snapshots, 2, 'an explicit save must not wait for automatic persistence');
  revision++;
  await f.persistPersistentSessions(false, true);
  assert.equal(snapshots, 2, 'finishing an explicit save must not release the automatic guard');
  release(); await saving;
  await f.persistPersistentSessions(false, true);
  assert.equal(snapshots, 3, 'changes during persistence remain eligible for the next idle save');
});

test('only contributed console commands activate the extension', () => {
  const manifest = require('../../package.json');
  assert.equal(manifest.activationEvents, undefined);
  assert.ok(manifest.contributes.commands.some(entry => entry.command === 'r-console.createTerminal'));
  assert.ok(manifest.contributes.commands.some(entry => entry.command === 'r-console.managePersistentSessions'));
});

test('paused replay saving and retained legacy runtimes do not rebuild unchanged snapshots', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  let snapshots = 0;
  const terminal = { isRunning: () => true, canAutosave: () => true, getPersistenceRevision: () => 0,
    exportPersistentState: () => { snapshots++; return entry.terminal; } };
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
  await f.persistPersistentSessions(false, true);
  for (let i = 0; i < 3; i++) await f.persistPersistentSessions(false, true);
  assert.equal(snapshots, 1);
  assert.deepEqual(f.events, ['save', 'cleanup', 'cleanup', 'cleanup']);

  terminal.getPersistenceRevision = () => 1;
  f.registry.save = async () => { f.registry.canSaveReplay = false; return false; };
  await f.persistPersistentSessions(false, true);
  assert.equal(snapshots, 2);
  for (let i = 0; i < 3; i++) await f.persistPersistentSessions(false, true);
  assert.equal(snapshots, 2, 'paused saves must stop before exporting replay');
  assert.equal(f.events.filter(event => event === 'cleanup').length, 6, 'cleanup remains independent');
  f.registry.canSaveReplay = true;
  f.registry.save = async () => true;
  await f.persistPersistentSessions(false, true);
  assert.equal(snapshots, 3, 'Retry makes the unsaved revision eligible again');
});

for (const openManager of [false, true]) test(`native panel rename is saved without repeated unchanged saves (openManager=${openManager})`, async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  f.registry.hasLegacyPersistence = false;
  let snapshots = 0, saves = 0, savedName;
  const terminal = { isRunning: () => true, canAutosave: () => true, getPersistenceRevision: () => 0,
    preserveTerminalName() {}, exportPersistentState: () => { snapshots++; return entry.terminal; } };
  const panel = { name: 'R Console' };
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, terminal: panel, location: { kind: 'panel' } });
  f.registry.save = async entries => { saves++; savedName = entries[0].terminalName; return true; };
  await f.persistPersistentSessions(false, true);
  panel.name = 'Analysis';
  if (openManager) f.collectManagedPersistentSessions();
  await f.persistPersistentSessions(false, true);
  assert.equal(savedName, 'Analysis');
  assert.equal(saves, 2);
  const exported = snapshots;
  await f.persistPersistentSessions(false, true);
  assert.equal(snapshots, exported);
  assert.equal(saves, 2);
  panel.name = 'R Console';
  if (openManager) f.collectManagedPersistentSessions();
  await f.persistPersistentSessions(false, true);
  assert.equal(savedName, undefined, 'restoring the default name is saved too');
  assert.equal(saves, 3);
});

test('Ctrl+L saves cleared replay at the next idle autosave and preserves the draft', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  const { terminal } = require('../helpers/submission-terminal.cjs').createTerminalWithScreen(t);
  terminal.options = { ...terminal.options, ...entry.terminal.options };
  terminal.runtimeBackend.getReconnectInfo = () => entry.terminal.runtime;
  terminal.backendChildPid = process.pid;
  terminal.replayStartAbsoluteRow = 0;
  const initialReplay = terminal.terminalState = terminal.createReplayTerminal();
  t.after(() => { initialReplay.dispose(); terminal.terminalState.dispose(); });
  const display = terminal.writeEmitter.fire;
  terminal.writeEmitter.fire = text => { terminal.captureTerminalWrite(text); display(text); };
  terminal.captureTerminalWrite("R> print('old output')\r\nold output\r\n");
  terminal.handleInput('draft <- ');
  terminal.handleInput('\x1b[200~42\x1b[201~');
  f.registry.hasLegacyPersistence = false;
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
  let saved, saves = 0;
  f.registry.save = async entries => { saves++; saved = structuredClone(entries[0]); return true; };
  terminal.persistenceChangedAt = Date.now() - 1001;
  await f.persistPersistentSessions(false, true);
  assert.match(saved.terminal.ui.replay.lines.join('\n'), /old output/);
  terminal.handleInput('\x0c');
  await f.persistPersistentSessions(false, true);
  assert.equal(saves, 1, 'clearing still waits for the quiet period');
  terminal.persistenceChangedAt = Date.now() - 1001;
  await f.persistPersistentSessions(false, true);
  assert.equal(saves, 2);
  assert.doesNotMatch(saved.terminal.ui.replay.lines.join('\n'), /old output|draft <- 42/);
  assert.equal(terminal.inputState.text, 'draft <- 42');
  await f.persistPersistentSessions(false, true);
  assert.equal(saves, 2, 'unchanged cleared replay is not saved again');
});

test('an automatic save guard observes execution starting after the snapshot', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  const { terminal } = require('../helpers/submission-terminal.cjs').createTerminal();
  terminal.isRunning = () => true;
  terminal.exportPersistentState = () => entry.terminal;
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
  f.registry.save = async (_entries, canContinue) => {
    assert.equal(canContinue(), true);
    await new Promise(resolve => setImmediate(resolve));
    terminal.mode = 'executing';
    assert.equal(canContinue(), false);
    return false;
  };
  await f.persistPersistentSessions(false, true);
  f.registry.save = async (_entries, canContinue) => { assert.equal(canContinue, undefined); return true; };
  await f.persistPersistentSessions();
});

test('selected attachment requests only its optional replay', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  entry.terminal.options.rPath = '/R';
  entry.runtimeOnly = true;
  f.registry.restoreReplay = async selected => {
    assert.equal(selected, entry);
    f.events.push('replay');
    return entry;
  };
  await assert.rejects(f.attachPersistentSession({ sessionId: entry.terminal.runtime.sessionId, entry }, f.context), /runtime constructor reached/);
  assert.deepEqual(f.events, ['replay', 'start']);
});

test('pending persistence failure stays inside management and retries only on explicit action', async t => {
  const f = await fixture(t);
  f.registry.failure = { message: 'saved replay unavailable' };
  f.registry.retry = () => { f.events.push('retry'); f.registry.failure = undefined; };
  let picks = 0;
  f.vscode.window.showQuickPick = async items => ++picks === 1 ? items.find(item => item.action === 'retryPersistence') : undefined;
  await f.managePersistentSessions(f.context);
  assert.deepEqual(f.events, ['discover', 'retry', 'save']);
  assert.deepEqual(f.warnings, []);
});

test('pending attachment keeps discovered replay out of the save pipeline', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  f.registry.hasLegacyPersistence = false;
  entry.runtimeOnly = true;
  entry.terminal.ui.replay.lines = [];
  const id = entry.terminal.runtime.sessionId;
  f.persistentSessionRecords.set(id, entry);
  const terminal = { isRunning: () => true, canAutosave: () => true, getPersistenceRevision: () => 0, exportPersistentState: () => undefined };
  f.rTerminalToRecord.set(terminal, { sessionId: id, rTerminal: terminal, location: entry.location });
  const [managed] = f.collectManagedPersistentSessions();
  assert.equal(managed.entry.runtimeOnly, true);
  await f.persistPersistentSessions();
  assert.deepEqual(f.events, []);
  terminal.exportPersistentState = () => entry.terminal;
  f.collectManagedPersistentSessions();
  assert.equal(f.persistentSessionRecords.get(id).runtimeOnly, undefined);
  await f.persistPersistentSessions();
  assert.deepEqual(f.events, ['save']);
});

for (const path of ['heartbeat', 'manager prune', 'terminal close']) test(`natural exit requests cleanup through ${path}`, async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  f.registry.hasLegacyPersistence = false;
  entry.live = false;
  const id = entry.terminal.runtime.sessionId;
  f.persistentSessionRecords.set(id, entry);
  if (path === 'manager prune') f.prunePersistentSessionRegistry();
  if (path === 'terminal close') f.forgetPersistentSessionForRecord({ sessionId: id });
  f.heartbeat();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['save']);
  assert.equal(f.persistentSessionRecords.size, 0);
  f.heartbeat();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['save'], 'idle heartbeat must stop after cleanup');
});


for (const outcome of ['ready', 'runtime failure', 'vscode-R failure']) test(`ended-session cleanup follows a fresh runtime's ${outcome}`, async t => {
  const f = await fixture(t);
  const terminal = { attachment: {}, getPid() {}, exportPersistentState() {}, onDidChangePid: () => ({ dispose() {} }) };
  f.createConsoleRecord(terminal, { kind: 'panel' }, true);
  assert.deepEqual(f.events, []);
  terminal.attachment.runtimeReady = outcome !== 'runtime failure';
  if (outcome === 'ready') terminal.attachment.onReady();
  else terminal.attachment.onFailure({ stage: outcome === 'runtime failure' ? 'runtime' : 'vscode-r', message: 'failed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, outcome === 'runtime failure' ? [] : ['cleanup']);
});

test('reattaching an existing console does not schedule startup cleanup', async t => {
  const f = await fixture(t);
  const terminal = { attachment: { runtimeReady: true }, getPid() {}, exportPersistentState() {}, onDidChangePid: () => ({ dispose() {} }) };
  f.createConsoleRecord(terminal, { kind: 'panel' });
  terminal.attachment.onReady();
  assert.deepEqual(f.events, []);
});


for (const protocolVersion of [2, 4]) test(`first activation offers discovered protocol ${protocolVersion} session shutdown without opening the manager`, async t => {
  const old = require('../helpers/persistent-session.cjs').session({ protocolVersion });
  let offered;
  const f = await fixture(t, [], { discover: () => [old], offer: entries => { offered = entries; } });
  assert.deepEqual([...f.activationEvents, ...f.events], ['discover', 'legacy-offer']);
  assert.deepEqual(offered, [old]);
});

for (const stage of ['discovery', 'offer']) test(`a pending startup ${stage} cannot delay activation or a new console`, async t => {
  const old = require('../helpers/persistent-session.cjs').session({ protocolVersion: 2 });
  const pending = new Promise(() => {});
  const f = await fixture(t, [], { discover: () => stage === 'discovery' ? pending : [old], offer: () => pending });
  await assert.rejects(f.createRTerminal(f.context), /runtime constructor reached/);
  assert.equal(f.events.at(-1), 'start');
});

test('startup discovery failure is sanitized and does not block manual discovery or console launch', async t => {
  const f = await fixture(t, [], { discover: () => { throw new SyntaxError('secret registry contents'); } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.errors.length, 1);
  assert.doesNotMatch(f.errors[0], /secret registry contents/);
  await f.managePersistentSessions(f.context);
  await assert.rejects(f.createRTerminal(f.context), /runtime constructor reached/);
  assert.deepEqual(f.events, ['discover', 'start']);
});

for (const failure of [undefined, { message: 'Broker unavailable.' }]) test(`incomplete startup discovery reports once without blocking launch (failure=${!!failure})`, async t => {
  const f = await fixture(t, [], { discovery: { complete: false, failure } });
  f.registry.hasLegacyPersistence = false;
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /Could not check all running R Console sessions/);
  assert.match(f.errors[0], /Manage Persistent Sessions.*refresh/i);
  assert.doesNotMatch(f.errors[0], /undefined/);
  if (failure) assert.ok(f.errors[0].includes(failure.message));
  f.heartbeat();
  f.heartbeat();
  await assert.rejects(f.createRTerminal(f.context), /runtime constructor reached/);
  assert.deepEqual(f.activationEvents, ['discover']);
  assert.deepEqual(f.events, ['start']);
  assert.equal(f.errors.length, 1);
});

test('deactivation suppresses a late startup shutdown offer', async t => {
  let release;
  const f = await fixture(t, [], { discover: () => new Promise(resolve => { release = resolve; }) });
  f.registry.hasLegacyPersistence = false;
  await f.deactivate();
  release([require('../helpers/persistent-session.cjs').session({ protocolVersion: 2 })]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, []);
});


for (const action of ['close', 'closeAll', 'refresh', 'attach']) test(`manager includes incompatible sessions only in close actions (${action})`, async t => {
  const { session } = require('../helpers/persistent-session.cjs');
  const current = session(), old = session({ protocolVersion: 2, cwd: '/old/project' });
  const f = await fixture(t, [current]);
  f.registry.legacySessions = [old];
  f.vscode.window.showWarningMessage = async message => { f.warnings.push(message); return 'Close'; };
  f.setShutdown(() => { f.events.push('current-close'); });
  let menus = 0;
  f.vscode.window.showQuickPick = async (items, options) => {
    if (!options.canPickMany) {
      menus++;
      assert.equal(items.some(item => item.action === 'legacy'), false);
      assert.equal(items.find(item => item.action === 'close').description, '2 running · 1 incompatible');
      assert.equal(items.find(item => item.action === 'closeAll').description, '2 running · 1 incompatible');
      assert.equal(items.find(item => item.action === 'attach').description, '1 detached');
      assert.equal(items.some(item => item.action === 'detach'), false);
      return menus === 1 ? items.find(item => item.action === action) : undefined;
    }
    if (action === 'attach') {
      assert.equal(items.length, 1);
      assert.equal(items[0].session.sessionId, current.terminal.runtime.sessionId);
      return [];
    }
    assert.equal(items.length, 2);
    const incompatible = items.find(item => item.session.sessionId === old.terminal.runtime.sessionId);
    assert.equal(incompatible.description, 'Incompatible — cannot attach; shutdown recommended.');
    assert.equal(incompatible.detail, `cwd: /old/project | session: ${old.terminal.runtime.sessionId}`);
    return [incompatible];
  };
  await f.managePersistentSessions(f.context);
  assert.equal(f.events.includes('legacy-offer'), false, 'manager never repeats the startup popup');
  assert.equal(f.events.includes('legacy-close'), ['close', 'closeAll'].includes(action));
  assert.equal(f.events.includes('current-close'), action === 'closeAll');
  if (action === 'closeAll') assert.match(f.warnings[0], /2.*1 incompatible/);
});

test('incompatible-only manager retains Close, Close All and Refresh after dismissal', async t => {
  const f = await fixture(t), old = require('../helpers/persistent-session.cjs').session({ protocolVersion: 2 });
  f.registry.legacySessions = [old];
  let menus = 0;
  f.vscode.window.showQuickPick = async items => {
    menus++;
    assert.deepEqual(items.map(item => item.action), ['close', 'closeAll', 'refresh']);
    assert.equal(items[0].description, '1 running · 1 incompatible');
    return menus === 1 ? items.find(item => item.action === 'refresh') : undefined;
  };
  await f.managePersistentSessions(f.context);
  assert.equal(menus, 2);
  assert.deepEqual(f.events, ['discover', 'discover']);
});


test('mixed attached and incompatible sessions retain compatible-only detach actions', async t => {
  const f = await fixture(t), { session } = require('../helpers/persistent-session.cjs');
  const current = session(), old = session({ protocolVersion: 2 });
  f.registry.legacySessions = [old];
  const terminal = { isRunning: () => true, canAutosave: () => true, getPersistenceRevision: () => 0, exportPersistentState: () => current.terminal };
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: current.location });
  f.vscode.window.showQuickPick = async (items, options) => {
    if (!options.canPickMany) {
      assert.equal(items.find(item => item.action === 'detach').description, '1 attached');
      assert.equal(items.find(item => item.action === 'detachAll').description, '1 attached');
      assert.equal(items.some(item => item.action === 'attach'), false);
      assert.equal(items.find(item => item.action === 'closeAll').description, '2 running · 1 incompatible');
      return items.find(item => item.action === 'detach');
    }
    assert.equal(items.length, 1);
    assert.equal(items[0].session.sessionId, current.terminal.runtime.sessionId);
    return [];
  };
  await f.managePersistentSessions(f.context);
});
