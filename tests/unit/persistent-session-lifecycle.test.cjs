const assert = require('node:assert/strict');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');

async function fixture(t) {
  const events = [];
  let options = { rPath: '/R', rArgs: [] }, allowReset = true, heartbeat;
  const registry = {
    hasLegacyPersistence: true, legacySessions: [],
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
      onDidChangeActiveColorTheme: disposable, showErrorMessage() {}, showWarningMessage() {},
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
  }, {}, ['createRTerminal']);
  const context = { extensionPath: '/extension', extensionUri: { fsPath: '/extension' }, globalStorageUri: { fsPath: '/storage' }, subscriptions: [] };
  const interval = global.setInterval;
  global.setInterval = fn => { heartbeat = fn; return undefined; };
  try { await api.activate(context); }
  finally { global.setInterval = interval; }
  t.after(() => { for (const disposable of context.subscriptions) disposable.dispose(); });
  events.length = 0;
  return { ...api, events, context, registry, vscode, heartbeat,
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
