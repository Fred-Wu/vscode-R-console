const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const loadSource = require('../helpers/load-source.cjs');
const legacyRegistry = (mocks = {}, define = {}) => loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', mocks, define);
const { registryKeys } = require('../helpers/registry-keys.cjs');
const { session } = require('../helpers/persistent-session.cjs');
const { PersistentSessionStorage } = legacyRegistry();

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-memory-session-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, `persistent-sessions-v${loadSource("src/Runtime/backend/backendProtocol.ts").BACKEND_PROTOCOL_VERSION}.json`);
  const historicalFile = path.join(directory, 'persistent-sessions.json');
  const keys = registryKeys(), memory = new Map(), events = [], errors = [], state = new Map();
  const discoveryState = { get: key => structuredClone(state.get(key)), update: async (key, value) => { state.set(key, structuredClone(value)); } };
  const store = {
    async load(scope) {
      events.push('discover');
      return { records: [...memory.values()].filter(row => row.scope === scope).map(row => row.record), complete: true };
    },
    async save(identity, scope, record) {
      events.push('register');
      memory.set(`${identity.sessionId}:${identity.pid}`, { scope, record: structuredClone(record) });
    },
  };
  const create = (readKey = keys.readKey, filePath = file) => {
    const registry = new PersistentSessionStorage(filePath, async identity => {
      events.push(`key:${identity.sessionId}`);
      return readKey(identity);
    }, message => errors.push(message), undefined, store, discoveryState);
    t.after(() => registry.dispose());
    return registry;
  };
  return { directory, file, historicalFile, keys, memory, store, create, events, errors, state, discoveryState };
}

function assertRuntimeOnly(restored, entry) {
  assert.equal(restored.runtimeOnly, true);
  assert.deepEqual(restored.terminal.runtime, entry.terminal.runtime);
  assert.deepEqual(restored.terminal.options, entry.terminal.options);
  assert.deepEqual(restored.terminal.ui.replay.lines, []);
  assert.equal(restored.terminal.ui.inputText, undefined);
  assert.equal(restored.terminal.ui.promptReady, false);
}

async function runtimeProcess(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(() => child.kill());
  return { pid: child.pid, async stop() { const exited = once(child, 'exit'); child.kill(); await exited; } };
}

async function save(registry, entries) {
  for (const entry of entries) await registry.registerRuntime(entry.terminal.runtime, entry.terminal.options);
  return registry.save(entries);
}

function historicalBootstrap(t, entry, contents = '{obsolete') {
  const file = path.join(os.tmpdir(), `r-console-session-${entry.terminal.runtime.sessionId}.json`);
  fs.writeFileSync(file, contents);
  t.after(() => fs.rmSync(file, { force: true, recursive: true }));
  return file;
}

test('confirmed partial shutdown deletes only its bootstrap and retains the registry until all sessions stop', async t => {
  const { historicalFile: file, create } = fixture(t);
  const first = await runtimeProcess(t), second = await runtimeProcess(t);
  const old = [session({ protocolVersion: 2, pid: first.pid }), session({ protocolVersion: 2, pid: second.pid })];
  const bootstraps = old.map(entry => historicalBootstrap(t, entry));
  const original = JSON.stringify({ sessions: old });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.cleanup();
  assert.ok(bootstraps.every(file => fs.existsSync(file)), 'discovery leaves live bootstrap files untouched');
  assert.equal(await registry.forgetLegacySession(old[0]), false);
  assert.ok(bootstraps.every(file => fs.existsSync(file)), 'unconfirmed termination preserves both artifacts');
  await first.stop();
  assert.equal(await registry.forgetLegacySession(old[0]), true);
  assert.equal(fs.existsSync(bootstraps[0]), false);
  assert.equal(fs.existsSync(bootstraps[1]), true);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  await second.stop();
  assert.equal(await registry.forgetLegacySession(old[1]), true);
  assert.equal(fs.existsSync(bootstraps[1]), false);
  assert.equal(fs.existsSync(file), false);
});

test('new-console cleanup removes leftover bootstrap and registry only for already exited sessions', async t => {
  const { historicalFile: file, create } = fixture(t);
  const process = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old);
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  await process.stop();
  await create().cleanup();
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(fs.existsSync(file), false);
});

for (const recovery of ['new console', 'forget']) {
  test(`partial legacy cleanup clears a recovered failure through ${recovery}`, async t => {
    const f = fixture(t), first = await runtimeProcess(t), second = await runtimeProcess(t);
    const old = [session({ protocolVersion: 2, pid: first.pid }), session({ protocolVersion: 2, pid: second.pid })];
    const bootstraps = old.map(entry => historicalBootstrap(t, entry));
    const original = JSON.stringify({ sessions: old });
    fs.writeFileSync(f.historicalFile, original);
    let blocked = true, removals = 0, now = Date.now();
    const clock = Date.now; Date.now = () => now; t.after(() => { Date.now = clock; });
    const { PersistentSessionStorage: Storage } = legacyRegistry({ fs: {
      ...fs, promises: { ...fs.promises, async unlink(target) {
        if (target === bootstraps[0]) {
          removals++;
          if (blocked) throw Object.assign(new Error('bootstrap locked'), { code: 'EBUSY' });
        }
        return fs.promises.unlink(target);
      } },
    } });
    const messages = [];
    const registry = new Storage(f.file, f.keys.readKey, message => messages.push(message), undefined, f.store);
    t.after(() => registry.dispose());
    await registry.cleanup(); await first.stop();
    assert.equal(await registry.forgetLegacySession(old[0]), false);
    assert.equal(registry.hasPendingCleanup, true);
    assert.equal(registry.cleanupRetryable, true);
    await registry.cleanup();
    assert.equal(removals, 1, 'contention observes the retry delay');
    blocked = false; now += 5001;
    if (recovery === 'new console') assert.equal(await registry.cleanup(undefined, true), true);
    else assert.equal(await registry.forgetLegacySession(old[0]), true);
    assert.equal(fs.existsSync(bootstraps[0]), false);
    assert.equal(fs.existsSync(bootstraps[1]), true);
    assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
    assert.equal(registry.hasPendingCleanup, false, 'intentional retention is not failed cleanup');
    assert.equal(registry.cleanupRetryable, false);
    assert.equal(registry.failure, undefined);
    assert.equal(messages.length, 1);
    await second.stop(); await registry.cleanup();
    assert.equal(fs.existsSync(bootstraps[1]), false);
    assert.equal(fs.existsSync(f.historicalFile), false);
  });
}

test('failed bootstrap deletion retains the registry and retries cleanup after process exit', async t => {
  const { historicalFile: file, create } = fixture(t);
  const process = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old), original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(file, original);
  const registry = create(); await registry.cleanup();
  await process.stop();
  const unlink = fs.promises.unlink;
  fs.promises.unlink = async target => {
    if (target === bootstrap) throw Object.assign(new Error('bootstrap locked'), { code: 'EACCES' });
    return unlink(target);
  };
  try {
    assert.equal(await registry.forgetLegacySession(old), false);
    assert.equal(await registry.cleanup(), false);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.existsSync(bootstrap), true);
  } finally { fs.promises.unlink = unlink; }
  registry.retryCleanup();
  assert.equal(await registry.cleanup(), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(bootstrap), false);
});

test('bootstrap cleanup unlinks a symlink without reading or deleting its target', { skip: process.platform === 'win32' }, async t => {
  const { historicalFile: file, directory, create } = fixture(t);
  const process = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: process.pid });
  const bootstrap = historicalBootstrap(t, old), target = path.join(directory, 'unrelated.txt');
  fs.writeFileSync(target, 'preserved'); fs.unlinkSync(bootstrap); fs.symlinkSync(target, bootstrap);
  fs.writeFileSync(file, JSON.stringify({ sessions: [old] }));
  await process.stop(); await create().cleanup();
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'preserved');
  assert.equal(fs.existsSync(file), false);
});

for (const cleanupError of [undefined, 'EBUSY', 'EACCES']) test(`last incompatible runtime exit retains cleanup work until historical replay is removed (${cleanupError ?? 'success'})`, async t => {
  const f = fixture(t), old = await runtimeProcess(t), entry = session({ pid: old.pid });
  await f.create().registerRuntime(entry.terminal.runtime, entry.terminal.options);
  f.keys.seed(f.file, { sessions: [entry] });
  const nextProtocol = entry.terminal.runtime.protocolVersion + 1;
  const { PersistentSessionStorage: UpgradedStorage } = legacyRegistry({
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: nextProtocol },
  });
  const registry = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${nextProtocol}.json`),
    () => { throw new Error('cleanup must not decrypt'); }, undefined, undefined, f.store);
  t.after(() => registry.dispose());
  assert.deepEqual(await registry.discover(), []);
  assert.equal(registry.legacySessions.length, 1);
  assert.equal(registry.hasLegacyPersistence, true);
  f.events.length = 0;
  await old.stop();
  assert.deepEqual(registry.legacySessions, [], 'manager inspection may prune before the next cleanup');
  assert.equal(registry.hasLegacyPersistence, true, 'ended legacy runtime still requires cleanup');
  assert.equal(registry.hasPendingCleanup, true);
  assert.equal(registry.hasLegacyPersistence, true, 'the next explicit cleanup must still see the work');
  const historical = registry.historical.find(store => store.filePath === f.file);
  const cleanup = historical.cleanup.bind(historical);
  if (cleanupError) {
    historical.cleanup = async () => { historical.cleanupPending = true; historical.cleanupRetry.fail(Object.assign(new Error('cleanup denied'), { code: cleanupError }), 'cleanup'); return false; };
    assert.equal(await registry.cleanup(), false);
    assert.equal(fs.existsSync(f.file), true);
    assert.equal(registry.hasLegacyPersistence, true);
    assert.equal(registry.hasPendingCleanup, true);
    historical.cleanup = cleanup;
    registry.retryCleanup();
  }
  assert.equal(await registry.cleanup(), true);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(registry.hasLegacyPersistence, false);
  assert.equal(registry.hasPendingCleanup, false);
  assert.deepEqual(f.events, [], 'cleanup neither scans brokers nor retrieves replay keys');
});

for (const damagedHistorical of [false, true]) test(`confirmed broker-discovered shutdown cleans ciphertext across historical files (damaged=${damagedHistorical})`, async t => {
  const f = fixture(t), old = await runtimeProcess(t), entry = session({ pid: old.pid });
  await f.create().registerRuntime(entry.terminal.runtime, entry.terminal.options);
  f.keys.seed(f.file, { sessions: [entry] });
  const { PersistentSessionStorage: UpgradedStorage } = legacyRegistry({
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: entry.terminal.runtime.protocolVersion + 1 },
  });
  const registry = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${entry.terminal.runtime.protocolVersion + 1}.json`), () => { throw new Error('cleanup must not decrypt'); }, undefined, undefined, f.store);
  t.after(() => registry.dispose());
  await registry.discover();
  const selected = registry.legacySessions[0];
  assert.ok(selected);
  if (damagedHistorical) fs.writeFileSync(f.historicalFile, '{broken');
  await old.stop();
  assert.equal(await registry.forgetLegacySession(selected), !damagedHistorical);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(registry.hasPendingCleanup, false);
  assert.equal(registry.hasLegacyPersistence, false);
  if (damagedHistorical) {
    assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), '{broken');
    assert.ok(registry.failure, 'preserve the affected file failure while cleaning other files');
  }
});


for (const withBroker of [false, true]) test(`future protocol upgrade merges historical metadata on first discovery and Refresh (broker=${withBroker})`, async t => {
  const f = fixture(t), old = session({ protocolVersion: 2 });
  const broker = session();
  const nextProtocol = broker.terminal.runtime.protocolVersion + 1;
  const { PersistentSessionStorage: UpgradedStorage } = legacyRegistry({
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: nextProtocol },
  });
  if (withBroker) f.store.load = async () => { f.events.push('discover'); return { records: [broker], complete: true }; };
  const original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(f.historicalFile, original);
  const bootstrap = historicalBootstrap(t, old, 'must not be parsed');
  const registry = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${nextProtocol}.json`),
    () => { throw new Error('no old replay keys'); }, undefined, undefined, f.store, f.discoveryState);
  t.after(() => registry.dispose());
  assert.deepEqual(await registry.discover(), []);
  assert.equal(registry.legacySessions.length, withBroker ? 2 : 1);
  const selected = registry.legacySessions.find(entry => entry.terminal.runtime.sessionId === old.terminal.runtime.sessionId);
  assert.equal(selected.terminal.runtime.authToken, undefined);
  assert.equal(selected.terminal.runtime.sessionId, old.terminal.runtime.sessionId);
  assert.deepEqual(f.events, ['discover']);
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
  assert.equal(fs.readFileSync(bootstrap, 'utf8'), 'must not be parsed');
  const shutdown = await registry.resolveLegacySession(selected);
  assert.equal(shutdown.terminal.runtime.authToken, old.terminal.runtime.authToken);
  const later = session({ protocolVersion: 2 });
  fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: [old, later] }));
  await registry.discover();
  assert.deepEqual(new Set(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId)),
    new Set([old, later, ...(withBroker ? [broker] : [])].map(entry => entry.terminal.runtime.sessionId)));
  fs.writeFileSync(f.historicalFile, '{broken');
  await registry.discover();
  assert.equal(registry.legacySessions.length, withBroker ? 3 : 2, 'unreadable credentials cannot hide indexed sessions');
});

test('historical metadata inspection identifies survivors without broker or replay operations', async t => {
  const f = fixture(t), old = session({ protocolVersion: 2 }), current = session();
  const stopped = await runtimeProcess(t), dead = session({ protocolVersion: 2, pid: stopped.pid });
  await stopped.stop();
  const original = JSON.stringify({ sessions: [old, dead, current] });
  fs.writeFileSync(f.historicalFile, original);
  const bootstrap = historicalBootstrap(t, old, 'not read');
  const registry = f.create(() => { throw new Error('historical inspection must not retrieve keys'); });
  registry.queue = new Promise(() => {});
  registry.replay.prepare = () => { throw new Error('historical inspection must not prepare replay'); };
  f.store.load = () => { throw new Error('historical inspection must not discover brokers'); };
  const found = await registry.inspectLegacySessions();
  assert.equal(found.length, 1);
  assert.equal(found[0].terminal.runtime.sessionId, old.terminal.runtime.sessionId);
  assert.equal(found[0].terminal.runtime.authToken, undefined);
  assert.deepEqual(f.events, []);
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
  assert.equal(fs.readFileSync(bootstrap, 'utf8'), 'not read');
});

function observeHistoricalReads(t, f) {
  const io = { opens: 0, scans: 0, ranges: [] };
  const { PersistentSessionStorage: Storage } = legacyRegistry({ fs: { ...fs, promises: { ...fs.promises,
    async open(file, ...args) {
      const handle = await fs.promises.open(file, ...args);
      if (file !== f.historicalFile) return handle;
      io.opens++;
      const stream = handle.createReadStream.bind(handle), read = handle.read.bind(handle);
      let scanning = false;
      handle.createReadStream = options => { scanning = true; io.scans++; return stream(options); };
      handle.read = async (buffer, offset, length, position) => {
        const result = await read(buffer, offset, length, position);
        if (!scanning) {
          io.ranges.push([position, result.bytesRead]);
          io.onRange?.();
        }
        return result;
      };
      return handle;
    },
  } } });
  const registry = new Storage(f.file, f.keys.readKey, undefined, '/helper', f.store, f.discoveryState);
  t.after(() => registry.dispose());
  return { io, registry };
}

for (const selected of [[], [2], [0, 2], [0, 1, 2, 3]]) {
  test(`historical close picker reads only the selected runtime ranges (${selected.length} of 4)`, async t => {
    const f = fixture(t), { io, registry } = observeHistoricalReads(t, f);
    const rows = Array.from({ length: 4 }, (_, i) => session({ protocolVersion: 2, authToken: String(i).repeat(64) }));
    for (const row of rows) {
      row.terminalName = '分析 🐈';
      row.terminal.ui.replay.lines = ['"runtime": {}', 'large replay'.repeat(8000)];
      row.terminal = { ui: row.terminal.ui, options: row.terminal.options, runtime: row.terminal.runtime };
    }
    delete rows[2].terminal.runtime.pid; // Historical versions also stored it in ui.backendChildPid.
    const source = Buffer.from(JSON.stringify({ comment: '前', sessions: rows }));
    fs.writeFileSync(f.historicalFile, source);
    const entries = await registry.inspectLegacySessions();
    await registry.inspectLegacySessions();
    assert.equal(io.scans, 1);
    io.opens = 0;
    const closed = [];
    const notice = loadSource('src/Terminal/rTerminal/legacySessionNotice.ts', {
      vscode: { window: {
        showWarningMessage: async () => 'Close Old Session',
        showQuickPick: async items => selected.map(i => items[i]),
        showErrorMessage: message => assert.fail(message),
      } },
      '../../Runtime/sessions/legacySession': { closeLegacySession: async entry => { closed.push(entry.terminal.runtime); } },
    }, { 'process.platform': '"win32"' });
    registry.forgetLegacySession = async () => true;
    await notice.manageLegacySessions(registry, entries);
    assert.equal(io.opens, selected.length ? 1 : 0);
    assert.equal(io.scans, 1, 'closure does not start another full read');
    const fields = io.ranges.map(([start, size]) => source.subarray(start, start + size).toString());
    assert.deepEqual(fields.sort(), selected.map(i => JSON.stringify(rows[i].terminal.runtime)).sort());
    assert.deepEqual(closed.map(runtime => runtime.authToken).sort(), selected.map(i => rows[i].terminal.runtime.authToken));
    assert.ok(closed.every(runtime => runtime.pid === process.pid));
    assert.ok(entries.every(entry => entry.terminal.runtime.authToken === undefined));
  });
}

test('concurrent historical shutdown lookups share a refreshed index and revalidate the selection', async t => {
  const f = fixture(t), { io, registry } = observeHistoricalReads(t, f);
  const rows = Array.from({ length: 3 }, () => session({ protocolVersion: 2 }));
  fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: rows }));
  const [a, b, c] = await registry.inspectLegacySessions();
  rows[0].terminal.runtime.authToken = 'b'.repeat(64);
  rows[1].terminal.runtime.port++;
  const replacement = f.historicalFile + '.next';
  fs.writeFileSync(replacement, JSON.stringify({ comment: 'moved', sessions: [rows[1], rows[0]] }, null, 2));
  fs.renameSync(replacement, f.historicalFile);
  const result = await Promise.all([
    registry.resolveLegacySession(a),
    assert.rejects(registry.resolveLegacySession(b), /identity has changed/),
    assert.rejects(registry.resolveLegacySession(c), /identity has changed/),
  ]);
  assert.equal(result[0].terminal.runtime.authToken, 'b'.repeat(64));
  assert.equal(io.scans, 2, 'one discovery scan plus one scan of the replacement');
  assert.equal(io.ranges.length, 1, 'only the unchanged selected identity can retrieve a credential');
});

test('a registry changed during a positional read cannot return its old credentials', async t => {
  const f = fixture(t), { io, registry } = observeHistoricalReads(t, f);
  const row = session({ protocolVersion: 2, authToken: 'a'.repeat(64) });
  fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: [row] }));
  const [selected] = await registry.inspectLegacySessions();
  io.onRange = () => {
    delete io.onRange;
    row.terminal.runtime.authToken = 'b'.repeat(64);
    fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: [row] }, null, 2));
  };
  const resolved = await registry.resolveLegacySession(selected);
  assert.equal(resolved.terminal.runtime.authToken, 'b'.repeat(64));
  assert.equal(io.scans, 2);
});

test('historical rows with duplicate identities retain the first valid shutdown credential', async t => {
  const f = fixture(t), { io, registry } = observeHistoricalReads(t, f);
  const row = session({ protocolVersion: 2, authToken: 'b'.repeat(64) });
  const invalid = structuredClone(row);
  invalid.terminal.runtime.authToken = 'invalid';
  fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: [invalid, row] }));
  const [selected] = await registry.inspectLegacySessions();
  const resolved = await registry.resolveLegacySession(selected);
  assert.equal(resolved.terminal.runtime.authToken, 'b'.repeat(64));
  assert.equal(io.scans, 1);
  assert.equal(io.ranges.length, 1);
});

test('partial shutdown cleanup uses the discovered survivor list and preserves the other session', async t => {
  const f = fixture(t), { io, registry } = observeHistoricalReads(t, f);
  const first = await runtimeProcess(t), peer = await runtimeProcess(t);
  const rows = [first, peer].map(child => session({ protocolVersion: 2, pid: child.pid }));
  const files = rows.map(row => historicalBootstrap(t, row));
  const original = JSON.stringify({ sessions: rows });
  fs.writeFileSync(f.historicalFile, original);
  const [selected] = await registry.inspectLegacySessions();
  await registry.resolveLegacySession(selected);
  await first.stop();
  assert.equal(await registry.forgetLegacySession(selected), true);
  assert.equal(io.scans, 1);
  assert.equal(io.ranges.length, 1);
  assert.deepEqual(files.map(file => fs.existsSync(file)), [false, true]);
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
});

for (const saved of ['missing', 'encrypted']) test(`historical metadata inspection leaves ${saved} persistence alone`, async t => {
  const f = fixture(t);
  if (saved === 'encrypted') f.keys.seed(f.file, { sessions: [session()] });
  const before = fs.existsSync(f.file) ? fs.readFileSync(f.file, 'utf8') : undefined;
  f.events.length = 0;
  assert.deepEqual(await f.create().inspectLegacySessions(), []);
  assert.deepEqual(f.events, []);
  assert.equal(fs.existsSync(f.file) ? fs.readFileSync(f.file, 'utf8') : undefined, before);
});


for (const protocolVersion of [undefined, 1, 3]) test(`unsupported protocol ${protocolVersion} is excluded from historical management and its saved catalog`, async t => {
  const f = fixture(t);
  const unsupported = session({ protocolVersion: protocolVersion ?? 1 });
  if (protocolVersion === undefined) delete unsupported.terminal.runtime.protocolVersion;
  const authenticated = session({ protocolVersion: 2 });
  const original = JSON.stringify({ sessions: [unsupported, authenticated] });
  fs.writeFileSync(f.historicalFile, original);
  const bootstrap = historicalBootstrap(t, unsupported, 'unsupported session');
  f.state.set('rConsole.incompatibleSessions', [unsupported, authenticated]);
  const registry = f.create(() => { throw new Error('historical discovery must not retrieve keys'); });
  assert.deepEqual(await registry.discover(), []);
  assert.deepEqual(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId), [authenticated.terminal.runtime.sessionId]);
  assert.deepEqual(f.state.get('rConsole.incompatibleSessions').map(entry => entry.terminal.runtime.sessionId), [authenticated.terminal.runtime.sessionId]);
  assert.equal(await registry.cleanup(), true);
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original, 'removing support must not rewrite a shared historical file');
  assert.equal(fs.readFileSync(bootstrap, 'utf8'), 'unsupported session');
  assert.deepEqual(f.events, ['discover']);
});

test('declined protocol 2 session survives new-console saves and reload independently of replay', async t => {
  const f = fixture(t), old = session({ protocolVersion: 2 });
  const original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(f.historicalFile, original);
  const bootstrap = historicalBootstrap(t, old, 'retained identity evidence');
  const registry = f.create();
  const [selected] = await registry.inspectLegacySessions();
  const current = session();
  assert.equal(await save(registry, [current]), true);
  await registry.cleanup();
  assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original, 'new launch preserves historical bytes');
  assert.equal(fs.readFileSync(bootstrap, 'utf8'), 'retained identity evidence');
  assert.equal(selected.terminal.runtime.authToken, undefined);
  const saved = [await registry.restoreReplay((await registry.discover())[0])];
  const replayFile = registry.replay.filePath(current.terminal.runtime);
  assert.deepEqual(saved.map(entry => entry.terminal.runtime.sessionId), [current.terminal.runtime.sessionId]);
  assert.deepEqual(saved[0].terminal.ui, current.terminal.ui);
  assert.doesNotMatch(JSON.stringify([...f.state.values()]), /authToken|R> x <- 42/);
  registry.dispose();
  for (const replay of ['intact', 'missing', 'malformed']) {
    if (replay === 'missing') fs.unlinkSync(replayFile);
    if (replay === 'malformed') fs.writeFileSync(replayFile, '{broken');
    const reloaded = f.create(() => { throw new Error('discovery must not retrieve replay keys'); });
    assert.deepEqual(await reloaded.inspectLegacySessions(), [selected]);
    await reloaded.discover();
    assert.deepEqual(reloaded.legacySessions, [selected]);
    assert.deepEqual(await reloaded.resolveLegacySession(selected), {
      ...selected, terminal: { ...selected.terminal, runtime: { ...selected.terminal.runtime,
        authToken: old.terminal.runtime.authToken } },
    });
    reloaded.dispose();
  }
  // Missing credentials cannot hide the separately indexed manager entry.
  fs.unlinkSync(f.historicalFile);
  const missingCredentials = f.create();
  await missingCredentials.discover();
  assert.deepEqual(missingCredentials.legacySessions, [selected]);
  await assert.rejects(missingCredentials.resolveLegacySession(selected), /shutdown credentials are unavailable/);
  assert.deepEqual(missingCredentials.legacySessions, [selected]);
  assert.equal(fs.existsSync(bootstrap), true, 'extension disposal leaves a living session intact');
});

for (const historical of ['missing', 'malformed', 'non-file']) test(`first activation after a protocol upgrade identifies registered runtimes with ${historical} historical data`, async t => {
  const f = fixture(t), current = session();
  const writer = f.create();
  await writer.registerRuntime(current.terminal.runtime, current.terminal.options);
  assert.deepEqual(writer.legacySessions, []);
  assert.equal(fs.existsSync(f.file), false);
  writer.dispose();
  // Discard duplicate broker metadata left by the earlier implementation.
  f.state.set('rConsole.incompatibleSessions', [current]);
  if (historical === 'malformed') fs.writeFileSync(f.historicalFile, '{broken');
  if (historical === 'non-file') fs.mkdirSync(f.historicalFile);
  f.events.length = 0;
  const nextProtocol = current.terminal.runtime.protocolVersion + 1;
  const { PersistentSessionStorage: UpgradedStorage } = legacyRegistry({
    '../backend/backendProtocol': { BACKEND_PROTOCOL_VERSION: nextProtocol },
  });
  const upgraded = new UpgradedStorage(f.file.replace(/-v\d+\.json$/, `-v${nextProtocol}.json`),
    () => { throw new Error('startup must not retrieve keys'); }, undefined, undefined, f.store, f.discoveryState);
  t.after(() => upgraded.dispose());
  assert.deepEqual(await upgraded.discover(), []);
  const found = upgraded.legacySessions;
  assert.equal(found.length, 1);
  assert.equal(found[0].terminal.runtime.sessionId, current.terminal.runtime.sessionId);
  assert.equal(found[0].terminal.runtime.authToken, undefined);
  assert.equal(found[0].terminal.ui, undefined);
  assert.deepEqual(await upgraded.resolveLegacySession(found[0]), found[0], 'confirmed shutdown can resolve broker identity without historical credentials');
  assert.deepEqual(f.events, ['discover']);
  assert.equal(f.state.get('rConsole.incompatibleSessions'), undefined, 'broker metadata must not be persisted');
});

for (const source of ['missing', 'malformed', 'non-file', 'retained']) test(`discovery-index failure recovers with ${source} historical source and preserves current replay`, async t => {
  const operation = source === 'retained' ? 'write' : 'read';
  const f = fixture(t), old = session({ protocolVersion: 2 }), current = session();
  const original = JSON.stringify({ sessions: [old] });
  fs.writeFileSync(f.historicalFile, original);
  if (operation === 'read') {
    const seed = f.create();
    await seed.inspectLegacySessions();
    seed.dispose();
    fs.unlinkSync(f.historicalFile);
  }
  if (source === 'malformed') fs.writeFileSync(f.historicalFile, '{broken');
  if (source === 'non-file') fs.mkdirSync(f.historicalFile);
  let blocked = true, writes = 0;
  const get = f.discoveryState.get, update = f.discoveryState.update;
  f.discoveryState.get = key => {
    if (blocked && operation === 'read') throw Object.assign(new Error('SECRET'), { code: 'EACCES' });
    return get(key);
  };
  f.discoveryState.update = async (key, value) => {
    writes++;
    await update(key, value); // VS Code can update its cache before the disk write fails.
    if (blocked && operation === 'write') throw Object.assign(new Error('SECRET'), { code: 'EACCES' });
  };
  const registry = f.create();
  const historicalReadable = source === 'missing' || source === 'retained';
  if (historicalReadable) assert.equal((await registry.inspectLegacySessions()).length, operation === 'read' ? 0 : 1);
  else await assert.rejects(registry.inspectLegacySessions());
  assert.equal(await save(registry, [current]), true);
  assert.equal(await registry.cleanup(), historicalReadable);
  assert.equal(writes, operation === 'write' ? 1 : 0, 'a permanent index failure pauses automatic writes');
  assert.equal(registry.catalogRetry.failure.code, 'EACCES');
  assert.equal(f.errors.length, historicalReadable ? 1 : 2);
  assert.doesNotMatch(f.errors.join('\n'), /SECRET/);
  assert.deepEqual((await registry.restoreReplay((await registry.discover())[0])).terminal.ui, current.terminal.ui);
  if (operation === 'write') assert.equal(fs.readFileSync(f.historicalFile, 'utf8'), original);
  blocked = false; registry.retryCleanup();
  await registry.discover();
  assert.deepEqual(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId), [old.terminal.runtime.sessionId]);
  assert.equal(await save(registry, [current]), true);
  assert.equal(writes, operation === 'write' ? 2 : 0, 'retry preserves read metadata and persists a previously rejected write');
  assert.equal(registry.catalogRetry.failure, undefined);
  assert.deepEqual(registry.legacySessions.map(entry => entry.terminal.runtime.sessionId), [old.terminal.runtime.sessionId]);
  assert.deepEqual(f.create().legacySessions.map(entry => entry.terminal.runtime.sessionId), [old.terminal.runtime.sessionId]);
});

for (const replay of ['valid', 'missing', 'malformed', 'non-file']) test(`verified historical exit cleans its persistence independently of ${replay} current replay`, async t => {
  const f = fixture(t), runtime = await runtimeProcess(t), old = session({ protocolVersion: 2, pid: runtime.pid });
  const currentEntry = session(), writer = f.create();
  await writer.registerRuntime(currentEntry.terminal.runtime, currentEntry.terminal.options);
  const replayFile = writer.replay.filePath(currentEntry.terminal.runtime);
  if (replay === 'valid') await writer.save([currentEntry]);
  if (replay === 'missing' || replay === 'non-file') fs.unlinkSync(replayFile);
  if (replay === 'malformed') fs.writeFileSync(replayFile, '{broken');
  if (replay === 'non-file') fs.mkdirSync(replayFile);
  const current = ['valid', 'malformed'].includes(replay) ? fs.readFileSync(replayFile, 'utf8') : undefined;
  const bootstrap = historicalBootstrap(t, old);
  fs.writeFileSync(f.historicalFile, JSON.stringify({ sessions: [old] }));
  const registry = f.create();
  await registry.inspectLegacySessions();
  assert.equal(await registry.forgetLegacySession(old), false);
  assert.equal(registry.legacySessions.length, 1);
  assert.equal(fs.existsSync(bootstrap), true);
  await runtime.stop();
  const cleaned = await registry.forgetLegacySession(old);
  assert.equal(fs.existsSync(f.historicalFile), false, 'historical cleanup must run even when current replay is unavailable');
  assert.equal(cleaned, true);
  assert.equal(registry.legacySessions.length, 0);
  assert.equal(registry.legacyCatalog.size, 0);
  assert.equal(fs.existsSync(bootstrap), false);
  assert.equal(f.state.get('rConsole.incompatibleSessions')?.some(entry => entry.terminal.runtime.sessionId === old.terminal.runtime.sessionId) ?? false, false);
  if (current !== undefined) assert.equal(fs.readFileSync(replayFile, 'utf8'), current);
  if (replay === 'non-file') assert.equal(fs.statSync(replayFile).isDirectory(), true);
  if (replay === 'missing') assert.equal(fs.existsSync(replayFile), false);
});

test('startup registration bypasses blocked replay and stores only runtime options', async t => {
  const f = fixture(t), registry = f.create(), entry = session();
  registry.queue = new Promise(() => {});
  await registry.registerRuntime(entry.terminal.runtime, { ...entry.terminal.options, env: { SECRET: 'excluded' } });
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.state.size, 0, 'registration keeps discovery metadata in runtime memory');
  assert.equal([...f.memory.values()][0].record.terminal.options.env, undefined);
  assertRuntimeOnly((await f.create().discover())[0], entry);
  assert.equal(f.state.size, 0, 'discovery does not persist broker metadata');
});

test('concurrent activation and manager discovery share one pass, then Refresh reads runtime memory again', async t => {
  const f = fixture(t), entry = session(), registry = f.create();
  let release, loads = 0;
  f.store.load = () => { loads++; return new Promise(resolve => { release = resolve; }); };
  const activation = registry.discover(), manager = registry.discover();
  assert.equal(loads, 1);
  release({ records: [entry], complete: true });
  const [startup, opened] = await Promise.all([activation, manager]);
  assertRuntimeOnly(startup[0], entry);
  assert.deepEqual(opened, startup);
  const refresh = registry.discover();
  assert.equal(loads, 2);
  release({ records: [], complete: true });
  assert.deepEqual(await refresh, []);
  assert.equal(f.state.size, 0);
});

test('failed registration stays retryable and rejects after disposal', async t => {
  const f = fixture(t), registry = f.create(), entry = session(), peer = session(), save = f.store.save;
  f.store.save = async () => { throw new Error('broker unavailable'); };
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options), /could not register/);
  await assert.rejects(registry.registerRuntime(peer.terminal.runtime, peer.terminal.options), /could not register/);
  f.store.save = save; registry.retryRegistration(entry);
  await registry.registerRuntime(entry.terminal.runtime, entry.terminal.options);
  await assert.rejects(registry.registerRuntime(peer.terminal.runtime, peer.terminal.options), /could not register/);
  assert.equal(f.memory.size, 1);
  registry.dispose();
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options), /disposed/);
});

test('discovery failures return available status without automatic retry', async t => {
  const f = fixture(t), registry = f.create(); let attempts = 0;
  f.store.load = async () => { attempts++; throw new Error('discovery unavailable'); };
  assert.deepEqual(await registry.discover(), []);
  assert.equal(attempts, 1);
  assert.equal(registry.discovery.complete, false);
  assert.equal(f.errors.length, 0, 'the manager presents discovery status');
  await registry.save([]);
  assert.equal(attempts, 1);
  await registry.discover();
  assert.equal(attempts, 2);
});

test("runtime discovery and replay remain scoped to their original window", async t => {
  const { file, create } = fixture(t);
  const entry = session(), registry = create();
   await save(registry, [entry]); registry.dispose();
  const other = file + ".other";
  const copied = create(undefined, other);
  fs.copyFileSync(registry.replay.filePath(entry.terminal.runtime), copied.replay.filePath(entry.terminal.runtime));
  assert.deepEqual(await create(undefined, other).discover(), []);
});
