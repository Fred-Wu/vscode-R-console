const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
globalThis.memoryDiscoveryUid = () => 123;
const loadSource = require('../helpers/load-source.cjs');
const failures = loadSource('src/Runtime/sessions/sessionFailure.ts');
const { fixture: helperFixture, frame, close } = require('../helpers/broker-helper.cjs');

function fixture(ids, exchange, { windows = false, privateDirectory = true, readConnection } = {}) {
  const connection = id => ({ sessionId: id, pid: process.pid, port: 12345, protocolVersion: 4 });
  const calls = [];
  const helper = windows && helperFixture(async ({ send, child }) => {
    for (const [index, id] of [...ids].sort().entries()) {
      let stage = 1;
      try {
        const info = await (readConnection || connection)(id);
        send(frame(index, 1, info, info.pid));
        stage = 4;
        const record = exchange ? await exchange(info) : { terminal: { runtime: info, options: {} } };
        send(frame(index, 4, record, info.pid));
      } catch (error) {
        send(frame(index, stage, ['ENOENT', 'ECONNREFUSED'].includes(error.code) ? 'missing (os error 2)' : error.message, 0, true));
      }
    }
    close(child);
  });
  const { RuntimeSessionReconnectStore } = loadSource('src/Runtime/sessions/sessionReconnectStore.ts', {
    './sessionFailure': failures,
    './sessionBroker': helper ? helper.broker : {},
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

test('one discovery checks every responsive candidate with four concurrent requests', async () => {
  const ids = Array.from({ length: 260 }, () => randomUUID()).sort();
  const seen = new Set(); let active = 0, peak = 0;
  const f = fixture(ids, async identity => {
    seen.add(identity.sessionId); peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1)); active--;
    return { terminal: { runtime: identity } };
  });
  const result = await f.store.load('a'.repeat(64));
  assert.equal(result.records.length, 260);
  assert.equal(result.complete, true);
  assert.equal(seen.size, 260); assert.equal(peak, 4);
  assert.equal(f.calls.length, 1);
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

test('partial discovery preserves healthy sessions, reports access failure, and retries on the next explicit discovery', async () => {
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
  assert.equal(probes, 2);
  deny = false;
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

test('discovery stops scheduling at its deadline and explicit refresh continues from the next candidate', async t => {
  const ids = Array.from({ length: 10 }, () => randomUUID()).sort(), seen = [];
  const clock = Date.now; let now = clock();
  Date.now = () => now; t.after(() => { Date.now = clock; });
  const f = fixture(ids, undefined, { readConnection: async id => {
    seen.push(id); now += 1300;
    return { sessionId: id, pid: process.pid, port: 12345, protocolVersion: 4 };
  } });
  const first = await f.store.load('a'.repeat(64));
  assert.equal(first.records.length, 4);
  assert.equal(first.complete, false);
  assert.deepEqual(seen, ids.slice(0, 4));
  const second = await f.store.load('a'.repeat(64));
  assert.equal(second.records.length, 4);
  assert.equal(second.complete, false);
  assert.deepEqual(seen, ids.slice(0, 8));
  assert.equal(f.calls.length, 2);
});

for (const windows of [false, true]) test(`first discovery reaches a live ${windows ? 'pipe' : 'socket'} after hundreds of stale endpoints`, async () => {
  const ids = Array.from({ length: 581 }, (_, index) => `00000000-0000-0000-0000-${index.toString(16).padStart(12, '0')}`);
  const live = ids.at(-1);
  let probes = 0;
  const f = fixture(ids, undefined, { windows, readConnection: async id => {
    probes++;
    if (id !== live) throw Object.assign(new Error('stale endpoint'), { code: 'ECONNREFUSED' });
    return { sessionId: id, pid: process.pid, port: 12345, protocolVersion: 4 };
  } });
  const result = await f.store.load('a'.repeat(64));
  assert.deepEqual(result.records.map(row => row.terminal.runtime.sessionId), [live]);
  assert.equal(result.complete, true);
  assert.equal(probes, ids.length);
  assert.equal(f.calls.length, 1, 'one enumeration, with no automatic rescan');
});
