const assert = require('node:assert/strict');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');

async function fixture(t) {
  const events = [], information = [], warnings = [];
  let options = { rPath: '/R', rArgs: [] }, allowReset = true, heartbeat;
  const registry = {
    hasLegacyPersistence: true, legacySessions: [],
    discovery: { complete: true },
    load: async () => [],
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
    './Terminal/rTerminal/runtime': {},
    './Runtime/sessions/persistentSessionRegistry': { PersistentSessionStorage: class { constructor() { return registry; } }, getPersistentSessionRegistryPath: async () => '/registry', hasLivePersistedRuntime: () => true },
    './Runtime/backend/runtimeBackend': { getBundledRustSidecarPath: () => '/helper' },
    './Terminal/rTerminal/legacySessionNotice': { showLegacySessionNotice: async () => {} },
    './Language/consoleLspClient': {}, './Terminal/history': {}, './Terminal/rTerminal/options': {},
    './Runtime/sessions/sessionRegistryKey': {}, './Runtime/VSCR': {},
  }, {}, ['createRTerminal', 'managePersistentSessions']);
  const context = { extensionPath: '/extension', extensionUri: { fsPath: '/extension' }, globalStorageUri: { fsPath: '/storage' }, subscriptions: [] };
  const interval = global.setInterval;
  global.setInterval = fn => { heartbeat = fn; return undefined; };
  try { await api.activate(context); }
  finally { global.setInterval = interval; }
  t.after(() => { for (const disposable of context.subscriptions) disposable.dispose(); });
  events.length = 0;
  return { ...api, events, information, warnings, context, registry, vscode, heartbeat,
    rejectReset: () => { allowReset = false; }, invalidOptions: () => { options = undefined; } };
}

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

for (const scenario of ['empty', 'pending cleanup', 'failed discovery']) {
  test(`management distinguishes ${scenario} without starting a console`, async t => {
    const f = await fixture(t);
    if (scenario === 'pending cleanup') f.registry.hasPendingCleanup = true;
    if (scenario === 'failed discovery') f.registry.discovery = { complete: false };
    await f.managePersistentSessions(f.context);
    if (scenario === 'empty') assert.match(f.information[0], /No persistent R Console sessions were found for this workspace/);
    else if (scenario === 'pending cleanup') assert.match(f.warnings[0], /No persistent.*cleanup is pending/);
    else {
      assert.match(f.warnings[0], /could not check for persistent sessions/);
      assert.equal(f.information.length, 0);
    }
    assert.ok(!f.events.includes('start'));
  });
}
