const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const loadSource = require('../helpers/load-source.cjs');
const { session } = require('../helpers/persistent-session.cjs');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('unavailable helper reports the actual operation and pauses load, save, and other helper callers until explicit retry', async t => {
  const root = directory(t), file = path.join(root, 'persistent-sessions.json');
  const executable = path.join(root, 'missing-R_CONSOLE_HOST');
  let launches = 0;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', {
    child_process: { ...cp, spawn(...args) { launches++; return cp.spawn(...args); } },
  });
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { './sessionFailure': native });
  const original = JSON.stringify({ sessions: [] });
  fs.writeFileSync(file, original);
  const messages = [];
  const registry = new PersistentSessionRegistry(file, async () => Buffer.alloc(32), message => messages.push(message), executable);
  t.after(() => registry.dispose());
  await registry.load();
  assert.equal(launches, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /could not be launched to lock the session registry \(ENOENT\)/);
  assert.doesNotMatch(messages[0], /could not read|policy|firewall|antivirus/i);
  assert.equal(registry.hasPendingCleanup, true);
  for (let i = 0; i < 8; i++) { await registry.save([]); await registry.load(); }
  for (const operation of ['key', 'discovery', 'registration']) {
    await assert.rejects(native.execNativeHost(executable, [], operation, 4096), error => error.stage === 'launch');
  }
  assert.equal(launches, 1);
  assert.equal(messages.length, 1);
  registry.retry();
  assert.equal(await native.retryNativeHost(executable, () => registry.cleanup()), false);
  assert.equal(launches, 2);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /could not be launched to lock/);
  for (let i = 0; i < 8; i++) await registry.save([]);
  assert.equal(launches, 2, 'the failed Start request must never be replayed in the background');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('a runtime spawn failure is delivered once and survives backend retry/error propagation', async t => {
  const executable = path.join(directory(t), 'missing-runtime');
  let launches = 0;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', {
    child_process: { ...cp, spawn(...args) { launches++; return cp.spawn(...args); } },
  });
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', { '../sessions/sessionFailure': native });
  const backend = new RustSidecarRuntimeBackend(executable), errors = [];
  const handle = backend.start([], {});
  await new Promise(resolve => backend.attach(handle, { onError(error) { errors.push(error); resolve(); } }));
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].operation, 'runtime');
  assert.equal(errors[0].stage, 'launch');
  assert.equal(launches, 1);
  assert.throws(() => backend.start([], {}), error => error === errors[0]);
  backend.detach(handle);
});

test('Windows session-pipe preparation shares the executable launch pause', async t => {
  let launches = 0;
  const executable = path.join(directory(t), 'missing-host.exe');
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    ...cp, execFile(...args) { launches++; return cp.execFile(...args); },
  } });
  const { setOwnerOnlyPermissions } = loadSource('src/Runtime/VSCR/sess/sessProxy.ts', {
    '../../sessions/sessionFailure': native,
  }, { 'process.platform': '"win32"' }, ['setOwnerOnlyPermissions']);
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(setOwnerOnlyPermissions('pipe', executable), error => error.stage === 'launch' && error.operation === 'attachment');
  }
  assert.equal(launches, 1);
});

test('Windows helper launch failures are shared across operations; a successful explicit probe resumes work', async () => {
  let launches = 0, blocked = true, spawnedFailure = false;
  const buffers = [];
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    execFile(_file, _args, _options, callback) {
      launches++;
      const child = new EventEmitter();
      queueMicrotask(() => {
        const stdout = Buffer.from('SECRET KEY'), stderr = Buffer.from('SECRET DIAGNOSTIC');
        buffers.push(stdout, stderr);
        if (blocked) {
          const error = Object.assign(new Error('SECRET ARGUMENTS'), { code: 'EACCES' });
          // execFile invokes its callback from its own earlier error listener.
          callback(error, stdout, stderr); child.emit('error', error);
        } else {
          child.emit('spawn');
          callback(spawnedFailure ? Object.assign(new Error('SECRET'), { code: 9 }) : null, stdout, stderr);
        }
      });
      return child;
    },
  } }, { 'process.platform': '"win32"' });
  await assert.rejects(native.execNativeHost('/host.exe', [], 'key', 4096), error => {
    assert.equal(error.stage, 'launch'); assert.equal(error.code, 'EACCES');
    assert.doesNotMatch(error.message, /SECRET/); return true;
  });
  const first = native.nativeHostLaunchFailure('/host.exe');
  await assert.rejects(native.execNativeHost('/host.exe', [], 'registration', 4096), error => error === first);
  assert.equal(launches, 1);
  assert.ok(buffers.every(buffer => buffer.every(byte => byte === 0)));
  await assert.rejects(native.retryNativeHost('/host.exe', () => native.execNativeHost('/host.exe', [], 'discovery', 4096)));
  assert.equal(launches, 2);
  blocked = false;
  await assert.rejects(native.execNativeHost('/host.exe', [], 'key', 4096));
  assert.equal(launches, 2, 'permission recovery alone cannot restart a previous request');
  (await native.retryNativeHost('/host.exe', () => native.execNativeHost('/host.exe', [], 'key', 4096))).fill(0);
  assert.equal(native.nativeHostLaunchFailure('/host.exe'), undefined);
  spawnedFailure = true;
  await assert.rejects(native.execNativeHost('/host.exe', [], 'key', 4096), error => error.stage === 'helper' && error.exitCode === 9);
  assert.equal(native.nativeHostLaunchFailure('/host.exe'), undefined, 'a nonzero exit is not a launch denial');
});

function cleanupFixture(t) {
  const root = directory(t), file = path.join(root, 'persistent-sessions.json');
  let fault, removals = 0;
  const messages = [];
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { fs: {
    ...fs, rmSync(target, options) {
      if (target === file) { removals++; if (fault) throw Object.assign(new Error('SECRET REPLAY'), { code: fault }); }
      return fs.rmSync(target, options);
    },
  } });
  const registry = new PersistentSessionRegistry(file, async () => Buffer.alloc(32, 7), message => messages.push(message));
  t.after(() => registry.dispose());
  return { registry, file, messages, fault: value => { fault = value; }, removals: () => removals };
}

test('last-session cleanup retains pending state and stops after five timed retries', async t => {
  const f = cleanupFixture(t), now = Date.now;
  let time = now(); Date.now = () => time;
  t.after(() => { Date.now = now; });
  await f.registry.load(); await f.registry.save([session()]);
  f.fault('EBUSY');
  assert.equal(await f.registry.save([]), false);
  assert.equal(f.registry.hasPendingCleanup, true);
  for (let i = 0; i < 5; i++) {
    assert.equal(await f.registry.save([]), false);
    assert.equal(f.removals(), i + 1, 'no retry before the five-second interval');
    time += 5000;
    assert.equal(await f.registry.save([]), false);
  }
  assert.equal(f.removals(), 6);
  assert.equal(f.registry.cleanupRetryable, false);
  assert.equal(f.messages.length, 1);
  assert.doesNotMatch(f.messages[0], /SECRET/);
  time += 60000;
  await f.registry.load(); await f.registry.save([]);
  assert.equal(f.removals(), 6, 'management and timers cannot reset the retry budget');
  f.fault(undefined);
  await f.registry.save([]);
  assert.equal(fs.existsSync(f.file), true);
  f.registry.retry();
  assert.equal(await f.registry.save([]), true);
  assert.equal(f.registry.hasPendingCleanup, false);
  assert.equal(fs.existsSync(f.file), false);
});

test('permanent cleanup failures pause immediately and a new failure after recovery reports again', async t => {
  const f = cleanupFixture(t);
  await f.registry.load(); await f.registry.save([session()]);
  f.fault('EACCES');
  await f.registry.save([]);
  for (let i = 0; i < 10; i++) await f.registry.save([]);
  assert.equal(f.removals(), 1); assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /EACCES.*Automatic retries are paused/);
  f.registry.retry(); f.fault(undefined);
  assert.equal(await f.registry.save([]), true);
  await f.registry.save([session()]); f.fault('EACCES');
  await f.registry.save([]);
  assert.equal(f.messages.length, 2, 'successful cleanup ends the previous failure episode');
});

test('cleanup retries use the latest session list and preserve concurrent external changes', async t => {
  const f = cleanupFixture(t), first = session(), next = session();
  await f.registry.load(); await f.registry.save([first]);
  f.fault('EBUSY'); await f.registry.save([]); f.fault(undefined);
  f.registry.retry();
  assert.equal(await f.registry.save([next]), true);
  assert.deepEqual(await f.registry.load(), [next]);
  const original = fs.readFileSync(f.file, 'utf8');
  fs.writeFileSync(f.file, original + '\n');
  assert.equal(await f.registry.save([]), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), original + '\n');
  f.registry.retry();
  assert.equal(await f.registry.save([]), false, 'explicit retry also retains the concurrent-writer check');
});

test('native lock contention has a specific exit status and does not pause executable launches', async t => {
  const root = directory(t), file = path.join(root, 'registry.json');
  const helper = path.resolve(__dirname, '../../bundled/bin', process.platform === 'win32' ? 'R_CONSOLE_HOST.exe' : 'R_CONSOLE_HOST');
  const owner = cp.spawn(helper, ['--lock-session-registry', file + '.lock'], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => owner.kill()); await once(owner.stdout, 'data');
  const competitor = cp.spawn(helper, ['--lock-session-registry', file + '.lock'], { stdio: ['pipe', 'pipe', 'ignore'] });
  assert.equal((await once(competitor, 'exit'))[0], 75);
  const exited = once(owner, 'exit'); owner.stdin.end(); await exited;
});

test('Explicit persistence retry rereads a recovered registry and resumes saving replay', async t => {
  const file = path.join(directory(t), 'registry.json');
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const registry = new PersistentSessionRegistry(file, async () => Buffer.alloc(32, 7));
  t.after(() => registry.dispose());
  fs.writeFileSync(file, 'invalid JSON');
  await registry.load();
  assert.equal(await registry.save([session()]), false);
  fs.unlinkSync(file);
  registry.retry();
  await registry.prepare();
  assert.equal(await registry.save([session()]), true);
});

test('Explicit persistence retry retains an unresolved read failure while allowing independent runtime startup', async t => {
  const file = path.join(directory(t), 'registry.json');
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const registry = new PersistentSessionRegistry(file, async () => Buffer.alloc(32, 7));
  t.after(() => registry.dispose()); fs.writeFileSync(file, 'invalid JSON');
  await registry.load();
  registry.retry();
  await registry.prepare();
  assert.equal(registry.failure?.operation, 'read');
  assert.equal(fs.readFileSync(file, 'utf8'), 'invalid JSON');
});

test('a temporary broker timeout keeps the existing bounded runtime connection retry', async () => {
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', { '../sessions/sessionFailure': native });
  const backend = new RustSidecarRuntimeBackend('/host');
  const handle = backend.reconnect({ sessionId: require('node:crypto').randomUUID(), pid: process.pid, port: 12345, protocolVersion: 4 });
  const state = backend.sessionStates.get(handle); state.attachGeneration = 1;
  let attempts = 0;
  backend.resolveReconnectInfo = async () => {
    if (++attempts === 1) throw new native.SessionFailure('discovery', 'timeout');
    return state.reconnectInfo;
  };
  backend.connectSocket = async () => ({ destroy() {} });
  backend.waitForRuntimeState = async socket => socket;
  await backend.connectSocketWithRetry(state, 1);
  assert.equal(attempts, 2);
});

for (const recover of [false, true]) test(`explicit retry stays with Start while background persistence waits (recovery: ${recover})`, async () => {
  const calls = [];
  let blocked = true;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    execFile(_file, args, _options, callback) {
      calls.push(args[0]);
      const child = new EventEmitter();
      queueMicrotask(() => {
        if (!blocked) child.emit('spawn');
        const error = blocked ? Object.assign(new Error('denied'), { code: 'EACCES' }) : null;
        callback(error, Buffer.alloc(0), Buffer.alloc(0));
        if (error) child.emit('error', error);
      });
      return child;
    },
  } });
  const run = operation => native.execNativeHost('/host', [operation], operation, 4096);
  await assert.rejects(run('key'));
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const start = native.retryNativeHost('/host', async () => {
    await ready;
    if (recover) await run('runtime');
    else {
      await assert.rejects(run('runtime'));
      await assert.rejects(run('runtime'), 'one explicit action cannot repeatedly probe a failed launch');
    }
  });
  await assert.rejects(run('lock'));
  assert.deepEqual(calls, ['key'], 'background persistence cannot consume Start permission');
  blocked = !recover;
  release(); await start;
  assert.deepEqual(calls, ['key', 'runtime']);
  if (recover) { await run('lock'); assert.deepEqual(calls, ['key', 'runtime', 'lock']); }
  else { await assert.rejects(run('lock')); assert.equal(calls.length, 2); }
});

for (const [stage, code, expected] of [['helper', 'EBUSY', 3], ['timeout', undefined, 3],
  ['launch', 'EACCES', 1], ['helper', 'EACCES', 1], ['invalid', undefined, 1]]) {
  test(`runtime broker ${stage}/${code} stops after ${expected} attempts`, async () => {
    const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
    const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', { '../sessions/sessionFailure': native });
    const backend = new RustSidecarRuntimeBackend('/host');
    const handle = backend.reconnect({ sessionId: require('node:crypto').randomUUID(), pid: process.pid, port: 12345, protocolVersion: 4 });
    const state = backend.sessionStates.get(handle); state.attachGeneration = 1;
    let attempts = 0;
    const failure = new native.SessionFailure('discovery', stage, code);
    backend.resolveReconnectInfo = async () => { attempts++; throw failure; };
    await assert.rejects(backend.connectSocketWithRetry(state, 1), error => error === failure);
    assert.equal(attempts, expected);
  });
}

test('temporary registration failure can recover on the next runtime connection attempt', async t => {
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { './sessionFailure': native });
  let attempts = 0;
  const store = { async save() { if (++attempts === 1) throw new native.SessionFailure('registration', 'timeout'); } };
  const registry = new PersistentSessionStorage(path.join(directory(t), 'registry.json'), undefined, undefined, '/host', store);
  t.after(() => registry.dispose());
  const entry = session();
  await assert.rejects(registry.registerRuntime(entry.terminal.runtime, entry.terminal.options));
  await registry.save([entry]); await registry.save([entry]);
  assert.equal(attempts, 1, 'background persistence cannot replay the failed runtime request');
  await registry.registerRuntime(entry.terminal.runtime, entry.terminal.options);
  assert.equal(attempts, 2);
});

async function shutdownFixture(t, survivors = [], storage = false) {
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  t.after(() => child.kill());
  const file = path.join(directory(t), 'registry.json'), messages = [];
  let fault, writes = 0, keyReads = 0, denied = false, launches = 0;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    ...cp, spawn(executable, args, options) {
      launches++;
      return cp.spawn(denied ? path.join(path.dirname(file), 'missing-host') : executable, args, options);
    },
  } });
  const beforeWrite = () => {
    writes++;
    if (fault) throw Object.assign(new Error('write unavailable'), { code: fault });
  };
  const api = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { './sessionFailure': native, fs: {
    ...fs,
    renameSync(from, to) { if (to === file) beforeWrite(); return fs.renameSync(from, to); },
    rmSync(target, options) { if (target === file) beforeWrite(); return fs.rmSync(target, options); },
  } });
  const Registry = storage ? api.PersistentSessionStorage : api.PersistentSessionRegistry;
  const registry = new Registry(file, async () => { keyReads++; return Buffer.alloc(32, 7); }, message => messages.push(message), undefined,
    storage ? { load: async () => ({ records: [], complete: true }), save: async () => {} } : undefined);
  t.after(() => registry.dispose());
  const entry = session({ pid: child.pid });
  if (!storage) await registry.load();
  assert.equal(await registry.save([entry, ...survivors]), true);
  return { registry, file, entry, messages, native, launches: () => launches, blockLaunch: value => { denied = value; },
    writes: () => writes, keyReads: () => keyReads,
    fault: value => { fault = value; },
    async stop() { const exited = once(child, 'exit'); child.kill(); await exited; },
  };
}

for (const storage of [false, true]) for (const survivors of [[], [session()]]) test(`shutdown cleanup bypasses a paused replay save with ${survivors.length} surviving sessions (storage=${storage})`, async t => {
  const f = await shutdownFixture(t, survivors, storage);
  const previous = JSON.parse(fs.readFileSync(f.file)).sessions;
  f.fault('EACCES'); assert.equal(await f.registry.save([f.entry, ...survivors]), false);
  const reads = f.keyReads();
  await f.stop(); f.fault(undefined);
  await f.registry.save(survivors);
  assert.equal(f.registry.hasPendingCleanup, false);
  assert.equal(f.keyReads(), reads, 'cleanup retains surviving ciphertext without retrieving keys');
  if (survivors.length) assert.deepEqual(JSON.parse(fs.readFileSync(f.file)).sessions,
    previous.filter(row => row.pid !== f.entry.terminal.runtime.pid));
  else { assert.equal(fs.existsSync(f.file), false); assert.equal(f.registry.failure, undefined); }
});

test('shutdown receives five fresh cleanup retries after replay save exhausts its allowance', async t => {
  const f = await shutdownFixture(t), originalNow = Date.now;
  let now = Date.now(); Date.now = () => now; t.after(() => { Date.now = originalNow; });
  f.fault('EBUSY');
  for (let attempt = 0; attempt < 6; attempt++) { await f.registry.save([f.entry]); now += 5000; }
  const before = f.writes(); await f.stop();
  await f.registry.save([]);
  assert.equal(f.writes(), before + 1, 'shutdown immediately starts its own operation');
  assert.equal(f.registry.hasPendingCleanup, true);
  for (let attempt = 1; attempt <= 5; attempt++) {
    await f.registry.save([]); assert.equal(f.writes(), before + attempt);
    now += 5000; await f.registry.save([]);
  }
  assert.equal(f.writes(), before + 6);
  assert.equal(f.registry.cleanupRetryable, false);
  assert.equal(f.registry.hasPendingCleanup, true);
  assert.equal(f.messages.length, 2, 'save and cleanup each report their failure once');
  now += 60000; await f.registry.save([]); assert.equal(f.writes(), before + 6);
  f.fault(undefined); f.registry.retry(); await f.registry.save([]);
  assert.equal(f.registry.hasPendingCleanup, false); assert.equal(fs.existsSync(f.file), false);
});

test('permanent shutdown cleanup failure remains pending after a replay save failure', async t => {
  const f = await shutdownFixture(t);
  f.fault('EACCES'); await f.registry.save([f.entry]); await f.stop();
  const before = f.writes(); await f.registry.save([]);
  assert.equal(f.writes(), before + 1);
  for (let attempt = 0; attempt < 8; attempt++) await f.registry.save([]);
  assert.equal(f.writes(), before + 1);
  assert.equal(f.registry.hasPendingCleanup, true);
  assert.equal(f.registry.cleanupRetryable, false);
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1], /remove saved session data.*EACCES/);
});

test('shutdown preserves pending cleanup behind a blocked native executable until explicit recovery', async t => {
  const f = await shutdownFixture(t);
  f.blockLaunch(true); assert.equal(await f.registry.save([f.entry]), false);
  const launches = f.launches(); await f.stop();
  for (let attempt = 0; attempt < 8; attempt++) await f.registry.save([]);
  assert.equal(f.launches(), launches);
  assert.equal(f.registry.hasPendingCleanup, true);
  assert.equal(f.registry.cleanupRetryable, false);
  assert.equal(f.messages.length, 1, 'the shared launch failure was already reported');
  f.blockLaunch(false); f.registry.retry();
  await f.native.retryNativeHost(f.registry.nativeHelper, () => f.registry.save([]));
  assert.equal(f.launches(), launches + 1);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.registry.hasPendingCleanup, false);
});

test('queued replay snapshots cannot restore a runtime after its confirmed shutdown', async t => {
  const survivor = session(), f = await shutdownFixture(t, [survivor]);
  let release;
  f.registry.queue = new Promise(resolve => { release = resolve; });
  const staleSave = f.registry.save([f.entry, survivor]);
  await f.stop();
  const cleanup = f.registry.cleanup();
  release(); await staleSave; await cleanup;
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)).sessions.map(row => row.sessionId), [survivor.terminal.runtime.sessionId]);
  assert.equal(f.registry.hasPendingCleanup, false);
});

test('shutdown cleanup proceeds even when a surviving console replay cannot be encoded', async t => {
  const survivor = session(), f = await shutdownFixture(t, [survivor], true);
  const retained = JSON.parse(fs.readFileSync(f.file)).sessions.filter(row => row.pid !== f.entry.terminal.runtime.pid);
  survivor.terminal.ui.cycle = survivor;
  await f.stop(); await f.registry.save([survivor]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)).sessions, retained);
  assert.equal(f.registry.hasPendingCleanup, false);
});

test('queued storage work retires registration for a runtime that shuts down before it starts', async t => {
  const f = await shutdownFixture(t, [], true);
  let release, registrations = 0;
  f.registry.queue = new Promise(resolve => { release = resolve; });
  f.registry.reconnectStore.save = async () => { registrations++; };
  const pending = f.registry.save([f.entry]);
  await f.stop(); release(); await pending;
  assert.equal(registrations, 0);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.registry.failure, undefined);
});
