const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { Writable, PassThrough } = require('node:stream');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadSource = require('../helpers/load-source.cjs');
const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
const keysModule = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');

// Rust tests exercise the same streaming contract with actual broker workers.
function fakeHelper(rows) {
  const child = new EventEmitter(), timers = [];
  child.exitCode = child.signalCode = null;
  child.stdout = new PassThrough();
  const close = code => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    for (const timer of timers) clearTimeout(timer);
    queueMicrotask(() => child.emit('close', code, null));
  };
  child.kill = () => close(1);
  let input = Buffer.alloc(0);
  child.stdin = new Writable({
    write(chunk, _encoding, callback) { input = Buffer.concat([input, chunk]); callback(); },
    final(callback) {
      const count = input.readUInt32LE(0), cutoff = Number(input.readBigUInt64LE(4)), data = input.subarray(12);
      assert.equal(count, rows.length);
      let remainingReplies = count;
      rows.forEach((row, index) => {
        assert.equal(data.toString('ascii', index * 40, index * 40 + 36), row.identity.sessionId);
        assert.equal(data.readUInt32LE(index * 40 + 36), row.identity.pid);
        const remaining = Math.max(0, cutoff - Date.now()), delay = row.delay ?? 0;
        timers.push(setTimeout(() => {
          const error = delay >= remaining ? 'session key transfer timed out' : row.error;
          const response = error ? Buffer.concat([Buffer.from([1]), Buffer.from(error)]) :
            Buffer.concat([Buffer.from([0]), Buffer.from(row.key, 'hex')]);
          const header = Buffer.alloc(8); header.writeUInt32LE(index); header.writeUInt32LE(response.length, 4);
          child.stdout.write(header.subarray(0, 2));
          child.stdout.write(Buffer.concat([header.subarray(2), response]));
          if (!--remainingReplies) { child.stdout.end(); close(0); }
        }, Math.min(delay, remaining)));
      });
      callback();
    },
  });
  return child;
}

function fixture(rows) {
  const launches = [];
  const fakeNative = { ...native, spawnNativeHost: (_file, args) => {
    assert.deepEqual(args, ['--replay-keys']);
    launches.push(args);
    return fakeHelper(rows);
  } };
  const { ReplaySaveHelper } = loadSource('src/Runtime/sessions/replaySaveHelper.ts', {
    './sessionRegistryKey': keysModule, './sessionFailure': fakeNative,
  });
  return { launches, fakeNative, ReplaySaveHelper };
}

test('one Windows helper streams indexed keys independently and exits without a lock handshake', async t => {
  const rows = [
    { identity: { sessionId: randomUUID(), pid: 2 }, key: '02'.repeat(32), delay: 800 },
    { identity: { sessionId: randomUUID(), pid: 3 }, key: '03'.repeat(32) },
    { identity: { sessionId: randomUUID(), pid: 1 }, error: 'session key pipe belongs to a different user' },
  ];
  const { launches, ReplaySaveHelper } = fixture(rows);
  const helper = new ReplaySaveHelper('helper', Date.now() + 3000);
  t.after(() => helper.dispose());
  const keys = helper.readKeys(rows.map(row => row.identity)), order = [];
  const results = await Promise.allSettled(keys.map((promise, index) => promise.then(key => { order.push(index); return key; })));
  assert.deepEqual(order, [1, 0]);
  assert.equal(results[2].status, 'rejected');
  assert.ok(results[2].reason instanceof keysModule.SessionForeignUserError);
  assert.deepEqual(results[0].value, Buffer.alloc(32, 2));
  assert.deepEqual(results[1].value, Buffer.alloc(32, 3));
  assert.equal(launches.length, 1);
  if (helper.child.exitCode === null) assert.deepEqual(await once(helper.child, 'close'), [0, null]);
});

for (const platform of ['win32', 'linux', 'darwin']) test('saving launches only the required key helper on ' + platform, async t => {
  const { session } = require('../helpers/persistent-session.cjs');
  const { registryKeys } = require('../helpers/registry-keys.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-save-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const records = [session(), session(), session(), session()], memory = registryKeys();
  for (const entry of records) await memory.readKey(entry.terminal.runtime);
  const rows = records.map(entry => ({ identity: { sessionId: entry.terminal.runtime.sessionId, pid: entry.terminal.runtime.pid },
    key: memory.runtimes.get(entry.terminal.runtime.sessionId + ':' + entry.terminal.runtime.pid).key.toString('hex') }));
  const { launches, fakeNative, ReplaySaveHelper } = fixture(rows);
  const { PersistentSessionStorage } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    './sessionFailure': fakeNative, './sessionRegistryKey': keysModule, './replaySaveHelper': { ReplaySaveHelper },
  });
  let direct = 0;
  const store = new PersistentSessionStorage(path.join(dir, 'persistent-sessions-v4.json'), async identity => {
    direct++; assert.notEqual(platform, 'win32'); return memory.readKey(identity);
  }, message => assert.fail(message), 'helper', { save: async () => {} }, undefined, platform === 'win32');
  t.after(() => store.dispose());
  for (const record of records) await store.registerRuntime(record.terminal.runtime, record.terminal.options);
  assert.equal(launches.length, 0);
  assert.equal(await store.save(records), true);
  assert.equal(launches.length, platform === 'win32' ? 1 : 0);
  assert.equal(direct, platform === 'win32' ? 0 : 4);
  assert.equal(fs.readdirSync(dir).length, 4);
  await store.cleanup();
  assert.equal(launches.length, platform === 'win32' ? 1 : 0);
});
