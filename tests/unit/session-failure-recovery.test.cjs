const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const loadSource = require('../helpers/load-source.cjs');
const { session } = require('../helpers/persistent-session.cjs');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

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

test('Explicit cleanup retry rereads a recovered historical registry', async t => {
  const file = path.join(directory(t), 'registry.json');
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const registry = new PersistentSessionRegistry(file);
  t.after(() => registry.dispose());
  fs.writeFileSync(file, 'invalid JSON');
  await registry.prepare();
  assert.equal(await registry.cleanup(), false);
  fs.unlinkSync(file);
  registry.retry();
  await registry.prepare();
  assert.equal(await registry.cleanup(), true);
});

test('Explicit persistence retry retains an unresolved read failure while allowing independent runtime startup', async t => {
  const file = path.join(directory(t), 'registry.json');
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const registry = new PersistentSessionRegistry(file);
  t.after(() => registry.dispose()); fs.writeFileSync(file, 'invalid JSON');
  await registry.prepare();
  registry.retry();
  await registry.prepare();
  assert.equal(registry.failure?.operation, 'read');
  assert.equal(fs.readFileSync(file, 'utf8'), 'invalid JSON');
});

test('a temporary broker timeout keeps the existing bounded runtime connection retry', async () => {
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionFailure': native,
    '../sessions/sessionBroker': { readSessionAttachment: async () => ({ info: await backend.resolveReconnectInfo(), credential: Buffer.alloc(64) }) },
  });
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
  await assert.rejects(run('key'));
  assert.deepEqual(calls, ['key'], 'background persistence cannot consume Start permission');
  blocked = !recover;
  release(); await start;
  assert.deepEqual(calls, ['key', 'runtime']);
  if (recover) { await run('key'); assert.deepEqual(calls, ['key', 'runtime', 'key']); }
  else { await assert.rejects(run('key')); assert.equal(calls.length, 2); }
});

for (const [stage, code, expected] of [['helper', 'EBUSY', 3], ['timeout', undefined, 3],
  ['launch', 'EACCES', 1], ['helper', 'EACCES', 1], ['invalid', undefined, 1]]) {
  test(`runtime broker ${stage}/${code} stops after ${expected} attempts`, async () => {
    const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
    const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
      '../sessions/sessionFailure': native,
      '../sessions/sessionBroker': { readSessionAttachment: async () => ({ info: await backend.resolveReconnectInfo(), credential: Buffer.alloc(64) }) },
    });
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
