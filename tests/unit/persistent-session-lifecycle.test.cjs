const assert = require('node:assert/strict');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');
const { runtimeOnlyTerminal } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');

async function fixture(t, initialSessions = [], startup = {}) {
  const events = [], information = [], warnings = [], errors = [];
  let options = { rPath: '/R', rArgs: [] }, heartbeat, shutdown, discovered = false;
  const registry = startup.registry ?? {
    runtimeSelection: () => ({}), beginClose: () => () => {}, legacySessions: [], nativeHelper: "/helper",
    discovery: startup.discovery ?? { complete: true },
    discover: async () => {
      events.push('discover');
      if (!discovered) { discovered = true; registry.legacySessions = await startup.discover?.() ?? []; }
      return initialSessions;
    },
    clearReplay: async () => { events.push('clear-replay'); },
    restoreReplay: async entry => { events.push('replay'); return entry; },
    save: async () => { events.push('save'); return true; },
    cleanup: async () => { events.push('cleanup'); return true; },
    retryRegistration() {},
    removeEndedSession: async entry => { events.push('remove ' + entry.terminal.runtime.sessionId); },
    isDisposed: false,
    dispose() { this.isDisposed = true; },
  };
  registry.prepareReattachment ??= async entry => ({ entry: await registry.restoreReplay(entry), connection: { info: entry.terminal.runtime, credential: Buffer.alloc(64, 97) } });
  const disposable = () => ({ dispose() {} });
  const vscode = {
    Uri: { joinPath: (base, ...parts) => ({ fsPath: [base.fsPath, ...parts].join('/') }) },
    Disposable: class { constructor(fn) { this.dispose = fn; } },
    workspace: { isTrusted: true, workspaceFolders: [], getConfiguration: () => ({ get: () => true }), onDidChangeConfiguration: disposable },
    window: { terminals: [], tabGroups: { all: [], onDidChangeTabs: disposable },
      onDidOpenTerminal: disposable, onDidChangeActiveTerminal: disposable, onDidCloseTerminal: disposable,
      onDidChangeActiveColorTheme: disposable, showErrorMessage(message) { errors.push(message); },
      createTerminal(options) { return { name: options.name, show() {}, dispose() {} }; },
      showWarningMessage(message) { warnings.push(message); },
      showInformationMessage(message, ...actions) { information.push(message); return startup.information?.(message, ...actions); },
    },
    commands: { registerCommand: disposable, executeCommand() {} },
  };
  const api = loadSource('src/extension.ts', {
    vscode,
    './Terminal/rTerminal': { RTerminal: startup.Terminal ?? class { constructor() { events.push('start'); throw new Error('runtime constructor reached'); } }, resolveRTerminalOptions: () => options },
    './Terminal/rTerminal/runtime': { createRuntimeBackend: () => ({ reconnect: runtime => runtime, closeAndWait: () => shutdown() }), isDefaultRuntimeTerminalName: name => /^R Console/.test(name) },
    './Runtime/sessions/persistentSessionRegistry': { runtimeOnlyTerminal, PersistentSessionStorage: class { constructor() { return registry; } }, getPersistentSessionRegistryPath: async () => '/registry', hasLivePersistedRuntime: entry => entry.live !== false, getPersistedRuntimePid: terminal => terminal.runtime.pid, isProcessAlive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } } },
    './Runtime/backend/runtimeBackend': { getBundledRustSidecarPath: () => '/helper' },
    './Terminal/rTerminal/legacySessionNotice': { manageLegacySessions: async (_registry, entries) => { events.push('legacy-offer'); await startup.offer?.(entries); }, closeSelectedLegacySession: async (_registry, entry) => { events.push('legacy-close'); registry.legacySessions = registry.legacySessions.filter(item => item !== entry); } },
    './Language/consoleLspClient': { disposeConsoleLspOutputChannel() {} }, './Terminal/history': { disposeHistoryWorker() {} }, './Terminal/rTerminal/options': { windowsAttachmentOptions: async () => options },
    './Runtime/sessions/sessionRegistryKey': {}, './Runtime/VSCR': { disposeVscodeRIntegrationForRuntimeSession() {} },
  }, startup.platform ? { 'process.platform': JSON.stringify(startup.platform) } : {}, ['createConsoleRecord', 'createRTerminal', 'managePersistentSessions', 'closeConsoleRecordPermanently', 'closeDetachedPersistentSession', 'persistentSessionRecords', 'rTerminalToRecord', 'attachPersistentSessions', 'attachPersistentSession', 'collectManagedPersistentSessions', 'persistPersistentSessions', 'prunePersistentSessionRegistry', 'forgetPersistentSessionForRecord', 'detachPersistentSessions', 'handleRunningConsoleClose', 'handleTerminalClose', 'pendingTerminalCleanups']);
  const context = { extensionPath: '/extension', extensionUri: { fsPath: '/extension' }, globalStorageUri: { fsPath: '/storage' }, subscriptions: [] };
  const interval = global.setInterval;
  global.setInterval = fn => { heartbeat = fn; return undefined; };
  try { await api.activate(context); }
  finally { global.setInterval = interval; }
  t.after(() => { for (const disposable of context.subscriptions) disposable.dispose(); });
  await new Promise(resolve => setImmediate(resolve));
  const activationEvents = events.splice(0);
  return { ...api, activationEvents, events, information, warnings, errors, context, registry, vscode, heartbeat,
    attachPersistentSession: (session, context) => api.attachPersistentSession(session, context, new AbortController().signal, {
      resolveOptions: async () => options, mismatch: () => assert.fail('unexpected R path change'),
    }),
    setShutdown: action => { shutdown = action; },
    invalidOptions: () => { options = undefined; } };
}

for (const layout of ['attached', 'multiple attached', 'mixed', 'detached']) {
  test(`manager uses known ${layout} sessions without replay IO or warning dismissal`, async t => {
    const f = await fixture(t);
    const { session } = require('../helpers/persistent-session.cjs');
    const { createTerminal, nextPrompt } = require('../helpers/submission-terminal.cjs');
    const live = [];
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
        terminal.buildTerminalReplay = () => assert.fail('listing sessions must not traverse scrollback');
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
  const entry = require('../helpers/persistent-session.cjs').session({ sessionId: 'closing' });
  f.persistentSessionRecords.set('closing', entry);
  f.registry.removeEndedSession = async selected => { assert.equal(selected, entry); f.events.push('cleanup'); await cleanup; };
  const record = { sessionId: 'closing', pidSubscription: { dispose() {} },
    rTerminal: { forceClose: () => stopped, attachment: {}, setVscodeRSessionTerminal() {} } };
  const pending = detached
    ? f.closeDetachedPersistentSession({ sessionId: 'closing', entry }, f.context)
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

test('empty discovery reports no sessions', async t => {
  const f = await fixture(t);
  await f.managePersistentSessions(f.context);
  assert.match(f.information[0], /No persistent R Console sessions/);
  assert.deepEqual(f.events, ['discover']);
});

test('empty Windows discovery reports no sessions after an unrelated helper launch failure', async t => {
  const { fixture: brokerFixture } = require('../helpers/broker-helper.cjs');
  const helper = brokerFixture(() => assert.fail('unexpected helper request'),
    () => Object.assign(new Error('launch denied'), { code: 'EPERM' }));
  await assert.rejects(helper.selection().prepare(require('../helpers/persistent-session.cjs').session().terminal.runtime));
  const { RuntimeSessionReconnectStore } = loadSource('src/Runtime/sessions/sessionReconnectStore.ts', {
    fs: { promises: { readdir: async () => ['Rterm', 'vscode-r-sess-123'] } },
    './sessionBroker': helper.broker,
  }, { 'process.platform': '"win32"' });
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { './sessionFailure': helper.native });
  const file = require('node:path').join(require('node:os').tmpdir(), require('node:crypto').randomUUID(), 'registry.json');
  const registry = new PersistentSessionStorage(file, undefined, undefined, '/helper', new RuntimeSessionReconnectStore('/helper'));
  t.after(() => registry.dispose());
  const f = await fixture(t, [], { registry, platform: 'win32' });
  f.vscode.window.showQuickPick = () => assert.fail('empty discovery should show the information message');
  await f.managePersistentSessions(f.context);
  assert.match(f.information[0], /No persistent R Console sessions/);
  assert.equal(helper.launches.length, 1);
  assert.equal(helper.native.nativeHostLaunchPaused('/helper'), true);
});

test('activation and idle usage create no replay timer or replay IO', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  const terminal = { attachment: {}, getPid() {}, onDidChangePid: () => ({ dispose() {} }),
    isRunning: () => true, getPersistentSessionMetadata: () => entry.terminal, preserveTerminalName() {} };
  f.createConsoleRecord(terminal, entry.location);
  assert.equal(f.heartbeat, undefined);
  f.collectManagedPersistentSessions();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(f.events, []);
});

function lifecycleRecord(f, entry) {
  const terminal = {
    attachment: {}, getPid() {}, onDidChangePid: () => ({ dispose() {} }),
    isRunning: () => true, getPersistentSessionMetadata: () => entry.terminal, exportPersistentState: () => entry.terminal,
    detachPersistentSession: () => entry.terminal, preserveTerminalName() {},
    setVscodeRSessionTerminal() {}, dispose: async () => {},
  };
  return f.createConsoleRecord(terminal, entry.location);
}

test('detach saves only the selected replay and awaits the bounded save', async t => {
  const f = await fixture(t), { session } = require('../helpers/persistent-session.cjs');
  const entry = session();
  entry.location = { kind: 'editor', viewColumn: 2 };
  const selected = lifecycleRecord(f, entry);
  selected.terminalName = entry.terminalName;
  lifecycleRecord(f, session());
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const began = new Promise(resolve => { started = resolve; });
  f.registry.save = async entries => {
    assert.deepEqual(entries.map(row => row.terminal.runtime.sessionId), [entry.terminal.runtime.sessionId]);
    assert.deepEqual(entries[0].terminal.ui.replay.lines, ['R> x <- 42']);
    f.events.push('save'); started(); await gate; return true;
  };
  const pending = f.detachPersistentSessions(f.collectManagedPersistentSessions().filter(row => row.attachedRecord === selected));
  let done = false; void pending.then(() => { done = true; });
  await began; assert.equal(done, false);
  release(); await pending;
  assert.deepEqual(f.events, ['save']);
  assert.equal(f.rTerminalToRecord.size, 1);
  const id = entry.terminal.runtime.sessionId;
  const metadata = { terminal: runtimeOnlyTerminal(entry.terminal), location: entry.location,
    terminalName: entry.terminalName, runtimeOnly: true };
  assert.deepEqual(f.persistentSessionRecords.get(id), metadata);
  f.registry.discover = async () => [{ terminal: metadata.terminal, location: { kind: 'panel' }, runtimeOnly: true }];
  f.vscode.window.showQuickPick = async () => undefined;
  await f.managePersistentSessions(f.context);
  assert.deepEqual(f.persistentSessionRecords.get(id), metadata);
});

test('deactivation captures a busy console immediately and does not resave an unchanged detach', async t => {
  const f = await fixture(t), { session } = require('../helpers/persistent-session.cjs');
  const detached = session(), active = session();
  const record = lifecycleRecord(f, detached);
  const busy = lifecycleRecord(f, active);
  busy.rTerminal.mode = 'executing';
  const saved = [];
  f.registry.save = async (entries, canContinue) => {
    assert.ok(canContinue());
    assert.ok(canContinue.deadline - Date.now() <= 4500, 'save and disposal share the deactivation deadline');
    saved.push(entries.map(row => row.terminal.runtime.sessionId));
    return true;
  };
  await f.detachPersistentSessions(f.collectManagedPersistentSessions().filter(row => row.attachedRecord === record));
  await f.deactivate();
  assert.deepEqual(saved, [[detached.terminal.runtime.sessionId], [active.terminal.runtime.sessionId]]);
});

for (const platform of ['linux', 'win32']) test(`deactivation during a confirmed Close skips its replay and waits for cleanup on ${platform}`, async t => {
  const f = await fixture(t, [], { platform });
  const { session } = require('../helpers/persistent-session.cjs');
  const { SessionAttachment } = loadSource('src/Runtime/sessions/sessionAttachment.ts');
  const entry = session(), peer = session();
  const record = lifecycleRecord(f, entry);
  lifecycleRecord(f, peer);
  record.rTerminal.attachment = new SessionAttachment();
  record.rTerminal.exportPersistentState = () => assert.fail('closing view exported replay');
  const started = Promise.withResolvers(), stopped = Promise.withResolvers(), cleanup = Promise.withResolvers();
  record.rTerminal.forceClose = () => { started.resolve(); return stopped.promise; };
  const saved = [];
  f.registry.save = async rows => { saved.push(...rows.map(row => row.terminal.runtime.sessionId)); return true; };
  f.registry.removeEndedSession = async () => { await cleanup.promise; };
  const closing = record.rTerminal.requestPermanentClose();
  await started.promise;
  const deactivating = f.deactivate();
  stopped.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved, [peer.terminal.runtime.sessionId]);
  assert.equal(f.registry.isDisposed, false);
  cleanup.resolve();
  await Promise.all([closing, deactivating]);
  assert.equal(f.registry.isDisposed, true);
  assert.deepEqual(f.errors, []);
});

test('deactivation without console snapshots does not save or discover', async t => {
  const f = await fixture(t);
  await f.deactivate();
  assert.deepEqual(f.events, []);
});

test('only contributed console commands activate the extension', () => {
  const manifest = require('../../package.json');
  assert.equal(manifest.activationEvents, undefined);
  assert.ok(manifest.contributes.commands.some(entry => entry.command === 'r-console.createTerminal'));
  assert.ok(manifest.contributes.commands.some(entry => entry.command === 'r-console.managePersistentSessions'));
});

for (const openManager of [false, true]) test(`native panel rename is saved at each eligible lifecycle event (openManager=${openManager})`, async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  let snapshots = 0, saves = 0, savedName;
  const terminal = { isRunning: () => true, getPersistentSessionMetadata: () => entry.terminal,
    preserveTerminalName() {}, exportPersistentState: () => { snapshots++; return entry.terminal; } };
  const panel = { name: 'R Console' };
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, terminal: panel, location: { kind: 'panel' } });
  f.registry.save = async entries => { saves++; savedName = entries[0].terminalName; return true; };
  await f.persistPersistentSessions();
  panel.name = 'Analysis';
  if (openManager) f.collectManagedPersistentSessions();
  await f.persistPersistentSessions();
  assert.equal(savedName, 'Analysis');
  assert.equal(saves, 2);
  const exported = snapshots;
  await f.persistPersistentSessions();
  assert.equal(snapshots, exported + 1, 'each lifecycle event captures current replay');
  assert.equal(saves, 3, 'each new lifecycle event saves its current snapshot');
  panel.name = 'R Console';
  if (openManager) f.collectManagedPersistentSessions();
  await f.persistPersistentSessions();
  assert.equal(savedName, undefined, 'restoring the default name is saved too');
  assert.equal(saves, 4);
});

test('Ctrl+L saves cleared replay at the next lifecycle save and preserves the draft', async t => {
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
  f.rTerminalToRecord.set(terminal, { rTerminal: terminal, location: entry.location });
  let saved, saves = 0;
  f.registry.save = async entries => { saves++; saved = structuredClone(entries[0]); return true; };
  await f.persistPersistentSessions();
  assert.match(saved.terminal.ui.replay.lines.join('\n'), /old output/);
  terminal.handleInput('\x0c');
  assert.equal(saves, 1, 'clearing does not save during normal use');
  await f.persistPersistentSessions();
  assert.equal(saves, 2);
  assert.doesNotMatch(saved.terminal.ui.replay.lines.join('\n'), /old output|draft <- 42/);
  assert.equal(terminal.inputState.text, 'draft <- 42');
  await f.persistPersistentSessions();
  assert.equal(saves, 3, 'the next lifecycle event saves cleared replay too');
});

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`Change R Path opens the current executable setting once and keeps both sessions on ${platform}`, async t => {
    const f = await fixture(t, [], { platform });
    const { session } = require('../helpers/persistent-session.cjs');
    const commands = [];
    for (const entry of [session(), session()]) {
      entry.terminal.options.rPath = '/previous/R';
      f.persistentSessionRecords.set(entry.terminal.runtime.sessionId, entry);
    }
    f.vscode.window.showWarningMessage = async () => 'Change R Path';
    f.vscode.commands.executeCommand = async (...args) => { commands.push(args); };
    await f.attachPersistentSessions(f.collectManagedPersistentSessions(), f.context);
    assert.deepEqual(commands, [['workbench.action.openSettings', 'r.executablePath']]);
    assert.equal(f.persistentSessionRecords.size, 2);
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.errors, []);
  });

  test(`one R path warning covers only mismatched sessions on ${platform}`, { timeout: 5000 }, async t => {
    const { session } = require('../helpers/persistent-session.cjs');
    const first = session(), second = session(), matching = session(), cancelled = session();
    const entries = [first, second, matching, cancelled];
    const f = await replayAttachmentFixture(t, entries, platform);
    for (const entry of entries) {
      if (entry !== matching) entry.terminal.options.rPath = '/previous/R';
      f.persistentSessionRecords.set(entry.terminal.runtime.sessionId, entry);
    }
    const prompt = Promise.withResolvers(), answer = Promise.withResolvers();
    f.vscode.window.showWarningMessage = message => {
      f.warnings.push(message);
      prompt.resolve();
      return answer.promise;
    };
    f.setShutdown(async () => {});
    const sessions = f.collectManagedPersistentSessions();
    const attaching = f.attachPersistentSessions(sessions, f.context);
    await prompt.promise;
    const terminal = await f.created.get(matching.terminal.runtime.sessionId).promise;
    terminal.attachment.runtimeReady = true;
    terminal.attachment.ready();
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0], /3 selected/);
    await f.detachPersistentSessions(sessions.filter(item => item.sessionId === cancelled.terminal.runtime.sessionId));
    answer.resolve('Close R Sessions');
    await attaching;
    await Promise.all([...f.pendingTerminalCleanups]);
    assert.deepEqual([...f.persistentSessionRecords.keys()], [matching, cancelled].map(entry => entry.terminal.runtime.sessionId));
    assert.equal(f.launches.length, platform === 'win32' ? 1 : 0);
    assert.deepEqual(f.errors, []);
  });

  test(`detach and deactivation preserve a pending restoration on ${platform}`, async t => {
    const f = await fixture(t, [], { platform });
    const entry = require('../helpers/persistent-session.cjs').session();
    const record = lifecycleRecord(f, entry);
    const sessions = f.collectManagedPersistentSessions();
    record.rTerminal.attachment.runtimeReady = false;
    record.rTerminal.exportPersistentState = () => assert.fail('pending view captured replay');
    record.rTerminal.detachPersistentSession = () => 'pending';
    await f.persistPersistentSessions();
    await f.detachPersistentSessions(sessions);
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.events, []);
    assert.equal(f.rTerminalToRecord.size, 0);
    assert.ok(f.persistentSessionRecords.has(entry.terminal.runtime.sessionId));
  });
}

test('selected Unix attachment requests only its optional replay', async t => {
  const f = await fixture(t, [], { platform: 'linux' }), entry = require('../helpers/persistent-session.cjs').session();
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

for (const reason of ['deactivation', 'registry disposal']) {
  test(`${reason} during Windows preparation cancels terminal creation and clears late secrets`, async t => {
    const f = await fixture(t, [], { platform: 'win32' });
    const entry = require('../helpers/persistent-session.cjs').session();
    entry.terminal.options.rPath = '/R';
    const helper = Promise.withResolvers();
    const credential = Buffer.alloc(64, 65);
    let released = false;
    f.registry.prepareReattachment = () => { f.events.push('prepare'); return helper.promise; };
    const attaching = f.attachPersistentSession({ sessionId: entry.terminal.runtime.sessionId, entry }, f.context);
    await Promise.resolve();
    assert.deepEqual(f.events, ['prepare']);
    const cleanup = Promise.withResolvers();
    f.pendingTerminalCleanups.add(cleanup.promise);
    const deactivating = reason === 'deactivation' ? f.deactivate() : f.registry.dispose();
    try {
      helper.resolve({ entry, connection: { info: entry.terminal.runtime, credential, release() { released = true; } } });
      assert.deepEqual(await attaching, { status: 'cancelled' });
    } finally {
      cleanup.resolve();
      await deactivating;
    }
    assert.deepEqual(f.events, ['prepare']);
    assert.equal(f.rTerminalToRecord.size, 0);
    assert.ok(credential.every(byte => byte === 0) && released);
  });
}

test('pending cleanup stays inside management and retries only on explicit action', async t => {
  const f = await fixture(t);
  f.registry.failure = { message: 'file cleanup unavailable' };
  f.registry.hasPendingCleanup = true;
  let picks = 0;
  f.vscode.window.showQuickPick = async items => ++picks === 1 ? items.find(item => item.action === 'retryCleanup') : undefined;
  await f.managePersistentSessions(f.context);
  assert.deepEqual(f.events, ['discover', 'cleanup']);
  assert.deepEqual(f.warnings, []);
});

test('pending attachment keeps discovered replay out of the save pipeline', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  entry.runtimeOnly = true;
  entry.terminal.ui.replay.lines = [];
  const id = entry.terminal.runtime.sessionId;
  f.persistentSessionRecords.set(id, entry);
  const terminal = { isRunning: () => true, getPersistentSessionMetadata: () => undefined, exportPersistentState: () => undefined };
  f.rTerminalToRecord.set(terminal, { sessionId: id, rTerminal: terminal, location: entry.location });
  const [managed] = f.collectManagedPersistentSessions();
  assert.equal(managed.entry.runtimeOnly, true);
  await f.persistPersistentSessions();
  assert.deepEqual(f.events, []);
  const captured = structuredClone(entry.terminal);
  captured.ui.replay.lines = ['R> x <- 24'];
  delete captured.runtime.pid; // Older state can carry the PID in the UI snapshot.
  terminal.exportPersistentState = () => captured;
  f.registry.save = async entries => {
    assert.deepEqual(entries[0].terminal.ui.replay.lines, ['R> x <- 24']);
    f.events.push('save');
    return true;
  };
  f.collectManagedPersistentSessions();
  assert.equal(f.persistentSessionRecords.get(id).runtimeOnly, true);
  await f.persistPersistentSessions();
  assert.equal(f.persistentSessionRecords.get(id).runtimeOnly, true);
  assert.deepEqual(f.persistentSessionRecords.get(id).terminal.ui.replay.lines, []);
  assert.equal(f.persistentSessionRecords.get(id).terminal.ui.backendChildPid, entry.terminal.runtime.pid);
  assert.deepEqual(f.events, ['save']);
});

for (const path of ['manager prune', 'terminal close']) test(`natural exit immediately cleans replay through ${path}`, async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  entry.live = false;
  const id = entry.terminal.runtime.sessionId;
  f.persistentSessionRecords.set(id, entry);
  if (path === 'manager prune') f.prunePersistentSessionRegistry();
  else {
    const record = lifecycleRecord(f, entry);
    record.sessionId = id;
    record.rTerminal.requiresCloseConfirmation = () => false;
    await f.handleRunningConsoleClose(record);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, [path === 'manager prune' ? 'cleanup' : 'remove ' + id]);
  assert.equal(f.persistentSessionRecords.size, 0);
  assert.equal(f.heartbeat, undefined);
});

for (const outcome of ['ready', 'runtime failure', 'vscode-R failure']) test(`ended-session cleanup follows a fresh runtime's ${outcome}`, async t => {
  const f = await fixture(t);
  const terminal = { attachment: {}, getPid() {}, isRunning: () => true, getPersistentSessionMetadata() {}, onDidChangePid: () => ({ dispose() {} }) };
  f.createConsoleRecord(terminal, { kind: 'panel' }, true);
  assert.deepEqual(f.events, []);
  terminal.attachment.runtimeReady = outcome !== 'runtime failure';
  if (outcome === 'ready') terminal.attachment.onReady();
  else terminal.attachment.onFailure({ stage: outcome === 'runtime failure' ? 'runtime' : 'vscode-r', message: 'failed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, outcome === 'runtime failure' ? [] : ['cleanup']);
});

test('confirmed close during registration waits for verified exit and removes the startup replay', async t => {
  const runtime = require('../helpers/persistent-session.cjs').session().terminal.runtime;
  const registration = Promise.withResolvers(), exit = Promise.withResolvers();
  class StartingTerminal {
    attachment = {};
    constructor(_options, _path, _restore, _name, _history, _attachment, register) { this.register = register; }
    onDidChangePid() { return { dispose() {} }; }
    getPid() { return runtime.pid; }
    isRunning() { return true; }
    getTerminalName() { return 'R Console'; }
    setVscodeRSessionTerminal() {}
    getPersistentSessionMetadata() {}
    forceClose() { return exit.promise; }
  }
  const f = await fixture(t, [], { Terminal: StartingTerminal });
  f.registry.registerRuntime = () => registration.promise;
  await f.createRTerminal(f.context);
  const [terminal] = f.rTerminalToRecord.keys();
  const registering = terminal.register(runtime);
  const closing = terminal.requestPermanentClose();
  assert.deepEqual(f.events, []);
  exit.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, [], 'wait for any replay file still being created');
  registration.resolve();
  await Promise.all([registering, closing]);
  assert.deepEqual(f.events, ['remove ' + runtime.sessionId]);
});

for (const route of ['keyboard', 'view']) test(`closing a startup view during ${route} shutdown preserves an explicit retry`, async t => {
  const started = Promise.withResolvers(), shutdown = Promise.withResolvers();
  let attempts = 0, disposals = 0, closing = false, live = true;
  class StartingTerminal {
    attachment = {};
    onDidChangePid() { return { dispose() {} }; }
    getPid() {}
    getPersistentSessionMetadata() {}
    getTerminalName() { return 'R Console'; }
    preserveTerminalName() {}
    setVscodeRSessionTerminal() {}
    reattachToNewTerminal() {}
    isRunning() { return live && !closing; }
    requiresCloseConfirmation() { return this.isRunning(); }
    async dispose() { disposals++; }
    async forceClose() {
      closing = true;
      try {
        if (++attempts === 1) { started.resolve(); await shutdown.promise; }
        live = false;
      } finally { closing = false; }
    }
  }
  const f = await fixture(t, [], { Terminal: StartingTerminal });
  f.vscode.window.showWarningMessage = async () => 'Close';
  await f.createRTerminal(f.context);
  const [record] = f.rTerminalToRecord.values(), terminal = record.rTerminal;
  const first = route === 'keyboard' ? terminal.requestPermanentClose() : f.handleTerminalClose(record.terminal);
  await started.promise;
  const closedView = record.terminal;
  const viewClose = f.handleTerminalClose(closedView);
  shutdown.reject(Error('startup connection unavailable'));
  await Promise.all([first, viewClose]);
  assert.equal(f.rTerminalToRecord.get(terminal), record, 'failed shutdown must keep the console record');
  assert.ok(record.terminal && record.terminal !== closedView, 'the live console must regain a view');
  assert.equal(disposals, 0);
  assert.equal(f.errors.length, 1);
  await terminal.requestPermanentClose();
  assert.equal(attempts, 2);
  assert.equal(live, false);
  assert.equal(f.rTerminalToRecord.size, 0);
});

test('a new R process that exits before vscode-R is ready cleans up its own replay', async t => {
  const f = await fixture(t), entry = require('../helpers/persistent-session.cjs').session();
  const terminal = { attachment: {}, getPid() {}, onDidChangePid: () => ({ dispose() {} }),
    isRunning: () => true, getPersistentSessionMetadata: () => entry.terminal,
    requiresCloseConfirmation: () => false, setVscodeRSessionTerminal() {}, dispose: async () => {} };
  const record = f.createConsoleRecord(terminal, entry.location, true);
  terminal.attachment.onRuntimeReady();
  const id = entry.terminal.runtime.sessionId;
  assert.equal(record.sessionId, id);
  f.persistentSessionRecords.get(id).live = false;
  terminal.isRunning = () => false;
  terminal.getPersistentSessionMetadata = () => undefined;
  await f.handleRunningConsoleClose(record);
  assert.deepEqual(f.events, ['remove ' + id]);
});

test('reattaching an existing console does not schedule startup cleanup', async t => {
  const f = await fixture(t);
  const terminal = { attachment: { runtimeReady: true }, getPid() {}, isRunning: () => true, getPersistentSessionMetadata() {}, onDidChangePid: () => ({ dispose() {} }) };
  f.createConsoleRecord(terminal, { kind: 'panel' });
  terminal.attachment.onReady();
  assert.deepEqual(f.events, []);
});


for (const answer of ['Keep Running', undefined]) test(`runtime update notice preserves the session on ${answer ?? 'dismissal'}`, async t => {
  const entry = { ...require('../helpers/persistent-session.cjs').session(), runtimeChanged: true };
  const f = await fixture(t, [entry], { information: () => answer });
  assert.equal(f.information.length, 1);
  assert.ok(f.information[0].includes(`R Console (${entry.terminal.runtime.pid})`));
  assert.deepEqual(f.activationEvents, ['discover']);
  assert.deepEqual(f.warnings, []);
  assert.equal(f.collectManagedPersistentSessions()[0].sessionId, entry.terminal.runtime.sessionId);
});

test('Close Session confirms a single runtime update shutdown without a picker or second prompt', async t => {
  const entry = { ...require('../helpers/persistent-session.cjs').session(), runtimeChanged: true };
  const choice = Promise.withResolvers();
  const f = await fixture(t, [entry], { information: () => choice.promise });
  f.setShutdown(() => f.events.push('shutdown'));
  choice.resolve('Close Session');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ['shutdown', 'remove ' + entry.terminal.runtime.sessionId]);
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(f.errors, []);
});

for (const selection of ['cancel', 'none', 'one']) test(`multiple runtime updates preselect only affected sessions and wait for selection (${selection})`, async t => {
  const { session } = require('../helpers/persistent-session.cjs');
  const a = { ...session(), runtimeChanged: true }, b = { ...session(), runtimeChanged: true };
  const same = session(), legacy = session({ protocolVersion: 2 }), choice = Promise.withResolvers();
  const f = await fixture(t, [a, b, same], {
    discover: () => [legacy], information: () => choice.promise,
  });
  assert.deepEqual(f.activationEvents, ['discover', 'legacy-offer']);
  assert.match(f.information[0], /recommend closing.*bug fixes and new features.*reattach/i);
  assert.doesNotMatch(f.information[0], /incompatible|protocol|cannot/i);
  const picker = Promise.withResolvers();
  let opened = false;
  f.vscode.window.showQuickPick = async (items, options) => {
    opened = true;
    assert.equal(options.canPickMany, true);
    assert.ok(items.every(item => item.picked));
    assert.deepEqual(new Set(items.map(i => i.session.sessionId)), new Set([a, b].map(i => i.terminal.runtime.sessionId)));
    await picker.promise;
    if (selection === 'cancel') return undefined;
    if (selection === 'none') return [];
    return items.filter(i => i.session.sessionId === b.terminal.runtime.sessionId);
  };
  f.setShutdown(() => f.events.push('shutdown'));
  choice.resolve('Close Sessions…');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, true);
  assert.deepEqual(f.events, [], 'nothing closes while the picker is open');
  picker.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, selection === 'one' ? ['shutdown', 'remove ' + b.terminal.runtime.sessionId] : []);
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(f.errors, []);
});

test('first activation offers supported historical protocol 2 shutdown without opening the manager', async t => {
  const old = require('../helpers/persistent-session.cjs').session({ protocolVersion: 2 });
  let offered;
  const f = await fixture(t, [], { discover: () => [old], offer: entries => { offered = entries; } });
  assert.deepEqual([...f.activationEvents, ...f.events], ['discover', 'legacy-offer']);
  assert.deepEqual(offered, [old]);
});

for (const protocolVersion of [undefined, 1, 3]) test(`unsupported protocol ${protocolVersion} cannot reach startup offers or managed shutdown from any discovery source`, async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { session } = require('../helpers/persistent-session.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-unsupported-management-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const rows = [undefined, 'a'.repeat(64)].map(authToken => {
    const entry = session({ protocolVersion: protocolVersion ?? 1, authToken });
    if (protocolVersion === undefined) delete entry.terminal.runtime.protocolVersion;
    return entry;
  });
  const file = path.join(directory, 'persistent-sessions.json'), original = JSON.stringify({ sessions: rows });
  fs.writeFileSync(file, original);
  const forbiddenCalls = [];
  const forbid = operation => () => { forbiddenCalls.push(operation); assert.fail(operation); };
  const processCalls = Object.fromEntries(['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork']
    .map(operation => [operation, forbid(`process launch: ${operation}`)]));
  const networkCalls = { createConnection: forbid('TCP createConnection'), connect: forbid('TCP connect'),
    Socket: class { constructor() { forbid('TCP Socket')(); } } };
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    child_process: processCalls, net: networkCalls,
  });
  const catalogue = new Map([['rConsole.incompatibleSessions', rows]]);
  const registry = new PersistentSessionStorage(path.join(directory, 'persistent-sessions-v4.json'),
    forbid('replay key retrieval'), forbid('storage error'), '/helper',
    { load: async () => ({ complete: true, records: rows }) },
    { get: key => structuredClone(catalogue.get(key)), update: async (key, value) => catalogue.set(key, value) });
  t.after(() => registry.dispose());
  const f = await fixture(t, [], { registry });
  await registry.discover();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...f.activationEvents, ...f.events], [], 'activation cannot offer unsupported shutdown');
  assert.deepEqual(registry.legacySessions, []);
  assert.deepEqual(f.collectManagedPersistentSessions(), []);
  assert.equal(f.persistentSessionRecords.size, 0);
  assert.equal(catalogue.get('rConsole.incompatibleSessions'), undefined);
  f.vscode.window.showWarningMessage = forbid('shutdown confirmation');
  f.vscode.window.showQuickPick = forbid('session picker');
  f.setShutdown(forbid('runtime shutdown'));
  registry.forgetLegacySession = forbid('forget unsupported runtime');
  await f.managePersistentSessions(f.context);
  await f.managePersistentSessions(f.context, { action: 'close', sessionIds: rows.map(row => row.terminal.runtime.sessionId) });
  const notice = loadSource('src/Terminal/rTerminal/legacySessionNotice.ts', {
    vscode: f.vscode, child_process: processCalls, net: networkCalls,
  });
  await notice.manageLegacySessions(registry);
  await notice.closeLegacyConsoleView(registry, process.pid);
  assert.deepEqual(f.errors, []);
  for (const entry of rows) {
    await assert.rejects(registry.resolveLegacySession(entry), /Invalid old session identity/);
    // Even an obsolete caller that still holds the record cannot bypass validation.
    await notice.closeSelectedLegacySession(registry, entry);
  }
  assert.equal(f.errors.length, rows.length);
  assert.ok(f.errors.every(message => /Invalid old session identity/.test(message)));
  assert.deepEqual(forbiddenCalls, []);
  assert.deepEqual([...f.activationEvents, ...f.events], []);
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'unsupported live records remain on disk');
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
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /Could not check all running R Console sessions/);
  assert.match(f.errors[0], /Manage Persistent Sessions.*refresh/i);
  assert.doesNotMatch(f.errors[0], /undefined/);
  if (failure) assert.ok(f.errors[0].includes(failure.message));
  assert.equal(f.heartbeat, undefined);
  await assert.rejects(f.createRTerminal(f.context), /runtime constructor reached/);
  assert.deepEqual(f.activationEvents, ['discover']);
  assert.deepEqual(f.events, ['start']);
  assert.equal(f.errors.length, 1);
});

test('deactivation suppresses a late startup shutdown offer', async t => {
  let release;
  const f = await fixture(t, [], { discover: () => new Promise(resolve => { release = resolve; }) });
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
  const terminal = { isRunning: () => true, getPersistentSessionMetadata: () => current.terminal };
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

async function replayAttachmentFixture(t, entries, platform, respond, startup = {}) {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { fixture: brokerFixture } = require('../helpers/broker-helper.cjs');
  const deadlines = [];
  const helper = brokerFixture(async ({ input, stage, reply }) => {
    const entry = entries.find(item => item.terminal.runtime.sessionId === input.toString('ascii', 20));
    if (stage === 1) return reply(entry.terminal.runtime);
    if (stage === 3) return reply(Buffer.alloc(32, 7));
    deadlines.push(input.readBigUInt64LE());
    const error = await respond?.(entry, deadlines.length);
    reply(error ?? Buffer.alloc(32, 1), !!error);
  });
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    './windowsRuntimeSelection': helper.runtime,
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-attachment-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const registered = [];
  const registry = new PersistentSessionStorage(path.join(directory, 'persistent-sessions-v4.json'),
    async () => Buffer.alloc(32, 7), message => assert.fail(message), undefined, {
      runtimeVersion: startup.runtimeVersion,
      save: async (_identity, _scope, record) => { registered.push(record); },
      load: async () => ({ complete: true, records: registered }),
    });
  t.after(() => registry.dispose());
  const created = new Map();
  for (const entry of entries) {
    entry.terminal.options.rPath = '/R';
    await registry.registerRuntime(entry.terminal.runtime, entry.terminal.options);
    created.set(entry.terminal.runtime.sessionId, Promise.withResolvers());
  }
  assert.equal(await registry.save(entries), true);
  class Terminal {
    constructor(options, _path, state, _name, _history, attachment, register, prepared) {
      assert.equal(register, undefined, 'restoring an existing session needs no startup registration');
      if (platform === 'win32') { assert.equal(prepared.credential.toString(), '01'.repeat(32)); prepared.release(); }
      this.options = options; this.state = state; this.attachment = attachment;
      created.get(state.runtime.sessionId).resolve(this);
    }
    isRunning() { return true; }
    getPersistentSessionMetadata() { return this.state; }
    onDidChangePid() { return { dispose() {} }; }
    getPid() { return this.state.runtime.pid; }
    getTerminalName() { return 'Saved console'; }
    setVscodeRSessionTerminal() {}
  }
  const f = await fixture(t, [], { ...startup, registry, Terminal, platform });
  function attach(entry) {
    const sessionId = entry.terminal.runtime.sessionId;
    const result = f.attachPersistentSession({ sessionId, entry }, f.context);
    const terminal = Promise.race([created.get(sessionId).promise, result.then(() => assert.fail('terminal was never created'))]);
    return { terminal, result };
  }
  return { ...f, deadlines, attach, created, launches: helper.launches };
}

test('a runtime update notice never blocks attachment and a late Close leaves the attached console running', { timeout: 5000 }, async t => {
  const entry = require('../helpers/persistent-session.cjs').session(), id = entry.terminal.runtime.sessionId;
  const choice = Promise.withResolvers(), notified = Promise.withResolvers();
  const f = await replayAttachmentFixture(t, [entry], process.platform, undefined, {
    runtimeVersion: '0.2.13',
    information: (_message, ...actions) => { notified.resolve(actions); return choice.promise; },
  });
  assert.deepEqual(await notified.promise, ['Keep Running', 'Close Session']);
  f.vscode.window.showQuickPick = async items => items.find(item => item.action === 'attachAll');
  const attaching = f.managePersistentSessions(f.context);
  const terminal = await f.created.get(id).promise;
  terminal.attachment.runtimeReady = true;
  terminal.attachment.ready();
  await attaching;
  assert.deepEqual(terminal.state.ui.replay, entry.terminal.ui.replay);
  choice.resolve('Close Session');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(f.errors, []);
  assert.equal(f.information.length, 1);
  assert.equal(f.collectManagedPersistentSessions()[0].attached, true);
});

test('one Windows manager selection shares a runtime helper across groups with and without replay', { timeout: 10000 }, async t => {
  const { session } = require('../helpers/persistent-session.cjs');
  const entries = Array.from({ length: 10 }, () => session());
  const f = await replayAttachmentFixture(t, entries, 'win32');
  for (const entry of entries.slice(0, 5)) await f.registry.clearReplay(entry);
  const views = entries.map(entry => ({ sessionId: entry.terminal.runtime.sessionId, entry }));
  for (const view of views) f.persistentSessionRecords.set(view.sessionId, view.entry);
  const done = f.attachPersistentSessions(views, f.context);
  for (const { sessionId } of views) {
    const terminal = await Promise.race([f.created.get(sessionId).promise, done.then(() => assert.fail('missing terminal'))]);
    terminal.attachment.runtimeReady = true;
    terminal.attachment.ready();
  }
  await done;
  await Promise.all([...f.pendingTerminalCleanups]);
  assert.equal(f.deadlines.length, entries.length);
  assert.deepEqual(f.launches.map(launch => launch.args), [['--session-requests', 'attach']]);
});

for (const outcome of ['ready', 'runtime failure', 'vscode-R failure', 'transient Windows broker failure']) {
  test('reattachment controls the real replay file after ' + outcome, { timeout: 5000 }, async t => {
    const fs = require('node:fs'), entry = require('../helpers/persistent-session.cjs').session();
    const recovering = outcome === 'transient Windows broker failure';
    const f = await replayAttachmentFixture(t, [entry], recovering ? 'win32' : process.platform,
      (_entry, attempt) => recovering && attempt === 1 ? 'broken pipe (os error 109)' : undefined);
    const file = f.registry.replay.filePath(entry.terminal.runtime);
    const original = fs.readFileSync(file), inode = fs.statSync(file).ino;
    const attaching = f.attach(entry), terminal = await attaching.terminal;
    if (recovering) {
      assert.equal(f.deadlines.length, 2);
      assert.equal(f.deadlines[1], f.deadlines[0], 'both requests use the same deadline');
    }
    assert.deepEqual(terminal.state.ui.replay, entry.terminal.ui.replay);
    assert.deepEqual(fs.readFileSync(file), original, 'pending attachment retains replay');
    if (outcome === 'runtime failure') terminal.attachment.fail('runtime', 'connection failed');
    else {
      terminal.attachment.runtimeReady = true;
      if (outcome === 'vscode-R failure') terminal.attachment.fail('vscode-r', 'integration failed');
      else terminal.attachment.ready();
    }
    assert.equal((await attaching.result).status, outcome === 'ready' || recovering ? 'ready' : 'failed');
    await Promise.all([...f.pendingTerminalCleanups]);
    assert.equal(fs.statSync(file).ino, inode, 'attachment never deletes or replaces the file');
    if (outcome === 'runtime failure') assert.deepEqual(fs.readFileSync(file), original);
    else assert.equal(fs.statSync(file).size, 0, 'runtime success clears replay independently of vscode-R');
  });
}

test('a second Windows session reattaches while the first broker is stalled', { timeout: 5000 }, async t => {
  const { session } = require('../helpers/persistent-session.cjs');
  const slow = session({ cwd: '/slow' }), fast = session({ cwd: '/fast' });
  slow.terminal.ui.replay.lines = ['slow session output'];
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await replayAttachmentFixture(t, [slow, fast], 'win32', async entry => {
    if (entry === slow) { started.resolve(); await release.promise; }
  });
  const first = f.attach(slow);
  const finish = async (attachment, expected) => {
    const terminal = await attachment.terminal;
    assert.deepEqual(terminal.state.ui.replay, expected.terminal.ui.replay);
    assert.equal(terminal.options.cwd, expected.terminal.options.cwd);
    terminal.attachment.runtimeReady = true;
    terminal.attachment.ready();
    assert.equal((await attachment.result).status, 'ready');
  };
  try {
    await started.promise;
    await finish(f.attach(fast), fast);
  } finally { release.resolve(); }
  await finish(first, slow);
  await Promise.all([...f.pendingTerminalCleanups]);
});
