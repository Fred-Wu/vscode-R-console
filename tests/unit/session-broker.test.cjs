const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { fixture, frame, close } = require('../helpers/broker-helper.cjs');
const loadSource = require('../helpers/load-source.cjs');
const identity = () => ({ sessionId: randomUUID(), pid: process.pid, port: 12345, protocolVersion: 4 });
const scope = 'a'.repeat(64);

test('registration streams success before a later connection failure in one helper', async () => {
  const info = identity(), events = [];
  const f = fixture(({ args, input, send, child }) => {
    assert.deepEqual(args, ['--register-session', info.sessionId, String(info.pid)]);
    assert.ok(Number(input.readBigUInt64LE()) - Date.now() > 14000);
    assert.equal(input.subarray(8, 12).toString(), 'RCP3');
    send(frame(0, 0, Buffer.alloc(0))); events.push('after-reply');
    send(frame(0, 1, 'session key transfer timed out', info.pid, true)); close(child);
  });
  await assert.rejects(f.broker.registerSession('/helper', info, scope, { terminal: { runtime: info } }, () => events.push('registered')), /timed out/);
  assert.deepEqual(events, ['registered', 'after-reply']);
  assert.equal(f.launches.length, 1);
});

for (const replay of [false, true]) test(`one reattachment helper requests only needed fields (replay=${replay})`, async () => {
  const info = identity();
  const f = fixture(({ args, input, send, child }) => {
    assert.deepEqual(args, ['--attach-session', info.sessionId, String(info.pid), replay ? '1' : '0']);
    assert.equal(input.length, 8);
    const connection = frame(0, 1, info);
    send(connection.subarray(0, 7)); send(connection.subarray(7));
    send(frame(0, 2, Buffer.alloc(32, 0xab)));
    if (replay) send(frame(0, 3, Buffer.alloc(32, 7)));
    close(child);
  });
  const result = await f.broker.readSessionAttachment('/helper', info, replay);
  assert.deepEqual(result.info, info);
  assert.equal(result.credential.toString(), 'ab'.repeat(32));
  assert.equal(result.replayKey?.length, replay ? 32 : undefined);
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].options.shell, false);
  assert.equal(f.launches[0].options.windowsHide, true);
  result.credential.fill(0); result.replayKey?.fill(0);
});

for (const fault of ['reply', 'exit']) test(`optional replay failure preserves required connection data (${fault})`, async () => {
  const info = identity();
  const f = fixture(({ send, child }) => {
    send(frame(0, 1, info)); send(frame(0, 2, Buffer.alloc(32, 1)));
    if (fault === 'reply') send(frame(0, 3, 'session key transfer timed out', info.pid, true));
    close(child, fault === 'exit' ? 1 : 0);
  });
  const result = await f.broker.prepareSessionAttachment('/helper', info, true);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(result.info, info); assert.equal(result.credential.length, 64);
  assert.ok(result.replayFailure); assert.equal(result.replayKey, undefined);
  result.credential.fill(0);
});

for (const fault of ['pid', 'uuid', 'credential length', 'duplicate', 'oversized', 'foreign user']) test(`reattachment rejects invalid broker data: ${fault}`, async () => {
  const info = identity();
  const f = fixture(({ send, child }) => {
    if (fault === 'foreign user') { send(frame(0, 1, 'session key pipe belongs to a different user', 0, true)); close(child); return; }
    send(frame(0, 1, { ...info, ...(fault === 'pid' ? { pid: info.pid + 1 } : fault === 'uuid' ? { sessionId: randomUUID() } : {}) }));
    if (fault === 'duplicate') send(frame(0, 1, info));
    send(frame(0, 2, Buffer.alloc(fault === 'credential length' ? 31 : 32)));
    if (fault === 'oversized') send(frame(0, 3, Buffer.alloc(65537))); else send(frame(0, 3, Buffer.alloc(32)));
    close(child);
  });
  await assert.rejects(f.broker.prepareSessionAttachment('/helper', info, true));
  assert.equal(f.launches.length, 1);
});

for (const expired of [false, true]) test(`managed broker retries stop at the attempt or time limit (expired=${expired})`, async t => {
  const info = identity();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture(({ input, send, child }) => {
    if (expired) now = Number(input.readBigUInt64LE());
    send(frame(0, 1, 'broken pipe (os error 109)', info.pid, true));
    close(child);
  });
  await assert.rejects(f.broker.prepareSessionAttachment('/helper', info), { code: 'EPIPE' });
  assert.equal(f.launches.length, expired ? 1 : 3);
});

test('cancelled preparation cannot launch another helper after a retryable failure', async () => {
  const info = identity();
  let active = true;
  const f = fixture(({ send, child }) => {
    send(frame(0, 1, 'broken pipe (os error 109)', info.pid, true));
    close(child);
    active = false;
  });
  const checkActive = () => { if (!active) throw new Error('cancelled'); };
  await assert.rejects(f.broker.prepareSessionAttachment('/helper', info, false, checkActive), /cancelled/);
  assert.equal(f.launches.length, 1);
});

test('discovery batches ten runtimes in one helper without requesting secrets', async () => {
  const infos = Array.from({ length: 10 }, identity);
  const f = fixture(({ args, input, send, child }) => {
    assert.deepEqual(args, ['--discover-sessions']);
    assert.equal(input.readUInt32LE(32), 10); assert.equal(input.length, 396);
    assert.equal(input.subarray(0, 32).toString('hex'), scope);
    infos.forEach((info, index) => { send(frame(index, 1, info)); send(frame(index, 4, { terminal: { runtime: { ...info, port: 1 } } })); });
    close(child);
  });
  const result = await f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  assert.equal(result.complete, true); assert.equal(result.records.length, 10);
  assert.ok(result.records.every(row => row.terminal.runtime.port === 12345));
  assert.equal(f.launches.length, 1);
});

test('discovery keeps healthy results and excludes foreign scopes and users independently', async () => {
  const infos = Array.from({ length: 4 }, identity);
  const f = fixture(({ send, child }) => {
    send(frame(0, 1, 'session key pipe belongs to a different user', 0, true));
    send(frame(1, 1, infos[1])); send(frame(1, 4, 'session record is unavailable in this scope', infos[1].pid, true));
    send(frame(2, 1, infos[2])); send(frame(2, 4, { terminal: { runtime: infos[2] } }));
    send(frame(3, 1, 'session key transfer timed out', 0, true)); close(child);
  });
  const result = await f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  assert.equal(result.complete, false); assert.equal(result.failure.stage, 'timeout');
  assert.deepEqual(result.records.map(row => row.terminal.runtime.sessionId), [infos[2].sessionId]);
});

test('native R and sess endpoints are silently excluded even after a helper launch failure', async () => {
  let enumerations = 0, launches = 0;
  const failures = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const { RuntimeSessionReconnectStore } = loadSource('src/Runtime/sessions/sessionReconnectStore.ts', {
    fs: { promises: { readdir: async () => { enumerations++; return ['vscode-r-sess-123', 'sess-456', 'Rterm', 'r-console-key-not-a-uuid']; } } },
    './sessionFailure': { ...failures, nativeHostLaunchPaused: () => true, nativeHostLaunchFailure: () => new failures.SessionFailure('discovery', 'launch', 'EPERM') },
    './sessionBroker': { discoverSessions: () => { launches++; throw new Error('must not launch'); } },
  }, { 'process.platform': '"win32"' });
  assert.deepEqual(await new RuntimeSessionReconnectStore('/blocked-helper').load(scope), { records: [], complete: true });
  assert.equal(enumerations, 1); assert.equal(launches, 0);
});

test('one denied batch launch pauses automatic attempts and explicit Refresh can recover', async () => {
  const infos = Array.from({ length: 4 }, identity);
  let blocked = true;
  const f = fixture(({ send, child }) => {
    infos.forEach((info, index) => { send(frame(index, 1, info)); send(frame(index, 4, { terminal: { runtime: info } })); });
    close(child);
  }, () => blocked ? Object.assign(new Error('denied'), { code: 'EACCES' }) : undefined);
  const discover = () => f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  assert.equal((await discover()).failure.stage, 'launch');
  assert.equal((await discover()).failure.stage, 'launch');
  assert.equal(f.launches.length, 1);
  blocked = false;
  const result = await f.native.retryNativeHost('/helper', discover);
  assert.equal(result.complete, true); assert.equal(result.records.length, 4);
  assert.equal(f.launches.length, 2);
});

test('a missing helper is a launch failure while a missing runtime is a normal exclusion', async () => {
  const info = identity();
  const missing = fixture(() => assert.fail(), () => Object.assign(new Error('missing helper'), { code: 'ENOENT' }));
  const result = await missing.broker.discoverSessions('/helper', [info.sessionId], scope);
  assert.equal(result.complete, false); assert.equal(result.failure.stage, 'launch');
  const stale = fixture(({ send, child }) => { send(frame(0, 1, 'missing (os error 2)', 0, true)); close(child); });
  assert.deepEqual(await stale.broker.discoverSessions('/helper', [info.sessionId], scope), { records: [], complete: true });
});

test('reattachment shares one 15-second deadline and retains credentials when replay times out', async t => {
  const info = identity();
  const f = fixture(({ send }) => {
    send(frame(0, 1, info));
    t.mock.timers.tick(10000);
    send(frame(0, 2, Buffer.alloc(32, 1)));
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const pending = f.broker.readSessionAttachment('/helper', info, true);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4999);
  assert.equal(f.launches[0].child.signalCode, null);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.replayFailure.stage, 'timeout');
  assert.deepEqual(result.info, info);
  assert.equal(result.credential.length, 64); result.credential.fill(0);
  assert.equal(f.launches[0].child.signalCode, 'SIGTERM');
});

test('discovery retains eight completed results if the helper reaches its total bound', async t => {
  const infos = Array.from({ length: 10 }, identity);
  const f = fixture(({ send }) => {
    infos.slice(0, 8).forEach((info, index) => {
      send(frame(index, 1, info)); send(frame(index, 4, { terminal: { runtime: info } }));
    });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const pending = f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(31000);
  const result = await pending;
  assert.equal(result.records.length, 8); assert.equal(result.complete, false);
  assert.equal(result.failure.stage, 'timeout'); assert.equal(f.launches.length, 1);
});
