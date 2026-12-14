const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const loadSource = require('../helpers/load-source.cjs');
const { trackReplayCreation } = require('../helpers/persistent-session.cjs');
const { fixture, frame, close } = require('../helpers/broker-helper.cjs');
const keys = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');
const { BackendAuthenticationError } = loadSource('src/Runtime/backend/backendAuthentication.ts');
const identity = () => ({ sessionId: randomUUID(), pid: process.pid, port: 12345, protocolVersion: 4 });

function backendFixture(info, respond) {
  const f = fixture(respond ?? (({ stage, reply }) => reply(stage === 1 ? info : Buffer.alloc(32, 1))));
  const credentials = [];
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', {
    '../sessions/sessionFailure': f.native,
    '../sessions/windowsRuntimeSelection': { WindowsRuntimeSelection: class extends f.runtime.WindowsRuntimeSelection {
      async prepare(...args) {
        const value = await super.prepare(...args);
        credentials.push(value.credential);
        return value;
      }
    } },
    '../sessions/sessionRegistryKey': { ...keys,
      readSessionConnection: () => assert.fail('no separate connection helper'),
      readSessionCredential: () => assert.fail('no separate credential helper'),
    },
    '../backend/backendAuthentication': { BackendAuthenticationError },
  }, { 'process.platform': '"win32"' });
  const backend = new RustSidecarRuntimeBackend('/helper');
  const handle = backend.reconnect(info), state = backend.sessionStates.get(handle);
  state.attachGeneration = 1;
  backend.waitForRuntimeState = async socket => socket;
  return { ...f, backend, handle, state, credentials };
}

test('a Windows launcher exit leaves the starting console available for confirmed shutdown', () => {
  const info = identity(), f = backendFixture(info);
  f.state.reconnectInfo = { sessionId: info.sessionId };
  f.state.child = { exitCode: 0, signalCode: null };
  f.state.startup = Promise.resolve({ persistent: true, runtime: info });
  assert.equal(f.backend.isAlive(f.handle), true);
  f.state.child.exitCode = 1;
  assert.equal(f.backend.isAlive(f.handle), false);
});

for (const retry of [false, true]) test(`Windows reconnect uses one helper per operation and clears credentials (retry=${retry})`, async () => {
  const info = identity(), f = backendFixture(info);
  let attempts = 0;
  f.backend.connectSocket = async (connection, credential) => {
    assert.deepEqual(connection, info); assert.equal(credential.toString(), '01'.repeat(32));
    if (++attempts === 1 && retry) throw new BackendAuthenticationError('closed', true);
    return { destroy() {} };
  };
  await f.backend.connectSocketWithRetry(f.state, 1);
  assert.equal(f.launches.length, 1);
  assert.ok(f.credentials.every(value => value.every(byte => byte === 0)));
});

for (const operation of ['registration', 'registered runtime lookup', 'unprepared reconnect']) {
  test(`Windows ${operation} stops broker work at the first deadline`, async t => {
    const info = identity(), start = Date.now(), deadlines = [];
    let now = start;
    t.mock.method(Date, 'now', () => now);
    const f = backendFixture(info, ({ input, send, child }) => {
      deadlines.push(Number(input.readBigUInt64LE()));
      if (operation === 'unprepared reconnect') {
        now = start + 15000;
        send(frame(input.readUInt32LE(8), 1, 'session key transfer timed out', info.pid, true));
        return;
      }
      const stage = operation === 'registration' ? 0 : 1;
      if (operation === 'registered runtime lookup') send(frame(0, 0, Buffer.alloc(0)));
      now = deadlines.length === 1 && operation !== 'registered runtime lookup' ? start + 500 : start + 15000;
      send(frame(0, stage, 'session key transfer timed out', info.pid, true));
      close(child);
    });
    let replayFile, created;
    if (operation !== 'unprepared reconnect') {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-registration-'));
      t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
      const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
        './sessionBroker': f.broker, './sessionFailure': f.native,
      }, { 'process.platform': '"win32"' });
      const storage = new PersistentSessionStorage(path.join(directory, 'registry.json'), undefined, undefined, '/helper');
      t.after(() => storage.dispose());
      replayFile = storage.replay.filePath(info);
      created = trackReplayCreation(t, storage);
      f.state.startup = Promise.resolve({ persistent: true, runtime: info });
      f.state.registerRuntime = (runtime, deadline) => storage.registerRuntime(runtime, {
        rPath: '/R', rArgs: [], bracketedPaste: true,
      }, deadline);
    }
    await assert.rejects(f.backend.connectSocketWithRetry(f.state, 1), { stage: 'timeout' });
    assert.deepEqual(deadlines, [start + 15000]);
    if (replayFile) {
      await created();
      assert.equal(fs.existsSync(replayFile), operation === 'registered runtime lookup');
    }
  });
}

test('managed preparation and socket retries share three attempts and one helper deadline', async () => {
  const info = identity(), deadlines = [], stages = [];
  const f = backendFixture(info, ({ input, stage, reply }) => {
    deadlines.push(input.readBigUInt64LE());
    stages.push(stage);
    if (deadlines.length === 1) reply('broken pipe (os error 109)', true);
    else reply(stage === 1 ? info : Buffer.alloc(32, 1));
  });
  const prepared = await f.selection().prepare(info);
  const handle = f.backend.reconnect(info, prepared);
  prepared.credential.fill(0);
  const state = f.backend.sessionStates.get(handle);
  let connections = 0;
  f.backend.connectSocket = async () => {
    connections++;
    throw new BackendAuthenticationError('closed', true);
  };
  await assert.rejects(f.backend.connectSocketWithRetry(state, state.attachGeneration), /closed/);
  assert.equal(connections, 2, 'the failed preparation consumed the first attempt');
  assert.deepEqual(stages, [1, 1, 2, 1, 2], 'each attempt starts with a live lookup');
  assert.equal(f.launches.length, 1);
  assert.equal(new Set(deadlines).size, 1);
});

test('cancelling during a Windows helper request clears its late credential without connecting', async () => {
  const info = identity(); let release;
  const f = backendFixture(info, async ({ stage, reply }) => {
    if (stage === 1) return reply(info);
    await new Promise(resolve => { release = resolve; });
    reply(Buffer.alloc(32, 1));
  });
  f.backend.connectSocket = () => assert.fail('cancelled request must not connect');
  const pending = f.backend.connectSocketWithRetry(f.state, 1);
  await new Promise(resolve => setImmediate(resolve));
  f.state.attachGeneration++;
  release(); await assert.rejects(pending, /cancelled/);
  assert.equal(f.launches.length, 1); assert.ok(f.credentials[0].every(byte => byte === 0));
});

test('prepared replay reattachment does not launch a second helper or retain the credential for retries', async () => {
  const info = identity(), f = backendFixture(info), credential = Buffer.alloc(64, 97);
  const handle = f.backend.reconnect(info, { info, credential, attempt: 1, release() {} });
  const state = f.backend.sessionStates.get(handle); state.attachGeneration = 1;
  let first;
  f.backend.connectSocket = async (_info, copy) => { first = copy; return { destroy() {} }; };
  await f.backend.connectSocketWithRetry(state, 1);
  assert.equal(f.launches.length, 0); assert.equal(state.preparedConnection, undefined);
  assert.ok(first.every(byte => byte === 0)); assert.ok(credential.every(byte => byte === 97));
  credential.fill(0);
});

test('startup uses the combined registration response and initial credential', async () => {
  const info = identity(), f = backendFixture(info), initial = Buffer.alloc(64, 97);
  f.state.startup = Promise.resolve({ persistent: true, runtime: info });
  f.state.initialCredential = initial;
  let registrations = 0;
  f.state.registerRuntime = async () => { registrations++; return info; };
  f.backend.connectSocket = async (_info, credential) => { assert.ok(credential.equals(initial)); return { destroy() {} }; };
  await f.backend.connectSocketWithRetry(f.state, 1);
  assert.equal(registrations, 1); assert.equal(f.launches.length, 0);
  assert.equal(f.state.startup, undefined, 'a later attachment must use the combined reconnect operation');
  initial.fill(0);
});

test('detached shutdown obtains information and credential through one helper without replay', async () => {
  const info = identity(), f = backendFixture(info);
  let shutdown = false;
  f.backend.connectSocket = async (_info, credential) => {
    assert.equal(credential.length, 64);
    const socket = Object.assign(new EventEmitter(), {
      setTimeout() {}, destroy() {}, end() { shutdown = true; queueMicrotask(() => socket.emit('close')); },
    });
    return socket;
  };
  await f.backend.shutdownDetachedSession(f.state);
  assert.equal(shutdown, true); assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].args.at(-1), 'shutdown');
  assert.ok(f.credentials[0].every(byte => byte === 0));
});
