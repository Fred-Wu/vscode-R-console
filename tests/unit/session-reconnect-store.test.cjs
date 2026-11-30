const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
globalThis.memoryDiscoveryUid = () => 123;
const loadSource = require('../helpers/load-source.cjs');
const failures = loadSource('src/Runtime/sessions/sessionFailure.ts');

function fixture(ids, exchange, { windows = false, privateDirectory = true, readConnection } = {}) {
  const connection = id => ({ sessionId: id, pid: process.pid, port: 12345, protocolVersion: 4 });
  const calls = [];
  const { RuntimeSessionReconnectStore } = loadSource('src/Runtime/sessions/sessionReconnectStore.ts', {
    './sessionFailure': failures,
    fs: { promises: {
      lstat: async () => ({ isDirectory: () => true, uid: 123, mode: privateDirectory ? 0o700 : 0o755 }),
      readdir: async (directory) => {
        calls.push(directory);
        return windows ? ids.map(id => `r-console-key-${id}`) : ids.map(id => ({ name: id.replaceAll('-', ''), isSocket: () => true }));
      },
    } },
    './sessionRegistryKey': {
      SessionScopeUnavailableError: class extends Error {},
      SessionForeignUserError: class extends Error {},
      sessionRegistryKeyEndpoints: () => ['/private/brokers/endpoint'],
      readSessionConnection: readConnection || (async id => connection(id)),
      exchangeSessionRecord: exchange || (async identity => ({ terminal: { runtime: identity, options: {} } })),
    },
  }, { 'process.platform': JSON.stringify(windows ? 'win32' : 'darwin'), 'process.getuid': 'globalThis.memoryDiscoveryUid' });
  // Mocks use an undefined owner on Windows-hosted Unix simulations.
  return { store: new RuntimeSessionReconnectStore('helper'), calls, connection };
}

for (const windows of [false, true]) test(`discovers ${windows ? 'named pipes' : 'Unix sockets'} without reading bootstrap files`, async () => {
  const id = randomUUID();
  const f = fixture([id], undefined, { windows });
  const records = (await f.store.load('a'.repeat(64))).records;
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].terminal.runtime, f.connection(id));
  assert.equal(f.calls.length, 1);
});

test('unavailable and mismatched brokers do not hide another healthy runtime', async () => {
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const f = fixture(ids, async identity => {
    if (identity.sessionId === ids[0]) throw new Error('foreign scope');
    return { terminal: { runtime: { ...identity, pid: identity.sessionId === ids[1] ? process.pid + 1 : process.pid } } };
  });
  assert.deepEqual(((await f.store.load('a'.repeat(64))).records).map(row => row.terminal.runtime.sessionId), [ids[2]]);
});

test('discovery continues past the candidate limit on the next refresh', async () => {
  const ids = Array.from({ length: 260 }, () => randomUUID()).sort();
  const seen = new Set(); let active = 0, peak = 0;
  const f = fixture(ids, async identity => {
    seen.add(identity.sessionId); peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1)); active--;
    return { terminal: { runtime: identity } };
  });
  assert.equal(((await f.store.load('a'.repeat(64))).records).length, 256);
  assert.equal(seen.size, 256);
  (await f.store.load('a'.repeat(64))).records;
  assert.equal(seen.size, 260); assert.equal(peak, 4);
});

test('unsafe Unix broker directories are never enumerated', async () => {
  const f = fixture([randomUUID()], undefined, { privateDirectory: false });
  assert.deepEqual((await f.store.load('a'.repeat(64))).records, []);
  assert.deepEqual(f.calls, []);
});

test('the live broker supplies the port even when the registered record has stale metadata', async () => {
  const id = randomUUID();
  const f = fixture([id], async identity => ({ terminal: { runtime: { ...identity, port: 1 }, options: { cwd: '/project' } } }));
  const [record] = (await f.store.load('a'.repeat(64))).records;
  assert.equal(record.terminal.runtime.port, 12345);
  assert.equal(record.terminal.options.cwd, '/project');
});

test('partial discovery preserves healthy sessions, reports access failure, and pauses only the rejected candidate until explicit retry', async () => {
  const ids = [randomUUID(), randomUUID()];
  let probes = 0, deny = true;
  const f = fixture(ids, undefined, { readConnection: async id => {
    probes++;
    if (deny && id === ids[0]) throw Object.assign(new Error('SECRET'), { code: 'EACCES' });
    return { sessionId: id, pid: process.pid, port: 12345, protocolVersion: 4 };
  } });
  const result = await f.store.load('a'.repeat(64));
  assert.equal(result.complete, false);
  assert.equal(result.failure.code, 'EACCES');
  assert.doesNotMatch(result.failure.message, /SECRET/);
  assert.deepEqual(result.records.map(row => row.terminal.runtime.sessionId), [ids[1]]);
  await f.store.load('a'.repeat(64));
  assert.equal(probes, 3, "healthy candidates remain refreshable");
  f.store.retry(); deny = false;
  const retry = await f.store.load('a'.repeat(64));
  assert.equal(retry.complete, true); assert.equal(retry.records.length, 2);
});

test('known stale endpoints are a complete empty result', async () => {
  const f = fixture([randomUUID()], undefined, { readConnection: async () => {
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  } });
  const result = await f.store.load('a'.repeat(64));
  assert.equal(result.complete, true); assert.deepEqual(result.records, []);
});

test('ENOENT while launching the final discovery helper is an incomplete check', async () => {
  const failure = new failures.SessionFailure('discovery', 'launch', 'ENOENT');
  const f = fixture([randomUUID()], undefined, { windows: true, readConnection: async () => { throw failure; } });
  const result = await f.store.load('a'.repeat(64));
  assert.equal(result.complete, false);
  assert.equal(result.failure.stage, 'launch');
});

test('a bounded candidate scan is incomplete until every endpoint was checked', async () => {
  const f = fixture(Array.from({ length: 257 }, () => randomUUID()));
  const result = await f.store.load('a'.repeat(64));
  assert.equal(result.records.length, 256);
  assert.equal(result.complete, false);
});
